import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppConfig } from '../../shared/types.js';
import type { Db } from '../db.js';
import { loadConfig, saveConfig } from '../settings.js';
import { CURRENT_PARSER_VERSION, parseFile, toParsedSource, type ParsedSourceFile } from './transcript.js';

interface DiscoveredFile {
  path: string;
  source: string;
  size: number;
  mtimeMs: number;
}

interface AggregateRow {
  session_id: string;
  source: string;
  project_dir: string;
  created_at: number;
  updated_at: number;
  message_count: number;
  user_message_count: number;
  tool_call_count: number;
  size_bytes: number;
  native_title: string | null;
  first_prompt: string | null;
  revision: string;
  parse_status: string;
  parse_error: string | null;
}

export interface ScannerLog {
  (level: 'info' | 'warn' | 'error', category: string, message: string): void;
}

export class Scanner {
  scanning = false;
  lastScannedAt: number | null = null;
  lastScanError: string | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private db: Db,
    private getConfig: () => AppConfig,
    private log: ScannerLog,
  ) {
    const stored = db.getSetting<number | null>('lastScannedAt', null);
    this.lastScannedAt = typeof stored === 'number' ? stored : null;
  }

  start(intervalMs = 5000) {
    if (this.timer) return;
    void this.run().catch((err) => this.log('error', 'scan', (err as Error).message));
    this.timer = setInterval(() => {
      void this.run().catch((err) => this.log('error', 'scan', (err as Error).message));
    }, intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Scan and wait for the current pass to finish; calls made during a scan share one queued follow-up. */
  run(): Promise<void> {
    const job = this.chain.then(async () => {
      this.scanning = true;
      try {
        await this.scanOnce();
      } catch (err) {
        this.lastScanError = (err as Error).message;
        this.log('error', 'scan', `扫描失败：${this.lastScanError}`);
      } finally {
        this.scanning = false;
      }
    });
    this.chain = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }

  /** Serialize destructive session operations with scans. */
  withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const job = this.chain.then(fn);
    this.chain = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }

  private async discover(): Promise<{ files: DiscoveredFile[]; problems: string[] }> {
    const files: DiscoveredFile[] = [];
    const seen = new Set<string>();
    const problems: string[] = [];
    for (const root of this.getConfig().scanRoots) {
      let projects: import('node:fs').Dirent[];
      try {
        projects = await fs.readdir(root, { withFileTypes: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') problems.push(`${root}：${(err as Error).message}`);
        continue;
      }
      for (const project of projects) {
        if (!project.isDirectory()) continue;
        const dir = path.join(root, project.name);
        let entries: import('node:fs').Dirent[];
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
          const filePath = path.resolve(dir, entry.name);
          if (seen.has(filePath)) continue;
          seen.add(filePath);
          try {
            const stat = await fs.stat(filePath);
            files.push({ path: filePath, source: 'claude', size: stat.size, mtimeMs: stat.mtimeMs });
          } catch {
            // Vanished during discovery.
          }
        }
      }
    }
    return { files, problems };
  }

  private async scanOnce() {
    this.scanning = true;
    const { files, problems } = await this.discover();
    const discovered = new Set(files.map((f) => f.path));
    const existingRows = this.db.sql.prepare('SELECT * FROM source_files').all() as unknown as ParsedSourceFile[];
    const existing = new Map(existingRows.map((r) => [r.path, r]));
    const touched = new Set<string>();
    let errorCount = 0;

    const work = async (file: DiscoveredFile) => {
      const prev = existing.get(file.path);
      if (
        prev &&
        !prev.missing &&
        prev.parser_version === CURRENT_PARSER_VERSION &&
        prev.size_bytes === file.size &&
        prev.mtime_ms === file.mtimeMs
      ) {
        return;
      }
      try {
        const parsed = await parseFile(file.path, file.source, prev, { size: file.size, mtimeMs: file.mtimeMs });
        this.upsertSource(toParsedSource(file.path, parsed));
        touched.add(parsed.sessionId);
        if (parsed.parseStatus !== 'ok') {
          errorCount++;
          this.log('warn', 'scan', `会话 ${parsed.sessionId} 解析异常：${parsed.parseError || '未知原因'}`);
        }
      } catch (err) {
        errorCount++;
        this.log('error', 'scan', `无法索引 ${path.basename(file.path)}：${(err as Error).message}`);
      }
    };

    let cursor = 0;
    const workers = Array.from({ length: Math.min(4, files.length) }, async () => {
      while (cursor < files.length) {
        const file = files[cursor++];
        await work(file);
      }
    });
    await Promise.all(workers);

    const markMissing = this.db.sql.prepare('UPDATE source_files SET missing = 1 WHERE path = ? AND missing = 0');
    for (const row of existingRows) {
      if (!discovered.has(row.path) && !row.missing) {
        markMissing.run(row.path);
        touched.add(row.session_id);
      }
    }

    for (const sessionId of touched) await this.rebuildSession(sessionId);

    // Re-check directories even for untouched sessions: a folder can disappear without transcript changes.
    const allSessions = this.db.sql.prepare('SELECT session_id, project_dir, parse_status FROM session_index').all() as unknown as {
      session_id: string;
      project_dir: string;
      parse_status: string;
    }[];
    const updateHealth = this.db.sql.prepare('UPDATE session_index SET health = ?, health_checked_at = ? WHERE session_id = ?');
    const now = Date.now();
    await mapLimit(allSessions, 16, async (row) => {
      const health = await this.checkHealth(row.project_dir, row.parse_status);
      updateHealth.run(health, now, row.session_id);
    });

    await this.applyLaunches();

    this.lastScannedAt = Date.now();
    this.db.setSetting('lastScannedAt', this.lastScannedAt);
    this.lastScanError = problems.length ? problems.join('；') : null;
    if (problems.length) this.log('warn', 'scan', `部分扫描目录不可用：${this.lastScanError}`);
    if (errorCount && files.length) {
      this.log('info', 'scan', `扫描完成：${files.length} 个文件，${touched.size} 个会话有变化，${errorCount} 个文件异常`);
    } else {
      this.log('info', 'scan', `扫描完成：${files.length} 个文件，${touched.size} 个会话有变化`);
    }
    void crypto;
  }

  private upsertSource(row: ParsedSourceFile) {
    this.db.sql
      .prepare(
        `INSERT INTO source_files(
          path, session_id, source, project_dir, size_bytes, mtime_ms, offset, head_hash, state_json,
          created_at, updated_at, message_count, user_message_count, tool_call_count, native_title,
          first_prompt, revision, parse_status, parse_error, missing, parser_version
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)
        ON CONFLICT(path) DO UPDATE SET
          session_id=excluded.session_id, source=excluded.source, project_dir=excluded.project_dir,
          size_bytes=excluded.size_bytes, mtime_ms=excluded.mtime_ms, offset=excluded.offset,
          head_hash=excluded.head_hash, state_json=excluded.state_json, created_at=excluded.created_at,
          updated_at=excluded.updated_at, message_count=excluded.message_count,
          user_message_count=excluded.user_message_count, tool_call_count=excluded.tool_call_count,
          native_title=excluded.native_title, first_prompt=excluded.first_prompt,
          revision=excluded.revision, parse_status=excluded.parse_status,
          parse_error=excluded.parse_error, missing=0, parser_version=excluded.parser_version`,
      )
      .run(
        row.path,
        row.session_id,
        row.source,
        row.project_dir,
        row.size_bytes,
        row.mtime_ms,
        row.offset,
        row.head_hash,
        row.state_json,
        row.created_at,
        row.updated_at,
        row.message_count,
        row.user_message_count,
        row.tool_call_count,
        row.native_title,
        row.first_prompt,
        row.revision,
        row.parse_status,
        row.parse_error,
        row.parser_version || CURRENT_PARSER_VERSION,
      );
  }

  private async rebuildSession(sessionId: string) {
    const rows = this.db.sql
      .prepare('SELECT * FROM source_files WHERE session_id = ? AND missing = 0 ORDER BY updated_at DESC, size_bytes DESC')
      .all(sessionId) as unknown as ParsedSourceFile[];
    if (rows.length === 0) {
      this.db.sql.prepare('DELETE FROM session_index WHERE session_id = ?').run(sessionId);
      this.db.sql.prepare('DELETE FROM ai_cache WHERE session_id = ?').run(sessionId);
      return;
    }
    const primary = rows[0];
    const earliest = [...rows].sort((a, b) => a.created_at - b.created_at);
    const firstWithPrompt = earliest.find((r) => r.first_prompt);
    const titleRow = rows.find((r) => r.native_title);
    const revision = crypto
      .createHash('sha256')
      .update(rows.map((r) => `${r.path}:${r.revision}`).sort().join('|'))
      .digest('hex')
      .slice(0, 16);
    const bad = rows.find((r) => r.parse_status !== 'ok');
    const parseStatus = bad ? (bad.parse_status === 'error' ? 'error' : 'abnormal') : 'ok';
    const agg: AggregateRow = {
      session_id: sessionId,
      source: primary.source,
      project_dir: primary.project_dir || rows.find((r) => r.project_dir)?.project_dir || '',
      created_at: rows.reduce((min, r) => {
        const t = r.created_at || r.updated_at;
        return t && (!min || t < min) ? t : min;
      }, 0),
      updated_at: Math.max(...rows.map((r) => r.updated_at)),
      message_count: Math.max(...rows.map((r) => r.message_count)),
      user_message_count: Math.max(...rows.map((r) => r.user_message_count)),
      tool_call_count: Math.max(...rows.map((r) => r.tool_call_count)),
      size_bytes: rows.reduce((n, r) => n + r.size_bytes, 0),
      native_title: primary.native_title || titleRow?.native_title || null,
      first_prompt: primary.first_prompt || firstWithPrompt?.first_prompt || null,
      revision,
      parse_status: parseStatus,
      parse_error: bad?.parse_error || null,
    };
    const health = await this.checkHealth(agg.project_dir, agg.parse_status);
    this.db.sql
      .prepare(
        `INSERT INTO session_index(
          session_id, source, project_dir, created_at, updated_at, message_count, user_message_count,
          tool_call_count, size_bytes, native_title, first_prompt, revision, parse_status, parse_error,
          health, health_checked_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET
          source=excluded.source, project_dir=excluded.project_dir, created_at=excluded.created_at,
          updated_at=excluded.updated_at, message_count=excluded.message_count,
          user_message_count=excluded.user_message_count, tool_call_count=excluded.tool_call_count,
          size_bytes=excluded.size_bytes, native_title=excluded.native_title,
          first_prompt=excluded.first_prompt, revision=excluded.revision,
          parse_status=excluded.parse_status, parse_error=excluded.parse_error,
          health=excluded.health, health_checked_at=excluded.health_checked_at`,
      )
      .run(
        agg.session_id,
        agg.source,
        agg.project_dir,
        agg.created_at || 0,
        agg.updated_at,
        agg.message_count,
        agg.user_message_count,
        agg.tool_call_count,
        agg.size_bytes,
        agg.native_title,
        agg.first_prompt,
        agg.revision,
        agg.parse_status,
        agg.parse_error,
        health,
        Date.now(),
      );
  }

  private async checkHealth(projectDir: string, parseStatus: string): Promise<'ok' | 'orphan' | 'abnormal'> {
    if (!projectDir) return 'orphan';
    try {
      const stat = await fs.stat(projectDir);
      if (!stat.isDirectory()) return 'orphan';
      await fs.access(projectDir, fs.constants.R_OK);
    } catch {
      return 'orphan';
    }
    return parseStatus === 'ok' ? 'ok' : 'abnormal';
  }

  private async applyLaunches() {
    const launches = this.db.sql.prepare('SELECT * FROM launches').all() as unknown as {
      session_id: string;
      prompt: string | null;
      tags: string;
      project_dir: string;
      created_at: number;
      expires_at: number;
    }[];
    if (launches.length === 0) return;
    const exists = this.db.sql.prepare('SELECT 1 AS x FROM session_index WHERE session_id = ?');
    const del = this.db.sql.prepare('DELETE FROM launches WHERE session_id = ?');
    let configChanged = false;
    const config = loadConfig(this.db);
    for (const launch of launches) {
      if (!exists.get(launch.session_id)) {
        if (Date.now() > launch.expires_at) del.run(launch.session_id);
        continue;
      }
      let tags: string[] = [];
      try {
        tags = JSON.parse(launch.tags) as string[];
      } catch {
        tags = [];
      }
      if (tags.length) {
        this.db.sql.prepare('INSERT OR IGNORE INTO user_data(session_id) VALUES (?)').run(launch.session_id);
        const row = this.db.sql.prepare('SELECT manual_tags FROM user_data WHERE session_id = ?').get(launch.session_id) as {
          manual_tags: string;
        };
        let current: string[] = [];
        try {
          current = JSON.parse(row.manual_tags) as string[];
        } catch {
          current = [];
        }
        const merged = [...new Set([...current, ...tags])].slice(0, 20);
        this.db.sql.prepare('UPDATE user_data SET manual_tags = ?, updated_at = ? WHERE session_id = ?').run(JSON.stringify(merged), Date.now(), launch.session_id);
      }
      const dir = path.resolve(launch.project_dir);
      if (!config.recentDirs.includes(dir) && launch.project_dir) {
        config.recentDirs = [dir, ...config.recentDirs.filter((d) => path.resolve(d) !== dir)].slice(0, 8);
        configChanged = true;
      }
      del.run(launch.session_id);
    }
    if (configChanged) saveConfig(this.db, { recentDirs: config.recentDirs });
  }
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const item = items[i++];
        await fn(item);
      }
    }),
  );
}
