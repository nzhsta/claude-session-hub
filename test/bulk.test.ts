import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LaunchService } from '../src/server/launch/service.js';
import { SessionService } from '../src/server/sessions/service.js';
import { saveConfig } from '../src/server/settings.js';
import { BulkSummaryService } from '../src/server/summarize/bulk.js';
import { SummaryService } from '../src/server/summarize/service.js';
import { assistantRecord, createFakeClaude, createWorkspace, userRecord, writeFixture } from './helpers.js';

const cleanups: (() => Promise<void>)[] = [];
const saved = { mode: process.env.FAKE_MODE, calls: process.env.FAKE_CALLS };
afterEach(async () => {
  for (const key of ['FAKE_MODE', 'FAKE_CALLS'] as const) {
    const prev = key === 'FAKE_MODE' ? saved.mode : saved.calls;
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const ID = {
  fresh: '10000000-0000-4000-8000-000000000001',
  changed: '10000000-0000-4000-8000-000000000002',
  never: '10000000-0000-4000-8000-000000000003',
  empty: '10000000-0000-4000-8000-000000000004',
  manual: '10000000-0000-4000-8000-000000000005',
};

async function waitForJob(bulk: BulkSummaryService, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    const job = bulk.getJob();
    if (job && job.state !== 'running') return job;
    if (Date.now() - started > timeoutMs) throw new Error('bulk job did not finish in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function callCount(file: string) {
  try {
    return (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

async function setup() {
  const w = await createWorkspace('bulk');
  cleanups.push(w.cleanup);
  const fake = await createFakeClaude(w.base);
  saveConfig(w.db, { claudePath: fake });
  const t = 1_760_000_000_000;
  const make = (id: string, prompt: string, at: number) =>
    writeFixture(w.scanRoot, w.projectDir, id, [
      userRecord(prompt, `u-${id}`, at),
      assistantRecord(`m-${id}`, [{ type: 'text', text: '处理中' }, { type: 'tool_use', id: `tool-${id}`, name: 'Bash' }], at + 1, `a-${id}`),
    ]);
  const files = {
    fresh: await make(ID.fresh, '已经总结过的会话', t),
    changed: await make(ID.changed, '后来又有新内容的会话', t),
    never: await make(ID.never, '从没总结过的会话', t),
    manual: await make(ID.manual, '标题和摘要都手写的会话', t),
    empty: await writeFixture(w.scanRoot, w.projectDir, ID.empty, [{ type: 'mode', mode: 'normal' }]),
  };
  await w.scanner.run();
  const logs: string[] = [];
  const log = (level: string, _cat: string, message: string) => logs.push(`${level}:${message}`);
  const launch = new LaunchService(w.db, w.dataDir, w.read, log);
  const sessions = new SessionService(w.db, w.read, w.runtime, launch);
  const summary = new SummaryService(w.db, w.read, () => fake, log, (id) => launch.getPrimaryPath(id));
  const bulk = new BulkSummaryService(w.read, w.runtime, summary, log);
  const calls = path.join(w.base, 'calls.log');
  return { w, fake, files, sessions, summary, bulk, calls, logs, t };
}

describe('bulk title and summary refresh', () => {
  it('updates only missing or outdated sessions, then becomes a no-op until content changes', async () => {
    const { w, files, sessions, summary, bulk, calls, t } = await setup();
    process.env.FAKE_MODE = 'summary';
    process.env.FAKE_CALLS = calls;

    // Two sessions already have current AI results, one has nothing, one is fully manual, one is empty.
    await summary.generate(ID.fresh, 'summary', false);
    await summary.generate(ID.changed, 'summary', false);
    await sessions.update(ID.manual, { title: '完全手动标题', summary: '完全手动摘要' });
    expect(await callCount(calls)).toBe(2);

    // Only the changed session gets new work.
    await fs.appendFile(
      files.changed.filePath,
      [userRecord('补充一个新要求', 'u-extra', t + 100), assistantRecord('m-extra', [{ type: 'text', text: '已补充' }], t + 101, 'a-extra')]
        .map((r) => JSON.stringify({ ...r, cwd: w.projectDir }))
        .join('\n') + '\n',
    );
    await w.scanner.run();
    let list = w.read.list({});
    expect(w.read.getItem(ID.fresh)!.needsAiUpdate).toBe(false);
    expect(w.read.getItem(ID.changed)!.needsAiUpdate).toBe(true);
    expect(w.read.getItem(ID.never)!.needsAiUpdate).toBe(true);
    expect(w.read.getItem(ID.manual)!.needsAiUpdate).toBe(false);
    expect(w.read.getItem(ID.empty)!.needsAiUpdate).toBe(true); // no text yet, but never sent to a model
    expect(list.aiRefresh).toEqual({ pending: 2, running: 0 });
    expect(list.items.filter((i) => i.needsAiUpdate).map((i) => i.id).sort()).toEqual([ID.changed, ID.empty, ID.never].sort());

    const started = await bulk.start();
    expect(started.total).toBe(2);
    const done = await waitForJob(bulk);
    expect(done).toMatchObject({ state: 'done', total: 2, processed: 2, updated: 2, failed: 0, skipped: 0 });
    // fresh and manual were never sent to the model; only changed + never were.
    expect(await callCount(calls)).toBe(4);
    const freshSummary = w.read.getItem(ID.fresh)!.summary;
    expect(freshSummary).toContain('定位并修复');
    expect(w.read.getItem(ID.manual)!.title).toBe('完全手动标题');
    expect(w.read.getItem(ID.manual)!.summary).toBe('完全手动摘要');
    expect(w.read.getItem(ID.manual)!.summarySource).toBe('manual');
    expect(w.read.getItem(ID.changed)!.summaryStale).toBe(false);
    expect(w.read.getItem(ID.never)!.title).toBe('修复支付回调超时');
    expect(w.read.getItem(ID.never)!.summaryStale).toBe(false);
    // Empty sessions are not sent either.
    expect(w.read.getItem(ID.empty)!.needsAiUpdate).toBe(true);
    expect(w.read.list({}).aiRefresh.pending).toBe(0);

    const again = await bulk.start();
    expect(again).toMatchObject({ state: 'done', total: 0, updated: 0 });
    expect(await callCount(calls)).toBe(4);

    // New content + a manual title: the summary still updates, the manual title stays.
    await fs.appendFile(
      files.never.filePath,
      [userRecord('还有一点没做完', 'u-more', t + 200), assistantRecord('m-more', [{ type: 'text', text: '继续' }], t + 201, 'a-more')]
        .map((r) => JSON.stringify({ ...r, cwd: w.projectDir }))
        .join('\n') + '\n',
    );
    await w.scanner.run();
    await sessions.update(ID.never, { title: '我保留的手动标题' });
    expect(w.read.list({}).aiRefresh.pending).toBe(1);
    await bulk.start();
    const third = await waitForJob(bulk);
    expect(third.updated).toBe(1);
    expect(await callCount(calls)).toBe(5);
    const kept = w.read.getItem(ID.never)!;
    expect(kept.title).toBe('我保留的手动标题');
    expect(kept.hasManualTitle).toBe(true);
    expect(kept.summarySource).toBe('ai');
    expect(kept.summaryStale).toBe(false);

    // Making the summary manual as well removes it from the queue even after content changes.
    await fs.appendFile(
      files.never.filePath,
      [userRecord('最后一问', 'u-last', t + 300), assistantRecord('m-last', [{ type: 'text', text: '收尾' }], t + 301, 'a-last')]
        .map((r) => JSON.stringify({ ...r, cwd: w.projectDir }))
        .join('\n') + '\n',
    );
    await w.scanner.run();
    await sessions.update(ID.never, { summary: '我自己的摘要' });
    expect(w.read.getItem(ID.never)!.needsAiUpdate).toBe(false);
    expect((await bulk.start()).total).toBe(0);
    void bulk;
  });

  it('skips running sessions and reports them as waiting', async () => {
    const { w, sessions, summary, bulk, calls } = await setup();
    process.env.FAKE_MODE = 'summary';
    process.env.FAKE_CALLS = calls;
    // Everything else already has current summaries, so only the running one remains.
    await summary.generate(ID.fresh, 'summary', false);
    await summary.generate(ID.changed, 'summary', false);
    await sessions.update(ID.manual, { title: '手动标题', summary: '手动摘要' });
    const target = ID.never;
    const callsBefore = await callCount(calls);
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      await fs.mkdir(w.sessionsDir, { recursive: true });
      await fs.writeFile(
        path.join(w.sessionsDir, `${child.pid}.json`),
        JSON.stringify({ pid: child.pid, sessionId: target, cwd: w.projectDir, status: 'busy', updatedAt: Date.now() }),
      );
      await w.runtime.refresh();
      const before = w.read.list({});
      expect(w.read.getItem(target)!.running).toBe(true);
      expect(before.aiRefresh).toEqual({ pending: 0, running: 1 });

      const job = await bulk.start();
      expect(job.waiting).toBe(1);
      expect(job).toMatchObject({ state: 'done', total: 0, updated: 0 });
      expect(await callCount(calls)).toBe(callsBefore);
      expect(w.read.getItem(target)!.summary).toBe('');
    } finally {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve).once('error', resolve));
    }
  });

  it('records failures without losing work, retries on the next click, and can be stopped', async () => {
    const { w, sessions, bulk, calls } = await setup();
    await sessions.update(ID.manual, { title: '手动标题', summary: '手动摘要' });
    process.env.FAKE_CALLS = calls;
    process.env.FAKE_MODE = 'exit';
    // Manual + empty are excluded, so the three regular fixtures are eligible.
    expect((await bulk.start()).total).toBe(3);
    const failed = await waitForJob(bulk);
    expect(failed).toMatchObject({ state: 'done', failed: 3, updated: 0 });
    expect(failed.errors).toHaveLength(3);
    expect(failed.errors[0].message).toContain('fake failure detail');
    expect(w.read.list({}).aiRefresh.pending).toBe(3);
    expect(w.read.getItem('10000000-0000-4000-8000-000000000003')!.summary).toBe('');

    // Slow responses let the second job be observed, coalesced and cancelled after the current item.
    process.env.FAKE_MODE = 'slow';
    const first = await bulk.start();
    expect(first.state).toBe('running');
    const second = await bulk.start();
    expect(second.id).toBe(first.id);
    // Stop only after the first model call is in flight; in-flight work finishes.
    const startedAt = Date.now();
    while (!bulk.getJob()?.current && Date.now() - startedAt < 2000) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(bulk.getJob()?.current?.sessionId).toBeTruthy();
    expect(bulk.cancel()?.cancelRequested).toBe(true);
    const stopped = await waitForJob(bulk);
    expect(stopped.state).toBe('cancelled');
    expect(stopped.updated).toBe(1);
    expect(stopped.processed).toBe(1);
    expect(stopped.total).toBe(3);
    expect(await callCount(calls)).toBe(4); // 3 failed + 1 completed before stop
    expect(w.read.list({}).aiRefresh.pending).toBe(2);
  });
});
