import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, ClipboardCopy, Download, FileCog, RefreshCw, Save, ScrollText, Terminal } from 'lucide-react';
import type { AppConfig, Bootstrap, LogEntry, TermiusInfo } from '../shared/types';
import { api, copyText } from './api';
import { ConfirmDialog, cx, formatTime, Notice, Spinner } from './ui';

export function SettingsView({
  bootstrap,
  onSaved,
  onIndexChanged,
  onOpenTermiusGuide,
  termiusRevision,
  notify,
}: {
  bootstrap: Bootstrap;
  onSaved: () => Promise<void>;
  onIndexChanged: () => void;
  onOpenTermiusGuide: () => void;
  termiusRevision: number;
  notify: (text: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const [claudePath, setClaudePath] = useState(bootstrap.config.claudePath);
  const [scanRoots, setScanRoots] = useState(bootstrap.config.scanRoots.join('\n'));
  const [days, setDays] = useState(String(bootstrap.config.trashRetentionDays));
  const [exportDir, setExportDir] = useState(bootstrap.config.exportDir);
  const [busy, setBusy] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogEntry[] | null>(null);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [termius, setTermius] = useState<TermiusInfo | null>(null);
  const [termiusBusy, setTermiusBusy] = useState<string | null>(null);

  const loadTermius = async () => {
    try {
      setTermius(await api.termiusInfo());
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  const copyBridgePath = async () => {
    if (!termius?.bridgePath) return;
    const ok = await copyText(termius.bridgePath);
    if (ok) notify('已复制 Termius 本地终端路径', 'success');
    else notify('浏览器不允许写入剪贴板，请手动选中路径复制。', 'error');
  };

  const setTermiusConfigured = async (configured: boolean) => {
    setTermiusBusy(configured ? 'on' : 'off');
    try {
      const info = await api.markTermiusConfigured(configured);
      setTermius(info);
      notify(configured ? 'Termius 本地终端桥接已启用' : '已重置，请重新完成设置', 'success');
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setTermiusBusy(null);
    }
  };

  useEffect(() => {
    setClaudePath(bootstrap.config.claudePath);
    setScanRoots(bootstrap.config.scanRoots.join('\n'));
    setDays(String(bootstrap.config.trashRetentionDays));
    setExportDir(bootstrap.config.exportDir);
  }, [bootstrap]);

  const loadLogs = async () => {
    setBusy('logs');
    try {
      const result = await api.logs();
      setLogs(result.entries);
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    void loadLogs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void loadTermius();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [termiusRevision]);

  const dirty =
    claudePath !== bootstrap.config.claudePath ||
    scanRoots !== bootstrap.config.scanRoots.join('\n') ||
    days !== String(bootstrap.config.trashRetentionDays) ||
    exportDir !== bootstrap.config.exportDir;

  const save = async () => {
    setBusy('save');
    try {
      await api.saveSettings({
        claudePath,
        scanRoots: scanRoots.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        trashRetentionDays: Number(days),
        exportDir,
      });
      await onSaved();
      setSavedAt(Date.now());
      notify('设置已保存，正在重新扫描', 'success');
      onIndexChanged();
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const exportSnippets = async () => {
    if (dirty) {
      notify('请先保存设置', 'info');
      return;
    }
    setBusy('export');
    try {
      const result = await api.exportSnippets();
      notify(`已导出 ${result.count} 条命令到 ${result.dir}`, 'success');
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const rebuild = async () => {
    setBusy('rebuild');
    try {
      await api.rebuild();
      setConfirmRebuild(false);
      notify('索引已重建。原始会话文件和手动内容都没有改动。', 'success');
      onIndexChanged();
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="page settings-page">
      <div className="page-heading">
        <div>
          <h1>设置</h1>
          <p>这些设置只保存在本机。会话正文不会上传到任何其他地方。</p>
        </div>
      </div>

      <section className="settings-card">
        <h2>
          <FileCog size={17} /> Claude Code
        </h2>
        <label className="field">
          <span className="field-label">可执行文件路径</span>
          <input
            className="input"
            value={claudePath}
            onChange={(e) => setClaudePath(e.target.value)}
            placeholder="留空则从 PATH 中查找 claude"
            spellCheck={false}
          />
          <span className="field-hint">当 claude 不在 PATH 里，或者你想指定某个版本时填写完整路径。</span>
        </label>
        {bootstrap.claude.found ? (
          <div className="inline-status ok">
            <CheckCircle2 size={15} /> 已找到：<span className="mono">{bootstrap.claude.path}</span>
          </div>
        ) : (
          <div className="inline-status bad">
            <AlertTriangle size={15} /> {bootstrap.claude.error}
          </div>
        )}
      </section>

      <section className="settings-card termius-card">
        <div className="settings-card-head">
          <h2>
            <Terminal size={17} /> Termius 本地终端
          </h2>
          {termius?.configured && (
            <span className="termius-ready">
              <CheckCircle2 size={13} /> 已启用桥接
            </span>
          )}
        </div>
        <p className="settings-text">
          Termius 没有提供从外部直接打开本地终端并执行命令的接口。这里用一个很小的本机桥接程序：把 Termius
          的本地终端指向它以后，点击“在 Termius 中打开”会唤起 Termius 并自动新建本地终端，会话直接在里面运行；如果窗口没有切到前台，按
          <kbd>Ctrl</kbd>+<kbd>L</kbd> 也可以。没有排队命令时，它和普通 PowerShell 完全一样。
        </p>
        {!termius ? (
          <div className="muted">正在检查 Termius 和桥接程序…</div>
        ) : (
          <>
            <div className={cx('inline-status', termius.installed ? 'ok' : 'bad')}>
              {termius.installed ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
              {termius.installed ? (
                <>
                  已找到 Termius：<span className="mono">{termius.termiusPath}</span>
                </>
              ) : (
                '没有在这台电脑上找到 Termius。'
              )}
            </div>
            {termius.bridgePath ? (
              <div className="field">
                <span className="field-label">Termius “本地终端路径”填这个程序</span>
                <div className="input-row">
                  <input className="input mono" readOnly value={termius.bridgePath} onFocus={(e) => e.currentTarget.select()} />
                  <button className="btn" onClick={() => void copyBridgePath()}>
                    <ClipboardCopy size={15} /> 复制路径
                  </button>
                </div>
              </div>
            ) : (
              <div className="inline-status bad">
                <AlertTriangle size={15} /> {termius.problem || '桥接程序不可用'}
              </div>
            )}
            {termius.bridgePath && (
              <ol className="termius-steps">
                <li>打开 Termius，进入 <strong>设置 → 终端（Terminal）→ 本地终端路径（Local Terminal Path）</strong>。</li>
                <li>把路径改成上面这个程序并保存。只需要设置这一次。</li>
                <li>回到这里点击“我已设置好”。之后在会话或新建会话里点击“在 Termius 中打开”，再到 Termius 按 <kbd>Ctrl</kbd>+<kbd>L</kbd> 即可。</li>
              </ol>
            )}
            {termius.problem && termius.bridgePath && (
              <div className="inline-status bad">
                <AlertTriangle size={15} /> {termius.problem}
              </div>
            )}
            <div className="termius-actions">
              {termius.configured ? (
                <button className="link-btn muted" onClick={() => void setTermiusConfigured(false)} disabled={termiusBusy !== null}>
                  {termiusBusy === 'off' ? '正在重置…' : '重置设置状态'}
                </button>
              ) : (
                <button
                  className="btn btn-primary"
                  onClick={onOpenTermiusGuide}
                  disabled={!termius.bridgePath || !termius.installed}
                >
                  <CheckCircle2 size={15} />
                  按步骤设置（约 1 分钟）
                </button>
              )}
              <span className="field-hint">不会模拟键盘，也不会修改 Termius 的配置文件。</span>
            </div>
          </>
        )}
      </section>

      <section className="settings-card">
        <h2>扫描与清理</h2>
        <label className="field">
          <span className="field-label">扫描目录（每行一个）</span>
          <textarea
            className="textarea mono"
            rows={3}
            value={scanRoots}
            onChange={(e) => setScanRoots(e.target.value)}
            spellCheck={false}
          />
          <span className="field-hint">每个目录下应当是按项目分组的会话文件夹，默认是 ~/.claude/projects。修改后只影响索引，不会移动会话文件。</span>
        </label>
        <label className="field field-narrow">
          <span className="field-label">回收站保留天数</span>
          <input className="input" type="number" min={1} max={3650} value={days} onChange={(e) => setDays(e.target.value)} />
        </label>
      </section>

      <section className="settings-card">
        <h2>
          <Download size={17} /> Termius / 命令导出
        </h2>
        <label className="field">
          <span className="field-label">导出目录</span>
          <div className="input-row">
            <input
              className="input"
              value={exportDir}
              onChange={(e) => setExportDir(e.target.value)}
              placeholder="例如 D:\notes\claude-snippets"
              spellCheck={false}
            />
            <button className="btn" onClick={() => void exportSnippets()} disabled={busy !== null}>
              {busy === 'export' ? <Spinner /> : <Download size={15} />}
              导出恢复命令
            </button>
          </div>
          <span className="field-hint">
            会生成一个 Markdown 文件和一个 JSON 文件，每个会话一条可直接执行的恢复命令，可以逐条存为 Termius Snippet。不会修改 Termius 本身。
          </span>
        </label>
      </section>

      <div className="settings-save-row">
        <button className="btn btn-primary" onClick={() => void save()} disabled={busy !== null || !dirty}>
          {busy === 'save' ? <Spinner /> : <Save size={15} />}
          保存设置
        </button>
        {savedAt && !dirty && <span className="muted">已保存</span>}
      </div>

      <section className="settings-card">
        <div className="settings-card-head">
          <h2>索引与日志</h2>
          <button className="btn btn-small" onClick={() => setConfirmRebuild(true)} disabled={busy !== null}>
            <RefreshCw size={13} /> 重建索引
          </button>
        </div>
        <p className="settings-text">
          重建索引只会重新读取会话文件的元数据，速度比完整重新解析慢一点；不会删除原始 transcript，也不会清除手动标题、摘要、标签、归档或回收站。
        </p>
        <div className="logs-head">
          <h3>
            <ScrollText size={14} /> 最近日志
          </h3>
          <button className="link-btn" onClick={() => void loadLogs()} disabled={busy === 'logs'}>
            {busy === 'logs' ? <Spinner /> : <RefreshCw size={13} />} 刷新
          </button>
        </div>
        <div className="log-list">
          {logs === null ? (
            <div className="muted">正在读取日志…</div>
          ) : logs.length === 0 ? (
            <div className="muted">还没有日志。</div>
          ) : (
            logs.slice(0, 80).map((entry, i) => (
              <div className={cx('log-row', `log-${entry.level}`)} key={i}>
                <span className="log-time">{formatTime(entry.at)}</span>
                <span className="log-cat">{entry.category}</span>
                <span className="log-msg">{entry.message}</span>
              </div>
            ))
          )}
        </div>
      </section>

      <p className="local-note">所有会话、标题、摘要和标签默认只保存在这台电脑上。只有你点击“生成标题”或“生成摘要”时，对话摘录才会交给 Claude CLI 使用的模型服务商。没有遥测、云同步或自动上传。</p>

      {confirmRebuild && (
        <ConfirmDialog
          title="重建会话索引？"
          confirmLabel="开始重建"
          busy={busy === 'rebuild'}
          onCancel={() => setConfirmRebuild(false)}
          onConfirm={() => void rebuild()}
        >
          会清空解析出的索引并重新扫描会话文件。原始 transcript、手动内容、归档和回收站都不会被删除。
        </ConfirmDialog>
      )}
    </div>
  );
}
