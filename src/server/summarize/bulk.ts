import crypto from 'node:crypto';
import type { BulkSummaryJob } from '../../shared/types.js';
import { AppError } from '../errors.js';
import type { RuntimeMonitor } from '../sessions/runtime.js';
import type { SessionReadModel } from '../sessions/store.js';
import type { SummaryService } from './service.js';

/**
 * One-click refresh over every indexed session. Only sessions whose visible
 * title or summary is missing or older than their conversation content are
 * processed. Manual text is preserved; running and empty sessions are skipped.
 */
export class BulkSummaryService {
  private job: BulkSummaryJob | null = null;

  constructor(
    private read: SessionReadModel,
    private runtime: RuntimeMonitor,
    private summary: SummaryService,
    private log: (level: 'info' | 'warn' | 'error', category: string, message: string) => void,
  ) {}

  getJob(): BulkSummaryJob | null {
    return this.job ? structuredClone(this.job) : null;
  }

  async start(): Promise<BulkSummaryJob> {
    if (this.job?.state === 'running') return structuredClone(this.job);
    await this.runtime.refresh();
    const all = this.read.rowsForAll();
    const targets = all.filter((item) => item.needsAiUpdate && !item.running && !item.empty);
    const waiting = all.filter((item) => item.needsAiUpdate && item.running && !item.empty).length;
    const job: BulkSummaryJob = {
      id: crypto.randomUUID(),
      state: targets.length === 0 ? 'done' : 'running',
      total: targets.length,
      processed: 0,
      updated: 0,
      failed: 0,
      skipped: 0,
      waiting,
      cancelRequested: false,
      current: null,
      startedAt: Date.now(),
      finishedAt: targets.length === 0 ? Date.now() : null,
      errors: [],
    };
    this.job = job;
    if (targets.length === 0) {
      this.log('info', 'summary', '批量更新跳过：没有需要更新标题或摘要的会话');
      return structuredClone(job);
    }
    this.log('info', 'summary', `开始批量更新 ${targets.length} 个会话的标题和摘要`);
    void this.run(targets.map((t) => t.id));
    return structuredClone(job);
  }

  cancel(): BulkSummaryJob | null {
    if (this.job?.state === 'running') this.job.cancelRequested = true;
    return this.getJob();
  }

  private async run(ids: string[]) {
    const job = this.job!;
    try {
      for (const sessionId of ids) {
        if (job.cancelRequested) break;
        await this.runtime.refresh();
        const item = this.read.getItem(sessionId);
        if (!item) {
          job.skipped++;
          job.processed++;
          continue;
        }
        // Something may have changed while the queue was running: a manual
        // edit, a single-session generation, or the session starting up.
        if (item.running || item.empty || !item.needsAiUpdate) {
          job.skipped++;
          job.processed++;
          continue;
        }
        job.current = { sessionId, title: item.title };
        try {
          await this.summary.generate(sessionId, 'summary', { keepManual: true });
          job.updated++;
        } catch (err) {
          if (err instanceof AppError && err.status === 404) {
            job.skipped++;
          } else {
            job.failed++;
            if (job.errors.length < 30) {
              job.errors.push({
                sessionId,
                title: item.title,
                message: (err as Error).message.slice(0, 300),
              });
            }
            this.log('warn', 'summary', `批量更新中会话 ${sessionId} 失败：${(err as Error).message.slice(0, 200)}`);
          }
        }
        job.processed++;
        job.current = null;
      }
    } catch (err) {
      this.log('error', 'summary', `批量更新意外中断：${(err as Error).message}`);
      job.errors.push({ sessionId: '', title: '', message: `任务意外中断：${(err as Error).message}` });
    } finally {
      job.current = null;
      job.state = job.cancelRequested ? 'cancelled' : 'done';
      job.finishedAt = Date.now();
      const verb = job.state === 'cancelled' ? '已停止' : '完成';
      this.log(
        job.failed > 0 ? 'warn' : 'info',
        'summary',
        `批量更新${verb}：更新 ${job.updated} 个，失败 ${job.failed} 个，跳过 ${job.skipped} 个`,
      );
    }
  }
}
