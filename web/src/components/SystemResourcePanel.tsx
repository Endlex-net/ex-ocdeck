import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  ApiError,
  type SystemProcess,
  type SystemProcessCategory,
  type SystemProcessesResponse,
  type SystemProcessStatsResponse,
} from '../api';
import { MemoryTrendChart } from './MemoryTrendChart';
import { formatCPU, formatRSS } from './resource-format';

const REFRESH_INTERVAL_MS = 5000;
const GROUPS: { key: SystemProcessCategory; label: string; hint: string; empty: string; hideWhenEmpty?: boolean }[] = [
  { key: 'self', label: 'ocdeck 自身', hint: 'ocdeck server 进程', empty: '未上报 ocdeck server 进程。' },
  { key: 'lsp', label: '托管 LSP', hint: '由 ocdeck 进程池管理的 gopls', empty: '当前没有运行中的 gopls 进程。' },
  { key: 'opencode', label: '托管 opencode', hint: 'ocdeck 管理的 opencode service 与 CLI', empty: '未发现运行中的 opencode 进程。' },
  { key: 'shell', label: '托管 shell 命令', hint: 'opencode 启动的命令进程组', empty: '', hideWhenEmpty: true },
];
const INACTIVE_STATUSES = new Set(['not_running', 'not-started', 'not_started', 'stopped', 'exited']);

function statusLabel(status: string): string {
  const normalized = status.toLowerCase();
  if (normalized === 'running' || normalized === 'active') return '运行中';
  if (INACTIVE_STATUSES.has(normalized)) return '未运行';
  if (normalized === 'error' || normalized === 'failed') return '异常';
  return status || '未知';
}

function statusClass(status: string): string {
  const normalized = status.toLowerCase();
  if (normalized === 'running' || normalized === 'active') return 'resource-status-running';
  if (normalized === 'error' || normalized === 'failed') return 'resource-status-error';
  return 'resource-status-muted';
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) return '资源采集接口尚未接入。';
  return '读取资源占用失败，请稍后重试。';
}

function collectedTime(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}

