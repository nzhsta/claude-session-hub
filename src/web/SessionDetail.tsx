import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  Check,
  ChevronRight,
  ClipboardCopy,
  FolderOpen,
  Pencil,
  Play,
  RefreshCw,
  Sparkles,
  Tag,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type { CommandSet, SessionDetail as DetailData, SessionItem } from '../shared/types';
import { api, ApiError, copyText, isWindowsClient } from './api';
import {
  ConfirmDialog,
  cx,
  formatBytes,
  formatDate,
  formatRelative,
  formatTime,
  Highlight,
  Modal,
  Notice,
  OUTCOME_LABEL,
  SourceHint,
  Spinner,
  StatusPill,
} from './ui';

interface ConfirmState {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  action: () => Promise<void>;
}

export function SessionDetail({
  sessionId,
  query,
  onClose,
  onChanged,
  notify,
  onTermiusSetup,
}: {
  sessionId: string;
  query: string;
  onClose: () => void;
  onChanged: () => void;
  notify: (text: string, tone?: 'info' | 'success' | 'error') => void;
  onTermiusSetup: () => void;
}) {
  const [data, setData] = useState<DetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [commands, setCommands] = useState<CommandSet | null>(null);
  const [shell, setShell] = useState<'powershell' | 'posix'>(() => (isWindowsClient ? 'powershell' : 'posix'));
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [editingSummary, setEditingSummary] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState('');
  const [editingTags, setEditingTags] = useState(false);
  const [tagsDraft, setTagsDraft] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [aiBusy, setAiBusy] = useState<'title' | 'summary' | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [showPreview, setShowPreview] = useState(false);

  const load = useCallback(async () => {
    try {
      const detail = await api.detail(sessionId);
      setData(detail);
      setCommands(detail.commands);
      setLoadError(null);
    } catch (err) {
      setLoadError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    setLoading(true);
    setData(null);
    setEditingTitle(false);
    setEditingSummary(false);
    setEditingTags(false);
    setShowPreview(false);
    void load();
  }, [sessionId, load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !confirm && !aiBusy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, confirm, aiBusy]);

  const refresh = useCallback(async () => {
    await load();
    onChanged();
  }, [load, onChanged]);

  const run = useCallback(
    async (key: string, fn: () => Promise<void>, successText?: string) => {
      setBusy(key);
      try {
        await fn();
        if (successText) notify(successText, 'success');
        await refresh();
      } catch (err) {
        notify((err as Error).message, 'error');
      } finally {
        setBusy(null);
      }
    },
    [notify, refresh],
  );

  const saveTitle = () =>
    run(
      'title',
      async () => {
        const value = titleDraft.trim();
        await api.patch(sessionId, { title: value || null });
        setEditingTitle(false);
      },
      '标题已保存',
    );

  const saveSummary = () =>
    run(
      'summary-edit',
      async () => {
        const value = summaryDraft.trim();
        await api.patch(sessionId, { summary: value || null });
        setEditingSummary(false);
      },
      '摘要已保存',
    );

  const saveTags = () =>
    run(
      'tags',
      async () => {
        const tags = tagsDraft.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
        await api.patch(sessionId, { tags });
        setEditingTags(false);
      },
      '标签已保存',
    );

  const generate = async (action: 'title' | 'summary', overwriteManual = false) => {
    setAiBusy(action);
    try {
      await api.generate(sessionId, action, overwriteManual);
      notify(action === 'title' ? '标题已生成' : '标题和摘要已生成', 'success');
      await refresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.message.includes('手动')) {
        setAiBusy(null);
        askGenerateOverwrite(action);
        return;
      }
      notify((err as Error).message, 'error');
      await refresh();
    } finally {
      setAiBusy(null);
    }
  };

  const askGenerateOverwrite = (action: 'title' | 'summary') => {
    setConfirm({
      title: action === 'title' ? '覆盖手动标题？' : '覆盖手动标题或摘要？',
      body:
        action === 'title'
          ? '这个会话的标题是你手动设置的。继续生成会用模型结果替换它，原来的手动标题不会保留。'
          : '这个会话的标题或摘要是手动设置的。生成摘要会同时更新自动标题、摘要、标签和结果状态，并替换手动内容。',
      confirmLabel: action === 'title' ? '生成并覆盖' : '生成并覆盖',
      action: async () => {
        await generate(action, true);
      },
    });
  };

  const copyCommand = async () => {
    setBusy('copy');
    try {
      const result = await api.resume(sessionId, 'copy');
      if (result.commands) {
        setCommands(result.commands);
        const ok = await copyText(shell === 'powershell' ? result.commands.powershell : result.commands.posix);
        if (ok) notify(shell === 'powershell' ? '已复制 PowerShell 恢复命令' : '已复制 POSIX 恢复命令', 'success');
        else notify('浏览器不允许写入剪贴板，请手动选中命令复制。', 'error');
      }
    } catch (err) {
      notify((err as Error).message, 'error');
      await refresh();
    } finally {
      setBusy(null);
    }
  };

  const openInTermius = async () => {
    setBusy('terminal');
    try {
      const result = await api.resume(sessionId, 'termius');
      notify(result.message, 'success');
      setTimeout(() => void refresh(), 1800);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.message.includes('Termius')) {
        onTermiusSetup();
      } else {
        notify((err as Error).message, 'error');
      }
    } finally {
      setBusy(null);
    }
  };

  const toggleArchive = () => {
    if (!data) return;
    const next = !data.archived;
    void run(
      'archive',
      async () => {
        await api.patch(sessionId, { archived: next });
      },
      next ? '会话已归档' : '已取消归档',
    );
  };

  const askDelete = () => {
    if (!data) return;
    setConfirm({
      title: '把这个会话移入回收站？',
      body: '会话文件会从原目录移入应用回收站，可以在一段时间内恢复。正在运行的会话无法删除。',
      confirmLabel: '移入回收站',
      danger: true,
      action: async () => {
        await api.remove(sessionId);
        notify('已移入回收站，可在回收站中恢复', 'success');
        onChanged();
        onClose();
      },
    });
  };

  const executeConfirm = async () => {
    if (!confirm) return;
    setConfirmBusy(true);
    try {
      await confirm.action();
      setConfirm(null);
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setConfirmBusy(false);
    }
  };

  const displayCommand = commands ? commands[shell] : '';
  const manualTags = data?.manualTags || [];
  const aiTags = data?.aiTags || [];

  return (
    <>
      <div className="drawer-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()} />
      <aside className="drawer" aria-label="会话详情">
        <div className="drawer-top">
          <span className="drawer-kicker">会话详情</span>
          <button className="icon-btn" onClick={onClose} aria-label="关闭详情">
            <X size={18} />
          </button>
        </div>
        {loading && !data ? (
          <div className="drawer-loading">
            <Spinner size={22} />
            正在读取会话…
          </div>
        ) : loadError && !data ? (
          <div className="drawer-loading">
            <Notice tone="error">{loadError}</Notice>
            <button className="btn" onClick={() => void load()}>
              重试
            </button>
          </div>
        ) : data ? (
          <div className="drawer-scroll">
            <header className="detail-head">
              <div className="detail-title-row">
                {editingTitle ? (
                  <div className="edit-row">
                    <input
                      className="input"
                      autoFocus
                      value={titleDraft}
                      maxLength={200}
                      onChange={(e) => setTitleDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void saveTitle();
                        if (e.key === 'Escape') setEditingTitle(false);
                      }}
                      placeholder="留空则恢复自动标题"
                    />
                    <button className="btn btn-small btn-primary" onClick={() => void saveTitle()} disabled={busy === 'title'}>
                      保存
                    </button>
                    <button className="btn btn-small" onClick={() => setEditingTitle(false)}>
                      取消
                    </button>
                  </div>
                ) : (
                  <h1>
                    <Highlight text={data.title} query={query} />
                  </h1>
                )}
              </div>
              <div className="detail-badges">
                <StatusPill item={data} />
                <SourceHint item={data} />
                {data.archived && data.status !== 'archived' && <span className="pill pill-archive">已归档</span>}
                {data.empty && <span className="pill">空会话</span>}
                {data.outcome && data.summary && (
                  <span className="outcome-tag">结果：{OUTCOME_LABEL[data.outcome] || data.outcome}</span>
                )}
              </div>
              {!editingTitle && (
                <div className="title-tools">
                  <button
                    className="link-btn"
                    onClick={() => {
                      setTitleDraft(data.hasManualTitle ? data.title : data.title);
                      setEditingTitle(true);
                    }}
                  >
                    <Pencil size={13} /> 编辑标题
                  </button>
                  {data.hasManualTitle && (
                    <button
                      className="link-btn muted"
                      onClick={() => void run('title-reset', async () => void (await api.patch(sessionId, { title: null })), '已恢复自动标题')}
                    >
                      恢复自动标题
                    </button>
                  )}
                </div>
              )}
            </header>

            {data.status === 'issue' && (
              <Notice tone="warn">
                {data.health === 'orphan'
                  ? '找不到原始项目目录，或目录不可访问。这个会话暂时不能恢复。'
                  : `会话文件存在问题：${data.parseError || '内容无法完整解析'}`}
                {data.parseError && data.health === 'orphan' ? `（${data.parseError}）` : ''}
              </Notice>
            )}
            {data.running && data.runState && (
              <Notice tone="success">Claude Code 进程正在运行（PID {data.runState.pid}）。运行中的会话不能重复启动、归档或删除。</Notice>
            )}

            <section className="detail-actions">
              <button className="btn btn-primary" onClick={() => void copyCommand()} disabled={!data.canResume || busy !== null}>
                {busy === 'copy' ? <Spinner /> : <ClipboardCopy size={15} />}
                复制恢复命令
              </button>
              <button
                className="btn"
                onClick={() => void openInTermius()}
                disabled={!data.canResume || busy !== null || !isWindowsClient}
                title={
                  !isWindowsClient
                    ? 'Termius 桥接目前仅支持 Windows，请复制命令'
                    : '把命令交给 Termius 并唤起它；在 Termius 中按 Ctrl+L 打开本地终端就会自动执行'
                }
              >
                {busy === 'terminal' ? <Spinner /> : <Terminal size={15} />}
                在 Termius 中打开
              </button>
              <button className="btn btn-ghost" onClick={toggleArchive} disabled={busy !== null || data.running}>
                {data.archived ? <ArchiveRestore size={15} /> : <Archive size={15} />}
                {data.archived ? '取消归档' : '归档'}
              </button>
              <button className="btn btn-ghost danger-text" onClick={askDelete} disabled={data.running}>
                <Trash2 size={15} />
                删除
              </button>
            </section>
            {data.commandProblem && !data.running && <Notice tone="warn">{data.commandProblem}</Notice>}

            <CommandPanel
              commands={commands}
              shell={shell}
              setShell={setShell}
              canResume={data.canResume}
              displayCommand={displayCommand}
              onCopy={() => void copyCommand()}
              busy={busy === 'copy'}
            />

            <section className="panel ai-panel">
              <div className="panel-head">
                <div>
                  <h2>
                    <Sparkles size={16} /> AI 标题与摘要
                  </h2>
                  <p className="panel-sub">需要时手动点击，不会自动生成或后台上传。</p>
                </div>
              </div>
              <div className="ai-actions">
                <button
                  className="btn"
                  onClick={() =>
                    data.hasManualTitle ? askGenerateOverwrite('title') : void generate('title')
                  }
                  disabled={aiBusy !== null || data.empty}
                >
                  {aiBusy === 'title' ? <Spinner /> : <Sparkles size={15} />}
                  {data.hasManualTitle ? '重新生成标题' : '生成标题'}
                </button>
                <button
                  className="btn"
                  onClick={() =>
                    data.hasManualTitle || data.hasManualSummary
                      ? askGenerateOverwrite('summary')
                      : void generate('summary')
                  }
                  disabled={aiBusy !== null || data.empty}
                >
                  {aiBusy === 'summary' ? <Spinner /> : <Sparkles size={15} />}
                  {data.hasManualSummary || data.hasManualTitle ? '重新生成摘要' : '生成摘要'}
                </button>
              </div>
              <p className="privacy-note">
                点击后会把这段会话的对话摘录发送给本机 Claude CLI 所使用的模型服务商，用于生成标题、摘要、标签和结果状态。结果只保存在本机。{data.empty ? ' 空会话没有可供总结的内容。' : ''}
              </p>
              {data.aiError && <Notice tone="warn">上次生成失败：{data.aiError}</Notice>}
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>工作摘要</h2>
                {data.summary && (
                  <span className="panel-meta">
                    {data.summarySource === 'manual' ? '手动编辑' : 'AI 生成'}
                    {data.summaryGeneratedAt ? ` · ${formatDate(data.summaryGeneratedAt)}` : ''}
                  </span>
                )}
              </div>
              {data.summaryStale && data.summarySource === 'ai' && (
                <Notice tone="warn">会话在那之后有新内容，这份摘要可能已经过期。可以再次点击“生成摘要”更新。</Notice>
              )}
              {editingSummary ? (
                <div className="stack">
                  <textarea
                    className="textarea"
                    rows={6}
                    autoFocus
                    value={summaryDraft}
                    maxLength={8000}
                    onChange={(e) => setSummaryDraft(e.target.value)}
                    placeholder="写下你希望以后看到的摘要。留空并保存会清除手动摘要。"
                  />
                  <div className="row">
                    <button className="btn btn-small btn-primary" onClick={() => void saveSummary()} disabled={busy === 'summary-edit'}>
                      保存
                    </button>
                    <button className="btn btn-small" onClick={() => setEditingSummary(false)}>
                      取消
                    </button>
                  </div>
                </div>
              ) : data.summary ? (
                <>
                  <p className="summary-text">
                    <Highlight text={data.summary} query={query} />
                  </p>
                  <div className="title-tools">
                    <button
                      className="link-btn"
                      onClick={() => {
                        setSummaryDraft(data.summary);
                        setEditingSummary(true);
                      }}
                    >
                      <Pencil size={13} /> 编辑摘要
                    </button>
                    {data.hasManualSummary && (
                      <button
                        className="link-btn muted"
                        onClick={() => void run('summary-reset', async () => void (await api.patch(sessionId, { summary: null })), '已清除手动摘要')}
                      >
                        清除手动摘要
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <div className="summary-empty">
                  <p>还没有摘要。可以在上面点击“生成摘要”，或者自己写一段。</p>
                  <button
                    className="link-btn"
                    onClick={() => {
                      setSummaryDraft('');
                      setEditingSummary(true);
                    }}
                  >
                    <Pencil size={13} /> 手动写摘要
                  </button>
                </div>
              )}
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>
                  <Tag size={15} /> 标签
                </h2>
                <button
                  className="link-btn"
                  onClick={() => {
                    setTagsDraft(manualTags.join('，'));
                    setEditingTags(true);
                  }}
                >
                  <Pencil size={13} /> 编辑
                </button>
              </div>
              {editingTags ? (
                <div className="stack">
                  <input
                    className="input"
                    autoFocus
                    value={tagsDraft}
                    onChange={(e) => setTagsDraft(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && void saveTags()}
                    placeholder="用逗号分隔，例如：支付，回调，超时"
                  />
                  <div className="row">
                    <button className="btn btn-small btn-primary" onClick={() => void saveTags()} disabled={busy === 'tags'}>
                      保存
                    </button>
                    <button className="btn btn-small" onClick={() => setEditingTags(false)}>
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <div className="tag-wrap">
                  {manualTags.map((tag) => (
                    <span className="tag tag-manual" key={`m-${tag}`}>
                      <Highlight text={tag} query={query} />
                    </span>
                  ))}
                  {aiTags.map((tag) => (
                    <span className="tag tag-ai" key={`a-${tag}`} title="AI 生成的标签">
                      <Sparkles size={11} />
                      <Highlight text={tag} query={query} />
                    </span>
                  ))}
                  {manualTags.length === 0 && aiTags.length === 0 && <span className="muted">还没有标签</span>}
                </div>
              )}
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>基本信息</h2>
              </div>
              <dl className="meta-grid">
                <div>
                  <dt>项目目录</dt>
                  <dd className="mono wrap">{data.projectDir || '未记录'}</dd>
                </div>
                <div>
                  <dt>最后活动</dt>
                  <dd>{formatDate(data.updatedAt)} <span className="muted">（{formatRelative(data.updatedAt)}）</span></dd>
                </div>
                <div>
                  <dt>创建时间</dt>
                  <dd>{formatDate(data.createdAt)}</dd>
                </div>
                <div>
                  <dt>消息</dt>
                  <dd>
                    {data.messageCount} 条 <span className="muted">（{data.userMessageCount} 次提问，{data.toolCallCount} 次工具调用）</span>
                  </dd>
                </div>
                <div>
                  <dt>文件大小</dt>
                  <dd>{formatBytes(data.sizeBytes)}</dd>
                </div>
                <div>
                  <dt>会话 ID</dt>
                  <dd className="mono wrap">{data.id}</dd>
                </div>
              </dl>
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2>对话预览</h2>
                <button className="link-btn" onClick={() => setShowPreview(true)}>
                  查看最近对话 <ChevronRight size={14} />
                </button>
              </div>
              <p className="muted panel-text">
                只在本机读取，用于确认这是不是你要找的会话。共识别出 {data.turns.length + (data.turnsTruncated ? '+' : '')} 段可见对话。
              </p>
            </section>

            <details className="files-details">
              <summary>会话文件</summary>
              {data.files.map((file) => (
                <div key={file.path} className="file-row">
                  <span className="mono wrap">{file.path}</span>
                  <span className="muted">{formatBytes(file.sizeBytes)}</span>
                </div>
              ))}
            </details>
          </div>
        ) : null}
      </aside>

      {confirm && (
        <ConfirmDialog
          title={confirm.title}
          confirmLabel={confirm.confirmLabel}
          danger={confirm.danger}
          busy={confirmBusy}
          onConfirm={() => void executeConfirm()}
          onCancel={() => setConfirm(null)}
        >
          {confirm.body}
        </ConfirmDialog>
      )}

      {showPreview && data && (
        <Modal title="最近对话" width={760} onClose={() => setShowPreview(false)}>
          <div className="preview-body">
            {data.turnsTruncated && <Notice tone="info">会话较长，这里只显示开头和最近的对话。</Notice>}
            {!data.transcriptPath && <Notice tone="warn">找不到 transcript 文件。</Notice>}
            {data.turns.map((turn, i) => (
              <div className={`turn turn-${turn.role}`} key={i}>
                <div className="turn-head">
                  <span>{turn.role === 'user' ? '用户' : 'Claude'}</span>
                  {turn.at && <span className="muted">{formatDate(turn.at)}</span>}
                </div>
                {turn.text && <div className="turn-text">{turn.text}</div>}
                {turn.tools && turn.tools.length > 0 && (
                  <div className="turn-tools">
                    {turn.tools.map((tool, j) => (
                      <span className="tool-pill" key={j}>{tool}</span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        </Modal>
      )}
    </>
  );
}

function CommandPanel({
  commands,
  shell,
  setShell,
  canResume,
  displayCommand,
  onCopy,
  busy,
}: {
  commands: CommandSet | null;
  shell: 'powershell' | 'posix';
  setShell: (s: 'powershell' | 'posix') => void;
  canResume: boolean;
  displayCommand: string;
  onCopy: () => void;
  busy: boolean;
}) {
  if (!commands || !canResume) return null;
  return (
    <section className="panel command-panel">
      <div className="panel-head">
        <h2>
          <Terminal size={15} /> 恢复命令
        </h2>
        <div className="segmented" role="tablist" aria-label="命令格式">
          <button className={cx(shell === 'powershell' && 'active')} onClick={() => setShell('powershell')} role="tab" aria-selected={shell === 'powershell'}>
            PowerShell
          </button>
          <button className={cx(shell === 'posix' && 'active')} onClick={() => setShell('posix')} role="tab" aria-selected={shell === 'posix'}>
            POSIX
          </button>
        </div>
      </div>
      <pre className="command-code">{displayCommand}</pre>
      <div className="row">
        <button className="btn btn-small" onClick={onCopy} disabled={busy}>
          {busy ? <Spinner /> : <ClipboardCopy size={13} />}
          复制这条命令
        </button>
        <span className="muted panel-text">粘贴到 Termius 或本机终端即可回到这个会话。</span>
      </div>
    </section>
  );
}
