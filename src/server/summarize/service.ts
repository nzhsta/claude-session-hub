import type { Outcome } from '../../shared/types.js';
import type { Db } from '../db.js';
import { AppError } from '../errors.js';
import type { SessionReadModel } from '../sessions/store.js';
import { buildSummaryMaterial } from '../sessions/transcript.js';
import { AiError, ClaudeCli } from './claude-cli.js';

export type AiAction = 'title' | 'summary';

export interface GenerateOptions {
  /** Replace manual title/summary content after a successful generation. */
  overwriteManual?: boolean;
  /** Generate and cache AI results even when manual fields exist, but never clear them (bulk refresh). */
  keepManual?: boolean;
}

export class SummaryService {
  private inFlight = new Map<string, Promise<unknown>>();

  constructor(
    private db: Db,
    private read: SessionReadModel,
    private getCommand: () => string | null,
    private log: (level: 'info' | 'warn' | 'error', category: string, message: string) => void,
    private getPrimaryPath: (sessionId: string) => string | null,
  ) {}

  async generate(sessionId: string, action: AiAction, options: boolean | GenerateOptions = {}) {
    const opts: GenerateOptions = typeof options === 'boolean' ? { overwriteManual: options } : options;
    const overwriteManual = opts.overwriteManual === true;
    const keepManual = opts.keepManual === true;
    if (this.inFlight.has(sessionId)) throw new AppError('这个会话正在生成中，请稍候。', 409);
    const work = this.doGenerate(sessionId, action, overwriteManual, keepManual);
    this.inFlight.set(sessionId, work);
    try {
      return await work;
    } finally {
      this.inFlight.delete(sessionId);
    }
  }

  private async doGenerate(sessionId: string, action: AiAction, overwriteManual: boolean, keepManual: boolean) {
    const row = this.read.getIndexRow(sessionId);
    if (!row) throw new AppError('会话不存在或已被移除。', 404);
    const user = this.read.getUser(sessionId);
    if (action === 'title' && user?.title_is_manual && !overwriteManual && !keepManual) {
      throw new AppError('当前标题是手动设置的。确认覆盖后才会重新生成。', 409);
    }
    if (
      action === 'summary' &&
      ((user?.title_is_manual && user.title) || (user?.summary_is_manual && user.summary)) &&
      !overwriteManual &&
      !keepManual
    ) {
      throw new AppError('当前标题或摘要是手动设置的。确认覆盖后才会重新生成。', 409);
    }
    const file = this.getPrimaryPath(sessionId);
    if (!file) throw new AppError('找不到这个会话的 transcript 文件，无法生成。', 404);
    const material = await buildSummaryMaterial(file, action === 'title' ? 14000 : 24000);
    if (!material.trim()) {
      throw new AppError(row.message_count === 0 ? '这是空会话，没有可供总结的对话内容。' : '没有找到可用于总结的对话正文。', 422);
    }
    const cli = new ClaudeCli(this.getCommand());
    try {
      if (action === 'title') {
        const result = await cli.generateTitle(material);
        this.saveTitle(sessionId, result.title, row.revision);
        if (overwriteManual && user?.title_is_manual) this.clearManualTitle(sessionId);
        this.log('info', 'summary', `已生成会话 ${sessionId} 的标题`);
      } else {
        const result = await cli.generateSummary(material);
        this.saveSummary(sessionId, result, row.revision);
        if (overwriteManual) this.clearManualFields(sessionId, 'both');
        this.log('info', 'summary', `已生成会话 ${sessionId} 的摘要`);
      }
    } catch (err) {
      const message = err instanceof AiError ? err.message : `生成失败：${(err as Error).message}`;
      this.saveError(sessionId, message);
      this.log('warn', 'summary', `会话 ${sessionId} 生成失败：${message}`);
      throw new AppError(message, 502);
    }
    return this.read.getItem(sessionId);
  }

  private saveTitle(sessionId: string, title: string, revision: string) {
    const now = Date.now();
    this.db.sql
      .prepare(
        `INSERT INTO ai_cache(session_id, title, title_revision, title_generated_at, error)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(session_id) DO UPDATE SET
           title = excluded.title, title_revision = excluded.title_revision,
           title_generated_at = excluded.title_generated_at, error = NULL`,
      )
      .run(sessionId, title, revision, now);
  }

  private saveSummary(sessionId: string, result: { title: string; summary: string; tags: string[]; outcome: Outcome }, revision: string) {
    const now = Date.now();
    this.db.sql
      .prepare(
        `INSERT INTO ai_cache(session_id, title, title_revision, title_generated_at, summary, summary_revision,
            tags, outcome, summary_generated_at, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(session_id) DO UPDATE SET
           title = excluded.title, title_revision = excluded.title_revision,
           title_generated_at = excluded.title_generated_at, summary = excluded.summary,
           summary_revision = excluded.summary_revision, tags = excluded.tags,
           outcome = excluded.outcome, summary_generated_at = excluded.summary_generated_at, error = NULL`,
      )
      .run(sessionId, result.title, revision, now, result.summary, revision, JSON.stringify(result.tags), result.outcome, now);
  }

  private saveError(sessionId: string, message: string) {
    this.db.sql
      .prepare(
        `INSERT INTO ai_cache(session_id, error) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET error = excluded.error`,
      )
      .run(sessionId, message.slice(0, 500));
  }

  private clearManualTitle(sessionId: string) {
    this.db.sql.prepare('UPDATE user_data SET title = NULL, title_is_manual = 0, updated_at = ? WHERE session_id = ?').run(Date.now(), sessionId);
  }

  private clearManualFields(sessionId: string, which: 'both') {
    void which;
    this.db.sql
      .prepare(
        'UPDATE user_data SET title = NULL, title_is_manual = 0, summary = NULL, summary_is_manual = 0, updated_at = ? WHERE session_id = ?',
      )
      .run(Date.now(), sessionId);
  }
}
