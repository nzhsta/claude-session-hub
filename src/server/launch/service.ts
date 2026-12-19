import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { CommandSet, FolderValidation, LaunchResult } from '../../shared/types.js';
import type { Db } from '../db.js';
import { AppError } from '../errors.js';
import { openTerminal } from '../platform.js';
import type { AppConfig } from '../../shared/types.js';
import { findClaude, loadConfig } from '../settings.js';
import type { SessionReadModel } from '../sessions/store.js';
import { normalizeDir } from '../sessions/store.js';
import type { TermiusService } from '../termius.js';
import { buildNewCommands, buildResumeCommands } from './commands.js';

export class LaunchService {
  constructor(
    private db: Db,
    private dataDir: string,
    private read: SessionReadModel,
    private log: (level: 'info' | 'warn' | 'error', category: string, message: string) => void,
    private termius?: TermiusService,
  ) {}

  private config(): AppConfig {
    return loadConfig(this.db);
  }

  async validateDir(input: string): Promise<FolderValidation> {
    const raw = (input || '').trim();
    const result: FolderValidation = {
      path: raw,
      exists: false,
      isDirectory: false,
      writable: false,
      isGit: false,
      gitRoot: null,
      knownSessions: 0,
      problem: null,
    };
    if (!raw) {
      result.problem = '请选择一个文件夹。';
      return result;
    }
    const resolved = path.resolve(raw);
    result.path = resolved;
    try {
      const stat = await fs.stat(resolved);
      result.exists = true;
      result.isDirectory = stat.isDirectory();
    } catch {
      result.problem = '目录不存在，或当前用户无法访问。';
      return result;
    }
    if (!result.isDirectory) {
      result.problem = '选择的路径不是文件夹。';
      return result;
    }
    try {
      await fs.access(resolved, fs.constants.R_OK | fs.constants.W_OK);
      const probe = path.join(resolved, `.claude-hub-write-test-${crypto.randomBytes(6).toString('hex')}`);
      const handle = await fs.open(probe, 'wx');
      await handle.close();
      await fs.unlink(probe).catch(() => {});
      result.writable = true;
    } catch {
      result.writable = false;
    }
    if (!result.writable) {
      result.problem = '目录不可写，Claude Code 可能无法在此工作。';
    }
    let cur = resolved;
    for (let i = 0; i < 64; i++) {
      try {
        await fs.lstat(path.join(cur, '.git'));
        result.isGit = true;
        result.gitRoot = cur;
        break;
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    const key = normalizeDir(resolved);
    const rows = this.db.sql.prepare('SELECT project_dir FROM session_index').all() as unknown as { project_dir: string }[];
    result.knownSessions = rows.filter((r) => r.project_dir && normalizeDir(r.project_dir) === key).length;
    return result;
  }

  getPrimaryPath(sessionId: string): string | null {
    const row = this.db.sql
      .prepare('SELECT path FROM source_files WHERE session_id = ? AND missing = 0 ORDER BY updated_at DESC, size_bytes DESC LIMIT 1')
      .get(sessionId) as { path: string } | undefined;
    return row?.path || null;
  }

  async resumeInfo(sessionId: string): Promise<{ commands: CommandSet | null; problem: string | null; canResume: boolean }> {
    const item = this.read.getItem(sessionId);
    if (!item) return { commands: null, problem: '会话不存在或已被移除。', canResume: false };
    if (item.running) return { commands: null, problem: '会话正在运行，不能重复启动。', canResume: false };
    if (!item.projectDir) return { commands: null, problem: '会话记录中没有项目目录，无法恢复。', canResume: false };
    let stat;
    try {
      stat = await fs.stat(item.projectDir);
      await fs.access(item.projectDir, fs.constants.R_OK);
    } catch {
      return { commands: null, problem: '原始项目目录已不存在或无法访问，因此没有生成恢复命令。', canResume: false };
    }
    if (!stat.isDirectory()) return { commands: null, problem: '原始项目路径不再是文件夹，无法恢复。', canResume: false };
    const claude = findClaude(this.config());
    if (!claude.found || !claude.path) return { commands: null, problem: claude.error || '找不到 claude 可执行文件。', canResume: false };
    return {
      commands: buildResumeCommands(item.projectDir, claude.path, item.id),
      problem: null,
      canResume: true,
    };
  }

  async resume(sessionId: string, mode: 'copy' | 'terminal' | 'termius'): Promise<LaunchResult> {
    if (!/^[0-9a-f-]{8,64}$/i.test(sessionId)) throw new AppError('会话 ID 不合法。');
    const info = await this.resumeInfo(sessionId);
    if (!info.canResume || !info.commands) throw new AppError(info.problem || '无法生成恢复命令。', 409);
    const item = this.read.getItem(sessionId)!;
    if (mode === 'copy') {
      return { ok: true, mode: 'copy', message: '已生成恢复命令。', sessionId, commands: info.commands };
    }
    if (mode === 'termius') {
      if (!this.termius) throw new AppError('Termius 集成未启用。', 409);
      const result = await this.termius.open(info.commands.powershell, item.title);
      return { ok: true, mode: 'termius', message: result.message, sessionId, commands: info.commands };
    }
    try {
      const via = await openTerminal(info.commands.powershell, item.title, this.dataDir);
      this.log('info', 'launch', `已在终端中打开会话 ${sessionId}（${via.via}）`);
      return {
        ok: true,
        mode: 'terminal',
        message: `已在新终端窗口中打开恢复命令。Claude Code 启动后，这个会话会显示为“运行中”。`,
        sessionId,
      };
    } catch (err) {
      this.log('warn', 'launch', `打开终端失败：${(err as Error).message}`);
      throw new AppError(`没能打开终端：${(err as Error).message}。可以改用“复制命令”。`, 500);
    }
  }

  async startNew(input: { dir: string; prompt?: string; tags?: string[]; mode: 'copy' | 'terminal' | 'termius' }) {
    const validation = await this.validateDir(input.dir);
    if (validation.problem) throw new AppError(validation.problem, 422);
    const claude = findClaude(this.config());
    if (!claude.found || !claude.path) throw new AppError(claude.error || '找不到 claude 可执行文件。', 409);
    const prompt = (input.prompt || '').replace(/\u0000/g, '').trim().slice(0, 4000);
    const tags = [...new Set((input.tags || []).map((t) => t.trim().replace(/^#/, '').slice(0, 24)).filter(Boolean))].slice(0, 8);
    const sessionId = crypto.randomUUID();
    const commands = buildNewCommands(validation.path, claude.path, sessionId, prompt || undefined);
    const now = Date.now();
    this.db.sql
      .prepare('INSERT INTO launches(session_id, prompt, tags, project_dir, created_at, expires_at) VALUES (?,?,?,?,?,?)')
      .run(sessionId, prompt, JSON.stringify(tags), validation.path, now, now + 24 * 3600 * 1000);
    if (input.mode === 'copy') {
      return {
        sessionId,
        commands,
        launched: false,
        message: '命令已准备好。在终端中执行后，新会话会自动出现在列表中；如果 24 小时内没有启动，这条待启动记录会自动丢弃。',
      };
    }
    if (input.mode === 'termius') {
      if (!this.termius) {
        this.db.sql.prepare('DELETE FROM launches WHERE session_id = ?').run(sessionId);
        throw new AppError('Termius 集成未启用。', 409);
      }
      try {
        const result = await this.termius.open(commands.powershell, `新会话 · ${path.basename(validation.path)}`);
        this.log('info', 'launch', `已把新会话 ${sessionId} 交给 Termius`);
        return { sessionId, commands, launched: true, message: result.message };
      } catch (err) {
        this.db.sql.prepare('DELETE FROM launches WHERE session_id = ?').run(sessionId);
        throw err;
      }
    }
    try {
      const via = await openTerminal(commands.powershell, `新会话 · ${path.basename(validation.path)}`, this.dataDir);
      this.log('info', 'launch', `已为新会话 ${sessionId} 打开终端（${via.via}）`);
      return {
        sessionId,
        commands,
        launched: true,
        message: '已打开新终端并开始启动 Claude Code。首次写入会话后，它会自动出现在列表中。',
      };
    } catch (err) {
      this.db.sql.prepare('DELETE FROM launches WHERE session_id = ?').run(sessionId);
      this.log('warn', 'launch', `打开新会话终端失败：${(err as Error).message}`);
      throw new AppError(`没能打开终端：${(err as Error).message}。可以改用“仅复制命令”。`, 500);
    }
  }

  async exportSnippets() {
    const config = this.config();
    if (!config.exportDir) throw new AppError('请先在设置中填写导出目录。');
    const claude = findClaude(config);
    if (!claude.found || !claude.path) throw new AppError(claude.error || '找不到 claude 可执行文件。');
    const dir = path.resolve(config.exportDir);
    await fs.mkdir(dir, { recursive: true });
    const all = this.read.rowsForAll();
    const entries: { title: string; sessionId: string; projectDir: string; powershell: string; posix: string }[] = [];
    for (const item of all) {
      if (item.status === 'issue' || !item.projectDir) continue;
      try {
        const stat = await fs.stat(item.projectDir);
        if (!stat.isDirectory()) continue;
      } catch {
        continue;
      }
      const commands = buildResumeCommands(item.projectDir, claude.path, item.id);
      entries.push({
        title: item.title,
        sessionId: item.id,
        projectDir: item.projectDir,
        powershell: commands.powershell,
        posix: commands.posix,
      });
    }
    const jsonPath = path.join(dir, 'claude-session-snippets.json');
    const mdPath = path.join(dir, 'claude-session-snippets.md');
    await fs.writeFile(jsonPath, JSON.stringify({ exportedAt: new Date().toISOString(), entries }, null, 2), 'utf8');
    const lines = [
      '# Claude Code 恢复命令',
      '',
      `导出时间：${new Date().toLocaleString('zh-CN')}。共 ${entries.length} 条。`,
      '把对应代码块中的一行复制为 Termius Snippet，或直接粘贴到本机终端执行。',
      '',
    ];
    for (const entry of entries) {
      lines.push(`## ${entry.title.replace(/\n/g, ' ')}`, '', `项目：\`${entry.projectDir}\``, '', 'PowerShell：', '```powershell', entry.powershell, '```', '', 'POSIX：', '```sh', entry.posix, '```', '');
    }
    await fs.writeFile(mdPath, lines.join('\n'), 'utf8');
    this.log('info', 'export', `已导出 ${entries.length} 条恢复命令`);
    return { count: entries.length, dir, jsonPath, mdPath };
  }
}
