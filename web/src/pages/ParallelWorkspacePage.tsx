import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ParallelColumn, findTaskView, type ParallelColumnIdentity } from '../components/ParallelColumn';
import {
  ParallelColumnNavigator,
  type ParallelColumnNavigationTarget,
  type ParallelColumnNavigatorItem,
} from '../components/ParallelColumnNavigator';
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

const NARROW_QUERY = '(max-width:767px)';
/** 与 CSS 中 .od-resize-handle.parallel-column-resize-handle 的 6px 对齐。 */
const RESIZE_HANDLE_WIDTH = 6;

const store = createParallelWorkspaceStore(() => localStorage);

function defaultColumnWidth(availableWidth: number, count: number): number {
  return normalizeColumnWidth(Math.floor((availableWidth - RESIZE_HANDLE_WIDTH * (count - 1)) / count));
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

export function ParallelWorkspacePage() {
  const snapshot = useProjects();
  const narrow = useMediaQuery(NARROW_QUERY);

  const pageRef = useRef<HTMLDivElement>(null);
  const columnsRef = useRef<HTMLDivElement>(null);
  const identities = useRef(new Map<string, ParallelColumnIdentity>());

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

  const { columns } = config;
  const currentIndex = columns.findIndex((c) => c.taskID === config.currentTaskID);
  // 窄屏可见栏即 currentTaskID，位置直接派生；桌面使用内存 navPosition 并在渲染时夹紧。
  const position = narrow ? Math.max(0, currentIndex) : Math.min(navPosition, columns.length - 1);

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

  const removeColumn = (taskID: string) => {
    apply({ type: 'remove', taskID }, true);
    setActiveTaskID((prev) => (prev === taskID ? undefined : prev));
    setPending((prev) => (prev?.taskID === taskID ? null : prev));
    setDrag((prev) => (prev?.taskID === taskID ? null : prev));
  };

  const addColumn = () => {
    const active = isTaskActive(resolveTask(snapshot, pickID));
    if (apply({ type: 'add', taskID: pickID, active }, true)) setPickID('');
  };

  const moveColumn = (delta: 1 | -1) => {
    const to = position + delta;
    if (apply({ type: 'swap', fromIndex: position, toIndex: to }, true)) setNavPosition(to);
  };

  const navigateDesktop = ({ index, taskID }: ParallelColumnNavigationTarget) => {
    setNavPosition(index);
    const container = columnsRef.current;
    if (!container) return;
    const column = Array.from(container.querySelectorAll<HTMLElement>('.parallel-column')).find(
      (el) => el.dataset.terminalFocusScope === taskID,
    );
    if (!column) return;
    const left = column.getBoundingClientRect().left - container.getBoundingClientRect().left + container.scrollLeft;
    container.scrollTo({ left, behavior: 'smooth' });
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

  useEffect(() => {
    const el = pageRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setAvailableWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const defaultWidth = columns.length > 0 ? defaultColumnWidth(availableWidth, columns.length) : 0;
  const lastIndex = columns.length - 1;
  const restoreNotice =
    restored.warning === 'unrecovered'
      ? '布局未恢复：本机保存的布局无法读取，已进入空布局。'
      : restored.warning === 'sanitized'
        ? '布局已清理：已移除本机保存布局中的无效条目。'
        : null;

  const activeTasks = snapshot.projects.flatMap((project) =>
    project.tasks.filter((t) => t.status === 'active').map((task) => ({ project, task })),
  );
  const full = columns.length >= PARALLEL_MAX_COLUMNS;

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
      <header className="parallel-workspace-header">
        <div className="parallel-workspace-heading">
          <h1 className="parallel-workspace-title">
            并行工作区 {columns.length} / {PARALLEL_MAX_COLUMNS}
          </h1>
        </div>
        <div className="parallel-workspace-actions">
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
          {columns.length > 0 && (
            <>
              <button type="button" className="btn btn-small btn-ghost" disabled={position <= 0} onClick={() => moveColumn(-1)}>
                前移
              </button>
              <button
                type="button"
                className="btn btn-small btn-ghost"
                disabled={position >= lastIndex}
                onClick={() => moveColumn(1)}
              >
                后移
              </button>
            </>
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
        </section>
      ) : (
        <>
          {narrow ? (
            <ParallelColumnNavigator
              mode="narrow"
              items={navItems}
              position={position}
              onNarrowSelect={selectNarrow}
            />
          ) : (
            <ParallelColumnNavigator
              mode="desktop"
              items={navItems}
              position={position}
              onDesktopNavigate={navigateDesktop}
            />
          )}
          <div className="parallel-columns" ref={columnsRef}>
            {columns.map((column, index) => {
              const width = drag?.taskID === column.taskID ? drag.width : (column.width ?? defaultWidth);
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
                    narrow={narrow}
                    currentTaskID={config.currentTaskID}
                    isActive={activeTaskID === column.taskID}
                    onActivate={activate}
                    focusIntent={pending?.intent ?? null}
                    onTabFocusIntent={(intent) => setPending({ taskID: column.taskID, intent })}
                    fallbackIdentity={identityOf(column.taskID)}
                    columnWidth={width}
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
        </>
      )}
    </div>
  );
}
