import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { afterEach, describe, expect, it } from 'vitest';
import { Db } from '../src/server/db.js';
import { TermiusService } from '../src/server/termius.js';
import { tempDir } from './helpers.js';

const cleanups: (() => Promise<void>)[] = [];
const saved = { root: process.env.HUB_TERMIUS_DIR, termius: process.env.TERMIUS_PATH };
afterEach(async () => {
  for (const [key, value] of [
    ['HUB_TERMIUS_DIR', saved.root],
    ['TERMIUS_PATH', saved.termius],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe.runIf(process.platform === 'win32')('Termius local terminal bridge', () => {
  it('compiles the bridge, queues a launch, and the bridge consumes it and runs the script', async () => {
    const base = await tempDir('termius');
    cleanups.push(() => fs.rm(base, { recursive: true, force: true }));
    const root = path.join(base, 'termius-data');
    process.env.HUB_TERMIUS_DIR = root;
    // Use a harmless executable as a stand-in for Termius so the test never opens the real app.
    process.env.TERMIUS_PATH = process.execPath;
    const db = new Db(path.join(base, 'data'));
    cleanups.push(async () => db.close());
    const logs: string[] = [];
    const service = new TermiusService(db, (_level, _cat, message) => logs.push(message));

    const info = await service.info();
    expect(info.installed).toBe(true);
    expect(info.bridgePath).toBeTruthy();
    await fs.access(info.bridgePath!);
    expect(info.configured).toBe(false);

    const marker = path.join(base, 'bridge-ran.txt');
    const command = `Set-Content -LiteralPath '${marker.replace(/'/g, "''")}' -Value 'bridge-ok'; exit`;
    await expect(service.open(command, '测试会话')).rejects.toMatchObject({ status: 409 });

    const marked = await service.markConfigured(true);
    expect(marked.configured).toBe(true);
    const result = await service.open(command, '测试会话');
    expect(result.message).toContain('Ctrl+L');

    const queue = path.join(root, 'queue.txt');
    const script = (await fs.readFile(queue, 'utf8')).trim();
    expect(path.dirname(script)).toBe(path.join(root, 'scripts'));
    const scriptText = await fs.readFile(script, 'utf8');
    expect(scriptText).toContain(marker);
    expect(scriptText).toContain('bridge-ok');

    // Simulate Termius opening its configured local terminal: the bridge claims the queue
    // and runs the script in PowerShell. The shell then stays open for the user (as it
    // should in Termius), so the test waits for the side effect and closes the whole tree.
    const child = spawn(info.bridgePath!, [], {
      env: { ...process.env, HUB_TERMIUS_DIR: root },
      stdio: 'ignore',
    });
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    try {
      const deadline = Date.now() + 8000;
      let ran = false;
      while (Date.now() < deadline) {
        try {
          if ((await fs.readFile(marker, 'utf8')).includes('bridge-ok')) {
            ran = true;
            break;
          }
        } catch {
          // Script has not run yet.
        }
        await new Promise((r) => setTimeout(r, 60));
      }
      expect(ran).toBe(true);
      await expect(fs.access(queue)).rejects.toThrow();
      expect(logs.some((m) => m.includes('Termius'))).toBe(true);
    } finally {
      await execa('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { reject: false, windowsHide: true });
      await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
    }
  }, 30_000);
});
