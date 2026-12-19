import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TrashItem } from '../../shared/types.js';
import { AppError } from '../errors.js';
import type { Db } from '../db.js';
import type { Scanner } from './scanner.js';
import type { SessionReadModel } from './store.js';

interface TrashRow {
  id: string;
  session_id: string;
  title: string;
  project_dir: string;
  trash_dir: string;
  items_json: string;
  size_bytes: number;
  deleted_at: number;
  expires_at: number;
}

interface StoredItem {
  src: string;
  dest: string;
  type: 'file' | 'dir';
}

async function exists(target: string) {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function sizeOf(target: string): Promise<number> {
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch {
    return 0;
  }
  if (stat.isSymbolicLink()) return 0;
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const entry of await fs.readdir(target)) total += await sizeOf(path.join(target, entry));
  return total;
}

async function movePath(src: string, dest: string) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fs.rename(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    await fs.cp(src, dest, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
    await fs.rm(src, { recursive: true, force: true });
  }
}

export class TrashService {
  constructor(
    private db: Db,
    private dataDir: string,
    private scanner: Scanner,
    private read: SessionReadModel,
    private isRunning: (sessionId: string) => boolean,
    private getRetentionDays: () => number,
    private log: (level: 'info' | 'warn' | 'error', category: string, message: string) => void,
  ) {}

  async deleteSessions(ids: string[]): Promise<{ deleted: string[]; failed: { id: string; message: string }[] }> {
    return this.scanner.withLock(async () => {
      const deleted: string[] = [];
      const failed: { id: string; message: string }[] = [];
      for (const id of [...new Set(ids)]) {
        try {
          await this.deleteOne(id);
          deleted.push(id);
        } catch (err) {
          failed.push({ id, message: (err as Error).message });
        }
      }
      return { deleted, failed };
    });
  }

  private async deleteOne(sessionId: string) {
    const item = this.read.getItem(sessionId);
    if (!item) throw new AppError('会话不存在或已被移除。');
    if (this.isRunning(sessionId)) throw new AppError('会话正在运行，无法删除。');
    const rows = this.db.sql
      .prepare('SELECT path FROM source_files WHERE session_id = ? AND missing = 0')
      .all(sessionId) as unknown as { path: string }[];
    if (rows.length === 0) throw new AppError('找不到会话的文件。');
    const sources: { path: string; type: 'file' | 'dir' }[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (!seen.has(row.path)) {
        sources.push({ path: row.path, type: 'file' });
        seen.add(row.path);
      }
      const companion = row.path.replace(/\.jsonl$/i, '');
      if (companion !== row.path && !seen.has(companion) && (await exists(companion))) {
        sources.push({ path: companion, type: 'dir' });
        seen.add(companion);
      }
    }
    const id = crypto.randomUUID();
    const trashDir = path.join(this.dataDir, 'trash', id);
    const items: StoredItem[] = [];
    let total = 0;
    let n = 0;
    for (const src of sources) {
      if (!(await exists(src.path))) continue;
      total += await sizeOf(src.path);
      items.push({ src: src.path, dest: path.join(trashDir, `${n++}-${path.basename(src.path)}`), type: src.type });
    }
    if (items.length === 0) throw new AppError('会话文件已经不存在，请重新扫描。');
    const days = Number(this.getRetentionDays()) || 14;
    const now = Date.now();
    this.db.sql
      .prepare(
        'INSERT INTO trash(id, session_id, title, project_dir, trash_dir, items_json, size_bytes, deleted_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
      )
      .run(id, sessionId, item.title, item.projectDir, trashDir, JSON.stringify(items), total, now, now + days * 86400000);

    const moved: StoredItem[] = [];
    try {
      for (const entry of items) {
        await movePath(entry.src, entry.dest);
        moved.push(entry);
      }
    } catch (err) {
      for (const entry of moved.reverse()) {
        await movePath(entry.dest, entry.src).catch(() => {});
      }
      await fs.rm(trashDir, { recursive: true, force: true }).catch(() => {});
      this.db.sql.prepare('DELETE FROM trash WHERE id = ?').run(id);
      throw new AppError(`移动会话文件失败：${(err as Error).message}`);
    }

    this.db.sql.prepare('DELETE FROM session_index WHERE session_id = ?').run(sessionId);
    this.db.sql.prepare('DELETE FROM source_files WHERE session_id = ?').run(sessionId);
    this.db.sql.prepare('DELETE FROM ai_cache WHERE session_id = ?').run(sessionId);
    this.db.sql.prepare('DELETE FROM launches WHERE session_id = ?').run(sessionId);
    this.log('info', 'trash', `已将会话 ${sessionId} 移入回收站`);
  }

