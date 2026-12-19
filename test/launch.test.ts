import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LaunchService } from '../src/server/launch/service.js';
import { saveConfig } from '../src/server/settings.js';
import { assistantRecord, createFakeClaude, createWorkspace, userRecord, writeFixture } from './helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setup() {
  const w = await createWorkspace('launch');
  cleanups.push(w.cleanup);
  const fake = await createFakeClaude(w.base);
  saveConfig(w.db, { claudePath: fake, exportDir: path.join(w.base, 'exports') });
  const logs: string[] = [];
  const launch = new LaunchService(w.db, w.dataDir, w.read, (_l, _c, m) => logs.push(m));
  return { w, fake, launch, logs };
}

describe('folder validation and new sessions', () => {
  it('checks availability, writability and git context without leaving probe files', async () => {
    const { w, launch } = await setup();
    const missing = await launch.validateDir(path.join(w.base, 'does-not-exist'));
    expect(missing.exists).toBe(false);
    expect(missing.problem).toContain('不存在');

    const file = path.join(w.base, 'plain.txt');
    await fs.writeFile(file, 'x');
    const notDir = await launch.validateDir(file);
    expect(notDir.isDirectory).toBe(false);

    const repo = path.join(w.base, 'repo');
    const sub = path.join(repo, 'packages', 'app');
    await fs.mkdir(sub, { recursive: true });
    await fs.mkdir(path.join(repo, '.git'));
    const inside = await launch.validateDir(sub);
    expect(inside.exists && inside.isDirectory && inside.writable).toBe(true);
    expect(inside.isGit).toBe(true);
    expect(inside.gitRoot).toBe(repo);
    expect((await fs.readdir(sub)).filter((n) => n.startsWith('.claude-hub-write-test'))).toEqual([]);

    const t = 1_760_000_000_000;
    await writeFixture(w.scanRoot, sub, '11111111-2222-4333-8444-555555555555', [userRecord('已有会话', 'u1', t)]);
    await w.scanner.run();
    const known = await launch.validateDir(sub);
    expect(known.knownSessions).toBe(1);
  });

  it('builds a new-session command but records no fake session until its transcript exists', async () => {
    const { w, fake, launch } = await setup();
    const project = path.join(w.base, "new project's dir");
    await fs.mkdir(project);
    const result = await launch.startNew({
      dir: project,
      prompt: "Fix the payer's callback; don't drop retries",
      tags: ['支付', '新任务'],
      mode: 'copy',
    });
    expect(result.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.commands.powershell).toContain(`& '${fake}'`);
    expect(result.commands.powershell).toContain(`'--session-id' '${result.sessionId}'`);
    expect(result.commands.powershell).toContain("don''t drop retries");
    expect(result.commands.powershell).toContain(`Set-Location -LiteralPath '${project.replace(/'/g, "''")}'`);
    expect(w.read.list({}).total).toBe(0);
    expect((w.db.sql.prepare('SELECT COUNT(*) AS n FROM launches').get() as { n: number }).n).toBe(1);

    // Until Claude actually writes a transcript, the pending launch is invisible.
    await w.scanner.run();
    expect(w.read.list({}).total).toBe(0);

    const t = 1_760_000_000_000;
    await writeFixture(w.scanRoot, project, result.sessionId, [
      userRecord('Fix the callback', 'u1', t),
      assistantRecord('m1', [{ type: 'text', text: 'Working on it' }], t + 1, 'a1'),
    ]);
    await w.scanner.run();
    const item = w.read.getItem(result.sessionId)!;
    expect(item.manualTags).toEqual(['支付', '新任务']);
    expect(item.status).toBe('recoverable');
    expect((w.db.sql.prepare('SELECT COUNT(*) AS n FROM launches').get() as { n: number }).n).toBe(0);
    const recent = JSON.parse(w.db.sql.prepare("SELECT value FROM settings WHERE key = 'config'").get()!.value as string);
    expect(recent.recentDirs).toContain(path.resolve(project));
  });

  it('leaves no pending launch when validation or executable lookup fails, and drops stale launches', async () => {
    const { w, launch } = await setup();
    await expect(launch.startNew({ dir: path.join(w.base, 'nope'), mode: 'copy' })).rejects.toMatchObject({ status: 422 });
    saveConfig(w.db, { claudePath: path.join(w.base, 'no-claude.exe') });
    await expect(launch.startNew({ dir: w.projectDir, mode: 'copy' })).rejects.toMatchObject({ status: 409 });
    expect((w.db.sql.prepare('SELECT COUNT(*) AS n FROM launches').get() as { n: number }).n).toBe(0);

    saveConfig(w.db, { claudePath: await createFakeClaude(w.base) });
    const result = await launch.startNew({ dir: w.projectDir, mode: 'copy' });
    w.db.sql.prepare('UPDATE launches SET expires_at = ? WHERE session_id = ?').run(Date.now() - 10, result.sessionId);
    await w.scanner.run();
    expect((w.db.sql.prepare('SELECT COUNT(*) AS n FROM launches').get() as { n: number }).n).toBe(0);
  });
});

