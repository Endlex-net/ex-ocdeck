import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { AgentStatusBadge } from './AgentStatusBadge';
import { isUsableFocusTarget } from './parallel-popover';

/** 当前项与列表可视边缘的最小内边距（px）。 */
const CURRENT_INSET_PX = 8;
const NO_ACTIVE_ITEMS: readonly ParallelColumnNavigatorItem[] = [];
/** 空态弹层与视口顶部的最小距离（px）。 */
const EMPTY_POPOVER_TOP_MARGIN_PX = 8;
/** 空态弹层可用高度由页面布局测得并写入此变量；CSS 以 min() 与既有视口上限取较小值。 */
const EMPTY_POPOVER_AVAILABLE_HEIGHT = '--parallel-empty-popover-available-height';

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
  /** 当前不在桌面可视区域内的栏位；用于屏外计数和弹层行标记。 */
  offscreenTaskIDs?: readonly string[];
  /** 打开导航时取消页面待消费的工作区焦点 intent。 */
  onOpen?: () => void;
  /** 全部活动任务的只读呈现项（页面派生）：配置栏的打开入口与「其他活动任务」均由此决定。 */
  activeItems?: readonly ParallelColumnNavigatorItem[];
  /** 打开任务工作台；父级只负责路由，不得写布局或焦点意图。 */
  onOpenWorkbench?: (taskID: string) => void;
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
    | {
        /** 空工作区：仅提供打开活动任务的入口，不渲染栏位控件。 */
        mode: 'empty';
        onDesktopNavigate?: never;
        onNarrowSelect?: never;
      }
  );

const AGENT_LABEL: Record<string, string> = {
  idle: '空闲',
  busy: '工作中',
  retry: '重试中',
};

function stateText(item: ParallelColumnNavigatorItem): string | undefined {
  if ((item.attentionCount ?? 0) > 0) return `${item.attentionCount} 个待处理请求`;
  return item.agentStatus ? AGENT_LABEL[item.agentStatus] : undefined;
}

function workbenchName(item: ParallelColumnNavigatorItem): string {
  return `打开任务工作台：${item.projectName || item.taskID} / ${item.taskName || item.taskID}`;
}

function itemAccessibleName(
  item: ParallelColumnNavigatorItem,
  index: number,
  count: number,
  offscreen: boolean,
): string {
  const parts = [`第 ${index + 1} 栏，共 ${count} 栏`, item.taskName || item.taskID];
  if (item.projectName) parts.push(item.projectName);
  const state = stateText(item);
  if (state) parts.push(state);
  if (item.unavailableLabel) parts.push(item.unavailableLabel);
  if (offscreen) parts.push('屏外');
  return parts.join('，');
}

/** 仅纵向调整弹层列表自身 scrollTop，使元素留出 CURRENT_INSET_PX 边距后进入可视区；已可见时不赋值。 */
function revealInList(list: HTMLElement, element: HTMLElement) {
  const view = list.getBoundingClientRect();
  const item = element.getBoundingClientRect();
  let next = list.scrollTop;
  if (item.top < view.top + CURRENT_INSET_PX) next -= view.top + CURRENT_INSET_PX - item.top;
  else if (item.bottom > view.bottom - CURRENT_INSET_PX) next += item.bottom - (view.bottom - CURRENT_INSET_PX);
  const clamped = Math.min(Math.max(0, list.scrollHeight - list.clientHeight), Math.max(0, next));
  // 直接设置滚动位置始终为即时行为，包括 prefers-reduced-motion: reduce。
  if (clamped !== list.scrollTop) list.scrollTop = clamped;
}

type NavigationTrigger = 'position' | 'offscreen';

/**
 * 常驻紧凑栏位导航。组件不读取断点、不持有业务状态，也不选栏或聚焦终端：
 * desktop 与 narrow 使用不同的受控回调，由页面执行各自唯一允许的业务副作用。
 * 唯一的表现层副作用：弹层打开时聚焦当前项，并仅调整本列表自身的 scrollTop；
 * 不使用 scrollIntoView，不触碰外层 .parallel-columns 或页面滚动。
 */
