import type { Project, TaskSummary } from '../types';

/** 栏内终端选择：AI 终端，或该任务下按 shellID 精确引用的 Shell（不按序号）。 */
export type TerminalSelection = { kind: 'ai' } | { kind: 'shell'; shellID: string };

export interface ParallelColumnConfig {
  taskID: string;
  terminal: TerminalSelection;
  /** 缺省为响应式等宽；存在时为已提交的像素宽度（已取整并 clamp）。 */
  width?: number;
}

/** 可持久化的工作区配置（design D3/D6，version 1）。 */
export interface ParallelWorkspaceConfigV1 {
  version: 1;
  columns: ParallelColumnConfig[];
  /** 空配置为 undefined；非空配置时必属于 columns。 */
  currentTaskID?: string;
}

export const PARALLEL_MAX_COLUMNS = 4;
export const PARALLEL_COLUMN_MIN_WIDTH = 560;
export const PARALLEL_COLUMN_MAX_WIDTH = 1200;

export function createParallelWorkspace(): ParallelWorkspaceConfigV1 {
  return { version: 1, columns: [] };
}

/** 栏内终端实例 key：ai 或 shell:<shellID>，真实切换标签时变化。 */
export function terminalKey(selection: TerminalSelection): string {
  return selection.kind === 'ai' ? 'ai' : `shell:${selection.shellID}`;
}

/** 宽度取整并 clamp 到 [560, 1200]；输入须为有限数值。 */
export function normalizeColumnWidth(width: number): number {
  return Math.min(PARALLEL_COLUMN_MAX_WIDTH, Math.max(PARALLEL_COLUMN_MIN_WIDTH, Math.round(width)));
}

/** 当前任务归一：preferred 仍属于 columns 则保留，否则取首栏；无栏返回 undefined。 */
export function pickCurrentTaskID(columns: ParallelColumnConfig[], preferred?: string): string | undefined {
  if (preferred !== undefined && columns.some((c) => c.taskID === preferred)) return preferred;
  return columns[0]?.taskID;
}

export type ParallelWorkspaceAction =
  | { type: 'hydrate'; config: ParallelWorkspaceConfigV1 }
  /** active 由调用方依据最新成功快照（isTaskActive）给出；非 active、已占栏或已满 4 栏时无副作用拒绝。 */
  | { type: 'add'; taskID: string; active: boolean }
  /** 仅改配置；不调用任何任务生命周期或 Shell API。 */
  | { type: 'remove'; taskID: string }
  | { type: 'swap'; fromIndex: number; toIndex: number }
  | { type: 'setTerminal'; taskID: string; terminal: TerminalSelection }
  /** width 缺省表示恢复响应式等宽。 */
  | { type: 'setWidth'; taskID: string; width?: number }
  | { type: 'setCurrentTask'; taskID?: string };

function indexOfTask(columns: ParallelColumnConfig[], taskID: string): number {
  return columns.findIndex((c) => c.taskID === taskID);
}

function patchColumn(
  state: ParallelWorkspaceConfigV1,
  taskID: string,
  patch: Partial<ParallelColumnConfig>,
): ParallelWorkspaceConfigV1 {
  const index = indexOfTask(state.columns, taskID);
  if (index < 0) return state;
  const columns = state.columns.map((c, i) => (i === index ? { ...c, ...patch } : c));
  return { ...state, columns };
}

