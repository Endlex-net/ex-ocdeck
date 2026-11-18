import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent,
} from 'react';
import { api } from '../api';
import { TerminalView } from '../terminal/TerminalView';
import type { TermConnState } from '../terminal/session';
import { nextTabFocusIntent, TAB_FOCUS_TARGET_TUI, type TabFocusIntent } from '../terminal/tab-focus-intent';
import type { Project, TaskSummary } from '../types';
import {
  createRuntimeObservation,
  effectiveTerminalSelection,
  isColumnConnectable,
  observeRuntime,
  resolveTask,
  terminalKey,
  type ProjectsReadState,
  type RuntimeObservation,
  type TaskResolution,
  type TerminalSelection,
} from '../parallel-workspace/model';
import { createShellController } from '../parallel-workspace/shell-controller';
import { AgentStatusBadge } from './AgentStatusBadge';

const AI_SELECTION: TerminalSelection = { kind: 'ai' };

/** 任务身份展示快照（页面内存缓存）；仅用于未解析为 found 时的头部展示，不参与任务解析。 */
export interface ParallelColumnIdentity {
  taskName: string;
  projectName: string;
  branch?: string;
}

export interface ParallelColumnProps {
  taskID: string;
  /** 共享 projects 读模型（只读）；任务解析与运行实例观察由本栏内部完成。 */
  snapshot: ProjectsReadState;
  /** 父层持久化的终端选择（唯一来源）。 */
  terminal: TerminalSelection;
  onTerminalChange: (selection: TerminalSelection) => void;
  onRemove: (taskID: string) => void;
  /** 窄屏形态；窄屏仅 currentTaskID 命中的栏具备连接资格与布局尺寸。 */
  narrow: boolean;
  currentTaskID?: string;
  isActive?: boolean;
  /** pointerdown / click / focusin 交互：父层更新活动栏并取消其他栏未消费焦点。 */
  onActivate?: (taskID: string) => void;
  /** 父层持有的唯一工作区焦点 intent；本栏仅接收 scope 匹配的 intent。 */
  focusIntent?: TabFocusIntent | null;
  /** 真实标签点击生成的焦点 intent（scope = taskID）。 */
  onTabFocusIntent?: (intent: TabFocusIntent) => void;
  /** 未解析为 found（loading 除外）时的最后已知身份，仅作展示。 */
  fallbackIdentity?: ParallelColumnIdentity;
  /** 桌面宽度（px），写入 --parallel-column-width；窄屏由 CSS 接管。 */
  columnWidth?: number;
}

/** 终端 WS 路径（与单任务工作台同构）。 */
export function terminalWsPath(taskID: string, selection: TerminalSelection): string {
  return selection.kind === 'ai'
    ? `/ws/terminal/${encodeURIComponent(taskID)}`
    : `/ws/terminal/shell/${encodeURIComponent(selection.shellID)}`;
}

/** 观察态是否已对当前解析提交：未提交前 active 必须为 false，避免旧目标短暂挂载。 */
function observationFresh(resolution: TaskResolution, obs: RuntimeObservation): boolean {
  if (resolution.kind !== 'found') return false;
  const { status, runtimeInstanceID } = resolution;
  if (status !== 'active') return obs.phase === 'inactive';
  if (runtimeInstanceID === '') return obs.phase === 'runtime-unresolved';
  return obs.phase === 'active' && obs.currentRuntimeID === runtimeInstanceID;
}

export function findTaskView(
  snapshot: ProjectsReadState,
  taskID: string,
): { project: Project; task: TaskSummary } | undefined {
  for (const project of snapshot.projects) {
    const task = project.tasks.find((t) => t.id === taskID);
    if (task) return { project, task };
  }
  return undefined;
}

function statusLine(resolution: TaskResolution): string {
  switch (resolution.kind) {
    case 'loading':
      return '正在加载任务…';
    case 'missing':
      return '任务已不可用，可移除此栏';
    case 'unresolved':
      return '任务信息暂不可用，已保留最后身份';
    case 'found':
      return resolution.status === 'active' ? '' : `任务状态：${resolution.status}，终端已停止交互`;
  }
}