describe('resume commands and runtime state', () => {
  it('does not generate a resume command for an orphan and exports snippets for healthy sessions only', async () => {
    const { w, fake, launch } = await setup();
    const t = 1_760_000_000_000;
    const goodId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const orphanId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
    await writeFixture(w.scanRoot, w.projectDir, goodId, [userRecord('正常会话', 'u1', t)]);
    const lostDir = path.join(w.base, 'will disappear');
    await fs.mkdir(lostDir);
    await writeFixture(w.scanRoot, lostDir, orphanId, [userRecord('孤立会话', 'u2', t)]);
    await fs.rm(lostDir, { recursive: true, force: true });
    await w.scanner.run();

    const good = await launch.resumeInfo(goodId);
    expect(good.canResume).toBe(true);
    expect(good.commands?.powershell).toContain(`& '${fake}' '--resume' '${goodId}'`);
    const orphan = await launch.resumeInfo(orphanId);
    expect(orphan.canResume).toBe(false);
    expect(orphan.commands).toBeNull();
    expect(orphan.problem).toContain('不存在');
    await expect(launch.resume(orphanId, 'copy')).rejects.toMatchObject({ status: 409 });

    const exported = await launch.exportSnippets();
    expect(exported.count).toBe(1);
    const json = JSON.parse(await fs.readFile(exported.jsonPath, 'utf8')) as { entries: { sessionId: string }[] };
    expect(json.entries.map((e) => e.sessionId)).toEqual([goodId]);
    expect(await fs.readFile(exported.mdPath, 'utf8')).toContain('--resume');
  });

  it('reads live Claude runtime registries and turns a session from running back to recoverable', async () => {
    const { w } = await setup();
    const t = 1_760_000_000_000;
    const id = 'cccccccc-3333-4333-8333-cccccccccccc';
    await writeFixture(w.scanRoot, w.projectDir, id, [userRecord('运行中的任务', 'u1', t)]);
    await w.scanner.run();
    await fs.mkdir(w.sessionsDir, { recursive: true });
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      await fs.writeFile(
        path.join(w.sessionsDir, `${child.pid}.json`),
        JSON.stringify({ pid: child.pid, sessionId: id, cwd: w.projectDir, status: 'busy', updatedAt: t }),
      );
      await w.runtime.refresh();
      expect(w.read.getItem(id)!.status).toBe('running');
      // A stale registry file whose process is gone must not count as running.
      await fs.writeFile(
        path.join(w.sessionsDir, '999999.json'),
        JSON.stringify({ pid: 999999, sessionId: 'dead-session', cwd: w.projectDir, status: 'busy' }),
      );
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve).once('error', resolve));
      await new Promise((r) => setTimeout(r, 100));
      await w.runtime.refresh();
      expect(w.read.getItem(id)!.status).toBe('recoverable');
    } finally {
      child.kill();
      await fs.rm(w.sessionsDir, { recursive: true, force: true });
    }
  });
});
