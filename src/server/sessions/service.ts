import type { SessionDetail } from '../../shared/types.js';
import type { Db } from '../db.js';
import { AppError } from '../errors.js';
import type { LaunchService } from '../launch/service.js';
import type { RuntimeMonitor } from './runtime.js';
import type { SessionReadModel } from './store.js';
import { readConversation } from './transcript.js';

export interface SessionPatch {
  title?: string | null;
  summary?: string | null;
  tags?: string[];
  archived?: boolean;
}

export class SessionService {
  constructor(
    private db: Db,
    private read: SessionReadModel,
    private runtime: RuntimeMonitor,
    private launch: LaunchService,
  ) {}

  async detail(sessionId: string): Promise<SessionDetail> {
    await this.runtime.refresh();
    const item = this.read.getItem(sessionId);
    const row = this.read.getIndexRow(sessionId);
    if (!item || !row) throw new AppError('会话不存在或已被移除。', 404);
    const primary = this.launch.getPrimaryPath(sessionId);
    const files = this.db.sql
      .prepare('SELECT path, size_bytes, updated_at FROM source_files WHERE session_id = ? AND missing = 0 ORDER BY updated_at DESC')
      .all(sessionId) as unknown as { path: string; size_bytes: number; updated_at: number }[];
    const ai = this.read.getAi(sessionId);
    const run = this.runtime.get(sessionId);
    const [conversation, resume] = await Promise.all([
      primary ? readConversation(primary, { maxTurns: 60, maxCharsPerTurn: 1600 }) : Promise.resolve({ turns: [], total: 0, truncated: false }),
      this.launch.resumeInfo(sessionId),
    ]);
    return {
      ...item,
      transcriptPath: primary || '',
      files: files.map((f) => ({ path: f.path, sizeBytes: f.size_bytes, updatedAt: f.updated_at })),
      runState: run ? { pid: run.pid, state: run.state } : null,
      titleNative: row.native_title,
      firstPrompt: row.first_prompt,
      aiError: ai?.error || null,
      turns: conversation.turns,
      turnsTruncated: conversation.truncated,
      contentRevision: row.revision,
      commands: resume.commands,
      commandProblem: resume.problem,
      canResume: resume.canResume,
      tags: [...new Set([...item.manualTags, ...item.aiTags])],
    };
  }

  update(sessionId: string, patch: SessionPatch) {
    if (!this.read.getIndexRow(sessionId)) throw new AppError('会话不存在或已被移除。', 404);
    const now = Date.now();
    this.db.sql.prepare('INSERT OR IGNORE INTO user_data(session_id) VALUES (?)').run(sessionId);
    if (patch.title !== undefined) {
      if (patch.title === null || patch.title.trim() === '') {
        this.db.sql.prepare('UPDATE user_data SET title = NULL, title_is_manual = 0, updated_at = ? WHERE session_id = ?').run(now, sessionId);
      } else {
        this.db.sql
          .prepare('UPDATE user_data SET title = ?, title_is_manual = 1, updated_at = ? WHERE session_id = ?')
          .run(patch.title.replace(/\s+/g, ' ').trim().slice(0, 200), now, sessionId);
      }
    }
    if (patch.summary !== undefined) {
      if (patch.summary === null || patch.summary.trim() === '') {
        this.db.sql.prepare('UPDATE user_data SET summary = NULL, summary_is_manual = 0, updated_at = ? WHERE session_id = ?').run(now, sessionId);
      } else {
        this.db.sql
          .prepare('UPDATE user_data SET summary = ?, summary_is_manual = 1, updated_at = ? WHERE session_id = ?')
          .run(patch.summary.replace(/\r\n/g, '\n').trim().slice(0, 8000), now, sessionId);
      }
    }
    if (patch.tags !== undefined) {
      const tags = [...new Set(patch.tags.map((t) => String(t).trim().replace(/^#/, '').slice(0, 30)).filter(Boolean))].slice(0, 20);
      this.db.sql.prepare('UPDATE user_data SET manual_tags = ?, updated_at = ? WHERE session_id = ?').run(JSON.stringify(tags), now, sessionId);
    }
    if (patch.archived !== undefined) {
      if (patch.archived && this.runtime.get(sessionId)) throw new AppError('会话正在运行，不能归档。', 409);
      this.db.sql.prepare('UPDATE user_data SET archived = ?, updated_at = ? WHERE session_id = ?').run(patch.archived ? 1 : 0, now, sessionId);
    }
    return this.read.getItem(sessionId);
  }

  batchArchive(ids: string[], archived: boolean) {
    const results: { id: string; ok: boolean; message?: string }[] = [];
    for (const id of [...new Set(ids)]) {
      try {
        this.update(id, { archived });
        results.push({ id, ok: true });
      } catch (err) {
        results.push({ id, ok: false, message: (err as Error).message });
      }
    }
    return results;
  }
}
