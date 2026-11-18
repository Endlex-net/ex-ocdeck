import { AgentStatusBadge } from './AgentStatusBadge';

/** 导航条所需的只读呈现快照；任务解析、顺序和连接资格均由页面拥有。 */
export interface ParallelColumnNavigatorItem {
  taskID: string;
  /** missing/unresolved 占位可传空串，此时展示 taskID。 */
  taskName: string;
  projectName?: string;
  agentStatus?: string;
  attentionCount?: number;
  /** 非 active、missing、unresolved 等不可用原因；存在时同时标记不可用视觉态。 */
  unavailableLabel?: string;
}

export interface ParallelColumnNavigationTarget {
  /** 在配置 columns 中的零基位置。 */
  index: number;
  taskID: string;
}

export type ParallelColumnNavigate = (target: ParallelColumnNavigationTarget) => void;

interface ParallelColumnNavigatorBaseProps {
  /** 按配置顺序传入全部栏位，包括 missing/non-active/unresolved 占位。 */
  items: readonly ParallelColumnNavigatorItem[];
  /** 受控的零基导航位置。桌面是导航/播报位置，窄屏是当前可见栏位置。 */
  position: number;
}

export type ParallelColumnNavigatorProps = ParallelColumnNavigatorBaseProps &
  (
    | {
        mode: 'desktop';
        /** 父级只更新内存导航位置并横向 scrollTo；不得写 currentTaskID 或聚焦终端。 */
        onDesktopNavigate: ParallelColumnNavigate;
        onNarrowSelect?: never;
      }
    | {
        mode: 'narrow';
        onDesktopNavigate?: never;
        /** 父级选择 currentTaskID；不得在此回调中自动聚焦终端。 */
        onNarrowSelect: ParallelColumnNavigate;
      }
  );

const AGENT_LABEL: Record<string, string> = {
  idle: '空闲',
  busy: '工作中',
  retry: '重试中',
};

function itemAccessibleName(item: ParallelColumnNavigatorItem, index: number, count: number): string {
  const parts = [`第 ${index + 1} 栏，共 ${count} 栏`, item.taskName || item.taskID];
  if (item.projectName) parts.push(item.projectName);
  if ((item.attentionCount ?? 0) > 0) parts.push(`${item.attentionCount} 个待处理请求`);
  else if (item.agentStatus && AGENT_LABEL[item.agentStatus]) parts.push(AGENT_LABEL[item.agentStatus]);
  if (item.unavailableLabel) parts.push(item.unavailableLabel);
  return parts.join('，');
}

/**
 * 常驻栏位导航。组件不读取断点、不持有业务状态，也不直接滚动、选栏或聚焦：
 * desktop 与 narrow 使用不同的受控回调，由页面执行各自唯一允许的副作用。
 */
export function ParallelColumnNavigator(props: ParallelColumnNavigatorProps) {
  const { items, position, mode } = props;
  const count = items.length;
  const currentIndex = count === 0 ? -1 : Math.min(count - 1, Math.max(0, position));

  const requestNavigation = (index: number) => {
    const item = items[index];
    if (!item) return;
    const target = { index, taskID: item.taskID };
    if (mode === 'desktop') props.onDesktopNavigate(target);
    else props.onNarrowSelect(target);
  };

  return (
    <nav className="parallel-column-navigator" aria-label="并行工作栏" data-mode={mode}>
      <div className="parallel-column-navigator-controls">
        <button
          type="button"
          className="parallel-column-navigator-step parallel-column-navigator-previous"
          aria-label="上一工作栏"
          title="上一工作栏"
          disabled={currentIndex <= 0}
          onClick={() => requestNavigation(currentIndex - 1)}
        >
          <span aria-hidden>←</span>
          <span>上一栏</span>
        </button>
        <span
          className="parallel-column-navigator-position"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          <span className="parallel-column-navigator-position-label">当前位置 / 总数</span>
          <strong>{currentIndex < 0 ? `0 / ${count}` : `${currentIndex + 1} / ${count}`}</strong>
        </span>
        <button
          type="button"
          className="parallel-column-navigator-step parallel-column-navigator-next"
          aria-label="下一工作栏"
          title="下一工作栏"
          disabled={currentIndex < 0 || currentIndex >= count - 1}
          onClick={() => requestNavigation(currentIndex + 1)}
        >
          <span>下一栏</span>
          <span aria-hidden>→</span>
        </button>
      </div>

      <ol className="parallel-column-navigator-list" aria-label="全部工作栏">
        {count === 0 ? (
          <li className="parallel-column-navigator-empty">尚未配置工作栏</li>
        ) : (
          items.map((item, index) => {
            const current = index === currentIndex;
            const attentionCount = item.attentionCount ?? 0;
            return (
              <li className="parallel-column-navigator-item" key={item.taskID}>
                <button
                  type="button"
                  className="parallel-column-navigator-button"
                  data-unavailable={item.unavailableLabel ? 'true' : undefined}
                  aria-current={current ? 'location' : undefined}
                  aria-label={itemAccessibleName(item, index, count)}
                  title={itemAccessibleName(item, index, count)}
                  onClick={() => requestNavigation(index)}
                >
                  <span className="parallel-column-navigator-index" aria-hidden>
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <span className="parallel-column-navigator-identity">
                    <strong className="parallel-column-navigator-task">{item.taskName || item.taskID}</strong>
                    <span className="parallel-column-navigator-project">{item.projectName || item.taskID}</span>
                  </span>
                  <span className="parallel-column-navigator-state">
                    {item.unavailableLabel ? (
                      <span className="parallel-column-navigator-unavailable">{item.unavailableLabel}</span>
                    ) : (
                      <AgentStatusBadge agentStatus={item.agentStatus} attentionCount={attentionCount} />
                    )}
                    {attentionCount > 0 && (
                      <span className="parallel-column-navigator-attention" aria-hidden>
                        {attentionCount}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            );
          })
        )}
      </ol>
    </nav>
  );
}
