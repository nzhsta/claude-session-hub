import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ConversationTurn } from '../../shared/types.js';

/**
 * Bump when message counting or content revisions change. Scanner re-parses
 * older rows once so cached AI results compare against the same revision rules.
 */
export const CURRENT_PARSER_VERSION = 2;

export interface FileState {
  cwd: string;
  cwdAt: number;
  created: number;
  updated: number;
  lastUserKey: string;
  lastAssistantKey: string;
  userNameCount: number;
  assistantCount: number;
  toolCallCount: number;
  seenUsers: string[];
  seenAssistants: string[];
  seenTools: string[];
  firstPrompt: string | null;
  aiTitle: string;
  customTitle: string;
  badLines: number;
  badMessage: string;
  seq: number;
  records: number;
}

export interface ParsedFile {
  sessionId: string;
  source: string;
  projectDir: string;
  sizeBytes: number;
  mtimeMs: number;
  offset: number;
  headHash: string;
  state: FileState;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  userMessageCount: number;
  toolCallCount: number;
  nativeTitle: string | null;
  firstPrompt: string | null;
  revision: string;
  parseStatus: 'ok' | 'abnormal' | 'error';
  parseError: string | null;
}

export interface ParsedSourceFile {
  path: string;
  session_id: string;
  source: string;
  project_dir: string;
  size_bytes: number;
  mtime_ms: number;
  offset: number;
  head_hash: string;
  state_json: string;
  created_at: number;
  updated_at: number;
  message_count: number;
  user_message_count: number;
  tool_call_count: number;
  native_title: string | null;
  first_prompt: string | null;
  revision: string;
  parse_status: string;
  parse_error: string | null;
  missing: number;
  parser_version?: number;
}

const REMINDER_TAGS = [
  'system-reminder',
  'ide_opened_file',
  'ide_selection',
  'environment_details',
  'user_info',
];

export function emptyState(): FileState {
  return {
    cwd: '',
    cwdAt: 0,
    created: 0,
    updated: 0,
    lastUserKey: '',
    lastAssistantKey: '',
    userNameCount: 0,
    assistantCount: 0,
    toolCallCount: 0,
    seenUsers: [],
    seenAssistants: [],
    seenTools: [],
    firstPrompt: null,
    aiTitle: '',
    customTitle: '',
    badLines: 0,
    badMessage: '',
    seq: 0,
    records: 0,
  };
}

export function sessionIdFromPath(filePath: string) {
  return path.basename(filePath, '.jsonl');
}

