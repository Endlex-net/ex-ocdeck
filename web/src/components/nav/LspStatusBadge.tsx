import { useEffect, useState } from 'react';
import { api } from '../../api';
import type { LspStatusResponse } from '../../types';

/** 面板激活期间的状态轮询周期；navigate 完成后由调用方经 refreshSeq 另行立即补拉。 */
export const LSP_STATUS_POLL_MS = 5000;

const LABEL: Record<LspStatusResponse['status'], string> = {
  idle: 'LSP 未启动',
  warming: 'LSP 启动中…',
  ready: 'LSP 就绪',
  unavailable: 'LSP 不可用',
};

/** diff 区右下角语义索引状态灯：仅展示不交互；首个响应前不渲染，轮询失败保留上一次状态。
 *  调用方须以 taskID 作为 key 重挂载，切任务即清空状态。 */
export function LspStatusBadge({
  taskID,
  active,
  refreshSeq,
}: {
  taskID: string;
  active: boolean;
  refreshSeq: number;
}) {
  const [status, setStatus] = useState<LspStatusResponse | null>(null);

  useEffect(() => {
    if (!active) return;
    let inflight: AbortController | null = null;
    const pull = () => {
      inflight?.abort();
      const ctrl = new AbortController();
      inflight = ctrl;
      api.lspStatus(taskID, ctrl.signal).then(
        (r) => {
          if (!ctrl.signal.aborted) setStatus(r);
        },
        () => {
          // 状态灯是增强信息，失败不打断阅读
        },
      );
    };
    pull();
    const timer = setInterval(pull, LSP_STATUS_POLL_MS);
    return () => {
      clearInterval(timer);
      inflight?.abort();
    };
  }, [active, taskID, refreshSeq]);

  if (!status) return null;
  const tip = status.status === 'unavailable' ? [status.detail, status.installHint].filter(Boolean).join('\n') : '';
  return (
    <div className={`lsp-status lsp-status-${status.status}`} title={tip || undefined} role="status">
      <span className="lsp-status-dot" aria-hidden />
      <span>{LABEL[status.status]}</span>
    </div>
  );
}
