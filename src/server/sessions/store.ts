import path from 'node:path';
import type { Outcome, ProjectFacet, SessionItem, SessionListResponse, SessionStatus } from '../../shared/types.js';
import type { Db } from '../db.js';
import { parseJson } from '../db.js';
import type { RuntimeMonitor } from './runtime.js';

export interface IndexRow {
  session_id: string;
  source: string;
  project_dir: string;
  created_at: number;
  updated_at: number;
  message_count: number;
  user_message_count: number;
  tool_call_count: number;
  size_bytes: number;
  native_title: string | null;
  first_prompt: string | null;
  revision: string;
  parse_status: string;
  parse_error: string | null;
  health: string;
  health_checked_at: number;
}

export interface UserRow {
  session_id: string;
  title: string | null;
  title_is_manual: number;
  summary: string | null;
  summary_is_manual: number;
  manual_tags: string;
  archived: number;
  updated_at: number;
}

export interface AiRow {
  session_id: string;
  title: string | null;
  title_revision: string;
  title_generated_at: number | null;
  summary: string | null;
  summary_revision: string;
  tags: string;
  outcome: string | null;
  summary_generated_at: number | null;
  model: string | null;
  error: string | null;
}

export function basenameAny(dir: string) {
  if (!dir) return '未知项目';
  const trimmed = dir.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || trimmed;
}

