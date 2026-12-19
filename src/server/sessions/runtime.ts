import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppConfig } from '../../shared/types.js';
import { runtimeRegistryDirs } from '../settings.js';

export interface RuntimeInfo {
  sessionId: string;
  pid: number;
  state: string;
  name: string | null;
  cwd: string;
  updatedAt: number;
}

export function isProcessAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Claude Code writes one registry file per interactive process under
 * <config>/sessions/<pid>.json. Reading it is far more accurate than guessing
 * from transcript timestamps, and includes sessions started outside this app.
 */
export async function readRuntime(config: AppConfig): Promise<Map<string, RuntimeInfo>> {
  const result = new Map<string, RuntimeInfo>();
  for (const dir of runtimeRegistryDirs(config)) {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue;
    }
    const files = names.filter((n) => n.endsWith('.json'));
    await Promise.all(
      files.map(async (name) => {
        try {
          const raw = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')) as Record<string, unknown>;
          const pid = Number(raw.pid);
          const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
          if (!sessionId || !isProcessAlive(pid)) return;
          const info: RuntimeInfo = {
            sessionId,
            pid,
            state: typeof raw.status === 'string' ? raw.status : 'active',
            name: typeof raw.name === 'string' ? raw.name : null,
            cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
            updatedAt: Number(raw.updatedAt) || Date.now(),
          };
          const prev = result.get(sessionId);
          if (!prev || prev.updatedAt < info.updatedAt) result.set(sessionId, info);
        } catch {
          // A registry file may be mid-write; the next poll will read it.
        }
      }),
    );
  }
  return result;
}

export class RuntimeMonitor {
  private cache = new Map<string, RuntimeInfo>();
  private timer: NodeJS.Timeout | null = null;
  private refreshing: Promise<void> | null = null;

  constructor(private getConfig: () => AppConfig) {}

  start() {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), 2000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      try {
        this.cache = await readRuntime(this.getConfig());
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  get(sessionId: string) {
    return this.cache.get(sessionId) || null;
  }
}
