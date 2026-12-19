import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  CheckSquare,
  CircleAlert,
  Clock3,
  Copy,
  Folder,
  FolderPlus,
  HardDrive,
  Inbox,
  ListFilter,
  Menu,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  Square,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import type { Bootstrap, BulkSummaryJob, SessionItem, SessionListResponse, SessionStatus } from '../shared/types';
import { api, copyText, isWindowsClient, loadBootstrap } from './api';
import { NewSession } from './NewSession';
import { SessionDetail } from './SessionDetail';
import { SettingsView } from './SettingsView';
import { TermiusGuide } from './TermiusGuide';
import { TrashView } from './TrashView';
import {
  ConfirmDialog,
  cx,
  EmptyState,
  formatRelative,
  Highlight,
  Notice,
  SourceHint,
  Spinner,
  StatusPill,
  type ToastMessage,
} from './ui';

type Page = 'sessions' | 'trash' | 'settings';

interface Filters {
  q: string;
  project: string;
  status: string;
  sort: string;
}

const STATUS_NAV: { value: string; label: string; icon: typeof Inbox; key: keyof SessionListResponse['counts'] }[] = [
  { value: '', label: '全部会话', icon: Inbox, key: 'all' },
  { value: 'running', label: '运行中', icon: Clock3, key: 'running' },
  { value: 'recoverable', label: '可恢复', icon: CheckSquare, key: 'recoverable' },
  { value: 'archived', label: '已归档', icon: Archive, key: 'archived' },
  { value: 'issue', label: '需要处理', icon: CircleAlert, key: 'issue' },
];

function readInitialFilters(): Filters {
  const sp = new URLSearchParams(window.location.search);
  return {
    q: sp.get('q') || '',
    project: sp.get('project') || '',
    status: sp.get('status') || '',
    sort: sp.get('sort') || 'updated',
  };
}

