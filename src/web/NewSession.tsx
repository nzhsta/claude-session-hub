import { useEffect, useState } from 'react';
import { CheckCircle2, FolderOpen, FolderSearch, GitBranch, Info, Terminal, XCircle } from 'lucide-react';
import type { AppConfig, FolderValidation } from '../shared/types';
import { api, ApiError, copyText, isWindowsClient } from './api';
import { cx, Modal, Notice, Spinner } from './ui';

export function NewSession({
  open,
  config,
  platform,
  onClose,
  onCreated,
  notify,
  onTermiusSetup,
}: {
  open: boolean;
  config: AppConfig;
  platform: string;
  onTermiusSetup: () => void;
  onClose: () => void;
  onCreated: () => void;
  notify: (text: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const [dir, setDir] = useState('');
  const [validation, setValidation] = useState<FolderValidation | null>(null);
  const [validating, setValidating] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [tags, setTags] = useState('');
  const [busy, setBusy] = useState<'pick' | 'check' | 'copy' | 'termius' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setDir('');
    setValidation(null);
    setPrompt('');
    setTags('');
    setError(null);
    setBusy(null);
  }, [open]);

  if (!open) return null;

  const check = async (target = dir) => {
    if (!target.trim()) {
      setError('请先选择或填写项目文件夹。');
      return null;
    }
    setValidating(true);
    setError(null);
    try {
      const result = await api.validateDir(target);
      setValidation(result);
      setDir(result.path);
      return result;
    } catch (err) {
      setError((err as Error).message);
      return null;
    } finally {
      setValidating(false);
    }
  };

  const browse = async () => {
    setBusy('pick');
    setError(null);
    try {
      const result = await api.pickDir();
      if (result.path) {
        setDir(result.path);
        setValidation(null);
        await check(result.path);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const launch = async (mode: 'copy' | 'termius') => {
    let v = validation;
    if (!v || v.path.toLowerCase() !== dir.trim().toLowerCase()) v = await check();
    if (!v) return;
    if (!v.exists || !v.isDirectory || !v.writable || v.problem) {
      setError(v.problem || '这个文件夹不能用来新建会话。');
      return;
    }
    setBusy(mode);
    setError(null);
    try {
      const tagList = tags.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
      const result = await api.startNew({ dir: v.path, prompt, tags: tagList, mode });
      if (mode === 'copy') {
        const ok = await copyText(isWindowsClient ? result.commands.powershell : result.commands.posix);
        if (ok) notify('已复制新建会话命令，粘贴到终端执行即可', 'success');
        else notify('命令已生成，但浏览器没能写入剪贴板。', 'error');
      } else {
        notify(result.message, 'success');
      }
      onCreated();
      onClose();
    } catch (err) {
      if (mode === 'termius' && err instanceof ApiError && err.status === 409 && err.message.includes('Termius')) {
        onTermiusSetup();
      } else {
        setError((err as Error).message);
      }
    } finally {
      setBusy(null);
    }
  };

  const valid = validation && validation.exists && validation.isDirectory && validation.writable && !validation.problem;
  const stale = validation && validation.path.toLowerCase() !== dir.trim().toLowerCase();

  return (
    <Modal title="新建会话" onClose={busy ? () => {} : onClose} width={580}>
      <div className="modal-body new-session">
        <p className="modal-lead">选择本机上的项目文件夹，Claude Code 会在那里开启一段新会话。</p>

        <label className="field">
          <span className="field-label">项目文件夹</span>
          <div className="input-row">
            <input
              className="input"
              value={dir}
              onChange={(e) => {
                setDir(e.target.value);
                setValidation(null);
              }}
              onBlur={() => dir.trim() && !validation && void check()}
              onKeyDown={(e) => e.key === 'Enter' && void check()}
              placeholder="例如 D:\workspace\my-project"
              spellCheck={false}
            />
            <button className="btn" onClick={() => void browse()} disabled={busy !== null}>
              {busy === 'pick' ? <Spinner /> : <FolderSearch size={15} />}
              选择…
            </button>
            <button className="btn btn-ghost" onClick={() => void check()} disabled={validating || !dir.trim() || busy !== null}>
              {validating ? <Spinner /> : '检查'}
            </button>
          </div>
        </label>

        {config.recentDirs.length > 0 && (
          <div className="recent-dirs">
            <span className="field-label">最近使用</span>
            <div className="recent-list">
              {config.recentDirs.slice(0, 5).map((recent) => (
                <button
                  key={recent}
                  className={cx('recent-chip', dir === recent && 'active')}
                  title={recent}
                  onClick={() => {
                    setDir(recent);
                    setValidation(null);
                    void check(recent);
                  }}
                >
                  <FolderOpen size={13} />
                  <span>{recent}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {stale && <p className="field-hint">路径改过了，启动前会重新检查。</p>}
        {validation && !stale && (
          <div className={cx('validation-card', valid ? 'ok' : 'bad')}>
            <div className="validation-row">
              {validation.exists && validation.isDirectory ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
              <span>{validation.exists ? (validation.isDirectory ? '文件夹存在' : '这不是文件夹') : '文件夹不存在或无法访问'}</span>
            </div>
            {validation.exists && validation.isDirectory && (
              <div className="validation-row">
                {validation.writable ? <CheckCircle2 size={15} /> : <XCircle size={15} />}
                <span>{validation.writable ? '可以读写' : '当前用户不可写'}</span>
              </div>
            )}
            {valid && (
              <div className="validation-row neutral">
                <GitBranch size={15} />
                <span>
                  {validation.isGit
                    ? `位于 Git 仓库中${validation.gitRoot && validation.gitRoot !== validation.path ? `（仓库根目录：${validation.gitRoot}）` : ''}`
                    : '不是 Git 仓库（不影响使用）'}
                </span>
              </div>
            )}
            {valid && validation.knownSessions > 0 && (
              <div className="validation-row neutral">
                <Info size={15} />
                <span>这个目录已有 {validation.knownSessions} 个历史会话，新建后会出现在同一项目下。</span>
              </div>
            )}
          </div>
        )}

        <label className="field">
          <span className="field-label">
            初始任务 <span className="optional">可选</span>
          </span>
          <textarea
            className="textarea"
            rows={3}
            value={prompt}
            maxLength={4000}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="例如：修复支付回调偶尔超时的问题。填写后会作为 Claude 的第一条消息。"
          />
        </label>

        <label className="field">
          <span className="field-label">
            标签 <span className="optional">可选，用逗号分隔</span>
          </span>
          <input
            className="input"
            value={tags}
            maxLength={200}
            onChange={(e) => setTags(e.target.value)}
            placeholder="例如：支付，线上问题"
          />
        </label>

        {error && <Notice tone="error">{error}</Notice>}

        <div className="modal-actions">
          <button className="btn" onClick={() => void launch('copy')} disabled={busy !== null || (!valid && !stale)}>
            {busy === 'copy' ? <Spinner /> : <CheckCircle2 size={15} />}
            仅复制启动命令
          </button>
          <button
            className="btn btn-primary"
            onClick={() => void launch('termius')}
            disabled={busy !== null || (!valid && !stale) || platform !== 'win32'}
            title={
              platform !== 'win32'
                ? 'Termius 桥接目前仅支持 Windows，请使用复制命令'
                : '把启动命令交给 Termius 并唤起它；在 Termius 中按 Ctrl+L 打开本地终端就会自动开始'
            }
          >
            {busy === 'termius' ? <Spinner /> : <Terminal size={15} />}
            在 Termius 中开始
          </button>
        </div>
        <p className="modal-footnote">
          “仅复制”会把命令放入剪贴板，你在 Termius 中执行后，新会话才会出现在列表里。“在 Termius 中开始”需要先在设置里完成一次本地终端桥接；点击后在 Termius 按 Ctrl+L 即可。两个按钮都不会预先创建空记录；如果命令没有真正启动，就不会留下会话。
        </p>
      </div>
    </Modal>
  );
}