export function SystemResourcePanel({
  loadProcesses = api.getSystemProcesses,
  loadStats = api.getSystemProcessStats,
}: {
  loadProcesses?: (signal?: AbortSignal) => Promise<SystemProcessesResponse>;
  loadStats?: (signal?: AbortSignal) => Promise<SystemProcessStatsResponse>;
}) {
  const [snapshot, setSnapshot] = useState<SystemProcessesResponse | null>(null);
  const [stats, setStats] = useState<SystemProcessStatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [manualBusy, setManualBusy] = useState(false);
  const [error, setError] = useState('');
  const mountedRef = useRef(true);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const refresh = useCallback((manual = false): Promise<void> => {
    if (inFlightRef.current) return inFlightRef.current;
    if (manual) setManualBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    const request = (async () => {
      try {
        const [processResult, statsResult] = await Promise.allSettled([
          loadProcesses(controller.signal),
          loadStats(controller.signal),
        ]);
        if (!mountedRef.current || controller.signal.aborted) return;
        if (processResult.status === 'fulfilled') {
          setSnapshot(processResult.value);
          setError('');
        } else {
          setError(errorMessage(processResult.reason));
        }
        // 趋势是辅助诊断：接口暂不可用或单次失败时保留旧数据，不影响进程表格。
        if (statsResult.status === 'fulfilled') setStats(statsResult.value);
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          if (manual) setManualBusy(false);
        }
        inFlightRef.current = null;
      }
    })();
    inFlightRef.current = request;
    return request;
  }, [loadProcesses, loadStats]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState !== 'hidden') void refresh();
    };
    tick();
    const timer = window.setInterval(tick, REFRESH_INTERVAL_MS);
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'hidden') tick();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      abortRef.current?.abort();
    };
  }, [refresh]);

  const processes = snapshot?.processes ?? [];
  const activeCount = processes.filter((process) => process.pid > 0 && !INACTIVE_STATUSES.has(process.status.toLowerCase())).length;
  const totalRSS = processes.reduce((sum, process) => sum + (Number.isFinite(process.rssBytes) && process.rssBytes > 0 ? process.rssBytes : 0), 0);
  const totalCPU = processes.reduce((sum, process) => sum + (Number.isFinite(process.cpuPercent) && process.cpuPercent > 0 ? process.cpuPercent : 0), 0);

  return (
    <section className="od-card resource-panel" aria-labelledby="resource-panel-title">
      <div className="od-card-head resource-head">
        <div>
          <h2 id="resource-panel-title">进程资源</h2>
          <p className="muted resource-description">查看 ocdeck 自身及其托管的 LSP、opencode 进程和 shell 命令的内存与 CPU 占用。</p>
        </div>
        <button
          type="button"
          className="btn btn-small"
          disabled={loading || manualBusy}
          onClick={() => void refresh(true)}
        >
          {manualBusy ? '刷新中…' : '立即刷新'}
        </button>
      </div>
      <div className="resource-meta muted">
        <span>每 5 秒自动刷新</span>
        {snapshot && <span>采集于 {collectedTime(snapshot.collectedAt)}</span>}
      </div>
      {error && (
        <div className={snapshot ? 'resource-notice' : 'od-alert od-alert-danger'} role="alert">
          {snapshot ? `刷新失败，当前显示上次采集结果。${error}` : error}
        </div>
      )}
      {loading && <div className="od-empty">正在读取进程资源…</div>}
      {!loading && snapshot && (
        <>
          <div className="resource-summary" aria-label="当前资源合计">
            <div className="resource-summary-primary">
              <span className="resource-summary-label">当前总内存</span>
              <strong className="resource-summary-value">{formatRSS(totalRSS)}</strong>
            </div>
            <dl className="resource-summary-secondary">
              <div>
                <dt>运行中进程</dt>
                <dd>{activeCount} 个</dd>
              </div>
              <div>
                <dt>CPU 合计</dt>
                <dd>{formatCPU(totalCPU)}</dd>
              </div>
            </dl>
          </div>
          <MemoryTrendChart stats={stats} />
          <div className="resource-table-wrap">
            <table className="resource-table">
              <thead>
                <tr>
                  <th scope="col">进程</th>
                  <th scope="col">PID</th>
                  <th scope="col">RSS 内存</th>
                  <th scope="col">CPU</th>
                  <th scope="col">状态</th>
                </tr>
              </thead>
              <tbody>
                {GROUPS.map((group) => {
                  const rows = processes.filter((process) => process.category === group.key);
                  if (group.hideWhenEmpty && rows.length === 0) return null;
                  return (
                    <GroupRows key={group.key} label={group.label} hint={group.hint} empty={group.empty} rows={rows} />
                  );
                })}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row" colSpan={2}>全部相关进程合计（{activeCount} 个进程）</th>
                  <td className="resource-number">{formatRSS(totalRSS)}</td>
                  <td className="resource-number">{formatCPU(totalCPU)}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="resource-footnote muted">RSS 为常驻内存；CPU 合计为各进程上报值相加，多核环境下可能超过 100%。</p>
        </>
      )}
    </section>
  );
}

function GroupRows({ label, hint, empty, rows }: { label: string; hint: string; empty: string; rows: SystemProcess[] }) {
  return (
    <>
      <tr className="resource-group-row">
        <th scope="rowgroup" colSpan={5}>
          <span>{label}</span>
          <span className="resource-group-hint">{hint}</span>
        </th>
      </tr>
      {rows.length === 0 ? (
        <tr className="resource-empty-row"><td colSpan={5}>{empty}</td></tr>
      ) : rows.map((process) => {
        const inactive = INACTIVE_STATUSES.has(process.status.toLowerCase());
        const isShell = process.category === 'shell';
        const displayName = isShell ? process.name.replace(/^shell:\s*/, '') : process.name;
        return (
          <tr key={`${process.category}:${process.name}:${process.pid}`}>
            <th
              scope="row"
              className={isShell ? 'resource-process-name resource-command-name' : 'resource-process-name'}
              title={isShell ? displayName : undefined}
            >
              {displayName}
            </th>
            <td className="resource-number">{!inactive && process.pid > 0 ? process.pid : '—'}</td>
            <td className="resource-number">{inactive ? '—' : formatRSS(process.rssBytes)}</td>
            <td className="resource-number">{inactive ? '—' : formatCPU(process.cpuPercent)}</td>
            <td><span className={`resource-status ${statusClass(process.status)}`}>{statusLabel(process.status)}</span></td>
          </tr>
        );
      })}
    </>
  );
}