/** 占位分类：非 active 任务与未知/缺失任务不挂载终端，仅显示占位（不建立连接）。 */
function placeholderKindOf(resolution: TaskResolution): 'loading' | 'missing' | 'unresolved' | 'inactive' | null {
  switch (resolution.kind) {
    case 'loading':
    case 'missing':
    case 'unresolved':
      return resolution.kind;
    case 'found':
      return resolution.status === 'active' ? null : 'inactive';
  }
}

/** 中间省略：外层承载完整 title/aria-label，两段内层 aria-hidden；尾段最多 8 个字符始终保留。 */
function MiddleEllipsis({ text, className }: { text: string; className: string }) {
  const chars = Array.from(text);
  const tailLength = Math.min(8, Math.floor(chars.length / 2));
  const head = chars.slice(0, chars.length - tailLength).join('');
  const tail = chars.slice(chars.length - tailLength).join('');
  return (
    <span className={className}>
      <span className="parallel-column-middle-ellipsis" title={text} aria-label={text}>
        <span className="parallel-column-middle-ellipsis-head" aria-hidden>
          {head}
        </span>
        <span className="parallel-column-middle-ellipsis-tail" aria-hidden>
          {tail}
        </span>
      </span>
    </span>
  );
}

export function ParallelColumn({
  taskID,
  snapshot,
  terminal,
  onTerminalChange,
  onRemove,
  narrow,
  currentTaskID,
  isActive = false,
  onActivate,
  focusIntent,
  onTabFocusIntent,
  fallbackIdentity,
  columnWidth,
}: ParallelColumnProps) {
  // 最新 props 通过 ref 交给控制器（控制器在挂载时只创建一次）。
  const terminalRef = useRef(terminal);
  terminalRef.current = terminal;
  const onChangeRef = useRef(onTerminalChange);
  onChangeRef.current = onTerminalChange;

  const [ctl] = useState(() =>
    createShellController({
      taskID,
      api,
      getSelection: () => terminalRef.current,
      selectTerminal: (selection) => onChangeRef.current(selection),
    }),
  );
  const shell = useSyncExternalStore(ctl.subscribe, ctl.getState);

  const [rt, setRt] = useState<{ observation: RuntimeObservation; forceAI: boolean }>(() => ({
    observation: createRuntimeObservation(),
    forceAI: false,
  }));
  const [replaced, setReplaced] = useState<ReadonlySet<string>>(() => new Set());
  const [switchHint, setSwitchHint] = useState(false);

  const resolution = resolveTask(snapshot, taskID);
  const resKind = resolution.kind;
  const resStatus = resolution.kind === 'found' ? resolution.status : '';
  const resRuntime = resolution.kind === 'found' ? resolution.runtimeInstanceID : '';

  // 运行实例观察：仅在解析的 kind/status/runtime 变化时提交（observeRuntime 对同值幂等）。
  // 效果在布局阶段提交，使下一次绘制前 active 已由 observationFresh 重新判定。
  useLayoutEffect(() => {
    const { observation, effects } = observeRuntime(rt.observation, resolution);
    if (effects.bumpEpoch) ctl.invalidate();
    if (effects.clearTakeoverLocks) setReplaced(new Set());
    const normalize = effects.normalizeToAI && terminalRef.current.kind === 'shell';
    if (normalize) ctl.select(AI_SELECTION);
    setRt((prev) => ({ observation, forceAI: prev.forceAI || normalize }));
  }, [resKind, resStatus, resRuntime]);

  const fresh = observationFresh(resolution, rt.observation);
  const runtimeReady = fresh && rt.observation.phase === 'active';

  const terminalKeyValue = terminalKey(terminal);
  // 父层选择已追平后，清除归一期间的临时 AI 覆盖。
  useEffect(() => {
    setRt((prev) => (prev.forceAI ? { ...prev, forceAI: false } : prev));
  }, [terminalKeyValue]);

  useEffect(() => {
    ctl.attach();
    return () => ctl.detach();
  }, [ctl]);

  useEffect(() => {
    ctl.noteSelection(terminal);
  }, [ctl, terminalKeyValue]);

  useEffect(() => {
    ctl.setReady(runtimeReady);
  }, [ctl, runtimeReady, shell.epoch]);

  // 已失效 Shell 的接管锁随列表清理。
  useEffect(() => {
    if (shell.shells === null) return;
    const live = new Set(shell.shells.map((shellID) => terminalKey({ kind: 'shell', shellID })));
    setReplaced((prev) => {
      const next = new Set([...prev].filter((key) => key === 'ai' || live.has(key)));
      return next.size === prev.size ? prev : next;
    });
  }, [shell.shells]);

  const effective: TerminalSelection = rt.forceAI ? AI_SELECTION : effectiveTerminalSelection(terminal, rt.observation);
  const effectiveKey = terminalKey(effective);
  const targetResolved = effective.kind === 'ai' || (shell.shells?.includes(effective.shellID) ?? false);
  const takeoverBlocked = replaced.has(effectiveKey);
  const active =
    fresh &&
    isColumnConnectable({
      taskID,
      resolution,
      observation: rt.observation,
      effective,
      narrow,
      currentTaskID,
      targetResolved,
      takeoverBlocked,
    });
  const placeholder = placeholderKindOf(resolution);
  const showTerminal = placeholder === null && targetResolved;
  const current = narrow && currentTaskID === taskID;

  const found = findTaskView(snapshot, taskID);
  const identity = found
    ? { taskName: found.task.name, projectName: found.project.name, branch: found.task.branch }
    : fallbackIdentity;
  const taskName = identity?.taskName ?? taskID;
  const attention = found?.task.attention_count ?? 0;
  const canCreate = runtimeReady && shell.busy === null;
  const shellList = shell.shells ?? [];

  const activate = () => onActivate?.(taskID);

  const onViewState = (key: string, s: TermConnState) => {
    if (s !== 'replaced') return;
    setReplaced((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
  };

  const takeOver = () => {
    setReplaced((prev) => {
      const next = new Set(prev);
      next.delete(effectiveKey);
      return next;
    });
  };

  const pickTab = (e: MouseEvent<HTMLButtonElement>, selection: TerminalSelection) => {
    // Safari 按钮点击不聚焦：先显式聚焦 tab，再生成 scope 化 intent。
    e.currentTarget.focus({ preventScroll: true });
    onTabFocusIntent?.(nextTabFocusIntent(selection.kind === 'ai' ? TAB_FOCUS_TARGET_TUI : selection.shellID, taskID));
    if (terminalKey(selection) !== terminalKeyValue) {
      ctl.select(selection);
      setSwitchHint(true);
    }
  };

  return (
    <section
      className={`parallel-column${isActive ? ' parallel-column-active' : ''}${current ? ' parallel-column-current' : ''}`}
      style={columnWidth === undefined ? undefined : ({ '--parallel-column-width': `${columnWidth}px` } as CSSProperties)}
      data-terminal-focus-scope={taskID}
      onPointerDown={activate}
      onClick={activate}
      onFocus={activate}
    >
      <header className="parallel-column-header">
        <div className="parallel-column-identity">
          <div className="parallel-column-task-line">
            <span className="parallel-column-task-name" title={taskName}>
              {taskName}
            </span>
            <div className="parallel-column-status">
              <AgentStatusBadge agentStatus={found?.task.agentStatus} attentionCount={attention} />
              {attention > 0 && <span className="parallel-column-attention-count">{attention}</span>}
            </div>
          </div>
          {identity && (
            <div className="parallel-column-context">
              <MiddleEllipsis className="parallel-column-project" text={identity.projectName} />
              {identity.branch && <MiddleEllipsis className="parallel-column-branch" text={identity.branch} />}
            </div>
          )}
        </div>
        <div className="parallel-column-header-actions">
          <button type="button" className="parallel-column-remove" onClick={() => onRemove(taskID)}>
            移除
          </button>
        </div>
      </header>

      <div className="tabstrip parallel-column-tabs">
        <div className="tabstrip-scroll">
          <button
            type="button"
            className={`tab ${terminal.kind === 'ai' ? 'tab-active' : ''}`}
            onClick={(e) => pickTab(e, AI_SELECTION)}
          >
            AI 终端
          </button>
          {shellList.map((shellID, index) => {
            const isCurrent = terminal.kind === 'shell' && terminal.shellID === shellID;
            return (
              <span key={shellID} className={`tab ${isCurrent ? 'tab-active' : ''}`}>
                <button
                  type="button"
                  className="tab-label"
                  title={shellID}
                  onClick={(e) => pickTab(e, { kind: 'shell', shellID })}
                >
                  shell {index + 1}
                </button>
                <button
                  type="button"
                  className="tab-close"
                  aria-label={`关闭 shell ${index + 1}`}
                  disabled={shell.busy !== null || !runtimeReady}
                  onClick={() => ctl.closeShell(shellID)}
                >
                  ×
                </button>
              </span>
            );
          })}
          <button type="button" className="tab tab-add" disabled={!canCreate} onClick={() => ctl.createShell()}>
            {shell.busy === 'create' ? '新建中…' : '+ 新建'}
          </button>
        </div>
      </div>

      {switchHint && (
        <div className="parallel-column-notice" role="note">
          <span className="parallel-column-notice-message">切换终端会接回当前画面，任务进程继续运行</span>
          <button type="button" className="parallel-column-notice-dismiss" onClick={() => setSwitchHint(false)}>
            知道了
          </button>
        </div>
      )}
      {shell.missingShellID !== null && (
        <div className="parallel-column-notice" role="status">
          <span className="parallel-column-notice-message">原 Shell 已不可用，已接回 AI 终端；未自动新建 Shell</span>
          <button type="button" className="parallel-column-notice-dismiss" onClick={() => ctl.dismissMissing()}>
            关闭
          </button>
        </div>
      )}
      {shell.opError && (
        <div className="parallel-column-notice" role="alert">
          <span className="parallel-column-notice-message">{shell.opError}</span>
        </div>
      )}
      {shell.listStatus === 'error' && (
        <div className="parallel-column-notice" role="alert">
          <span className="parallel-column-notice-message">{shell.listError}</span>
          <button type="button" onClick={() => ctl.reload()}>
            重试
          </button>
        </div>
      )}

      {showTerminal ? (
        <div className="parallel-column-terminal">
          <TerminalView
            key={effectiveKey}
            wsPath={terminalWsPath(taskID, effective)}
            active={active}
            focusIntent={focusIntent?.scope === taskID ? focusIntent : null}
            onState={(s) => onViewState(effectiveKey, s)}
            connectionEpoch={shell.epoch}
            navigationFocusEnabled={false}
            suppressTakeoverOverlay
          />
        </div>
      ) : (
        <div
          className={`parallel-column-terminal parallel-column-placeholder${placeholder && placeholder !== 'loading' ? ` parallel-column-placeholder--${placeholder}` : ''}`}
        >
          <p className="parallel-column-placeholder-title">
            {placeholder ? statusLine(resolution) : '正在确认 Shell 状态，暂不连接'}
          </p>
        </div>
      )}

      {takeoverBlocked && (
        <div className="parallel-column-takeover" role="alert">
          <p className="parallel-column-takeover-copy">
            {effective.kind === 'ai'
              ? '此 AI 终端已在其他标签页打开。接管后，另一标签页将断开。'
              : '此 Shell 终端已在其他标签页打开。接管后，另一标签页将断开。'}
          </p>
          <button type="button" className="parallel-column-takeover-button" onClick={takeOver}>
            {effective.kind === 'ai' ? '接管 AI 终端' : '接管 Shell'}
          </button>
        </div>
      )}
    </section>
  );
}
