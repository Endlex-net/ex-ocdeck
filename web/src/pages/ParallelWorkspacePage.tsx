import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ParallelColumn, findTaskView, type ParallelColumnIdentity } from '../components/ParallelColumn';
import {
  ParallelColumnNavigator,
  type ParallelColumnNavigationTarget,
  type ParallelColumnNavigatorItem,
} from '../components/ParallelColumnNavigator';
import { isUsableFocusTarget, useParallelPopover } from '../components/parallel-popover';
import { ResizeHandle } from '../components/resize';
import { useMediaQuery, useProjects } from '../hooks';
import {
  PARALLEL_COLUMN_MAX_WIDTH,
  PARALLEL_COLUMN_MIN_WIDTH,
  PARALLEL_MAX_COLUMNS,
  isTaskActive,
  normalizeColumnWidth,
  parallelWorkspaceReducer,
  resolveTask,
  type ParallelColumnConfig,
  type ParallelWorkspaceAction,
  type TaskResolution,
  type TerminalSelection,
} from '../parallel-workspace/model';
import { createParallelWorkspaceStore } from '../parallel-workspace/persistence';
import '../parallel-workspace/parallel-workspace.css';
import type { TabFocusIntent } from '../terminal/tab-focus-intent';
import { navigate } from '../router';

const NARROW_QUERY = '(max-width:767px)';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';
/** 与 CSS 中 .od-resize-handle.parallel-column-resize-handle 的 6px 对齐。 */
const RESIZE_HANDLE_WIDTH = 6;
/** 栏与视口边缘的容差（px）：任何未完整位于视口内的栏都计入屏外。 */
const OFFSCREEN_TOLERANCE_PX = 1;
const NO_TASK_IDS: readonly string[] = [];
const NO_NAV_ITEMS: readonly ParallelColumnNavigatorItem[] = [];
const ADD_FOCUS_SELECTOR = 'select:not(:disabled), button:not(:disabled)';

const store = createParallelWorkspaceStore(() => localStorage);

function defaultColumnWidth(availableWidth: number, count: number): number {
  return normalizeColumnWidth(Math.floor((availableWidth - RESIZE_HANDLE_WIDTH * (count - 1)) / count));
}

/**
 * 桌面栏位呈现宽度：非末栏保持保存/默认/拖拽基准，末栏吸收剩余空间。
 * 把手因此与所拖栏保持 1:1 指针位移；基准总宽超出可用空间时保持基准并横滚。
 */
function renderColumnWidths(bases: number[], available: number): number[] {
  if (bases.length === 0) return bases;
  const columnsWidth = Math.max(0, available - RESIZE_HANDLE_WIDTH * (bases.length - 1));
  const prefix = bases.slice(0, -1).reduce((total, base) => total + base, 0);
  const last = bases.length - 1;
  return bases.map((base, index) => (index === last ? Math.max(base, columnsWidth - prefix) : base));
}

/** 候选中首个仍在配置内的任务；全部失效则取首栏。 */
function firstLiveTaskID(columns: ParallelColumnConfig[], candidates: (string | undefined)[]): string | undefined {
  const live = candidates.find((id) => id !== undefined && columns.some((c) => c.taskID === id));
  return live ?? columns[0]?.taskID;
}

/** 焦点所在栏的 taskID；焦点不在工作区内时为 undefined。 */
function focusedTaskID(root: HTMLElement | null): string | undefined {
  const el = document.activeElement;
  if (!root || !(el instanceof HTMLElement) || !root.contains(el)) return undefined;
  return el.closest<HTMLElement>('.parallel-column')?.dataset.terminalFocusScope;
}

function unavailableLabelOf(resolution: TaskResolution): string | undefined {
  switch (resolution.kind) {
    case 'loading':
      return undefined;
    case 'missing':
      return '任务已不可用';
    case 'unresolved':
      return '任务信息暂不可用';
    case 'found':
      return isTaskActive(resolution) ? undefined : `任务状态：${resolution.status}`;
  }
}

/** 桌面导航滚动：系统请求减少动效时即时定位，否则平滑滚动。 */
function navigationScrollBehavior(): ScrollBehavior {
  const reduced = typeof window.matchMedia === 'function' && window.matchMedia(REDUCED_MOTION_QUERY).matches;
  return reduced ? 'auto' : 'smooth';
}

/** 首个真实可用的焦点目标（见 isUsableFocusTarget）；全部不可用时为 undefined。 */
function usableFocusTarget(...candidates: (HTMLElement | null | undefined)[]): HTMLElement | undefined {
  return candidates.find((el) => isUsableFocusTarget(el)) ?? undefined;
}