/** 纯 reducer：无效动作返回同一 state 引用，调用方可据此判断是否需要写存储。 */
export function parallelWorkspaceReducer(
  state: ParallelWorkspaceConfigV1,
  action: ParallelWorkspaceAction,
): ParallelWorkspaceConfigV1 {
  switch (action.type) {
    case 'hydrate':
      return {
        version: 1,
        columns: action.config.columns,
        currentTaskID: pickCurrentTaskID(action.config.columns, action.config.currentTaskID),
      };
    case 'add': {
      if (!action.active || state.columns.length >= PARALLEL_MAX_COLUMNS) return state;
      if (indexOfTask(state.columns, action.taskID) >= 0) return state;
      return {
        version: 1,
        columns: [...state.columns, { taskID: action.taskID, terminal: { kind: 'ai' } }],
        currentTaskID: state.currentTaskID ?? action.taskID,
      };
    }
    case 'remove': {
      const index = indexOfTask(state.columns, action.taskID);
      if (index < 0) return state;
      const columns = state.columns.filter((_, i) => i !== index);
      // 删除当前栏：原索引的下一栏；无下一栏则前一栏（即 columns[min(index, last)]）；删空后为 undefined。
      const currentTaskID =
        state.currentTaskID === action.taskID
          ? columns[Math.min(index, columns.length - 1)]?.taskID
          : state.currentTaskID;
      return { version: 1, columns, currentTaskID };
    }
    case 'swap': {
      const { fromIndex, toIndex } = action;
      const size = state.columns.length;
      if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= size || toIndex >= size) {
        return state;
      }
      const columns = [...state.columns];
      [columns[fromIndex], columns[toIndex]] = [columns[toIndex], columns[fromIndex]];
      return { ...state, columns };
    }
    case 'setTerminal':
      return patchColumn(state, action.taskID, { terminal: action.terminal });
    case 'setWidth': {
      if (action.width !== undefined && !Number.isFinite(action.width)) return state;
      const width = action.width === undefined ? undefined : normalizeColumnWidth(action.width);
      return patchColumn(state, action.taskID, { width });
    }
    case 'setCurrentTask': {
      const valid =
        action.taskID === undefined
          ? state.columns.length === 0
          : indexOfTask(state.columns, action.taskID) >= 0;
      return valid ? { ...state, currentTaskID: action.taskID } : state;
    }
  }
}

/* ============================ 任务解析 ============================ */

/** 投影快照只读视图（与 hooks.ts StoreSnapshot 结构兼容；model 不依赖 hooks 以保持纯净）。 */
export interface ProjectsReadState {
  projects: Project[];
  initialized: boolean;
  error: string;
}

/**
 * 任务解析结果（design D2）：
 * - loading：尚未获得成功快照，不连接、不判定缺失；
 * - missing：已初始化、无错误且快照中无该 ID，可保留为占位；
 * - unresolved：已初始化但有错误且找不到，保留最后身份，不宣称删除；
 * - found：快照命中，runtimeInstanceID 为空串表示当前无可用运行实例。
 */
export type TaskResolution =
  | { kind: 'loading' }
  | { kind: 'missing' }
  | { kind: 'unresolved' }
  | { kind: 'found'; status: string; runtimeInstanceID: string };

export function resolveTask(snapshot: ProjectsReadState, taskID: string): TaskResolution {
  if (!snapshot.initialized) return { kind: 'loading' };
  const task: TaskSummary | undefined = snapshot.projects.flatMap((p) => p.tasks).find((t) => t.id === taskID);
  if (task) {
    return { kind: 'found', status: task.status, runtimeInstanceID: task.runtime_instance_id ?? '' };
  }
  return snapshot.error ? { kind: 'unresolved' } : { kind: 'missing' };
}

/** 仅 active 任务可加入栏位、具备连接资格。 */
export function isTaskActive(resolution: TaskResolution): boolean {
  return resolution.kind === 'found' && resolution.status === 'active';
}

/* ============================ 运行实例观察 ============================ */

/**
 * 每栏不持久化的运行实例观察态（design D2）。
 * - phase：本栏最近一次已解析的生命周期阶段，用于判定进入边沿；initialized=false 时无意义；
 * - lastObservedRuntimeID：历史比较用，'' 表示尚未观察到非空运行实例；
 * - currentRuntimeID：当前非空运行实例；无当前实例（非 active / 未决）时为 null。
 */
export type RuntimePhase = 'active' | 'runtime-unresolved' | 'inactive';

export interface RuntimeObservation {
  lastObservedRuntimeID: string;
  currentRuntimeID: string | null;
  initialized: boolean;
  phase: RuntimePhase;
}

export function createRuntimeObservation(): RuntimeObservation {
  return { lastObservedRuntimeID: '', currentRuntimeID: null, initialized: false, phase: 'inactive' };
}

