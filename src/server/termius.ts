import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import type { TermiusInfo } from '../shared/types.js';
import type { Db } from './db.js';
import { AppError } from './errors.js';
import { writeLaunchScript } from './platform.js';
import { resolveExecutable } from './settings.js';

const QUEUE_LIFETIME_MS = 5 * 60 * 1000;

function findToolSource(fileName: string): string | null {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'tools', 'termius-bridge', fileName);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function findTermiusExecutable(): string | null {
  const candidates = [
    process.env.TERMIUS_PATH,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Termius', 'Termius.exe') : null,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Termius', 'Termius.exe') : null,
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Termius', 'Termius.exe') : null,
  ].filter((p): p is string => !!p);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return resolveExecutable('Termius.exe');
}

/**
 * Termius has no public API for opening a local terminal with a command. This
 * integration installs a small launcher as Termius' Local Terminal Path: a
 * one-time setting. "Open in Termius" queues a script and brings Termius to the
 * front; the next local terminal created there (Ctrl+L) consumes the queue and
 * runs the command. Without a queued item the launcher is a normal PowerShell.
 */
export class TermiusService {
  constructor(
    private db: Db,
    private log: (level: 'info' | 'warn' | 'error', category: string, message: string) => void,
  ) {}

  private root() {
    if (process.env.HUB_TERMIUS_DIR) return path.resolve(process.env.HUB_TERMIUS_DIR);
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'ClaudeSessionHub', 'termius');
  }

  async ensureBridge(): Promise<string> {
    return this.ensureHelper('Program.cs', 'ClaudeHubTermiusBridge');
  }

  private async ensureFocusHelper(): Promise<string> {
    return this.ensureHelper('Focus.cs', 'ClaudeHubTermiusFocus');
  }

  private async ensureHelper(sourceName: string, exePrefix: string): Promise<string> {
    if (process.platform !== 'win32') throw new Error('Termius 本地终端桥接目前只支持 Windows。');
    const source = findToolSource(sourceName);
    if (!source) throw new Error(`找不到 Termius 辅助程序源文件（tools/termius-bridge/${sourceName}）。`);
    const code = await fs.readFile(source, 'utf8');
    const hash = crypto.createHash('sha256').update(code).digest('hex').slice(0, 10);
    const binDir = path.join(this.root(), 'bin');
    const exePath = path.join(binDir, `${exePrefix}-${hash}.exe`);
    if (existsSync(exePath)) return exePath;

    const windir = process.env.WINDIR || 'C:\\Windows';
    const csc = [
      path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
      path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
    ].find((p) => existsSync(p));
    if (!csc) throw new Error('这台电脑上没有可用的 .NET Framework 编译器（csc.exe），无法生成 Termius 辅助程序。');
    await fs.mkdir(binDir, { recursive: true });
    const tempExe = path.join(binDir, `build-${process.pid}-${hash}.exe`);
    const result = await execa(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${tempExe}`, source], {
      reject: false,
      windowsHide: true,
      timeout: 60_000,
    });
    if (result.exitCode !== 0 || !existsSync(tempExe)) {
      await fs.rm(tempExe, { force: true }).catch(() => {});
      throw new Error(`生成 Termius 辅助程序失败：${(result.stderr || result.stdout || '未知错误').slice(0, 300)}`);
    }
    try {
      await fs.rename(tempExe, exePath);
    } catch (err) {
      // A concurrent request may have produced the same content-addressed exe.
      await fs.rm(tempExe, { force: true }).catch(() => {});
      if (!existsSync(exePath)) throw err;
    }
    this.log('info', 'termius', `已生成 Termius 辅助程序 ${exePrefix}`);
    return exePath;
  }

  /** Bring Termius forward, optionally sending Ctrl+L after confirming Termius owns the foreground. */
  private async focusTermius(sendShortcut: boolean): Promise<boolean> {
    try {
      const helper = await this.ensureFocusHelper();
      const result = await execa(helper, sendShortcut ? ['--open-local'] : [], {
        reject: false,
        windowsHide: true,
        timeout: 15_000,
      });
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  private async waitForQueueConsumed(queuePath: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await fs.access(queuePath);
      } catch {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    return false;
  }

  async info(): Promise<TermiusInfo> {
    const termiusPath = findTermiusExecutable();
    const configured = this.db.getSetting<boolean>('termiusBridgeConfigured', false) === true;
    let bridgePath: string | null = null;
    let problem: string | null = null;
    if (process.platform !== 'win32') {
      problem = 'Termius 桥接目前只支持 Windows。';
    } else {
      try {
        bridgePath = await this.ensureBridge();
      } catch (err) {
        problem = (err as Error).message;
      }
    }
    if (!termiusPath) problem = problem || '没有找到 Termius 安装位置（Termius.exe）。';
    return { installed: !!termiusPath, termiusPath, bridgePath, configured, problem };
  }

  markConfigured(configured: boolean) {
    this.db.setSetting('termiusBridgeConfigured', configured);
    this.log('info', 'termius', configured ? '已标记 Termius 本地终端桥接为已设置' : '已重置 Termius 本地终端桥接设置');
    return this.info();
  }

  async open(commandPs: string, title: string): Promise<{ message: string }> {
    if (process.platform !== 'win32') throw new AppError('Termius 本地终端桥接目前只支持 Windows。', 409);
    if (this.db.getSetting<boolean>('termiusBridgeConfigured', false) !== true) {
      throw new AppError(
        'Termius 还没有设置本地终端桥接。请先到“设置 → Termius 本地终端”完成一次性设置，再点击这里。',
        409,
      );
    }
    const info = await this.info();
    if (!info.installed || !info.termiusPath) throw new AppError(info.problem || '没有找到 Termius。', 409);
    if (!info.bridgePath) throw new AppError(info.problem || 'Termius 桥接程序不可用。', 409);

    const root = this.root();
    const scriptsDir = path.join(root, 'scripts');
    const queuePath = path.join(root, 'queue.txt');
    const script = await writeLaunchScript(commandPs, title, scriptsDir);
    const tempQueue = path.join(root, `queue-${process.pid}-${Date.now()}.tmp`);
    await fs.writeFile(tempQueue, script, 'utf8');
    try {
      await fs.rename(tempQueue, queuePath);
    } catch (err) {
      // Windows may refuse to replace an existing queue file; retry after removing it.
      await fs.rm(queuePath, { force: true }).catch(() => {});
      try {
        await fs.rename(tempQueue, queuePath);
      } catch {
        await fs.rm(tempQueue, { force: true }).catch(() => {});
        throw err;
      }
    }
    await this.cleanupOldScripts(scriptsDir, script);

    try {
      await this.launchTermius(info.termiusPath);
    } catch (err) {
      await fs.rm(queuePath, { force: true }).catch(() => {});
      throw new AppError(`没能启动 Termius：${(err as Error).message}`, 500);
    }

    // Bring Termius forward and press its "New Local Terminal" shortcut only
    // after verifying Termius is the foreground window. The queued script is
    // run by the bridge, not typed into whatever window happens to be active.
    const shortcutSent = await this.focusTermius(true);
    const consumed = shortcutSent && (await this.waitForQueueConsumed(queuePath, 6000));
    if (consumed) {
      this.log('info', 'termius', '已在 Termius 中自动打开本地终端并开始会话');
      return { message: '已在 Termius 的新标签中打开这个会话。' };
    }
    this.log('warn', 'termius', '已唤起 Termius，但未能确认自动新建本地终端');
    return {
      message: '已唤起 Termius。如果没有自动出现新终端标签，请在 Termius 中按 Ctrl+L；命令仍然在等待（5 分钟内有效）。',
    };
  }

  /** Bring the Termius window up without queueing a command (used by the setup guide). */
  async openApp(): Promise<TermiusInfo> {
    const info = await this.info();
    if (!info.installed || !info.termiusPath) throw new AppError(info.problem || '没有找到 Termius。', 409);
    try {
      await this.launchTermius(info.termiusPath);
    } catch (err) {
      throw new AppError(`没能启动 Termius：${(err as Error).message}`, 500);
    }
    await this.focusTermius(false);
    return info;
  }

  private async launchTermius(exePath: string) {
    const child = spawn(exePath, [], { detached: true, stdio: 'ignore' });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => resolve(), 1800);
      child.once('spawn', () => {
        clearTimeout(timer);
        resolve();
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    child.unref();
  }

  private async cleanupOldScripts(dir: string, keep: string) {
    try {
      const names = await fs.readdir(dir);
      const cutoff = Date.now() - 24 * 3600 * 1000;
      await Promise.all(
        names.map(async (name) => {
          const file = path.join(dir, name);
          if (file === keep) return;
          try {
            const stat = await fs.stat(file);
            if (stat.mtimeMs < cutoff) await fs.rm(file, { force: true });
          } catch {
            // Best-effort cleanup.
          }
        }),
      );
    } catch {
      // Best-effort cleanup.
    }
  }
}

export { QUEUE_LIFETIME_MS };
