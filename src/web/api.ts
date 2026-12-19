import type {
  AppConfig,
  Bootstrap,
  BulkSummaryJob,
  CommandSet,
  FolderValidation,
  LaunchResult,
  LogEntry,
  SessionDetail,
  SessionItem,
  SessionListResponse,
  TermiusInfo,
  TrashItem,
} from '../shared/types';

let token = '';

export const isWindowsClient =
  typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent || navigator.platform || '');

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export async function loadBootstrap(): Promise<Bootstrap> {
  const data = await request<Bootstrap>('/api/bootstrap', { skipToken: true });
  token = data.token;
  return data;
}

export async function request<T>(
  url: string,
  options: { method?: string; body?: unknown; skipToken?: boolean } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (!options.skipToken && token) headers['x-app-token'] = token;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new ApiError('无法连接到本地服务，请确认会话中心仍在运行。', 0);
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // Non-JSON error page.
  }
  if (!res.ok) {
    const message =
      data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string'
        ? (data as { error: string }).error
        : `请求失败（${res.status}）`;
    throw new ApiError(message, res.status);
  }
  return data as T;
}

export const api = {
  list: (params: { q?: string; project?: string; status?: string; sort?: string }) => {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) search.set(k, v);
    const qs = search.toString();
    return request<SessionListResponse>(`/api/sessions${qs ? `?${qs}` : ''}`);
  },
  scan: () => request<{ ok: boolean; scannedAt: number; error: string | null }>('/api/scan', { method: 'POST' }),
  rebuild: () => request<{ ok: boolean }>('/api/maintenance/rebuild', { method: 'POST' }),
  detail: (id: string) => request<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`),
  patch: (id: string, patch: { title?: string | null; summary?: string | null; tags?: string[]; archived?: boolean }) =>
    request<SessionItem>(`/api/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  generate: (id: string, action: 'title' | 'summary', overwriteManual = false) =>
    request<{ item: SessionItem }>(`/api/sessions/${encodeURIComponent(id)}/generate`, {
      method: 'POST',
      body: { action, overwriteManual },
    }),
  summaryJob: () => request<{ job: BulkSummaryJob | null }>('/api/summaries/refresh'),
  startSummaryRefresh: () => request<{ job: BulkSummaryJob }>('/api/summaries/refresh', { method: 'POST' }),
  cancelSummaryRefresh: () => request<{ job: BulkSummaryJob | null }>('/api/summaries/refresh/cancel', { method: 'POST' }),
  resume: (id: string, mode: 'copy' | 'terminal' | 'termius') =>
    request<LaunchResult>(`/api/sessions/${encodeURIComponent(id)}/resume`, { method: 'POST', body: { mode } }),
  termiusInfo: () => request<TermiusInfo>('/api/termius/info'),
  markTermiusConfigured: (configured: boolean) =>
    request<TermiusInfo>('/api/termius/configured', { method: 'POST', body: { configured } }),
  openTermiusApp: () => request<TermiusInfo>('/api/termius/open-app', { method: 'POST' }),
  remove: (id: string) => request<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  batch: (action: 'archive' | 'unarchive' | 'delete', ids: string[]) =>
    request<{ results?: { id: string; ok: boolean; message?: string }[]; deleted?: string[]; failed?: { id: string; message: string }[] }>(
      '/api/batch',
      { method: 'POST', body: { action, ids } },
    ),
  trash: () => request<{ items: TrashItem[] }>('/api/trash'),
  restore: (id: string) => request<{ ok: boolean }>(`/api/trash/${encodeURIComponent(id)}/restore`, { method: 'POST' }),
  purge: (id: string) => request<{ ok: boolean }>(`/api/trash/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  validateDir: (dir: string) => request<FolderValidation>('/api/folders/validate', { method: 'POST', body: { path: dir } }),
  pickDir: () => request<{ path: string | null }>('/api/folders/pick', { method: 'POST' }),
  startNew: (body: { dir: string; prompt?: string; tags?: string[]; mode: 'copy' | 'terminal' | 'termius' }) =>
    request<{ sessionId: string; commands: CommandSet; launched: boolean; message: string }>('/api/sessions/new', {
      method: 'POST',
      body,
    }),
  settings: () => request<{ config: AppConfig; claude: { found: boolean; path: string | null; error: string | null } }>('/api/settings'),
  saveSettings: (patch: Partial<AppConfig>) =>
    request<{ config: AppConfig; claude: { found: boolean; path: string | null; error: string | null } }>('/api/settings', {
      method: 'PUT',
      body: patch,
    }),
  exportSnippets: () => request<{ count: number; dir: string; mdPath: string; jsonPath: string }>('/api/export/snippets', { method: 'POST' }),
  logs: () => request<{ entries: LogEntry[] }>('/api/logs'),
};

export async function copyText(text: string) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand below.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}
