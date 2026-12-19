import { useEffect, useState } from 'react';
import { ArrowRight, Check, CheckCircle2, ClipboardCopy, ExternalLink, ShieldCheck, Terminal } from 'lucide-react';
import type { TermiusInfo } from '../shared/types';
import { api, copyText } from './api';
import { cx, Modal, Notice, Spinner } from './ui';

export function TermiusGuide({
  open,
  onClose,
  onConfigured,
  notify,
}: {
  open: boolean;
  onClose: () => void;
  onConfigured: () => void;
  notify: (text: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const [info, setInfo] = useState<TermiusInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'copy' | 'open' | 'mark' | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    setInfo(null);
    setLoadError(null);
    setCopied(false);
    let alive = true;
    api
      .termiusInfo()
      .then((result) => {
        if (alive) setInfo(result);
      })
      .catch((err) => {
        if (alive) setLoadError((err as Error).message);
      });
    return () => {
      alive = false;
    };
  }, [open]);

  if (!open) return null;

  const copyPath = async () => {
    if (!info?.bridgePath) return false;
    const ok = await copyText(info.bridgePath);
    if (ok) {
      setCopied(true);
      notify('启动器路径已复制', 'success');
    } else {
      notify('浏览器不允许写剪贴板，请手动选中路径复制。', 'error');
    }
    return ok;
  };

  const copyAndOpen = async () => {
    setBusy('copy');
    try {
      await copyPath();
      await api.openTermiusApp();
      notify('已唤起 Termius，请按下面的第 2 步设置', 'info');
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const openTermius = async () => {
    setBusy('open');
    try {
      await api.openTermiusApp();
      notify('已唤起 Termius', 'info');
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const markDone = async () => {
    setBusy('mark');
    try {
      await api.markTermiusConfigured(true);
      notify('设置好了。以后直接点击“在 Termius 中打开”，会自动切到 Termius 并新建本地终端。', 'success');
      onConfigured();
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal title="把会话打开到 Termius" width={680} onClose={busy ? () => {} : onClose}>
      <div className="modal-body guide-body">
        <p className="modal-lead">
          只需要设置一次。完成以后，点击“在 Termius 中打开”，应用会唤起 Termius
          并自动新建一个本地终端，Claude 会话会直接在里面运行。如果 Termius 没有切到前台，按一下
          <kbd>Ctrl</kbd>+<kbd>L</kbd> 也可以。
        </p>

        <div className="guide-flow" aria-label="使用流程">
          <div className="guide-flow-node">
            <span>01</span>
            <strong>点按钮</strong>
            <small>唤起 Termius</small>
          </div>
          <ArrowRight size={15} />
          <div className="guide-flow-node">
            <span>02</span>
            <strong>自动开终端</strong>
            <small>没成功时按 Ctrl+L</small>
          </div>
          <ArrowRight size={15} />
          <div className="guide-flow-node">
            <span>03</span>
            <strong>进入会话</strong>
            <small>命令自动执行</small>
          </div>
        </div>

        {loadError && <Notice tone="error">{loadError}</Notice>}
        {!info && !loadError && (
          <div className="guide-loading">
            <Spinner size={18} /> 正在准备启动器…
          </div>
        )}
        {info?.problem && <Notice tone="warn">{info.problem}</Notice>}

        {info && (
          <>
            <section className="guide-step">
              <div className="guide-step-num">1</div>
              <div className="guide-step-body">
                <h3>复制启动器路径</h3>
                <p>
                  这个程序用来让 Termius 的“本地终端”先经过会话中心。没有待打开会话时，它启动的就是普通
                  PowerShell，不影响平时使用。
                </p>
                <div className="guide-path">
                  <code>{info.bridgePath || '启动器不可用'}</code>
                  <button className="btn btn-small" onClick={() => void copyPath()} disabled={!info.bridgePath || busy !== null}>
                    {copied ? <Check size={13} /> : <ClipboardCopy size={13} />}
                    {copied ? '已复制' : '复制'}
                  </button>
                </div>
                <div className="guide-step-actions">
                  <button className="btn btn-primary" onClick={() => void copyAndOpen()} disabled={!info.installed || !info.bridgePath || busy !== null}>
                    {busy === 'copy' ? <Spinner /> : <ExternalLink size={15} />}
                    复制路径并打开 Termius
                  </button>
                  <span className="field-hint">路径已经复制后，直接去 Termius 操作即可。</span>
                </div>
              </div>
            </section>

            <section className="guide-step">
              <div className="guide-step-num">2</div>
              <div className="guide-step-body">
                <h3>在 Termius 里找到“本地终端路径”</h3>
                <ol className="guide-list">
                  <li>
                    打开 Termius 设置：左下角的齿轮图标，或顶部菜单 <b>Termius → Settings</b>。
                  </li>
                  <li>
                    进入 <b>Terminal</b>（中文界面叫“终端”）。
                  </li>
                  <li>
                    找到 <b>Local Terminal Path</b>（中文界面叫“本地终端路径”）。点开它现在的值（通常是 PowerShell），
                    <b>按 Ctrl+V 把刚复制的路径粘贴进去</b>；下拉列表里会出现这个新路径，点选它。
                  </li>
                  <li>关闭设置页面，Termius 会自动保存。</li>
                </ol>
                <div className="guide-actions-row">
                  <button className="btn btn-small" onClick={() => void openTermius()} disabled={!info.installed || busy !== null}>
                    {busy === 'open' ? <Spinner /> : <Terminal size={13} />}
                    我的 Termius 还没打开
                  </button>
                </div>
              </div>
            </section>

            <section className="guide-step">
              <div className="guide-step-num">3</div>
              <div className="guide-step-body">
                <h3>回到这里确认</h3>
                <p>只需要确认这一次。以后点击按钮会自动切到 Termius 并打开本地终端；如果没有切过去，按一下 Ctrl+L。</p>
                <button className="btn btn-primary" onClick={() => void markDone()} disabled={!info.bridgePath || busy !== null}>
                  {busy === 'mark' ? <Spinner /> : <CheckCircle2 size={15} />}
                  我已设置好，启用
                </button>
              </div>
            </section>

            <div className="guide-alternative">
              <div>
                <strong>不想做这个设置？</strong>
                <p>
                  也完全可以不用它：在会话详情点“复制恢复命令”，然后在 Termius 里按 <kbd>Ctrl</kbd>+<kbd>L</kbd>
                  打开本地终端，粘贴并回车。这条路不需要改 Termius 的任何设置。
                </p>
              </div>
            </div>

            <div className="guide-safety">
              <ShieldCheck size={15} />
              <span>
                这个设置只改变“Termius 的本地终端由哪个程序启动”。你的账号、主机、密钥和 Snippet
                都不会被修改。想恢复原样，把 Local Terminal Path 改回 <code>powershell.exe</code> 即可。
              </span>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