function asTime(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function normalizeText(text: string) {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').trim();
}

export function cleanUserText(text: string) {
  let out = text;
  for (const tag of REMINDER_TAGS) {
    out = out.replace(new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, 'gi'), '');
  }
  out = normalizeText(out);
  if (!out) return '';
  const excluded = [
    /^<local-command-/i,
    /^<command-name>/i,
    /^<command-message>/i,
    /^Caveat: The messages below/i,
    /^\[Request interrupted/i,
    /^\[Tool (use|result)/i,
    /^<bash-(stdout|stderr|input)>/i,
  ];
  if (excluded.some((re) => re.test(out))) return '';
  return out;
}

function extractUserText(content: unknown): string {
  if (typeof content === 'string') return cleanUserText(content);
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as { type?: string; text?: string };
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  return cleanUserText(parts.join('\n'));
}

function extractAssistant(content: unknown): { text: string; tools: string[] } {
  if (typeof content === 'string') return { text: normalizeText(content), tools: [] };
  if (!Array.isArray(content)) return { text: '', tools: [] };
  const texts: string[] = [];
  const tools: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as { type?: string; text?: string; name?: string };
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
    if (b.type === 'tool_use' && b.name) tools.push(b.name);
  }
  return { text: normalizeText(texts.join('\n')), tools };
}

function noteTime(state: FileState, ts: number) {
  if (!ts) return;
  if (!state.created || ts < state.created) state.created = ts;
  if (ts > state.updated) state.updated = ts;
}

function applyRecord(state: FileState, record: Record<string, unknown>, lineNo: number) {
  const type = record.type;
  const ts = asTime(record.timestamp);
  noteTime(state, ts);
  if (typeof record.cwd === 'string' && record.cwd && ts >= state.cwdAt) {
    state.cwd = record.cwd;
    state.cwdAt = ts;
  }
  if (type === 'ai-title' && typeof record.aiTitle === 'string' && record.aiTitle.trim()) {
    // Titles are metadata, not conversation content: changing one must not make an AI summary stale.
    state.aiTitle = record.aiTitle.trim();
    return;
  }
  if (type === 'custom-title' && typeof record.customTitle === 'string' && record.customTitle.trim()) {
    state.customTitle = record.customTitle.trim();
    return;
  }
  if (record.isSidechain === true) return;
  if (type === 'user') {
    if (record.isMeta === true) return;
    const message = record.message as { content?: unknown } | undefined;
    const text = extractUserText(message?.content);
    if (!text) return;
    const key = typeof record.uuid === 'string' ? record.uuid : `line:${lineNo}`;
    if (!state.seenUsers.includes(key)) {
      state.seenUsers.push(key);
      state.userNameCount++;
      state.lastUserKey = key;
      state.seq++;
      if (!state.firstPrompt) state.firstPrompt = text.slice(0, 500);
    }
    return;
  }
  if (type === 'assistant') {
    const message = record.message as { id?: string; content?: unknown } | undefined;
    const key =
      typeof message?.id === 'string'
        ? message.id
        : typeof record.uuid === 'string'
          ? record.uuid
          : `line:${lineNo}`;
    if (!state.seenAssistants.includes(key)) {
      state.seenAssistants.push(key);
      state.assistantCount++;
      state.lastAssistantKey = key;
      state.seq++;
    }
    const out = extractAssistant(message?.content);
    for (const block of Array.isArray(message?.content) ? (message!.content as unknown[]) : []) {
      if (!block || typeof block !== 'object') continue;
      const b = block as { type?: string; id?: string };
      if (b.type === 'tool_use') {
        const toolKey = typeof b.id === 'string' ? b.id : `${key}:tool:${state.seenTools.length}`;
        if (!state.seenTools.includes(toolKey)) {
          state.seenTools.push(toolKey);
          state.toolCallCount++;
        }
      }
    }
    void out;
  }
}

interface LineResult {
  state: FileState;
  badMessage: string;
}

function consumeLines(state: FileState, startLineNo: number, text: string): LineResult {
  return consumeLinesWithBase(state, startLineNo, text);
}

function buildParsed(
  filePath: string,
  source: string,
  sessionId: string,
  sizeBytes: number,
  mtimeMs: number,
  offset: number,
  headHash: string,
  state: FileState,
  badMessage: string,
): ParsedFile {
  const bad = state.badLines > 0;
  const recordCount = state.records || state.seq + state.userNameCount + state.assistantCount;
  const hasAnyRecord = recordCount > 0;
  const revision = crypto
    .createHash('sha256')
    .update(
      [
        'content-v2',
        state.seq,
        state.userNameCount,
        state.assistantCount,
        state.toolCallCount,
        state.lastUserKey,
        state.lastAssistantKey,
      ].join('|'),
    )
    .digest('hex')
    .slice(0, 16);
  const parseStatus: ParsedFile['parseStatus'] = bad ? 'abnormal' : hasAnyRecord ? 'ok' : 'abnormal';
  const parseError = bad
    ? badMessage || `${state.badLines} 行内容损坏`
    : !hasAnyRecord
      ? '文件中没有可识别的会话记录'
      : null;
  return {
    sessionId,
    source,
    projectDir: state.cwd,
    sizeBytes,
    mtimeMs,
    offset,
    headHash,
    state,
    createdAt: state.created || mtimeMs,
    updatedAt: Math.max(state.updated, mtimeMs),
    messageCount: state.userNameCount + state.assistantCount,
    userMessageCount: state.userNameCount,
    toolCallCount: state.toolCallCount,
    nativeTitle: state.customTitle || state.aiTitle || null,
    firstPrompt: state.firstPrompt,
    revision,
    parseStatus,
    parseError,
  };
}

export async function parseFile(
  filePath: string,
  source: string,
  prev: ParsedSourceFile | undefined,
  stat: { size: number; mtimeMs: number },
): Promise<ParsedFile> {
  const sessionId = sessionIdFromPath(filePath);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, 'r');
    const headLen = Math.min(4096, stat.size);
    const head = Buffer.alloc(headLen);
    if (headLen > 0) await handle.read(head, 0, headLen, 0);
    const headHash = crypto.createHash('sha256').update(head).digest('hex').slice(0, 16);

    let canAppend =
      !!prev &&
      prev.parser_version === CURRENT_PARSER_VERSION &&
      prev.session_id === sessionId &&
      prev.size_bytes <= stat.size &&
      prev.offset > 0 &&
      prev.offset <= stat.size &&
      prev.head_hash === headHash &&
      prev.parse_status !== 'error';

    if (canAppend && prev) {
      const state = JSON.parse(prev.state_json) as FileState;
      const length = stat.size - prev.offset;
      if (length <= 0) {
        return buildParsed(
          filePath,
          source,
          sessionId,
          stat.size,
          stat.mtimeMs,
          prev.offset,
          headHash,
          state,
          prev.parse_error || '',
        );
      }
      const buf = Buffer.alloc(length);
      await handle.read(buf, 0, length, prev.offset);
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl < 0) {
        return buildParsed(
          filePath,
          source,
          sessionId,
          stat.size,
          stat.mtimeMs,
          prev.offset,
          headHash,
          state,
          prev.parse_error || '',
        );
      }
      const chunk = buf.subarray(0, lastNl + 1);
      const r = consumeLinesWithBase(state, prev.offset, chunk.toString('utf8'));
      const updated = r.state;
      // Keep the first recorded problem until a full reparse clears it.
      const nextError = prev.parse_error || r.badMessage || '';
      return buildParsed(
        filePath,
        source,
        sessionId,
        stat.size,
        stat.mtimeMs,
        prev.offset + chunk.length,
        headHash,
        updated,
        nextError,
      );
    }

    const state = emptyState();
    const whole = stat.size > 0 ? await fs.readFile(filePath) : Buffer.alloc(0);
    const lastNl = whole.lastIndexOf(0x0a);
    if (lastNl < 0) {
      return buildParsed(filePath, source, sessionId, stat.size, stat.mtimeMs, 0, headHash, state, '');
    }
    const complete = whole.subarray(0, lastNl + 1).toString('utf8');
    const r = consumeLinesWithBase(state, 0, complete);
    return buildParsed(
      filePath,
      source,
      sessionId,
      stat.size,
      stat.mtimeMs,
      lastNl + 1,
      headHash,
      r.state,
      r.badMessage,
    );
  } catch (err) {
    const state = prev ? (JSON.parse(prev.state_json) as FileState) : emptyState();
    return {
      ...buildParsed(filePath, source, sessionId, stat.size, stat.mtimeMs, prev?.offset || 0, '', state, ''),
      parseStatus: 'error',
      parseError: `读取失败：${(err as Error).message.slice(0, 200)}`,
    };
  } finally {
    await handle?.close().catch(() => {});
  }
}