export default function App() {
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [page, setPage] = useState<Page>('sessions');
  const [filters, setFilters] = useState<Filters>(readInitialFilters);
  const [searchInput, setSearchInput] = useState(filters.q);
  const [list, setList] = useState<SessionListResponse | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [detailId, setDetailId] = useState<string | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [confirmDelete, setConfirmDelete] = useState<{ ids: string[] } | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [scanBusy, setScanBusy] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [bulkJob, setBulkJob] = useState<BulkSummaryJob | null>(null);
  const [bulkDismissed, setBulkDismissed] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [termiusGuideOpen, setTermiusGuideOpen] = useState(false);
  const [termiusRevision, setTermiusRevision] = useState(0);
  const requestSeq = useRef(0);
  const toastId = useRef(0);

  const notify = useCallback((text: string, tone: 'info' | 'success' | 'error' = 'info') => {
    const id = ++toastId.current;
    setToasts((prev) => [...prev.slice(-3), { id, text, tone }]);
    window.setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), tone === 'error' ? 6500 : 4200);
  }, []);

  const boot = useCallback(async () => {
    setBootError(null);
    try {
      const data = await loadBootstrap();
      setBootstrap(data);
    } catch (err) {
      setBootError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    void boot();
  }, [boot]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setFilters((prev) => (prev.q === searchInput ? prev : { ...prev, q: searchInput }));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    const sp = new URLSearchParams();
    if (filters.q) sp.set('q', filters.q);
    if (filters.project) sp.set('project', filters.project);
    if (filters.status) sp.set('status', filters.status);
    if (filters.sort && filters.sort !== 'updated') sp.set('sort', filters.sort);
    const qs = sp.toString();
    window.history.replaceState(null, '', qs ? `?${qs}` : window.location.pathname);
  }, [filters]);

  const loadList = useCallback(async (silent = false) => {
    const seq = ++requestSeq.current;
    if (!silent) setListLoading(true);
    try {
      const data = await api.list(filters);
      if (seq !== requestSeq.current) return;
      setList(data);
      setListError(null);
      setSelected((prev) => {
        if (prev.size === 0) return prev;
        const valid = new Set(data.items.map((i) => i.id));
        const next = new Set([...prev].filter((id) => valid.has(id)));
        return next.size === prev.size ? prev : next;
      });
    } catch (err) {
      if (seq === requestSeq.current) setListError((err as Error).message);
    } finally {
      if (seq === requestSeq.current) setListLoading(false);
    }
  }, [filters]);

  useEffect(() => {
    if (!bootstrap) return;
    void loadList(list !== null);
    const timer = window.setInterval(() => void loadList(true), 5000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bootstrap, filters]);

  const refresh = useCallback(() => {
    void loadList(true);
  }, [loadList]);

  const reloadBootstrap = useCallback(async () => {
    try {
      const data = await loadBootstrap();
      setBootstrap(data);
    } catch {
      // Keep the old config visible; the next action will surface connection errors.
    }
  }, []);

  const announceBulk = useCallback(
    (job: BulkSummaryJob) => {
      void loadList(true);
      const parts = [`更新 ${job.updated} 个`];
      if (job.failed) parts.push(`失败 ${job.failed} 个`);
      if (job.skipped) parts.push(`跳过 ${job.skipped} 个`);
      if (job.waiting) parts.push(`另有 ${job.waiting} 个正在运行，结束后才会更新`);
      const prefix =
        job.state === 'cancelled'
          ? '已停止更新'
          : job.total === 0
            ? '没有需要更新的会话'
            : job.failed
              ? '更新结束，有部分失败'
              : '标题与摘要已更新';
      notify(`${prefix}：${parts.join('，')}`, job.failed ? 'error' : job.state === 'cancelled' ? 'info' : 'success');
    },
    [loadList, notify],
  );

  useEffect(() => {
    if (!bootstrap) return;
    let alive = true;
    api
      .summaryJob()
      .then((result) => {
        if (alive) setBulkJob(result.job);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [bootstrap]);

  useEffect(() => {
    if (bulkJob?.state !== 'running') return;
    let alive = true;
    const timer = window.setTimeout(async () => {
      try {
        const result = await api.summaryJob();
        if (!alive) return;
        setBulkJob(result.job ?? bulkJob);
        if (result.job && result.job.state !== 'running') announceBulk(result.job);
      } catch {
        // Keep polling through a transient error; the next successful poll updates the banner.
        if (alive) setBulkJob((prev) => (prev && prev.state === 'running' ? { ...prev } : prev));
      }
    }, 1000);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [bulkJob, announceBulk]);

  const startBulk = async () => {
    setBulkBusy(true);
    try {
      const result = await api.startSummaryRefresh();
      const job = result.job;
      setBulkJob(job);
      setBulkDismissed(null);
      if (job.state === 'running') {
        notify(
          `开始更新 ${job.total} 个会话的标题和摘要${job.waiting ? `；另有 ${job.waiting} 个正在运行，结束后再更新` : ''}`,
        );
      } else {
        announceBulk(job);
      }
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setBulkBusy(false);
    }
  };

  const cancelBulk = async () => {
    try {
      const result = await api.cancelSummaryRefresh();
      if (result.job) setBulkJob(result.job);
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const openTermiusGuide = useCallback(() => {
    setNewOpen(false);
    setTermiusGuideOpen(true);
  }, []);

  const scan = async () => {
    setScanBusy(true);
    try {
      await api.scan();
      await loadList(true);
      const errors = (await api.list(filters)).lastScanError;
      if (errors) notify(`扫描完成，但有目录不可用：${errors}`, 'info');
      else notify('扫描完成', 'success');
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setScanBusy(false);
    }
  };

  const copyResume = async (item: SessionItem) => {
    try {
      const result = await api.resume(item.id, 'copy');
      if (!result.commands) throw new Error('没有生成恢复命令');
      const ok = await copyText(isWindowsClient ? result.commands.powershell : result.commands.posix);
      if (ok) notify('已复制恢复命令，粘贴到 Termius 或终端即可', 'success');
      else notify('浏览器不允许写入剪贴板，请打开详情手动复制命令', 'error');
    } catch (err) {
      notify((err as Error).message, 'error');
      refresh();
    }
  };

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    if (!list) return;
    if (selected.size === list.items.length) setSelected(new Set());
    else setSelected(new Set(list.items.map((i) => i.id)));
  };

  const batch = async (action: 'archive' | 'unarchive') => {
    const ids = [...selected];
    if (!ids.length) return;
    setBatchBusy(true);
    try {
      const result = await api.batch(action, ids);
      const failures = (result.results || []).filter((r) => !r.ok);
      if (failures.length) notify(`${ids.length - failures.length} 个已处理，${failures.length} 个失败：${failures[0].message}`, 'error');
      else notify(action === 'archive' ? `已归档 ${ids.length} 个会话` : `已取消归档 ${ids.length} 个会话`, 'success');
      setSelected(new Set());
      await loadList(true);
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setBatchBusy(false);
    }
  };

  const deleteSelected = async () => {
    if (!confirmDelete) return;
    setBatchBusy(true);
    try {
      const ids = confirmDelete.ids;
      const result = ids.length === 1 ? null : await api.batch('delete', ids);
      if (!result) await api.remove(ids[0]);
      const failed = result?.failed || [];
      const deleted = result ? (result.deleted || []).length : ids.length;
      if (failed.length) notify(`已移入回收站 ${deleted} 个，${failed.length} 个失败：${failed[0].message}`, 'error');
      else notify(`已把 ${deleted} 个会话移入回收站`, 'success');
      setConfirmDelete(null);
      setSelected(new Set());
      if (detailId && ids.includes(detailId)) setDetailId(null);
      await loadList(true);
    } catch (err) {
      notify((err as Error).message, 'error');
      setConfirmDelete(null);
      await loadList(true);
    } finally {
      setBatchBusy(false);
    }
  };

  const clearFilters = () => {
    setSearchInput('');
    setFilters({ q: '', project: '', status: '', sort: 'updated' });
  };

  const activeProject = list?.projects.find((p) => p.dir === filters.project);
  const hasFilters = !!(filters.q || filters.project || filters.status);
  const allSelected = !!list && list.items.length > 0 && selected.size === list.items.length;
  const currentStatus = STATUS_NAV.find((n) => n.value === filters.status);
  const bulkRunning = bulkJob?.state === 'running';
  const bulkPending = list?.aiRefresh.pending ?? 0;
  const bulkWaiting = list?.aiRefresh.running ?? 0;
  const bulkVisible = !!bulkJob && bulkJob.id !== bulkDismissed;
  const bulkPercent = bulkJob && bulkJob.total > 0 ? Math.round((bulkJob.processed / bulkJob.total) * 100) : 100;

  const selectedArchived = useMemo(() => {
    if (!list || selected.size === 0) return { someArchived: false, someActive: false };
    let someArchived = false;
    let someActive = false;
    for (const item of list.items) {
      if (!selected.has(item.id)) continue;
      if (item.archived) someArchived = true;
      else someActive = true;
    }
    return { someArchived, someActive };
  }, [list, selected]);

  if (bootError && !bootstrap) {
    return (
      <div className="fatal">
        <div className="fatal-card">
          <XCircle size={30} />
          <h1>无法连接本地服务</h1>
          <p>{bootError}</p>
          <button className="btn btn-primary" onClick={() => void boot()}>
            重试
          </button>
        </div>
      </div>
    );
  }

  if (!bootstrap) {
    return (
      <div className="fatal">
        <div className="fatal-card">
          <Spinner size={26} />
          <p>正在启动会话中心…</p>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <aside className={cx('sidebar', sidebarOpen && 'open')}>
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            &gt;_
          </div>
          <div>
            <div className="brand-name">
              SESSION<span>//</span>HUB
            </div>
            <div className="brand-sub">CLAUDE CODE · LOCAL</div>
          </div>
          <button className="icon-btn sidebar-close" onClick={() => setSidebarOpen(false)} aria-label="关闭菜单">
            <X size={18} />
          </button>
        </div>

        <nav className="nav-section" aria-label="会话状态">
          <div className="nav-label">
            会话 <span>/ SESSIONS</span>
          </div>
          {STATUS_NAV.map((entry) => {
            const Icon = entry.icon;
            const count = list?.counts[entry.key] ?? 0;
            return (
              <button
                key={entry.value || 'all'}
                className={cx('nav-item', page === 'sessions' && filters.status === entry.value && 'active')}
                onClick={() => {
                  setPage('sessions');
                  setFilters((prev) => ({ ...prev, status: entry.value }));
                  setSidebarOpen(false);
                }}
              >
                <Icon size={16} />
                <span>{entry.label}</span>
                {list && <span className="nav-count">{count}</span>}
              </button>
            );
          })}
        </nav>

        <nav className="nav-section projects-nav" aria-label="项目">
          <div className="nav-label">
            项目 <span>/ PROJECTS</span>
          </div>
          <button
            className={cx('nav-item', page === 'sessions' && !filters.project && 'active')}
            onClick={() => {
              setPage('sessions');
              setFilters((prev) => ({ ...prev, project: '' }));
              setSidebarOpen(false);
            }}
          >
            <Folder size={16} />
            <span>全部项目</span>
          </button>
          <div className="project-list">
            {(list?.projects || []).map((project) => (
              <button
                key={project.dir}
                className={cx('nav-item project-item', page === 'sessions' && filters.project === project.dir && 'active')}
                title={project.dir}
                onClick={() => {
                  setPage('sessions');
                  setFilters((prev) => ({ ...prev, project: project.dir }));
                  setSidebarOpen(false);
                }}
              >
                <span className="project-dot" />
                <span className="ellipsis">{project.name}</span>
                <span className="nav-count">{project.count}</span>
              </button>
            ))}
          </div>
        </nav>

        <div className="sidebar-bottom">
          <button
            className={cx('nav-item', page === 'trash' && 'active')}
            onClick={() => {
              setPage('trash');
              setSidebarOpen(false);
            }}
          >
            <Trash2 size={16} />
            <span>回收站</span>
          </button>
          <button
            className={cx('nav-item', page === 'settings' && 'active')}
            onClick={() => {
              setPage('settings');
              setSidebarOpen(false);
            }}
          >
            <Settings size={16} />
            <span>设置</span>
          </button>
          <div className="local-badge">
            <span className="local-dot" />
            LOCAL NODE · 仅保存在本机
          </div>
        </div>
      </aside>

      {sidebarOpen && <div className="sidebar-scrim" onClick={() => setSidebarOpen(false)} />}

      <main className="main">
        {page === 'sessions' && (
          <>
            <header className="topbar">
              <div className="topbar-title">
                <button className="icon-btn menu-btn" onClick={() => setSidebarOpen(true)} aria-label="打开菜单">
                  <Menu size={19} />
                </button>
                <div>
                  <h1>{currentStatus?.label || '全部会话'}</h1>
                  <p>
                    {activeProject ? activeProject.name : '所有项目'}
                    {list ? ` · ${list.total} 个会话` : ''}
                  </p>
                </div>
              </div>
              <div className="topbar-actions">
                <button
                  className={cx('btn btn-ai', (bulkRunning || bulkBusy) && 'is-active')}
                  onClick={() => void startBulk()}
                  disabled={bulkRunning || bulkBusy || bulkPending === 0}
                  title={
                    bulkRunning
                      ? '正在逐个更新会话的标题和摘要'
                      : bulkPending > 0
                        ? '只更新有新内容、或还没有标题和摘要的会话；内容没变和手动写过的不会处理'
                        : bulkWaiting > 0
                          ? `有 ${bulkWaiting} 个会话正在运行，结束后才会需要更新`
                          : '所有标题和摘要都与会话内容一致'
                  }
                >
                  {bulkRunning || bulkBusy ? <Spinner /> : <Sparkles size={15} />}
                  {bulkRunning ? (
                    `正在更新 ${bulkJob.processed}/${bulkJob.total}`
                  ) : bulkBusy ? (
                    '准备更新…'
                  ) : bulkPending > 0 ? (
                    <>
                      更新标题与摘要 <span className="btn-count">{bulkPending}</span>
                    </>
                  ) : bulkWaiting > 0 ? (
                    '等待运行中的会话'
                  ) : (
                    '标题与摘要已最新'
                  )}
                </button>
                <button className="btn" onClick={() => void scan()} disabled={scanBusy || list?.scanning}>
                  {scanBusy || list?.scanning ? <Spinner /> : <RefreshCw size={15} />}
                  {scanBusy || list?.scanning ? '正在扫描' : '重新扫描'}
                </button>
                <button className="btn btn-primary" onClick={() => setNewOpen(true)}>
                  <Plus size={16} /> 新建会话
                </button>
              </div>
            </header>

            <div className="toolbar">
              <div className="search-box">
                <Search size={17} />
                <input
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="搜索标题、摘要、标签或项目路径…"
                  aria-label="搜索会话"
                />
                {searchInput && (
                  <button className="icon-btn small" onClick={() => setSearchInput('')} aria-label="清空搜索">
                    <X size={15} />
                  </button>
                )}
              </div>
              <div className="toolbar-right">
                <label className="select-wrap">
                  <ListFilter size={15} />
                  <select
                    value={filters.sort}
                    onChange={(e) => setFilters((prev) => ({ ...prev, sort: e.target.value }))}
                    aria-label="排序"
                  >
                    <option value="updated">最近活动</option>
                    <option value="created">创建时间</option>
                    <option value="messages">消息数</option>
                    <option value="title">标题</option>
                  </select>
                </label>
              </div>
            </div>

            {(filters.q || filters.project || filters.status) && (
              <div className="filter-chips">
                {filters.q && (
                  <button className="chip" onClick={() => { setSearchInput(''); setFilters((p) => ({ ...p, q: '' })); }}>
                    关键词：{filters.q} <X size={12} />
                  </button>
                )}
                {filters.project && (
                  <button className="chip" onClick={() => setFilters((p) => ({ ...p, project: '' }))}>
                    项目：{activeProject?.name || filters.project} <X size={12} />
                  </button>
                )}
                {filters.status && currentStatus && (
                  <button className="chip" onClick={() => setFilters((p) => ({ ...p, status: '' }))}>
                    状态：{currentStatus.label} <X size={12} />
                  </button>
                )}
                <button className="link-btn" onClick={clearFilters}>清除全部</button>
              </div>
            )}

            {bulkVisible && bulkJob && (
              <div
                className={cx(
                  'bulk-strip',
                  bulkRunning ? 'is-running' : bulkJob.failed > 0 ? 'has-errors' : 'is-done',
                )}
              >
                <div className="bulk-strip-main">
                  <div className="bulk-strip-title">
                    {bulkRunning ? (
                      <Spinner size={16} />
                    ) : bulkJob.failed > 0 ? (
                      <CircleAlert size={16} />
                    ) : (
                      <Sparkles size={16} />
                    )}
                    <strong>
                      {bulkRunning
                        ? '正在更新标题与摘要'
                        : bulkJob.state === 'cancelled'
                          ? '已停止更新'
                          : bulkJob.total === 0
                            ? '没有需要更新的会话'
                            : bulkJob.failed > 0
                              ? '更新结束，有部分未成功'
                              : '标题与摘要已更新'}
                    </strong>
                    {bulkRunning && (
                      <span className="bulk-fraction">
                        {bulkJob.processed} / {bulkJob.total}
                      </span>
                    )}
                  </div>
                  {bulkRunning ? (
                    <>
                      <div
                        className="bulk-progress"
                        role="progressbar"
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={bulkPercent}
                      >
                        <span style={{ width: `${bulkPercent}%` }} />
                      </div>
                      <div className="bulk-strip-meta">
                        <span className="bulk-current">
                          {bulkJob.current ? (
                            <>
                              正在处理：{bulkJob.current.title}
                            </>
                          ) : (
                            '准备下一个会话…'
                          )}
                        </span>
                        <span>
                          已更新 {bulkJob.updated}
                          {bulkJob.failed > 0 ? ` · 失败 ${bulkJob.failed}` : ''}
                          {bulkJob.skipped > 0 ? ` · 跳过 ${bulkJob.skipped}` : ''}
                          {bulkJob.waiting > 0 ? ` · ${bulkJob.waiting} 个运行中稍后更新` : ''}
                        </span>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="bulk-strip-meta">
                        <span>
                          更新 {bulkJob.updated} 个
                          {bulkJob.failed > 0 ? ` · 失败 ${bulkJob.failed} 个` : ''}
                          {bulkJob.skipped > 0 ? ` · 跳过 ${bulkJob.skipped} 个` : ''}
                        </span>
                        {bulkJob.waiting > 0 && (
                          <span>{bulkJob.waiting} 个会话正在运行，结束后点击按钮即可更新它们</span>
                        )}
                      </div>
                      {bulkJob.errors.length > 0 && (
                        <div className="bulk-errors">
                          {bulkJob.errors.slice(0, 3).map((error, i) => (
                            <div key={`${error.sessionId}-${i}`}>
                              <span className="bulk-error-title">{error.title || '任务'}</span>：{error.message}
                            </div>
                          ))}
                          {bulkJob.errors.length > 3 && <div>还有 {bulkJob.errors.length - 3} 条，详见设置里的日志。</div>}
                        </div>
                      )}
                    </>
                  )}
                </div>
                <div className="bulk-strip-actions">
                  {bulkRunning ? (
                    <button
                      className="btn btn-small"
                      onClick={() => void cancelBulk()}
                      disabled={bulkJob.cancelRequested}
                    >
                      <Square size={12} />
                      {bulkJob.cancelRequested ? '正在停止…' : '停止'}
                    </button>
                  ) : (
                    <button
                      className="icon-btn small"
                      onClick={() => setBulkDismissed(bulkJob.id)}
                      aria-label="关闭更新结果"
                    >
                      <X size={15} />
                    </button>
                  )}
                </div>
              </div>
            )}

            {list?.lastScanError && (
              <div className="inline-banner">
                <Notice tone="warn">扫描提示：{list.lastScanError}</Notice>
              </div>
            )}
            {listError && (
              <div className="inline-banner">
                <Notice tone="error">{listError}</Notice>
              </div>
            )}

            {selected.size > 0 && (
              <div className="batch-bar">
                <span className="batch-count">已选择 {selected.size} 个</span>
                {selectedArchived.someActive && (
                  <button className="btn btn-small" onClick={() => void batch('archive')} disabled={batchBusy}>
                    <Archive size={13} /> 归档
                  </button>
                )}
                {selectedArchived.someArchived && (
                  <button className="btn btn-small" onClick={() => void batch('unarchive')} disabled={batchBusy}>
                    <ArchiveRestore size={13} /> 取消归档
                  </button>
                )}
                <button className="btn btn-small btn-ghost danger-text" onClick={() => setConfirmDelete({ ids: [...selected] })} disabled={batchBusy}>
                  <Trash2 size={13} /> 移入回收站
                </button>
                <button className="link-btn batch-clear" onClick={() => setSelected(new Set())}>取消选择</button>
              </div>
            )}

            <div className="list-area">
              {listLoading && !list ? (
                <div className="loading-block">
                  <Spinner size={22} /> 正在读取会话索引…
                </div>
              ) : !list || list.items.length === 0 ? (
                hasFilters ? (
                  <EmptyState icon={<Search size={28} />} title="没有找到匹配的会话">
                    <p>换一个关键词，或者清除筛选条件后再看看。</p>
                    <button className="btn btn-primary" onClick={clearFilters}>清除全部筛选</button>
                  </EmptyState>
                ) : (
                  <EmptyState icon={<HardDrive size={28} />} title="还没有会话">
                    <p>
                      会话中心会自动读取扫描目录里的 Claude Code 历史记录，目前扫描的是：
                    </p>
                    <div className="empty-paths">
                      {bootstrap.config.scanRoots.map((root) => (
                        <code key={root}>{root}</code>
                      ))}
                    </div>
                    <div className="empty-actions">
                      <button className="btn" onClick={() => void scan()} disabled={scanBusy}>
                        {scanBusy ? <Spinner /> : <RefreshCw size={15} />} 重新扫描
                      </button>
                      <button className="btn btn-primary" onClick={() => setNewOpen(true)}>
                        <FolderPlus size={15} /> 选择文件夹新建会话
                      </button>
                    </div>
                    <p className="empty-small">如果历史会话在其他目录，可以到“设置”里添加扫描目录。</p>
                  </EmptyState>
                )
              ) : (
                <>
                  <div className="list-head">
                    <label className="check-wrap">
                      <input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="选择全部" />
                      <span>全选</span>
                    </label>
                    <span className="list-count">{list.total} 个会话</span>
                    <span className="list-scanned">
                      {list.scanning ? '后台扫描中…' : list.scannedAt ? `上次扫描 ${formatRelative(list.scannedAt)}` : ''}
                    </span>
                  </div>
                  <div className="session-list">
                    {list.items.map((item, index) => {
                      const canCopy = item.status !== 'issue' && !item.running && !!item.projectDir;
                      const isSelected = selected.has(item.id);
                      return (
                        <article
                          key={item.id}
                          className={cx(
                            'session-row',
                            `status-${item.status}`,
                            `health-${item.health}`,
                            isSelected && 'selected',
                            item.status === 'running' && 'is-running',
                          )}
                          onClick={() => setDetailId(item.id)}
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && e.target === e.currentTarget) setDetailId(item.id);
                          }}
                        >
                          <div className="session-rail" aria-hidden="true">
                            <span className="rail-index">{String(index + 1).padStart(2, '0')}</span>
                            <span className="rail-track">
                              <span className="rail-node" />
                            </span>
                          </div>
                          <label className="check-wrap row-check" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleSelect(item.id)}
                              aria-label={`选择 ${item.title}`}
                            />
                          </label>
                          <div className="session-main">
                            <div className="session-title-line">
                              <h2>
                                <Highlight text={item.title} query={filters.q} />
                              </h2>
                              <SourceHint item={item} />
                              {item.titleStale && <span className="stale-tag" title="会话有新内容，自动标题可能过期">标题待更新</span>}
                            </div>
                            {item.summary ? (
                              <p className="session-summary">
                                <Highlight text={item.summary} query={filters.q} />
                              </p>
                            ) : (
                              <p className="session-summary none">
                                {item.empty ? '没有对话内容' : '还没有摘要，打开详情可以手动生成'}
                              </p>
                            )}
                            <div className="session-meta">
                              <span className="meta-project" title={item.projectDir}>
                                <Folder size={13} />
                                <span className="ellipsis">
                                  <Highlight text={item.projectName} query={filters.q} />
                                </span>
                              </span>
                              <span>{formatRelative(item.updatedAt)}</span>
                              <span>{item.messageCount} 条消息</span>
                              {item.outcome && item.summary && (
                                <span className="outcome-inline">{outcomeShort(item.outcome)}</span>
                              )}
                            </div>
                          </div>
                          <div className="session-side">
                            <StatusPill item={item} />
                            <div className="row-actions">
                              <button
                                className="btn btn-small"
                                disabled={!canCopy}
                                title={item.running ? '会话运行中，不能重复启动' : item.status === 'issue' ? '目录不可用或文件异常' : '复制恢复命令'}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void copyResume(item);
                                }}
                              >
                                <Copy size={13} /> 复制恢复
                              </button>
                              <button
                                className="btn btn-small btn-ghost"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setDetailId(item.id);
                                }}
                              >
                                详情
                              </button>
                            </div>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          </>
        )}

        {page === 'trash' && (
          <>
            <button className="icon-btn menu-btn floating-menu" onClick={() => setSidebarOpen(true)} aria-label="打开菜单">
              <Menu size={19} />
            </button>
            <TrashView onChanged={refresh} notify={notify} />
          </>
        )}

        {page === 'settings' && (
          <>
            <button className="icon-btn menu-btn floating-menu" onClick={() => setSidebarOpen(true)} aria-label="打开菜单">
              <Menu size={19} />
            </button>
            <SettingsView
              bootstrap={bootstrap}
              onSaved={reloadBootstrap}
              onIndexChanged={() => void loadList(true)}
              onOpenTermiusGuide={openTermiusGuide}
              termiusRevision={termiusRevision}
              notify={notify}
            />
          </>
        )}
      </main>

      {detailId && (
        <SessionDetail
          sessionId={detailId}
          query={filters.q}
          onClose={() => setDetailId(null)}
          onChanged={refresh}
          notify={notify}
          onTermiusSetup={openTermiusGuide}
        />
      )}

      <NewSession
        open={newOpen}
        config={bootstrap.config}
        platform={bootstrap.platform}
        onTermiusSetup={openTermiusGuide}
        onClose={() => setNewOpen(false)}
        onCreated={() => {
          refresh();
          window.setTimeout(() => {
            void reloadBootstrap();
            refresh();
          }, 6500);
        }}
        notify={notify}
      />

      <TermiusGuide
        open={termiusGuideOpen}
        onClose={() => setTermiusGuideOpen(false)}
        onConfigured={() => {
          setTermiusGuideOpen(false);
          setTermiusRevision((v) => v + 1);
        }}
        notify={notify}
      />

      {confirmDelete && (
        <ConfirmDialog
          title={confirmDelete.ids.length > 1 ? `把 ${confirmDelete.ids.length} 个会话移入回收站？` : '把这个会话移入回收站？'}
          confirmLabel="移入回收站"
          danger
          busy={batchBusy}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => void deleteSelected()}
        >
          会话文件会从原目录移入本机回收站，在保留期内可以恢复。正在运行的会话会被跳过，不会被删除。
        </ConfirmDialog>
      )}

      <div className="toasts" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className={cx('toast', `toast-${toast.tone}`)}>
            {toast.tone === 'success' ? <CheckSquare size={15} /> : toast.tone === 'error' ? <CircleAlert size={15} /> : <Inbox size={15} />}
            <span>{toast.text}</span>
            <button className="icon-btn small" onClick={() => setToasts((prev) => prev.filter((t) => t.id !== toast.id))} aria-label="关闭提示">
              <X size={13} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function outcomeShort(outcome: string) {
  switch (outcome) {
    case 'completed':
      return '已完成';
    case 'in_progress':
      return '进行中';
    case 'interrupted':
      return '已中断';
    default:
      return '待确认';
  }
}

export type { SessionDetail as SessionDetailType, SessionStatus };