export function normalizeDir(dir: string) {
  const normalized = path.resolve(dir);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function ruleTitle(row: IndexRow, firstPrompt: string | null) {
  const prompt = firstPrompt || row.first_prompt;
  if (prompt) {
    const oneLine = prompt
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/[#>*`_~[\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (oneLine) {
      const max = 34;
      return oneLine.length > max ? `${oneLine.slice(0, max).trimEnd()}…` : oneLine;
    }
  }
  if (row.message_count === 0 || row.user_message_count === 0) {
    return row.message_count === 0 ? `空会话 · ${basenameAny(row.project_dir)}` : `无提问 · ${basenameAny(row.project_dir)}`;
  }
  return `未命名会话 · ${basenameAny(row.project_dir)}`;
}

export function toSessionItem(
  row: IndexRow,
  user: UserRow | undefined,
  ai: AiRow | undefined,
  running: boolean,
): SessionItem {
  const manualTitle = user?.title_is_manual ? user.title?.trim() : '';
  const manualSummary = user?.summary_is_manual ? user.summary : null;
  const aiTitle = ai?.title?.trim() || '';
  const aiSummary = ai?.summary?.trim() || '';
  const titleStale = !!aiTitle && !!ai && ai.title_revision !== row.revision;
  const summaryStale = !!aiSummary && !!ai && ai.summary_revision !== row.revision;

  let title: string;
  let titleSource: SessionItem['titleSource'];
  if (manualTitle) {
    title = manualTitle;
    titleSource = 'manual';
  } else if (aiTitle) {
    title = aiTitle;
    titleSource = 'ai';
  } else if (row.native_title) {
    title = row.native_title;
    titleSource = 'native';
  } else {
    title = ruleTitle(row, null);
    titleSource = 'rule';
  }

  let summary = '';
  let summarySource: SessionItem['summarySource'] = 'none';
  if (manualSummary !== null && manualSummary !== undefined) {
    summary = manualSummary;
    summarySource = 'manual';
  } else if (aiSummary) {
    summary = aiSummary;
    summarySource = 'ai';
  }

  const health = (row.health === 'orphan' || row.health === 'abnormal' ? row.health : 'ok') as SessionItem['health'];
  const titleNeedsUpdate = !manualTitle && (!aiTitle || (ai?.title_revision || '') !== row.revision);
  const summaryNeedsUpdate =
    manualSummary === null && (!aiSummary || (ai?.summary_revision || '') !== row.revision);
  const needsAiUpdate = titleNeedsUpdate || summaryNeedsUpdate;
  let status: SessionStatus;
  if (running) status = 'running';
  else if (health !== 'ok') status = 'issue';
  else if (user?.archived) status = 'archived';
  else status = 'recoverable';

  const aiTags = parseJson<string[]>(ai?.tags, []).filter((t) => typeof t === 'string' && t.trim());
  const manualTags = parseJson<string[]>(user?.manual_tags, []).filter((t) => typeof t === 'string' && t.trim());
  const outcome = (['completed', 'in_progress', 'interrupted', 'needs_confirmation'] as string[]).includes(ai?.outcome || '')
    ? (ai!.outcome as Outcome)
    : null;

  return {
    id: row.session_id,
    source: row.source,
    title,
    titleSource,
    titleStale,
    summary,
    summarySource,
    summaryStale,
    summaryGeneratedAt: ai?.summary_generated_at || null,
    aiTags: aiTags.slice(0, 8),
    manualTags: manualTags.slice(0, 20),
    outcome,
    projectDir: row.project_dir,
    projectName: basenameAny(row.project_dir),
    createdAt: row.created_at || row.updated_at,
    updatedAt: row.updated_at,
    messageCount: row.message_count,
    userMessageCount: row.user_message_count,
    toolCallCount: row.tool_call_count,
    sizeBytes: row.size_bytes,
    archived: !!user?.archived,
    running,
    health,
    parseError: row.parse_error,
    status,
    empty: row.message_count === 0,
    hasManualTitle: !!manualTitle,
    hasManualSummary: manualSummary !== null && manualSummary !== undefined,
    needsAiUpdate,
  };
}

export interface ListParams {
  q?: string;
  project?: string;
  status?: string;
  sort?: string;
}

export class SessionReadModel {
  constructor(
    private db: Db,
    private runtime: RuntimeMonitor,
  ) {}

  rowsForAll() {
    const rows = this.db.sql.prepare('SELECT * FROM session_index').all() as unknown as IndexRow[];
    const users = new Map(
      (this.db.sql.prepare('SELECT * FROM user_data').all() as unknown as UserRow[]).map((u) => [u.session_id, u]),
    );
    const ais = new Map(
      (this.db.sql.prepare('SELECT * FROM ai_cache').all() as unknown as AiRow[]).map((a) => [a.session_id, a]),
    );
    return rows.map((row) => toSessionItem(row, users.get(row.session_id), ais.get(row.session_id), !!this.runtime.get(row.session_id)));
  }

  list(params: ListParams, scanning = false, lastScannedAt: number | null = null, lastScanError: string | null = null): SessionListResponse {
    const all = this.rowsForAll();
    const counts = { all: all.length, running: 0, recoverable: 0, archived: 0, issue: 0 };
    for (const item of all) counts[item.status]++;
    const projectMap = new Map<string, ProjectFacet>();
    for (const item of all) {
      const fac = projectMap.get(item.projectDir) || { dir: item.projectDir, name: item.projectName, count: 0 };
      fac.count++;
      projectMap.set(item.projectDir, fac);
    }
    const projects = [...projectMap.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    const terms = (params.q || '').toLowerCase().split(/\s+/).filter(Boolean);
    let items = all.filter((item) => {
      if (params.project && item.projectDir !== params.project) return false;
      if (params.status && item.status !== params.status) return false;
      if (terms.length) {
        const hay = [item.title, item.summary, ...item.aiTags, ...item.manualTags, item.projectDir].join('\n').toLowerCase();
        if (!terms.every((t) => hay.includes(t))) return false;
      }
      return true;
    });
    const sort = params.sort || 'updated';
    items = [...items].sort((a, b) => {
      if (sort === 'created') return b.createdAt - a.createdAt;
      if (sort === 'messages') return b.messageCount - a.messageCount;
      if (sort === 'title') return a.title.localeCompare(b.title, 'zh-CN');
      return b.updatedAt - a.updatedAt;
    });
    return {
      items,
      total: items.length,
      counts,
      projects,
      scannedAt: lastScannedAt,
      scanning,
      lastScanError,
      aiRefresh: {
        pending: all.filter((i) => i.needsAiUpdate && !i.running && !i.empty).length,
        running: all.filter((i) => i.needsAiUpdate && i.running && !i.empty).length,
      },
    };
  }

  getItem(sessionId: string): SessionItem | null {
    const row = this.db.sql.prepare('SELECT * FROM session_index WHERE session_id = ?').get(sessionId) as unknown as IndexRow | undefined;
    if (!row) return null;
    const user = this.db.sql.prepare('SELECT * FROM user_data WHERE session_id = ?').get(sessionId) as unknown as UserRow | undefined;
    const ai = this.db.sql.prepare('SELECT * FROM ai_cache WHERE session_id = ?').get(sessionId) as unknown as AiRow | undefined;
    return toSessionItem(row, user, ai, !!this.runtime.get(sessionId));
  }

  getIndexRow(sessionId: string) {
    return this.db.sql.prepare('SELECT * FROM session_index WHERE session_id = ?').get(sessionId) as unknown as IndexRow | undefined;
  }

  getUser(sessionId: string) {
    return this.db.sql.prepare('SELECT * FROM user_data WHERE session_id = ?').get(sessionId) as unknown as UserRow | undefined;
  }

  getAi(sessionId: string) {
    return this.db.sql.prepare('SELECT * FROM ai_cache WHERE session_id = ?').get(sessionId) as unknown as AiRow | undefined;
  }
}
