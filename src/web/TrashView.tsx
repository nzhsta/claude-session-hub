import { useCallback, useEffect, useState } from 'react';
import { RotateCcw, Trash2 } from 'lucide-react';
import type { TrashItem } from '../shared/types';
import { api } from './api';
import { ConfirmDialog, EmptyState, formatBytes, formatDate, Spinner } from './ui';

export function TrashView({
  onChanged,
  notify,
}: {
  onChanged: () => void;
  notify: (text: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'purge'; item: TrashItem } | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await api.trash();
      setItems(result.items);
    } catch (err) {
      notify((err as Error).message, 'error');
      setItems([]);
    }
  }, [notify]);

  useEffect(() => {
    void load();
  }, [load]);

  const restore = async (item: TrashItem) => {
    setBusy(item.id);
    try {
      await api.restore(item.id);
      notify('会话已恢复到原来的位置，稍后会重新出现在列表中', 'success');
      await load();
      onChanged();
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const purge = async () => {
    if (!confirm) return;
    setBusy(confirm.item.id);
    try {
      await api.purge(confirm.item.id);
      notify('已永久删除', 'success');
      setConfirm(null);
      await load();
    } catch (err) {
      notify((err as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="page">
      <div className="page-heading">
        <div>
          <h1>回收站</h1>
          <p>删除的会话会先放在这里，保留期内可以恢复。到期后自动永久删除。</p>
        </div>
      </div>

      {items === null ? (
        <div className="loading-block">
          <Spinner size={20} /> 正在读取回收站…
        </div>
      ) : items.length === 0 ? (
        <EmptyState icon={<Trash2 size={28} />} title="回收站是空的">
          删除的会话会出现在这里。
        </EmptyState>
      ) : (
        <div className="trash-list">
          {items.map((item) => (
            <div className="trash-item" key={item.id}>
              <div className="trash-main">
                <div className="trash-title">{item.title}</div>
                <div className="trash-meta">
                  <span className="mono ellipsis" title={item.projectDir}>{item.projectDir}</span>
                  <span>删除于 {formatDate(item.deletedAt)}</span>
                  <span>{formatBytes(item.sizeBytes)}</span>
                  <span>保留至 {formatDate(item.expiresAt)}</span>
                </div>
              </div>
              <div className="trash-actions">
                <button className="btn btn-small" onClick={() => void restore(item)} disabled={busy !== null}>
                  {busy === item.id ? <Spinner /> : <RotateCcw size={13} />}
                  恢复
                </button>
                <button className="btn btn-small btn-ghost danger-text" onClick={() => setConfirm({ kind: 'purge', item })} disabled={busy !== null}>
                  永久删除
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {confirm && (
        <ConfirmDialog
          title="永久删除这个会话？"
          confirmLabel="永久删除"
          danger
          busy={busy !== null}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void purge()}
        >
          <p>“{confirm.item.title}”的会话文件和伴随数据会从回收站中彻底删除，无法再恢复。</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
