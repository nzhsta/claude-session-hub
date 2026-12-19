import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { AppConfig, Bootstrap, FolderValidation } from '../shared/types.js';
import { Db } from './db.js';
import { AppError } from './errors.js';
import { LaunchService } from './launch/service.js';
import { Logger } from './logs.js';
import { pickFolder } from './platform.js';
import { SessionService, type SessionPatch } from './sessions/service.js';
import { RuntimeMonitor } from './sessions/runtime.js';
import { Scanner } from './sessions/scanner.js';
import { normalizeDir, SessionReadModel } from './sessions/store.js';
import { TrashService } from './sessions/trash.js';
import { findClaude, loadConfig, resolveDataDir, saveConfig } from './settings.js';
import { BulkSummaryService } from './summarize/bulk.js';
import { SummaryService, type AiAction } from './summarize/service.js';
import { TermiusService } from './termius.js';

export interface AppOptions {
  dataDir?: string;
  startBackground?: boolean;
  webDir?: string;
}

function isLoopbackHost(hostHeader: string | undefined) {
  if (!hostHeader) return false;
  let host = hostHeader.trim().toLowerCase();
  if (host.startsWith('[')) host = host.slice(1, host.indexOf(']'));
  else host = host.split(':')[0];
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function isLoopbackOrigin(origin: string | undefined) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return isLoopbackHost(u.host);
  } catch {
    return false;
  }
}

