import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../shared/types.js';
import type { Db } from './db.js';

export function resolveDataDir() {
  if (process.env.HUB_DATA_DIR) return path.resolve(process.env.HUB_DATA_DIR);
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'ClaudeSessionHub');
  }
  return path.join(os.homedir(), '.local', 'share', 'claude-session-hub');
}

export function defaultScanRoots() {
  const roots: string[] = [];
  const configDir = process.env.CLAUDE_CONFIG_DIR;
  if (configDir) roots.push(path.join(configDir, 'projects'));
  const homeRoot = path.join(os.homedir(), '.claude', 'projects');
  if (!roots.some((r) => path.resolve(r) === path.resolve(homeRoot))) roots.push(homeRoot);
  return roots;
}

export function defaultConfig(): AppConfig {
  return {
    claudePath: '',
    scanRoots: defaultScanRoots(),
    trashRetentionDays: 14,
    exportDir: '',
    recentDirs: [],
  };
}

export function loadConfig(db: Db): AppConfig {
  const defaults = defaultConfig();
  const saved = db.getSetting<Partial<AppConfig>>('config', {});
  const merged = { ...defaults, ...saved };
  if (!Array.isArray(merged.scanRoots) || merged.scanRoots.length === 0) merged.scanRoots = defaults.scanRoots;
  merged.scanRoots = merged.scanRoots.filter((p) => typeof p === 'string' && p.trim()).map((p) => path.resolve(p));
  if (!Array.isArray(merged.recentDirs)) merged.recentDirs = [];
  merged.trashRetentionDays = Math.min(3650, Math.max(1, Math.floor(Number(merged.trashRetentionDays) || 14)));
  return merged;
}

export function saveConfig(db: Db, patch: Partial<AppConfig>): AppConfig {
  const current = loadConfig(db);
  const next: AppConfig = {
    ...current,
    ...patch,
    claudePath: typeof patch.claudePath === 'string' ? patch.claudePath.trim() : current.claudePath,
    scanRoots: Array.isArray(patch.scanRoots)
      ? [...new Set(patch.scanRoots.filter((p) => typeof p === 'string' && p.trim()).map((p) => path.resolve(p)))]
      : current.scanRoots,
    exportDir: typeof patch.exportDir === 'string' ? patch.exportDir.trim() : current.exportDir,
    recentDirs: Array.isArray(patch.recentDirs)
      ? patch.recentDirs.filter((p) => typeof p === 'string' && p.trim()).slice(0, 8)
      : current.recentDirs,
  };
  if (next.scanRoots.length === 0) next.scanRoots = defaultScanRoots();
  next.trashRetentionDays = Math.min(3650, Math.max(1, Math.floor(Number(next.trashRetentionDays) || 14)));
  db.setSetting('config', next);
  return next;
}

function isFile(filePath: string) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Resolve an executable from an explicit path or the current PATH without launching a shell. */
export function resolveExecutable(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  if (path.isAbsolute(value) || value.includes('/') || value.includes('\\')) return isFile(value) ? value : null;
  const pathValue = process.env.PATH || process.env.Path || '';
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  // On Windows prefer real command extensions over the extensionless POSIX shim
  // that npm also installs beside claude.cmd.
  const names = process.platform === 'win32' && !path.extname(value) ? [...exts, ''] : [''];
  for (const dir of dirs) {
    for (const ext of names) {
      const candidate = path.join(dir, value + ext);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

export function findClaude(config: AppConfig) {
  const looked = config.claudePath || 'claude';
  const resolved = resolveExecutable(looked);
  if (resolved) return { found: true, path: resolved, error: null };
  return {
    found: false,
    path: null,
    error: config.claudePath
      ? `找不到配置的可执行文件：${config.claudePath}`
      : '未在 PATH 中找到 claude，请在设置中填写可执行文件的完整路径。',
  };
}

export function runtimeRegistryDirs(config: AppConfig) {
  const dirs = new Set<string>();
  for (const root of config.scanRoots) {
    // A scan root is normally <config>/projects; Claude keeps runtime records beside it.
    if (path.basename(root) === 'projects') dirs.add(path.join(path.dirname(root), 'sessions'));
  }
  if (process.env.CLAUDE_CONFIG_DIR) dirs.add(path.join(process.env.CLAUDE_CONFIG_DIR, 'sessions'));
  const homeSessions = path.join(os.homedir(), '.claude', 'sessions');
  if (config.scanRoots.some((r) => path.resolve(r) === path.resolve(path.join(os.homedir(), '.claude', 'projects')))) {
    dirs.add(homeSessions);
  }
  return [...dirs];
}