export function ParallelColumnNavigator(props: ParallelColumnNavigatorProps) {
  const { items, position, mode, offscreenTaskIDs = [], onOpen, onOpenWorkbench } = props;
  const activeItems = props.activeItems ?? NO_ACTIVE_ITEMS;
  const count = items.length;
  const currentIndex = count === 0 ? -1 : Math.min(count - 1, Math.max(0, position));
  const currentTaskID = items[currentIndex]?.taskID;
  const offscreen = new Set(offscreenTaskIDs);
  const offscreenCount = items.reduce((total, item) => total + (offscreen.has(item.taskID) ? 1 : 0), 0);
  const configuredIDs = new Set(items.map((item) => item.taskID));
  const otherActive = activeItems.filter((item) => !configuredIDs.has(item.taskID));
  const activeKey = activeItems.map((item) => item.taskID).join('\n');
  const [open, setOpen] = useState(false);
  const [openTrigger, setOpenTrigger] = useState<NavigationTrigger>('position');
  const [openRevision, setOpenRevision] = useState(0);
  const rootRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const positionTriggerRef = useRef<HTMLButtonElement>(null);
  const offscreenTriggerRef = useRef<HTMLButtonElement>(null);
  /** 弹层内最近获得焦点的行 taskID；行被移除导致焦点丢失时用于回落。 */
  const focusRowRef = useRef<string | undefined>(undefined);
  const popoverID = `${useId()}-parallel-column-navigation`;

  const triggerRef = (trigger: NavigationTrigger) =>
    trigger === 'position' ? positionTriggerRef : offscreenTriggerRef;

  const closePopover = (restoreFocus: boolean) => {
    setOpen(false);
    focusRowRef.current = undefined;
    if (!restoreFocus) return;
    const origin = triggerRef(openTrigger).current;
    const position = positionTriggerRef.current;
    if (isUsableFocusTarget(origin)) origin?.focus({ preventScroll: true });
    else if (isUsableFocusTarget(position)) position?.focus({ preventScroll: true });
  };

  const openPopover = (trigger: NavigationTrigger) => {
    if (!open) onOpen?.();
    setOpenTrigger(trigger);
    setOpen(true);
    // 同一弹层由另一个入口重新打开时，也重新定位当前项；没有定时器或异步焦点归还。
    setOpenRevision((revision) => revision + 1);
  };

  const togglePopover = (trigger: NavigationTrigger) => {
    if (open && openTrigger === trigger) closePopover(false);
    else openPopover(trigger);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const list = listRef.current;
    const target =
      list?.querySelector<HTMLButtonElement>('[aria-current="location"]') ?? list?.querySelector<HTMLButtonElement>('button');
    target?.focus({ preventScroll: true });
  }, [open, openRevision]);

  // 活动集合变化使弹层内有焦点的行被移除时，焦点回落到同栏主按钮，否则到首个活动项或触发器；外部焦点不抢。
  useLayoutEffect(() => {
    const row = focusRowRef.current;
    const list = listRef.current;
    const focused = document.activeElement;
    const lost = !focused || focused === document.body || !focused.isConnected;
    if (!open || !list || row === undefined || !lost) return;
    focusRowRef.current = undefined;
    const sameRow = Array.from(list.querySelectorAll<HTMLElement>('[data-task-id]')).find(
      (el) => el.dataset.taskId === row,
    );
    const target =
      sameRow?.querySelector<HTMLElement>('.parallel-column-navigator-button') ??
      list.querySelector<HTMLElement>('.parallel-column-navigator-active') ??
      triggerRef('position').current;
    // 回落到列表内的行时只滚动本列表，使其可见；触发器位于列表外，无需滚动。
    if (target && list.contains(target)) revealInList(list, target);
    target?.focus({ preventScroll: true });
  }, [activeKey]);

  useLayoutEffect(() => {
    if (!open) return;
    const list = listRef.current;
    const current = list?.querySelector<HTMLElement>('[aria-current="location"]');
    if (!list || !current) return;
    revealInList(list, current);
  }, [open, openRevision, currentIndex, currentTaskID, mode]);

  // 空态弹层向上展开：可用高度 = 入口顶边 - 间距 - 视口顶部边距；仅写入自身 CSS 变量，不影响其他模式。
  useLayoutEffect(() => {
    const popover = popoverRef.current;
    const trigger = positionTriggerRef.current;
    if (!open || mode !== 'empty' || !popover || !trigger) return;
    const measure = () => {
      const gap = window.innerWidth <= 767 ? 4 : 6;
      const available = Math.max(0, trigger.getBoundingClientRect().top - gap - EMPTY_POPOVER_TOP_MARGIN_PX);
      popover.style.setProperty(EMPTY_POPOVER_AVAILABLE_HEIGHT, `${available}px`);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [open, openRevision, mode]);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsideInteraction = (event: Event) => {
      if (!rootRef.current?.contains(event.target as Node)) closePopover(false);
    };
    document.addEventListener('pointerdown', closeOnOutsideInteraction);
    document.addEventListener('mousedown', closeOnOutsideInteraction);
    document.addEventListener('focusin', closeOnOutsideInteraction);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideInteraction);
      document.removeEventListener('mousedown', closeOnOutsideInteraction);
      document.removeEventListener('focusin', closeOnOutsideInteraction);
    };
  }, [open, openTrigger]);

  const requestNavigation = (index: number) => {
    const item = items[index];
    if (!item) return;
    const target = { index, taskID: item.taskID };
    if (mode === 'desktop') props.onDesktopNavigate(target);
    else if (mode === 'narrow') props.onNarrowSelect(target);
  };

  const selectItem = (index: number) => {
    requestNavigation(index);
    closePopover(true);
  };

  /** 打开任务工作台：先关闭弹层且不归还位置触发器焦点，再交由父级路由。 */
  const openWorkbench = (taskID: string) => {
    closePopover(false);
    onOpenWorkbench?.(taskID);
  };

  const positionText = currentIndex < 0 ? `0 / ${count}` : `${currentIndex + 1} / ${count}`;
  const positionAccessibleName = `打开工作栏与活动任务，当前位置 ${positionText}`;
  const offscreenAccessibleName = `打开工作栏导航，${offscreenCount} 栏在屏外`;
  const entryAccessibleName = `打开活动任务列表，共 ${activeItems.length} 个`;

  return (
    <nav
      ref={rootRef}
      className="parallel-column-navigator"
      aria-label="并行工作栏"
      data-mode={mode}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open) {
          event.preventDefault();
          event.stopPropagation();
          closePopover(true);
        }
      }}
    >
      <div className="parallel-column-navigator-controls">
        {mode === 'empty' ? (
          <button
            ref={positionTriggerRef}
            type="button"
            className="parallel-column-navigator-entry"
            aria-label={entryAccessibleName}
            title={entryAccessibleName}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={popoverID}
            onClick={() => togglePopover('position')}
          >
            打开活动任务
          </button>
        ) : (
          <>
            <button
              type="button"
              className="parallel-column-navigator-step parallel-column-navigator-previous"
              aria-label="上一工作栏"
              title="上一工作栏"
              disabled={currentIndex <= 0}
              onClick={() => requestNavigation(currentIndex - 1)}
            >
              <span aria-hidden>←</span>
            </button>
            <button
              ref={positionTriggerRef}
              type="button"
              className="parallel-column-navigator-position"
              aria-label={positionAccessibleName}
              title={positionAccessibleName}
              aria-haspopup="dialog"
              aria-expanded={open}
              aria-controls={popoverID}
              onClick={() => togglePopover('position')}
            >
              <span
                className="parallel-column-navigator-position-status"
                role="status"
                aria-live="polite"
                aria-atomic="true"
              >
                <span className="parallel-column-navigator-position-label">当前位置 / 总数</span>
                <strong>{positionText}</strong>
              </span>
            </button>
            <button
              type="button"
              className="parallel-column-navigator-step parallel-column-navigator-next"
              aria-label="下一工作栏"
              title="下一工作栏"
              disabled={currentIndex < 0 || currentIndex >= count - 1}
              onClick={() => requestNavigation(currentIndex + 1)}
            >
              <span aria-hidden>→</span>
            </button>
            <button
              ref={offscreenTriggerRef}
              type="button"
              className="parallel-column-navigator-offscreen-trigger"
              data-offscreen-count={offscreenCount}
              aria-label={offscreenAccessibleName}
              title={offscreenAccessibleName}
              aria-haspopup="dialog"
              aria-expanded={open}
              aria-controls={popoverID}
              onClick={() => togglePopover('offscreen')}
            >
              <span>屏外</span>
              <strong>{offscreenCount}</strong>
            </button>
          </>
        )}
      </div>

      {open && (
        <div
          ref={popoverRef}
          id={popoverID}
          className="parallel-column-navigator-popover"
          role="dialog"
          aria-label="工作栏与活动任务"
        >
          <ol
            ref={listRef}
            className="parallel-column-navigator-list"
            aria-label="工作栏与活动任务"
            onFocus={(event) => {
              const row = (event.target as HTMLElement).closest<HTMLElement>('[data-task-id]');
              focusRowRef.current = row?.dataset.taskId;
            }}
          >
            {mode !== 'empty' && count === 0 && <li className="parallel-column-navigator-empty">尚未配置工作栏</li>}
            {items.map((item, index) => {
              const current = index === currentIndex;
              const isOffscreen = offscreen.has(item.taskID);
              const attentionCount = item.attentionCount ?? 0;
              const accessibleName = itemAccessibleName(item, index, count, isOffscreen);
              return (
                <li className="parallel-column-navigator-item" key={item.taskID} data-task-id={item.taskID}>
                  <button
                    type="button"
                    className="parallel-column-navigator-button"
                    data-unavailable={item.unavailableLabel ? 'true' : undefined}
                    data-offscreen={isOffscreen ? 'true' : undefined}
                    aria-current={current ? 'location' : undefined}
                    aria-label={accessibleName}
                    title={accessibleName}
                    onClick={() => selectItem(index)}
                  >
                    <span className="parallel-column-navigator-index" aria-hidden>
                      {String(index + 1).padStart(2, '0')}
                    </span>
                    <span className="parallel-column-navigator-identity">
                      <strong className="parallel-column-navigator-task">{item.taskName || item.taskID}</strong>
                      <span className="parallel-column-navigator-project">{item.projectName || item.taskID}</span>
                    </span>
                    <span className="parallel-column-navigator-state">
                      {isOffscreen && <span className="parallel-column-navigator-offscreen">屏外</span>}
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
            })}
            {otherActive.length > 0 && (
              <>
                {count > 0 && (
                  <li role="presentation" className="parallel-column-navigator-group">
                    其他活动任务
                  </li>
                )}
                {otherActive.map((item) => {
                  const state = stateText(item);
                  const name = state ? `${workbenchName(item)}，${state}` : workbenchName(item);
                  return (
                    <li className="parallel-column-navigator-active-item" key={item.taskID} data-task-id={item.taskID}>
                      <button
                        type="button"
                        className="parallel-column-navigator-active"
                        aria-label={name}
                        title={name}
                        onClick={() => openWorkbench(item.taskID)}
                      >
                        <span className="parallel-column-navigator-identity">
                          <strong className="parallel-column-navigator-task">{item.taskName || item.taskID}</strong>
                          <span className="parallel-column-navigator-project">{item.projectName || item.taskID}</span>
                        </span>
                        <span className="parallel-column-navigator-state">
                          <AgentStatusBadge agentStatus={item.agentStatus} attentionCount={item.attentionCount ?? 0} />
                          {(item.attentionCount ?? 0) > 0 && (
                            <span className="parallel-column-navigator-attention" aria-hidden>
                              {item.attentionCount}
                            </span>
                          )}
                        </span>
                        <span className="parallel-column-navigator-open-label" aria-hidden>
                          打开
                        </span>
                      </button>
                    </li>
                  );
                })}
              </>
            )}
            {count > 0 && activeItems.length === 0 && (
              <li role="presentation" className="parallel-column-navigator-empty">
                暂无正在执行的任务
              </li>
            )}
          </ol>
        </div>
      )}
    </nav>
  );
}
