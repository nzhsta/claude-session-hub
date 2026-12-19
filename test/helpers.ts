import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../src/server/db.js';
import { RuntimeMonitor } from '../src/server/sessions/runtime.js';
import { Scanner } from '../src/server/sessions/scanner.js';
import { SessionReadModel } from '../src/server/sessions/store.js';
import { loadConfig, saveConfig } from '../src/server/settings.js';

export async function tempDir(prefix: string) {
  return fs.mkdtemp(path.join(os.tmpdir(), `hub-${prefix}-`));
}

export function userRecord(text: string, uuid: string, ts: number, extra: Record<string, unknown> = {}) {
  return {
    parentUuid: null,
    isSidechain: false,
    type: 'user',
    message: { role: 'user', content: text },
    uuid,
    timestamp: new Date(ts).toISOString(),
    sessionId: 'ignored',
    ...extra,
  };
}

export function userBlocks(blocks: unknown[], uuid: string, ts: number, extra: Record<string, unknown> = {}) {
  return {
    parentUuid: null,
    isSidechain: false,
    type: 'user',
    message: { role: 'user', content: blocks },
    uuid,
    timestamp: new Date(ts).toISOString(),
    ...extra,
  };
}

export function assistantRecord(
  id: string,
  content: unknown[] | string,
  ts: number,
  uuid: string,
  extra: Record<string, unknown> = {},
) {
  return {
    parentUuid: null,
    isSidechain: false,
    type: 'assistant',
    message: { id, role: 'assistant', content },
    uuid,
    timestamp: new Date(ts).toISOString(),
    ...extra,
  };
}

export async function writeFixture(
  scanRoot: string,
  projectDir: string,
  sessionId: string,
  records: unknown[],
  opts: { slug?: string; rawSuffix?: string; cwd?: string } = {},
) {
  const slug = opts.slug || `proj-${Math.random().toString(36).slice(2, 8)}`;
  const dir = path.join(scanRoot, slug);
  await fs.mkdir(dir, { recursive: true });
  // Most real records carry cwd; add it when the fixture omitted it.
  const lines = records.map((r) => {
    const rec = r as Record<string, unknown>;
    if (typeof rec.type === 'string' && (rec.type === 'user' || rec.type === 'assistant') && !('cwd' in rec)) {
      return { ...rec, cwd: opts.cwd || projectDir };
    }
    return rec;
  });
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  const body = lines.map((r) => JSON.stringify(r)).join('\n') + '\n' + (opts.rawSuffix || '');
  await fs.writeFile(filePath, body, 'utf8');
  return { filePath, slug, dir };
}

export function makeCore(db: Db) {
  const log = () => {};
  const runtime = new RuntimeMonitor(() => loadConfig(db));
  const scanner = new Scanner(db, () => loadConfig(db), log);
  const read = new SessionReadModel(db, runtime);
  return { scanner, runtime, read };
}

export async function createFakeClaude(base: string) {
  const script = path.join(base, 'fake-claude.mjs');
  await fs.writeFile(
    script,
    `import fs from 'node:fs';
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
if (process.env.FAKE_ARGS) {
  fs.writeFileSync(process.env.FAKE_ARGS, JSON.stringify({ args: process.argv.slice(2), stdinLength: input.length, cwd: process.cwd() }));
}
if (process.env.FAKE_ENV_FILE) {
  fs.writeFileSync(process.env.FAKE_ENV_FILE, JSON.stringify({ token: process.env.ANTHROPIC_AUTH_TOKEN || null, baseUrl: process.env.ANTHROPIC_BASE_URL || null, model: process.env.ANTHROPIC_MODEL || null }));
}
const mode = process.env.FAKE_MODE || 'summary';
if (mode === 'not-logged-in') { console.log(JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' })); process.exit(1); }
if (process.env.FAKE_CALLS) fs.appendFileSync(process.env.FAKE_CALLS, mode + '\\n');
if (mode === 'timeout') await new Promise((r) => setTimeout(r, 5000));
if (mode === 'slow') await new Promise((r) => setTimeout(r, 350));
if (mode === 'exit') { console.error('fake failure detail'); process.exit(3); }
if (mode === 'invalid') { console.log('this is not json'); process.exit(0); }
if (mode === 'error-envelope') { console.log(JSON.stringify({ type: 'result', is_error: true, result: 'model refused' })); process.exit(0); }
const title = mode === 'title' ? { title: '新的标题' } : { title: '修复支付回调超时', summary: '定位并修复了回调超时问题。', tags: ['支付', '超时'], outcome: 'completed' };
const output = mode === 'structured'
  ? { type: 'result', is_error: false, structured_output: title }
  : { type: 'result', is_error: false, result: JSON.stringify(title) };
console.log(JSON.stringify(output));
`,
    'utf8',
  );
  const cmd = path.join(base, 'fake-claude.cmd');
  await fs.writeFile(cmd, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8');
  return cmd;
}

export async function createWorkspace(prefix = 'core') {
  const base = await tempDir(prefix);
  const scanRoot = path.join(base, 'claude', 'projects');
  const sessionsDir = path.join(base, 'claude', 'sessions');
  const dataDir = path.join(base, 'data');
  const projectDir = path.join(base, 'project one');
  await fs.mkdir(scanRoot, { recursive: true });
  await fs.mkdir(projectDir, { recursive: true });
  const db = new Db(dataDir);
  saveConfig(db, { scanRoots: [scanRoot] });
  const core = makeCore(db);
  return {
    base,
    scanRoot,
    sessionsDir,
    dataDir,
    projectDir,
    db,
    ...core,
    cleanup: async () => {
      core.runtime.stop();
      core.scanner.stop();
      db.close();
      await fs.rm(base, { recursive: true, force: true });
    },
  };
}