export async function buildApp(opts: AppOptions = {}) {
  const dataDir = path.resolve(opts.dataDir || resolveDataDir());
  const db = new Db(dataDir);
  const logger = new Logger(dataDir);
  const token = crypto.randomBytes(24).toString('hex');
  const runtime = new RuntimeMonitor(() => loadConfig(db));
  const read = new SessionReadModel(db, runtime);
  const scanner = new Scanner(db, () => loadConfig(db), logger.write);
  const termius = new TermiusService(db, logger.write);
  const launch = new LaunchService(db, dataDir, read, logger.write, termius);
  const trash = new TrashService(
    db,
    dataDir,
    scanner,
    read,
    (id) => !!runtime.get(id),
    () => loadConfig(db).trashRetentionDays,
    logger.write,
  );
  const sessions = new SessionService(db, read, runtime, launch);
  const summary = new SummaryService(
    db,
    read,
    () => findClaude(loadConfig(db)).path,
    logger.write,
    (id) => launch.getPrimaryPath(id),
  );
  const bulkSummary = new BulkSummaryService(read, runtime, summary, logger.write);

  const app = Fastify({ logger: false, bodyLimit: 512 * 1024 });
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    if (!isLoopbackHost(req.headers.host)) return reply.code(403).send({ error: '只接受来自本机回环地址的请求。' });
    if (!isLoopbackOrigin(req.headers.origin)) return reply.code(403).send({ error: '请求来源不受信任。' });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.headers['x-app-token'] !== token) {
        return reply.code(403).send({ error: '缺少或错误的本地访问令牌，请刷新页面。' });
      }
    } else if (req.url !== '/api/bootstrap' && req.headers['x-app-token'] !== token) {
      return reply.code(403).send({ error: '缺少或错误的本地访问令牌，请刷新页面。' });
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) return reply.code(err.status).send({ error: err.message });
    if ((err as { statusCode?: number }).statusCode === 400) return reply.code(400).send({ error: '请求格式不正确。' });
    logger.error('api', (err as Error).message);
    return reply.code(500).send({ error: '内部错误，详情已写入日志。' });
  });

  app.get('/api/bootstrap', async (): Promise<Bootstrap> => {
    const config = loadConfig(db);
    return {
      token,
      version: '1.0.0',
      homeDir: os.homedir(),
      config,
      claude: findClaude(config),
      platform: process.platform,
    };
  });

  app.get('/api/sessions', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    return read.list(
      {
        q: (q.q || '').slice(0, 300),
        project: q.project || undefined,
        status: q.status || undefined,
        sort: q.sort || undefined,
      },
      scanner.scanning,
      scanner.lastScannedAt,
      scanner.lastScanError,
    );
  });

  app.post('/api/scan', async () => {
    await scanner.run();
    return { ok: true, scannedAt: scanner.lastScannedAt, error: scanner.lastScanError };
  });

  app.post('/api/maintenance/rebuild', async () => {
    await scanner.withLock(() => {
      db.sql.exec('DELETE FROM session_index; DELETE FROM source_files;');
    });
    await scanner.run();
    return { ok: true, scannedAt: scanner.lastScannedAt };
  });

  app.get('/api/sessions/:id', async (req) => {
    const { id } = req.params as { id: string };
    return sessions.detail(id);
  });

  app.patch('/api/sessions/:id', async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as SessionPatch;
    if (body.archived === true) await runtime.refresh();
    const patch: SessionPatch = {};
    if ('title' in body) {
      if (body.title !== null && typeof body.title !== 'string') throw new AppError('标题格式不正确。');
      if (typeof body.title === 'string' && body.title.length > 500) throw new AppError('标题过长。');
      patch.title = body.title;
    }
    if ('summary' in body) {
      if (body.summary !== null && typeof body.summary !== 'string') throw new AppError('摘要格式不正确。');
      if (typeof body.summary === 'string' && body.summary.length > 12000) throw new AppError('摘要过长。');
      patch.summary = body.summary;
    }
    if ('tags' in body) {
      if (!Array.isArray(body.tags) || body.tags.some((t) => typeof t !== 'string')) throw new AppError('标签格式不正确。');
      patch.tags = body.tags;
    }
    if ('archived' in body) {
      if (typeof body.archived !== 'boolean') throw new AppError('归档状态格式不正确。');
      patch.archived = body.archived;
    }
    return sessions.update(id, patch);
  });

  app.get('/api/summaries/refresh', async () => ({ job: bulkSummary.getJob() }));

  app.post('/api/summaries/refresh', async () => ({ job: await bulkSummary.start() }));

  app.post('/api/summaries/refresh/cancel', async () => ({ job: bulkSummary.cancel() }));

  app.post('/api/sessions/:id/generate', async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { action?: string; overwriteManual?: boolean };
    if (body.action !== 'title' && body.action !== 'summary') throw new AppError('不支持的生成类型。');
    const item = await summary.generate(id, body.action as AiAction, body.overwriteManual === true);
    return { item };
  });

  app.post('/api/sessions/:id/resume', async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body || {}) as { mode?: string };
    if (body.mode !== 'copy' && body.mode !== 'terminal' && body.mode !== 'termius') throw new AppError('不支持的启动方式。');
    await runtime.refresh();
    return launch.resume(id, body.mode);
  });

  app.delete('/api/sessions/:id', async (req) => {
    const { id } = req.params as { id: string };
    await runtime.refresh();
    const result = await trash.deleteSessions([id]);
    if (result.failed.length) throw new AppError(result.failed[0].message, 409);
    return { ok: true, id };
  });

  app.post('/api/batch', async (req) => {
    const body = (req.body || {}) as { action?: string; ids?: unknown };
    if (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== 'string')) throw new AppError('请选择会话。');
    const ids = body.ids as string[];
    if (ids.length > 500) throw new AppError('一次最多处理 500 个会话。');
    if (body.action === 'archive') {
      await runtime.refresh();
      return { results: sessions.batchArchive(ids, true) };
    }
    if (body.action === 'unarchive') return { results: sessions.batchArchive(ids, false) };
    if (body.action === 'delete') {
      await runtime.refresh();
      return trash.deleteSessions(ids);
    }
    throw new AppError('不支持的批量操作。');
  });

  app.get('/api/trash', async () => ({ items: await trash.list() }));

  app.post('/api/trash/:id/restore', async (req) => {
    const { id } = req.params as { id: string };
    await trash.restore(id);
    return { ok: true };
  });

  app.delete('/api/trash/:id', async (req) => {
    const { id } = req.params as { id: string };
    await trash.purge(id);
    return { ok: true };
  });

  app.post('/api/folders/validate', async (req) => {
    const body = (req.body || {}) as { path?: unknown };
    return launch.validateDir(typeof body.path === 'string' ? body.path : '');
  });

  app.post('/api/folders/pick', async () => {
    try {
      return { path: await pickFolder() };
    } catch (err) {
      throw new AppError(`无法打开文件夹选择窗口：${(err as Error).message}`, 500);
    }
  });

  app.post('/api/sessions/new', async (req) => {
    const body = (req.body || {}) as { dir?: unknown; prompt?: unknown; tags?: unknown; mode?: unknown };
    if (typeof body.dir !== 'string' || !body.dir.trim()) throw new AppError('请选择项目文件夹。');
    if (body.mode !== 'copy' && body.mode !== 'terminal' && body.mode !== 'termius') throw new AppError('不支持的启动方式。');
    if (body.prompt !== undefined && typeof body.prompt !== 'string') throw new AppError('初始任务描述格式不正确。');
    if (body.tags !== undefined && (!Array.isArray(body.tags) || body.tags.some((t) => typeof t !== 'string'))) {
      throw new AppError('标签格式不正确。');
    }
    return launch.startNew({
      dir: body.dir,
      prompt: body.prompt as string | undefined,
      tags: (body.tags as string[] | undefined) || [],
      mode: body.mode,
    });
  });

  app.get('/api/termius/info', async () => termius.info());

  app.post('/api/termius/configured', async (req) => {
    const body = (req.body || {}) as { configured?: unknown };
    return termius.markConfigured(body.configured !== false);
  });

  app.post('/api/termius/open-app', async () => termius.openApp());

  app.get('/api/settings', async () => {
    const config = loadConfig(db);
    return { config, claude: findClaude(config) };
  });

  app.put('/api/settings', async (req) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const patch: Partial<AppConfig> = {};
    if ('claudePath' in body) {
      if (typeof body.claudePath !== 'string' || body.claudePath.length > 500) throw new AppError('可执行文件路径格式不正确。');
      patch.claudePath = body.claudePath;
    }
    if ('scanRoots' in body) {
      if (!Array.isArray(body.scanRoots) || body.scanRoots.some((p) => typeof p !== 'string' || p.length > 500)) {
        throw new AppError('扫描目录格式不正确。');
      }
      patch.scanRoots = (body.scanRoots as string[]).map((p) => p.trim()).filter(Boolean);
      if (patch.scanRoots.length === 0) throw new AppError('至少保留一个扫描目录。');
      for (const root of patch.scanRoots) {
        try {
          if (!fs.statSync(root).isDirectory()) throw new Error('not dir');
        } catch {
          throw new AppError(`扫描目录不存在或无法访问：${root}`);
        }
      }
    }
    if ('trashRetentionDays' in body) {
      const days = Number(body.trashRetentionDays);
      if (!Number.isFinite(days) || days < 1 || days > 3650) throw new AppError('回收站保留天数需在 1 到 3650 之间。');
      patch.trashRetentionDays = Math.floor(days);
    }
    if ('exportDir' in body) {
      if (typeof body.exportDir !== 'string' || body.exportDir.length > 500) throw new AppError('导出目录格式不正确。');
      patch.exportDir = body.exportDir;
    }
    const config = saveConfig(db, patch);
    if ('scanRoots' in body) await scanner.run();
    return { config, claude: findClaude(config) };
  });

  app.post('/api/export/snippets', async () => launch.exportSnippets());

  app.get('/api/logs', async (req) => {
    const q = req.query as { limit?: string };
    return { entries: logger.list(Number(q.limit) || 150) };
  });

  // Serve the built frontend when present. In development Vite serves it and proxies /api here.
  const webDir = opts.webDir || path.join(process.cwd(), 'dist', 'web');
  const hasWeb = fs.existsSync(path.join(webDir, 'index.html'));
  if (hasWeb) {
    await app.register(fastifyStatic, { root: webDir, prefix: '/' });
  }
  app.setNotFoundHandler((req, reply: FastifyReply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && hasWeb) {
      return reply.type('text/html; charset=utf-8').send(fs.readFileSync(path.join(webDir, 'index.html')));
    }
    return reply.code(404).send({ error: '未找到。' });
  });

  const startBackground = opts.startBackground !== false;
  if (startBackground) {
    runtime.start();
    scanner.start();
    void trash.purgeExpired().catch((err) => logger.warn('trash', (err as Error).message));
  }

  const close = async () => {
    scanner.stop();
    runtime.stop();
    await app.close();
    db.close();
  };

  return { app, db, dataDir, token, close, services: { scanner, runtime, read, sessions, summary, bulkSummary, launch, termius, trash, logger } };
}

export function normalizeFolderKey(dir: string) {
  return normalizeDir(dir);
}

export type { FastifyRequest };
