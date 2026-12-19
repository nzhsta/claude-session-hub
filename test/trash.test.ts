import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LaunchService } from '../src/server/launch/service.js';
import { SessionService } from '../src/server/sessions/service.js';
import { TrashService } from '../src/server/sessions/trash.js';
import { assistantRecord, createWorkspace, userRecord, writeFixture } from './helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setup() {
  const w = await createWorkspace('trash');
  cleanups.push(w.cleanup);
  const id = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const t = 1_760_000_000_000;
  const fixture = await writeFixture(w.scanRoot, w.projectDir, id, [
    userRecord('需要保留的任务描述', 'u1', t),
    assistantRecord('m1', [{ type: 'text', text: '完成' }], t + 1, 'a1'),
  ]);
  const companion = path.join(fixture.dir, id);
  await fs.mkdir(path.join(companion, 'subagents'), { recursive: true });
  await fs.writeFile(path.join(companion, 'subagents', 'agent.jsonl'), '{"type":"user"}\n');
  await w.scanner.run();
  let running = false;
  const logs: string[] = [];
  const launch = new LaunchService(w.db, w.dataDir, w.read, () => {});
  const sessions = new SessionService(w.db, w.read, w.runtime, launch);
  const trash = new TrashService(
    w.db,
    w.dataDir,
    w.scanner,
    w.read,
    () => running,
    () => 14,
    (level, _cat, message) => logs.push(`${level}:${message}`),
  );
  return {
    w,
    id,
    fixture,
    companion,
    sessions,
    trash,
    setRunning: (v: boolean) => (running = v),
  };
}

describe('trash and cleanup', () => {
  it('moves a session and its companion directory to trash, restores them, and purges cleanly', async () => {
    const { w, id, fixture, companion, sessions, trash, setRunning } = await setup();
    await sessions.update(id, { title: '手动标题', tags: ['重要'] });

    setRunning(true);
    const blocked = await trash.deleteSessions([id]);
    expect(blocked.failed[0].message).toContain('正在运行');
    setRunning(false);

    const result = await trash.deleteSessions([id]);
    expect(result.deleted).toEqual([id]);
    expect(w.read.getItem(id)).toBeNull();
    await expect(fs.access(fixture.filePath)).rejects.toThrow();
    await expect(fs.access(companion)).rejects.toThrow();
    let items = await trash.list();
    expect(items).toHaveLength(1);
    expect(items[0].sessionId).toBe(id);
    expect(items[0].itemCount).toBe(2);
    const trashDir = path.join(w.dataDir, 'trash');

    await trash.restore(items[0].id);
    expect((await fs.readFile(fixture.filePath, 'utf8')).length).toBeGreaterThan(50);
    expect(await fs.readFile(path.join(companion, 'subagents', 'agent.jsonl'), 'utf8')).toContain('user');
    expect(await trash.list()).toEqual([]);
    await w.scanner.run();
    let item = w.read.getItem(id)!;
    expect(item.title).toBe('手动标题');
    expect(item.status).toBe('recoverable');

    const second = await trash.deleteSessions([id]);
    expect(second.deleted).toEqual([id]);
    items = await trash.list();
    await trash.purge(items[0].id);
    await expect(fs.readdir(trashDir).then((d) => d.length)).resolves.toBe(0);
    const user = w.db.sql.prepare('SELECT * FROM user_data WHERE session_id = ?').get(id);
    expect(user).toBeUndefined();
  });

  it('refuses to restore over a file that reappeared at the original path', async () => {
    const { w, id, fixture, trash } = await setup();
    const result = await trash.deleteSessions([id]);
    expect(result.deleted).toEqual([id]);
    const items = await trash.list();
    await fs.mkdir(path.dirname(fixture.filePath), { recursive: true });
    await fs.writeFile(fixture.filePath, 'new file at old path');
    await expect(trash.restore(items[0].id)).rejects.toThrow(/原位置已有同名文件/);
    expect((await trash.list())).toHaveLength(1);
    expect(await fs.readFile(fixture.filePath, 'utf8')).toBe('new file at old path');

    await fs.rm(fixture.filePath);
    await trash.restore(items[0].id);
    expect(await fs.readFile(fixture.filePath, 'utf8')).toContain('需要保留的任务描述');
    void w;
  });

  it('reports per-session failures in a batch and purges expired entries', async () => {
    const { w, id, trash, setRunning } = await setup();
    setRunning(true);
    const blocked = await trash.deleteSessions([id, 'missing-id']);
    expect(blocked.deleted).toEqual([]);
    expect(blocked.failed).toHaveLength(2);
    setRunning(false);
    await trash.deleteSessions([id]);
    let items = await trash.list();
    expect(items).toHaveLength(1);
    w.db.sql.prepare('UPDATE trash SET expires_at = ?').run(Date.now() - 1000);
    items = await trash.list();
    expect(items).toEqual([]);
    expect(w.db.sql.prepare('SELECT COUNT(*) AS n FROM trash').get()).toEqual({ n: 0 });
  });
});