export interface RuntimeObservationEffects {
  /** 选择归一为 AI（仅在已观察过的栏发生；首次观察保留保存的 Shell 选择）。 */
  normalizeToAI: boolean;
  /** 清空该栏全部接管锁。 */
  clearTakeoverLocks: boolean;
  /** 推进 runtimeEpoch 并使在途 REST 失效。 */
  bumpEpoch: boolean;
}

const NO_EFFECTS: RuntimeObservationEffects = { normalizeToAI: false, clearTakeoverLocks: false, bumpEpoch: false };

/**
 * 按已解析的任务快照推进观察态（design D2 表）。
 * 仅 found 推进；loading / missing / unresolved 保持原观察态。
 * - 非 active：首次确认即归一 AI、清锁（不推进 epoch，尚无挂载连接）；已初始化后进入 inactive 边沿时归一、清锁并推进一次 epoch；重复 inactive 无副作用；
 * - active + 空 ID：进入 runtime-unresolved；仅从已挂载的 active 进入时推进一次 epoch；
 * - active + 非空 ID：首次观察或同 ID 仅恢复 current；与历史不同的非空 ID 视为新实例，归一 AI、清锁、推进 epoch。
 */
export function observeRuntime(
  prev: RuntimeObservation,
  resolution: TaskResolution,
): { observation: RuntimeObservation; effects: RuntimeObservationEffects } {
  if (resolution.kind !== 'found') return { observation: prev, effects: NO_EFFECTS };
  const { status, runtimeInstanceID } = resolution;

  if (status !== 'active') {
    // 首次确认非 active 也要归一已保存的 Shell，否则后续首次 active 时无法触发 AI 恢复。
    const entering = !prev.initialized || prev.phase !== 'inactive';
    return {
      observation: { ...prev, initialized: true, phase: 'inactive', currentRuntimeID: null },
      effects: {
        normalizeToAI: entering,
        clearTakeoverLocks: entering,
        bumpEpoch: prev.initialized && entering,
      },
    };
  }

  if (runtimeInstanceID === '') {
    return {
      observation: { ...prev, initialized: true, phase: 'runtime-unresolved', currentRuntimeID: null },
      effects: { ...NO_EFFECTS, bumpEpoch: prev.initialized && prev.phase === 'active' },
    };
  }

  const first = prev.lastObservedRuntimeID === '';
  const replaced = !first && prev.lastObservedRuntimeID !== runtimeInstanceID;
  return {
    observation: {
      lastObservedRuntimeID: runtimeInstanceID,
      currentRuntimeID: runtimeInstanceID,
      initialized: true,
      phase: 'active',
    },
    effects: { normalizeToAI: replaced, clearTakeoverLocks: replaced, bumpEpoch: replaced },
  };
}

/** 有效选择：runtime-unresolved 时临时为 AI 恢复目标，配置中的 Shell 不被覆盖。 */
export function effectiveTerminalSelection(
  configured: TerminalSelection,
  observation: RuntimeObservation,
): TerminalSelection {
  return observation.phase === 'runtime-unresolved' ? { kind: 'ai' } : configured;
}

export interface ColumnConnectionInput {
  taskID: string;
  resolution: TaskResolution;
  observation: RuntimeObservation;
  effective: TerminalSelection;
  /** 窄屏形态（桌面横向屏外不算窄屏隐藏）。 */
  narrow: boolean;
  currentTaskID?: string;
  /** 有效目标已解析：AI 恒为 true；Shell 需最新成功列表确认存在。 */
  targetResolved: boolean;
  /** 当前目标处于接管锁定。 */
  takeoverBlocked: boolean;
}

/** 连接资格（design D5）：与几何可见性解耦，窄屏仅当前栏满足。 */
export function isColumnConnectable(input: ColumnConnectionInput): boolean {
  return (
    isTaskActive(input.resolution) &&
    input.targetResolved &&
    (input.observation.currentRuntimeID !== null || input.effective.kind === 'ai') &&
    (!input.narrow || input.currentTaskID === input.taskID) &&
    !input.takeoverBlocked
  );
}