function columnElement(root: HTMLElement | null, taskID: string): HTMLElement | undefined {
  return Array.from(root?.querySelectorAll<HTMLElement>('.parallel-column') ?? []).find(
    (el) => el.dataset.terminalFocusScope === taskID,
  );
}

function sameTaskIDs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

export function ParallelWorkspacePage() {
  const snapshot = useProjects();
  const narrow = useMediaQuery(NARROW_QUERY);

  const pageRef = useRef<HTMLDivElement>(null);
  const columnsRef = useRef<HTMLDivElement>(null);
  const identities = useRef(new Map<string, ParallelColumnIdentity>());
  const toolbarRef = useRef<HTMLElement>(null);
  const focusAfterCommit = useRef<(() => void) | null>(null);
  const addID = useId();

  const [restored] = useState(() => store.load());
  const configRef = useRef(restored.config);
  const [config, setConfig] = useState(restored.config);
  const [saveFailed, setSaveFailed] = useState(false);
  const [navPosition, setNavPosition] = useState(() =>
    Math.max(0, restored.config.columns.findIndex((c) => c.taskID === restored.config.currentTaskID)),
  );
  const [activeTaskID, setActiveTaskID] = useState<string>();
  const [pending, setPending] = useState<{ taskID: string; intent: TabFocusIntent } | null>(null);
  const [drag, setDrag] = useState<{ taskID: string; width: number } | null>(null);
  const [availableWidth, setAvailableWidth] = useState(0);
  const [pickID, setPickID] = useState('');
  const [offscreenIDs, setOffscreenIDs] = useState<readonly string[]>(NO_TASK_IDS);

  const { columns } = config;
  const currentIndex = columns.findIndex((c) => c.taskID === config.currentTaskID);
  // 窄屏可见栏即 currentTaskID，位置直接派生；桌面使用内存 navPosition 并在渲染时夹紧。
  const position = narrow ? Math.max(0, currentIndex) : Math.min(navPosition, columns.length - 1);

  /** 任一弹层打开即取消待消费的工作区焦点 intent（非标签操作不产生 intent）。 */
  const cancelFocusIntent = () => setPending(null);
  /** 工具条内的稳定恢复目标：导航位置触发器可用则优先，否则工具条本身（tabIndex=-1）。 */
  const navPositionControl = () => toolbarRef.current?.querySelector<HTMLElement>('.parallel-column-navigator-position');
  const toolbarFocus = () => usableFocusTarget(navPositionControl(), toolbarRef.current);
  const add = useParallelPopover(ADD_FOCUS_SELECTOR, cancelFocusIntent, toolbarFocus);

  /** 纯 reducer 在 updater 外执行；无效动作（同一引用）不更新状态、不写存储。 */
  const apply = useCallback((action: ParallelWorkspaceAction, persist: boolean): boolean => {
    const prev = configRef.current;
    const next = parallelWorkspaceReducer(prev, action);
    if (next === prev) return false;
    configRef.current = next;
    setConfig(next);
    if (persist) setSaveFailed(!store.save(next).ok);
    return true;
  }, []);

  const setCurrent = useCallback(
    (taskID: string, persist: boolean) => {
      apply({ type: 'setCurrentTask', taskID }, persist);
      setPending((prev) => (prev && prev.taskID !== taskID ? null : prev));
    },
    [apply],
  );

  const activate = (taskID: string) => {
    setActiveTaskID(taskID);
    setPending((prev) => (prev && prev.taskID !== taskID ? null : prev));
  };

  const identityOf = (taskID: string): ParallelColumnIdentity | undefined => {
    const view = findTaskView(snapshot, taskID);
    if (!view) return identities.current.get(taskID);
    const identity = { taskName: view.task.name, projectName: view.project.name, branch: view.task.branch };
    identities.current.set(taskID, identity);
    return identity;
  };

  /** 导航位置跟随既有导航目标（按 taskID）；目标已不存在时按原序号夹紧。 */
  const keepNavOn = (navTaskID: string | undefined, fallback: number) => {
    const next = configRef.current.columns;
    const index = next.findIndex((c) => c.taskID === navTaskID);
    setNavPosition(index >= 0 ? index : Math.max(0, Math.min(fallback, next.length - 1)));
  };

  const removeColumn = (taskID: string) => {
    const navTaskID = columns[position]?.taskID;
    const index = columns.findIndex((c) => c.taskID === taskID);
    if (!apply({ type: 'remove', taskID }, true)) return;
    setActiveTaskID((prev) => (prev === taskID ? undefined : prev));
    setPending((prev) => (prev?.taskID === taskID ? null : prev));
    setDrag((prev) => (prev?.taskID === taskID ? null : prev));
    keepNavOn(navTaskID, position);
    // 继任栏：原位置的下一栏，无则前一栏。提交后按 继任更多 → 添加 → 导航位置 → 工具条 取首个可用目标。
    const next = configRef.current.columns;
    const successor = next[Math.min(index, next.length - 1)]?.taskID;
    focusAfterCommit.current = () => {
      const more = successor === undefined ? undefined : columnElement(columnsRef.current, successor);
      const moreControl = more?.querySelector<HTMLElement>('.parallel-column-more');
      usableFocusTarget(moreControl, add.triggerRef.current, navPositionControl(), toolbarRef.current)?.focus();
    };
  };

  const addColumn = () => {
    const active = isTaskActive(resolveTask(snapshot, pickID));
    if (!apply({ type: 'add', taskID: pickID, active }, true)) return;
    setPickID('');
    add.dismiss(true);
  };

  /** 按所属栏 taskID 前移/后移：导航位置仍停留在原导航目标上。 */
  const moveColumn = (taskID: string, delta: 1 | -1) => {
    const navTaskID = columns[position]?.taskID;
    const from = columns.findIndex((c) => c.taskID === taskID);
    if (!apply({ type: 'swap', fromIndex: from, toIndex: from + delta }, true)) return;
    keepNavOn(navTaskID, position);
  };

  const navigateDesktop = ({ index, taskID }: ParallelColumnNavigationTarget) => {
    setNavPosition(index);
    const container = columnsRef.current;
    const column = columnElement(container, taskID);
    if (!container || !column) return;
    const left = column.getBoundingClientRect().left - container.getBoundingClientRect().left + container.scrollLeft;
    container.scrollTo({ left, behavior: navigationScrollBehavior() });
  };

  const selectNarrow = ({ index, taskID }: ParallelColumnNavigationTarget) => {
    setNavPosition(index);
    setCurrent(taskID, true);
  };

  // 桌面 → 窄屏：自动选择仅写内存；初次挂载使用已恢复的 current，不在此处理。
  const wasNarrow = useRef(narrow);
  useLayoutEffect(() => {
    if (wasNarrow.current === narrow) return;
    wasNarrow.current = narrow;
    if (!narrow) return;
    const { columns: live, currentTaskID } = configRef.current;
    const target = firstLiveTaskID(live, [focusedTaskID(pageRef.current), activeTaskID, currentTaskID]);
    if (target === undefined) return;
    setCurrent(target, false);
    setNavPosition(live.findIndex((c) => c.taskID === target));
  }, [narrow, activeTaskID, setCurrent]);

  // 桌面屏外计数：每次提交后按真实栏几何重算，滚动与容器尺寸变化由监听器补充（无 ticker）。
  const measureOffscreen = useCallback(() => {
    const container = columnsRef.current;
    const ids: string[] = [];
    if (container && !narrow) {
      const view = container.getBoundingClientRect();
      for (const el of container.querySelectorAll<HTMLElement>('.parallel-column')) {
        const rect = el.getBoundingClientRect();
        const partial = rect.left < view.left - OFFSCREEN_TOLERANCE_PX || rect.right > view.right + OFFSCREEN_TOLERANCE_PX;
        const scope = el.dataset.terminalFocusScope;
        if (partial && scope !== undefined) ids.push(scope);
      }
    }
    setOffscreenIDs((prev) => (sameTaskIDs(prev, ids) ? prev : ids));
  }, [narrow]);

  useLayoutEffect(() => {
    measureOffscreen();
  });

  useLayoutEffect(() => {
    const run = focusAfterCommit.current;
    focusAfterCommit.current = null;
    run?.();
  });

  const hasColumns = columns.length > 0;
  useEffect(() => {
    const el = columnsRef.current;
    if (!el) return;
    el.addEventListener('scroll', measureOffscreen, { passive: true });
    const observer = new ResizeObserver(measureOffscreen);
    observer.observe(el);
    return () => {
      el.removeEventListener('scroll', measureOffscreen);
      observer.disconnect();
    };
  }, [hasColumns, measureOffscreen]);

  useEffect(() => {
    const el = pageRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setAvailableWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const defaultWidth = columns.length > 0 ? defaultColumnWidth(availableWidth, columns.length) : 0;
  // base 为栏宽语义（拖拽把手与提交持久化只使用它）；桌面多栏呈现宽度可超过 base 以填满剩余空间。
  const bases = columns.map((column) =>
    drag?.taskID === column.taskID ? drag.width : (column.width ?? defaultWidth),
  );
  const renders = narrow ? bases : renderColumnWidths(bases, availableWidth);
  const lastIndex = columns.length - 1;
  /** 桌面单栏填满可用宽度；保存宽度保留在配置中，仅不作为呈现值。 */
  const singleDesktop = !narrow && columns.length === 1;
  const restoreNotice =
    restored.warning === 'unrecovered'
      ? '布局未恢复：本机保存的布局无法读取，已进入空布局。'
      : restored.warning === 'sanitized'
        ? '布局已清理：已移除本机保存布局中的无效条目。'
        : null;

  const activeTasks = snapshot.projects.flatMap((project) =>
    project.tasks.filter((t) => t.status === 'active').map((task) => ({ project, task })),
  );
  const activeItems: ParallelColumnNavigatorItem[] = activeTasks.map(({ project, task }) => ({
    taskID: task.id,
    taskName: task.name,
    projectName: project.name,
    agentStatus: task.agentStatus,
    attentionCount: task.attention_count,
  }));
  // 空工作区的活动任务入口随最后一个活动任务卸载；焦点若在入口内会随 DOM 移除落到 body，
  // Navigator 自身的回落此时已不再运行，由页面在卸载提交后回落到工具条。焦点状态经 focusin / pointerdown 维护，
  // 不依赖失焦事件（浏览器对移除中的焦点元素是否派发 blur 并不一致）。
  const emptyActiveRef = useRef<HTMLDivElement>(null);
  const emptyFocusInside = useRef(false);
  const emptyActiveShown = columns.length === 0 && activeItems.length > 0;

  useEffect(() => {
    if (!emptyActiveShown) return;
    emptyFocusInside.current = false;
    const trackFocus = (event: FocusEvent) => {
      emptyFocusInside.current = emptyActiveRef.current?.contains(event.target as Node) ?? false;
    };
    const release = () => {
      emptyFocusInside.current = false;
    };
    document.addEventListener('focusin', trackFocus, true);
    document.addEventListener('pointerdown', release, true);
    return () => {
      document.removeEventListener('focusin', trackFocus, true);
      document.removeEventListener('pointerdown', release, true);
    };
  }, [emptyActiveShown]);

  useLayoutEffect(() => {
    if (emptyActiveShown || !emptyFocusInside.current) return;
    emptyFocusInside.current = false;
    toolbarFocus()?.focus();
  }, [emptyActiveShown]);

  /** 仅路由到工作台；不改变栏位、持久化或终端焦点，也不触发空态焦点回落。 */
  const openWorkbench = (taskID: string) => {
    emptyFocusInside.current = false;
    navigate(`/task/${taskID}?from=parallel`);
  };
  const full = columns.length >= PARALLEL_MAX_COLUMNS;
  const addHint = full
    ? `已达 ${PARALLEL_MAX_COLUMNS} 栏上限`
    : activeTasks.length === 0
      ? '暂无可加入的活动任务'
      : null;

  const navItems: ParallelColumnNavigatorItem[] = columns.map((c) => {
    const view = findTaskView(snapshot, c.taskID);
    const identity = identityOf(c.taskID);
    return {
      taskID: c.taskID,
      taskName: identity?.taskName ?? c.taskID,
      projectName: identity?.projectName,
      agentStatus: view?.task.agentStatus,
      attentionCount: view?.task.attention_count,
      unavailableLabel: unavailableLabelOf(resolveTask(snapshot, c.taskID)),
    };
  });

  return (
    <div className="parallel-workspace" ref={pageRef}>
      <header ref={toolbarRef} tabIndex={-1} className="parallel-workspace-header parallel-workspace-toolbar">
        <h1 className="parallel-workspace-title">并行工作区</h1>
        {columns.length > 0 &&
          (narrow ? (
            <ParallelColumnNavigator
              mode="narrow"
              items={navItems}
              position={position}
              onNarrowSelect={selectNarrow}
              offscreenTaskIDs={NO_TASK_IDS}
              onOpen={cancelFocusIntent}
              activeItems={activeItems}
              onOpenWorkbench={openWorkbench}
            />
          ) : (
            <ParallelColumnNavigator
              mode="desktop"
              items={navItems}
              position={position}
              onDesktopNavigate={navigateDesktop}
              offscreenTaskIDs={offscreenIDs}
              onOpen={cancelFocusIntent}
              activeItems={activeItems}
              onOpenWorkbench={openWorkbench}
            />
          ))}
        <div className="parallel-popover-anchor parallel-workspace-add" ref={add.wrapRef}>
          <button
            ref={add.triggerRef}
            type="button"
            className="btn btn-small parallel-workspace-add-trigger"
            disabled={addHint !== null}
            title={addHint ?? '添加栏位'}
            aria-expanded={add.open}
            aria-controls={add.open ? addID : undefined}
            onClick={add.toggle}
          >
            添加栏位
          </button>
          {add.open && (
            <div
              ref={add.popoverRef}
              id={addID}
              className="parallel-popover parallel-workspace-add-popover"
              role="group"
              aria-label="添加栏位"
            >
              <select
                aria-label="选择活动任务"
                value={pickID}
                disabled={full || activeTasks.length === 0}
                onChange={(e) => setPickID(e.target.value)}
              >
                <option value="">选择活动任务</option>
                {activeTasks.map(({ project, task }) => {
                  const occupied = columns.some((c) => c.taskID === task.id);
                  return (
                    <option key={task.id} value={task.id} disabled={occupied}>
                      {`${project.name} / ${task.name}${occupied ? '（已在工作区）' : ''}`}
                    </option>
                  );
                })}
              </select>
              <button type="button" className="btn btn-small" disabled={!pickID || full} onClick={addColumn}>
                加入工作区
              </button>
              {addHint !== null && <p className="parallel-workspace-add-hint">{addHint}</p>}
            </div>
          )}
        </div>
      </header>

      {(restoreNotice !== null || saveFailed) && (
        <div className="parallel-workspace-notices">
          {restoreNotice !== null && (
            <p className="parallel-workspace-storage-warning" role="status">
              {restoreNotice}
            </p>
          )}
          {saveFailed && (
            <p className="parallel-workspace-storage-warning" role="alert">
              布局无法持久保存：当前改动仅保留在本页。
            </p>
          )}
        </div>
      )}

      {columns.length === 0 ? (
        <section className="parallel-workspace-empty">
          <h2 className="parallel-workspace-empty-title">尚未加入工作栏</h2>
          <p className="parallel-workspace-empty-description">
            只能加入活动任务。请先在 <a href="#/projects">项目页</a> 启动任务，再从上方加入工作区。
          </p>
          {emptyActiveShown && (
            <div ref={emptyActiveRef}>
              <ParallelColumnNavigator
                mode="empty"
                items={NO_NAV_ITEMS}
                position={0}
                activeItems={activeItems}
                onOpen={cancelFocusIntent}
                onOpenWorkbench={openWorkbench}
              />
            </div>
          )}
        </section>
      ) : (
        <div className={singleDesktop ? 'parallel-columns parallel-columns-single' : 'parallel-columns'} ref={columnsRef}>
          {columns.map((column, index) => {
            const width = bases[index];
            return (
              <Fragment key={column.taskID}>
                <ParallelColumn
                  taskID={column.taskID}
                  snapshot={snapshot}
                  terminal={column.terminal}
                  onTerminalChange={(terminal: TerminalSelection) =>
                    apply({ type: 'setTerminal', taskID: column.taskID, terminal }, true)
                  }
                  onRemove={removeColumn}
                  onMove={moveColumn}
                  canMoveEarlier={index > 0}
                  canMoveLater={index < lastIndex}
                  onPopoverOpen={cancelFocusIntent}
                  popoverFocusFallback={toolbarFocus}
                  narrow={narrow}
                  currentTaskID={config.currentTaskID}
                  isActive={activeTaskID === column.taskID}
                  onActivate={activate}
                  focusIntent={pending?.intent ?? null}
                  onTabFocusIntent={(intent) => setPending({ taskID: column.taskID, intent })}
                  fallbackIdentity={identityOf(column.taskID)}
                  columnWidth={singleDesktop ? undefined : renders[index]}
                  onOpenWorkbench={openWorkbench}
                />
                {!narrow && index < lastIndex && (
                  <ResizeHandle
                    className="parallel-column-resize-handle"
                    mode="px"
                    value={width}
                    min={PARALLEL_COLUMN_MIN_WIDTH}
                    max={PARALLEL_COLUMN_MAX_WIDTH}
                    onDrag={(next) => setDrag({ taskID: column.taskID, width: next })}
                    onCancel={() => setDrag((prev) => (prev?.taskID === column.taskID ? null : prev))}
                    onCommit={(next) => {
                      setDrag(null);
                      apply({ type: 'setWidth', taskID: column.taskID, width: next }, true);
                    }}
                  />
                )}
              </Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}
