import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, CircleDot, Clock3, LoaderCircle, PencilLine, Sparkles } from 'lucide-react';
import type { SessionItem } from '../shared/types';

export function cx(...parts: (string | false | null | undefined)[]) {
  return parts.filter(Boolean).join(' ');
}

export function formatRelative(ms: number) {
  if (!ms) return '—';
  const diff = Date.now() - ms;
  if (diff < 0) return formatDate(ms);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  return formatDate(ms);
}

export function formatDate(ms: number) {
  if (!ms) return '—';
  const d = new Date(ms);
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${sameYear ? '' : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatTime(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function Highlight({ text, query }: { text: string; query: string }) {
  const terms = useMemo(() => query.toLowerCase().split(/\s+/).filter(Boolean), [query]);
  if (!text) return null;
  if (terms.length === 0) return <>{text}</>;
  const unique = [...new Set(terms)].sort((a, b) => b.length - a.length);
  try {
    const re = new RegExp(`(${unique.map(escapeRegExp).join('|')})`, 'gi');
    const parts = text.split(re);
    return (
      <>
        {parts.map((part, i) =>
          unique.includes(part.toLowerCase()) ? <mark key={i}>{part}</mark> : <span key={i}>{part}</span>,
        )}
      </>
    );
  } catch {
    return <>{text}</>;
  }
}

export const OUTCOME_LABEL: Record<string, string> = {
  completed: '已完成',
  in_progress: '进行中',
  interrupted: '已中断',
  needs_confirmation: '待确认',
};

export function statusLabel(item: Pick<SessionItem, 'status' | 'health'>) {
  if (item.status === 'running') return '运行中';
  if (item.status === 'issue') return item.health === 'orphan' ? '孤立' : '异常';
  if (item.status === 'archived') return '已归档';
  return '可恢复';
}

export function StatusPill({ item }: { item: Pick<SessionItem, 'status' | 'health'> }) {
  const label = statusLabel(item);
  const icon =
    item.status === 'running' ? (
      <span className="pulse-dot" />
    ) : item.status === 'issue' ? (
      <AlertTriangle size={12} />
    ) : item.status === 'archived' ? (
      <Clock3 size={12} />
    ) : (
      <CheckCircle2 size={12} />
    );
  return (
    <span className={cx('pill', `pill-${item.status}`, item.status === 'issue' && `health-${item.health}`)}>
      {icon}
      {label}
    </span>
  );
}

export function SourceHint({ item }: { item: SessionItem }) {
  if (item.titleSource === 'manual') {
    return (
      <span className="source-hint" title="手动设置的标题">
        <PencilLine size={11} /> 手动
      </span>
    );
  }
  if (item.titleSource === 'ai') {
    return (
      <span className="source-hint" title="由 Claude 生成的标题">
        <Sparkles size={11} /> AI
      </span>
    );
  }
  return null;
}

export function Spinner({ size = 14 }: { size?: number }) {
  return <LoaderCircle size={size} className="spin" aria-hidden />;
}

export function Modal({
  title,
  children,
  onClose,
  width = 480,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  width?: number;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" style={{ maxWidth: width }} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  title,
  children,
  confirmLabel = '确认',
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  children: ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal title={title} onClose={busy ? () => {} : onCancel} width={460}>
      <div className="modal-body confirm-body">{children}</div>
      <div className="modal-foot">
        <button className="btn" onClick={onCancel} disabled={busy}>
          取消
        </button>
        <button className={cx('btn', danger ? 'btn-danger' : 'btn-primary')} onClick={onConfirm} disabled={busy}>
          {busy && <Spinner />}
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
}

export function EmptyState({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-icon">{icon}</div>
      <h3>{title}</h3>
      {children && <div className="empty-text">{children}</div>}
    </div>
  );
}

export function Notice({ tone = 'info', children }: { tone?: 'info' | 'warn' | 'error' | 'success'; children: ReactNode }) {
  return (
    <div className={cx('notice', `notice-${tone}`)}>
      {tone === 'warn' || tone === 'error' ? <AlertTriangle size={15} /> : <CircleDot size={15} />}
      <div>{children}</div>
    </div>
  );
}

export interface ToastMessage {
  id: number;
  tone: 'info' | 'success' | 'error';
  text: string;
}