  async list(triggerPurge = true): Promise<TrashItem[]> {
    if (triggerPurge) await this.purgeExpired();
    const rows = this.db.sql.prepare('SELECT * FROM trash ORDER BY deleted_at DESC').all() as unknown as TrashRow[];
    return rows.map((row) => {
      let items: StoredItem[] = [];
      try {
        items = JSON.parse(row.items_json) as StoredItem[];
      } catch {
        items = [];
      }
      return {
        id: row.id,
        sessionId: row.session_id,
        title: row.title,
        projectDir: row.project_dir,
        deletedAt: row.deleted_at,
        expiresAt: row.expires_at,
        itemCount: items.length,
        sizeBytes: row.size_bytes,
      };
    });
  }

  async restore(id: string) {
    return this.scanner.withLock(async () => {
      const row = this.db.sql.prepare('SELECT * FROM trash WHERE id = ?').get(id) as unknown as TrashRow | undefined;
      if (!row) throw new AppError('回收站条目不存在。', 404);
      let items: StoredItem[];
      try {
        items = JSON.parse(row.items_json) as StoredItem[];
      } catch {
        throw new AppError('回收站条目已损坏，无法恢复。');
      }
      for (const entry of items) {
        if (await exists(entry.dest) === false) throw new AppError('回收站中的文件不完整，无法恢复。');
        if (await exists(entry.src)) throw new AppError(`原位置已有同名文件，无法恢复：${entry.src}`);
      }
      const moved: StoredItem[] = [];
      try {
        for (const entry of items) {
          await movePath(entry.dest, entry.src);
          moved.push(entry);
        }
      } catch (err) {
        for (const entry of moved.reverse()) await movePath(entry.src, entry.dest).catch(() => {});
        throw new AppError(`恢复失败：${(err as Error).message}`);
      }
      this.db.sql.prepare('DELETE FROM trash WHERE id = ?').run(id);
      await fs.rm(row.trash_dir, { recursive: true, force: true }).catch(() => {});
      this.log('info', 'trash', `已从回收站恢复会话 ${row.session_id}`);
    });
  }

  async purge(id: string) {
    return this.scanner.withLock(async () => this.purgeUnlocked(id));
  }

  private async purgeUnlocked(id: string) {
    const row = this.db.sql.prepare('SELECT * FROM trash WHERE id = ?').get(id) as unknown as TrashRow | undefined;
    if (!row) return;
    await fs.rm(row.trash_dir, { recursive: true, force: true });
    this.db.sql.prepare('DELETE FROM trash WHERE id = ?').run(id);
    const stillActive = this.db.sql.prepare('SELECT 1 AS x FROM session_index WHERE session_id = ?').get(row.session_id);
    if (!stillActive) {
      this.db.sql.prepare('DELETE FROM user_data WHERE session_id = ?').run(row.session_id);
      this.db.sql.prepare('DELETE FROM ai_cache WHERE session_id = ?').run(row.session_id);
    }
    this.log('info', 'trash', `已永久删除会话 ${row.session_id}`);
  }

  async purgeExpired() {
    const expired = this.db.sql.prepare('SELECT id FROM trash WHERE expires_at < ?').all(Date.now()) as unknown as { id: string }[];
    if (expired.length === 0) return;
    await this.scanner.withLock(async () => {
      for (const row of expired) await this.purgeUnlocked(row.id);
    });
  }
}