function countLinesBefore(_buf: Buffer, _offset: number) {
  // Replaced by consumeLinesWithBase; kept out of the append path.
  return 0;
}

function consumeLinesWithBase(state: FileState, baseOffset: number, text: string): LineResult {
  const lines = text.split('\n');
  let badMessage = '';
  let lineNo = 0;
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    lineNo++;
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        state.records = (state.records || 0) + 1;
        // Use the line's offset as pseudo line number so appended diagnostics stay distinct.
        applyRecord(state, parsed as Record<string, unknown>, baseOffset + lineNo);
      } else {
        throw new Error('记录不是对象');
      }
    } catch (err) {
      state.badLines++;
      if (!badMessage) badMessage = `存在无法解析的记录：${(err as Error).message.slice(0, 120)}`;
    }
  }
  return { state, badMessage };
}

export function toParsedSource(pathValue: string, parsed: ParsedFile): ParsedSourceFile {
  return {
    path: pathValue,
    session_id: parsed.sessionId,
    source: parsed.source,
    project_dir: parsed.projectDir,
    size_bytes: parsed.sizeBytes,
    mtime_ms: parsed.mtimeMs,
    offset: parsed.offset,
    head_hash: parsed.headHash,
    state_json: JSON.stringify(parsed.state),
    created_at: parsed.createdAt,
    updated_at: parsed.updatedAt,
    message_count: parsed.messageCount,
    user_message_count: parsed.userMessageCount,
    tool_call_count: parsed.toolCallCount,
    native_title: parsed.nativeTitle,
    first_prompt: parsed.firstPrompt,
    revision: parsed.revision,
    parse_status: parsed.parseStatus,
    parse_error: parsed.parseError,
    missing: 0,
    parser_version: CURRENT_PARSER_VERSION,
  };
}

/** Read the transcript into display turns. Uses only complete lines and ignores failed records. */
export async function readConversation(
  filePath: string,
  opts: { maxTurns?: number; maxCharsPerTurn?: number } = {},
): Promise<{ turns: ConversationTurn[]; total: number; truncated: boolean }> {
  const maxTurns = opts.maxTurns ?? 80;
  const maxChars = opts.maxCharsPerTurn ?? 1200;
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch {
    return { turns: [], total: 0, truncated: false };
  }
  const turns: ConversationTurn[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record.isSidechain === true) continue;
    const atRaw = asTime(record.timestamp);
    const at = atRaw || null;
    if (record.type === 'user' && record.isMeta !== true) {
      const message = record.message as { content?: unknown } | undefined;
      const userText = extractUserText(message?.content);
      if (userText) turns.push({ role: 'user', text: userText.slice(0, maxChars), at });
    } else if (record.type === 'assistant') {
      const message = record.message as { content?: unknown } | undefined;
      const out = extractAssistant(message?.content);
      if (out.text || out.tools.length) {
        turns.push({ role: 'assistant', text: out.text.slice(0, maxChars), at, tools: out.tools });
      }
    }
  }
  const total = turns.length;
  if (turns.length <= maxTurns) return { turns, total, truncated: false };
  // Keep the opening task and the most recent work.
  const headCount = Math.min(6, Math.floor(maxTurns / 2));
  const tailCount = Math.max(0, maxTurns - headCount);
  const head = turns.slice(0, headCount);
  const tail = tailCount > 0 ? turns.slice(-tailCount) : [];
  return { turns: [...head, ...tail], total, truncated: true };
}

/** Build a bounded, readable transcript excerpt for a model prompt. */
export async function buildSummaryMaterial(filePath: string, maxChars = 24000): Promise<string> {
  const { turns } = await readConversation(filePath, { maxTurns: 400, maxCharsPerTurn: 2500 });
  const lines: string[] = [];
  for (const turn of turns) {
    if (turn.role === 'user') {
      lines.push(`【用户】\n${turn.text}`);
    } else {
      const toolNote = turn.tools?.length ? `\n（调用工具：${turn.tools.join(', ')}）` : '';
      if (turn.text) lines.push(`【助手】\n${turn.text}${toolNote}`);
      else if (toolNote) lines.push(`【助手】${toolNote}`);
    }
  }
  const full = lines.join('\n\n');
  if (full.length <= maxChars) return full;
  // Keep the opening request and the latest state, which matter most for title and outcome.
  const head = Math.floor(maxChars * 0.35);
  const tail = maxChars - head - 40;
  return `${full.slice(0, head)}\n\n……（中间内容已省略）……\n\n${full.slice(-tail)}`;
}
