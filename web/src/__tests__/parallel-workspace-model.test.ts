import { describe, it, expect } from 'vitest';
import {
  createParallelWorkspace,
  createRuntimeObservation,
  effectiveTerminalSelection,
  isColumnConnectable,
  isTaskActive,
  normalizeColumnWidth,
  observeRuntime,
  parallelWorkspaceReducer,
  resolveTask,
  terminalKey,
  type ParallelWorkspaceAction,
  type ParallelWorkspaceConfigV1,
  type ProjectsReadState,
  type RuntimeObservation,
  type TaskResolution,
} from '../parallel-workspace/model';
import type { Project, TaskSummary } from '../types';

const AI = { kind: 'ai' } as const;

const task = (id: string, status = 'active', extra: Partial<TaskSummary> & { runtime_instance_id?: string } = {}) =>
  ({
    id,
    name: id,
    status,
    init_status: 'ready',
    branch: 'main',
    worktree_path: '',
    mode: 'worktree',
    permission_mode: 'ask',
    updated_at: 0,
    attention_count: 0,
    ...extra,
  }) as TaskSummary;

const project = (id: string, tasks: TaskSummary[]): Project => ({
  id,
  name: id,
  path: '/' + id,
  kind: 'repo',
  default_branch: 'main',
  created_at: 0,
  task_count: tasks.length,
  tasks_by_status: {},
  tasks,
});

const snapshot = (projects: Project[], patch: Partial<ProjectsReadState> = {}): ProjectsReadState => ({
  projects,
  initialized: true,
  error: '',
  ...patch,
});

/** 通过 reducer 顺序添加一组 active 任务，便于构造初始态。 */
function workspaceWith(ids: string[]): ParallelWorkspaceConfigV1 {
  return ids.reduce<ParallelWorkspaceConfigV1>(
    (s, id) => parallelWorkspaceReducer(s, { type: 'add', taskID: id, active: true }),
    createParallelWorkspace(),
  );
}

const ids = (s: ParallelWorkspaceConfigV1) => s.columns.map((c) => c.taskID);

const found = (
  status: string,
  runtimeInstanceID = '',
): TaskResolution => ({ kind: 'found', status, runtimeInstanceID });

/** 依次喂入解析结果，返回每步的观察态与副作用。 */
function run(steps: TaskResolution[]) {
  let observation: RuntimeObservation = createRuntimeObservation();
  return steps.map((r) => {
    const out = observeRuntime(observation, r);
    observation = out.observation;
    return out;
  });
}

describe('reducer：添加 / 唯一性 / 上限 / 非 active 零副作用', () => {
  it('空态首次添加即选中该栏，后续添加保留当前栏', () => {
    const s1 = parallelWorkspaceReducer(createParallelWorkspace(), { type: 'add', taskID: 'a', active: true });
    expect(s1.currentTaskID).toBe('a');
    const s2 = parallelWorkspaceReducer(s1, { type: 'add', taskID: 'b', active: true });
    expect(ids(s2)).toEqual(['a', 'b']);
    expect(s2.currentTaskID).toBe('a');
    expect(s2.columns[1].terminal).toEqual(AI);
  });

  it('非 active 或重复任务被拒绝，返回同一 state 引用（零副作用）', () => {
    const s = workspaceWith(['a']);
    expect(parallelWorkspaceReducer(s, { type: 'add', taskID: 'b', active: false })).toBe(s);
    expect(parallelWorkspaceReducer(s, { type: 'add', taskID: 'a', active: true })).toBe(s);
  });

  it('第 5 栏被拒绝，现有顺序与终端选择不变', () => {
    let s = workspaceWith(['a', 'b', 'c', 'd']);
    s = parallelWorkspaceReducer(s, { type: 'setTerminal', taskID: 'b', terminal: { kind: 'shell', shellID: 'sh-1' } });
    const next = parallelWorkspaceReducer(s, { type: 'add', taskID: 'e', active: true });
    expect(next).toBe(s);
    expect(ids(next)).toEqual(['a', 'b', 'c', 'd']);
    expect(next.columns[1].terminal).toEqual({ kind: 'shell', shellID: 'sh-1' });
  });
});

describe('reducer：删除与 currentTaskID 继任', () => {
  it('删除当前中间栏选择原索引的下一栏', () => {
    const s = workspaceWith(['a', 'b', 'c']);
    const s2 = parallelWorkspaceReducer(s, { type: 'setCurrentTask', taskID: 'b' });
    const next = parallelWorkspaceReducer(s2, { type: 'remove', taskID: 'b' });
    expect(ids(next)).toEqual(['a', 'c']);
    expect(next.currentTaskID).toBe('c');
  });

  it('删除当前末尾栏选择前一栏', () => {
    const s = parallelWorkspaceReducer(workspaceWith(['a', 'b']), { type: 'setCurrentTask', taskID: 'b' });
    const next = parallelWorkspaceReducer(s, { type: 'remove', taskID: 'b' });
    expect(next.currentTaskID).toBe('a');
  });

  it('删除非当前栏保持当前任务 ID', () => {
    const s = workspaceWith(['a', 'b', 'c']);
    const next = parallelWorkspaceReducer(s, { type: 'remove', taskID: 'c' });
    expect(next.currentTaskID).toBe('a');
  });

  it('删除最后一栏回到 undefined 空态', () => {
    const next = parallelWorkspaceReducer(workspaceWith(['a']), { type: 'remove', taskID: 'a' });
    expect(next.columns).toEqual([]);
    expect(next.currentTaskID).toBeUndefined();
  });

  it('删除不存在的任务无副作用', () => {
    const s = workspaceWith(['a']);
    expect(parallelWorkspaceReducer(s, { type: 'remove', taskID: 'zz' })).toBe(s);
  });
});

describe('reducer：swap / 终端 / 宽度 / 当前任务', () => {
  it('swap 仅移动配置记录，保持 currentTaskID 不变', () => {
    const s = parallelWorkspaceReducer(workspaceWith(['a', 'b', 'c']), { type: 'setCurrentTask', taskID: 'b' });
    const next = parallelWorkspaceReducer(s, { type: 'swap', fromIndex: 1, toIndex: 2 });
    expect(ids(next)).toEqual(['a', 'c', 'b']);
    expect(next.currentTaskID).toBe('b');
  });

  it('swap 越界或同索引无副作用', () => {
    const s = workspaceWith(['a', 'b']);
    expect(parallelWorkspaceReducer(s, { type: 'swap', fromIndex: 0, toIndex: 5 })).toBe(s);
    expect(parallelWorkspaceReducer(s, { type: 'swap', fromIndex: 1, toIndex: 1 })).toBe(s);
  });

  it('setTerminal 只改指定栏的选择', () => {
    const s = workspaceWith(['a', 'b']);
    const next = parallelWorkspaceReducer(s, { type: 'setTerminal', taskID: 'b', terminal: { kind: 'shell', shellID: 'x' } });
    expect(next.columns[0].terminal).toEqual(AI);
    expect(next.columns[1].terminal).toEqual({ kind: 'shell', shellID: 'x' });
  });

  it('setWidth 取整并 clamp 到 [560,1200]；undefined 恢复响应式；非有限数拒绝', () => {
    const s = workspaceWith(['a']);
    expect(parallelWorkspaceReducer(s, { type: 'setWidth', taskID: 'a', width: 100.6 }).columns[0].width).toBe(560);
    expect(parallelWorkspaceReducer(s, { type: 'setWidth', taskID: 'a', width: 9999 }).columns[0].width).toBe(1200);
    expect(parallelWorkspaceReducer(s, { type: 'setWidth', taskID: 'a', width: 700.4 }).columns[0].width).toBe(700);
    const sized = parallelWorkspaceReducer(s, { type: 'setWidth', taskID: 'a', width: 700 });
    expect(parallelWorkspaceReducer(sized, { type: 'setWidth', taskID: 'a', width: undefined }).columns[0].width).toBeUndefined();
    expect(parallelWorkspaceReducer(s, { type: 'setWidth', taskID: 'a', width: Number.NaN })).toBe(s);
    expect(normalizeColumnWidth(1199.5)).toBe(1200);
  });

  it('setCurrentTask 只接受栏内任务；空态仅接受 undefined', () => {
    const s = workspaceWith(['a', 'b']);
    expect(parallelWorkspaceReducer(s, { type: 'setCurrentTask', taskID: 'zz' })).toBe(s);
    expect(parallelWorkspaceReducer(s, { type: 'setCurrentTask' })).toBe(s);
    const empty = createParallelWorkspace();
    expect(parallelWorkspaceReducer(empty, { type: 'setCurrentTask', taskID: 'a' })).toBe(empty);
  });

  it('hydrate 保留配置并把失效 currentTaskID 归一为首栏', () => {
    const action: ParallelWorkspaceAction = {
      type: 'hydrate',
      config: { version: 1, columns: [{ taskID: 'a', terminal: AI }, { taskID: 'b', terminal: AI }], currentTaskID: 'gone' },
    };
    expect(parallelWorkspaceReducer(createParallelWorkspace(), action).currentTaskID).toBe('a');
  });
});

describe('任务解析（design D2 表）', () => {
  it('未初始化为 loading；已初始化找到为 found；缺失/错误区分 missing 与 unresolved', () => {
    const projects = [project('p', [task('a', 'suspended', { runtime_instance_id: 'r1' })])];
    expect(resolveTask(snapshot(projects, { initialized: false }), 'a')).toEqual({ kind: 'loading' });
    expect(resolveTask(snapshot(projects), 'a')).toEqual({ kind: 'found', status: 'suspended', runtimeInstanceID: 'r1' });
    expect(resolveTask(snapshot(projects), 'zz')).toEqual({ kind: 'missing' });
    expect(resolveTask(snapshot(projects, { error: 'boom' }), 'zz')).toEqual({ kind: 'unresolved' });
  });

  it('缺省 runtime_instance_id 视为空串（runtime-unresolved 来源）', () => {
    const r = resolveTask(snapshot([project('p', [task('a')])]), 'a');
    expect(r).toEqual({ kind: 'found', status: 'active', runtimeInstanceID: '' });
    expect(isTaskActive(r)).toBe(true);
    expect(isTaskActive(found('suspended', 'r1'))).toBe(false);
  });
});

describe('运行实例观察（design D2）', () => {
  it('首次 hydrate 得到非空 ID：last/current 同设，无 epoch、无归一', () => {
    const [step] = run([found('active', 'r1')]);
    expect(step.observation).toEqual({ lastObservedRuntimeID: 'r1', currentRuntimeID: 'r1', initialized: true, phase: 'active' });
    expect(step.effects).toEqual({ normalizeToAI: false, clearTakeoverLocks: false, bumpEpoch: false });
  });

  it('同 ID 等值不重置、不推进 epoch', () => {
    const steps = run([found('active', 'r1'), found('active', 'r1')]);
    expect(steps[1].effects.bumpEpoch).toBe(false);
    expect(steps[1].effects.normalizeToAI).toBe(false);
  });

  it('active→active 不同非空 ID：归一 AI、清锁、推进 epoch', () => {
    const steps = run([found('active', 'r1'), found('active', 'r2')]);
    expect(steps[1].observation.currentRuntimeID).toBe('r2');
    expect(steps[1].effects).toEqual({ normalizeToAI: true, clearTakeoverLocks: true, bumpEpoch: true });
  });

  it('漏边沿：active(r1)→active(r2) 无中间 suspended 也归一', () => {
    const steps = run([found('active', 'r1'), found('active', 'r2')]);
    expect(steps[1].effects.normalizeToAI).toBe(true);
  });

  it('非 active 进入边沿只清一次；重复非 active 不重复推进', () => {
    const steps = run([found('active', 'r1'), found('suspended'), found('suspended'), found('suspended')]);
    expect(steps[1].observation.currentRuntimeID).toBeNull();
    expect(steps[1].effects).toEqual({ normalizeToAI: true, clearTakeoverLocks: true, bumpEpoch: true });
    expect(steps[2].effects).toEqual({ normalizeToAI: false, clearTakeoverLocks: false, bumpEpoch: false });
    expect(steps[3].effects.bumpEpoch).toBe(false);
  });

  it('首次确认即非 active：归一保存的 Shell、清锁，但不推进 epoch，且保留 last 供历史比较', () => {
    const [step] = run([found('suspended')]);
    expect(step.effects).toEqual({ normalizeToAI: true, clearTakeoverLocks: true, bumpEpoch: false });
    expect(step.observation.lastObservedRuntimeID).toBe('');
    expect(step.observation.initialized).toBe(true);
  });

  it('初始非 active 之后的重复非 active 无副作用；随后首次 active 非空 ID 不再归一或推进', () => {
    const steps = run([found('activating'), found('suspended'), found('active', 'r1')]);
    expect(steps[1].effects).toEqual({ normalizeToAI: false, clearTakeoverLocks: false, bumpEpoch: false });
    expect(steps[2].effects).toEqual({ normalizeToAI: false, clearTakeoverLocks: false, bumpEpoch: false });
    expect(steps[2].observation).toEqual({ lastObservedRuntimeID: 'r1', currentRuntimeID: 'r1', initialized: true, phase: 'active' });
  });

  it('runtime-unresolved 进入 inactive 边沿：归一、清锁并推进一次 epoch', () => {
    const steps = run([found('active', ''), found('suspended'), found('suspended')]);
    expect(steps[1].effects).toEqual({ normalizeToAI: true, clearTakeoverLocks: true, bumpEpoch: true });
    expect(steps[2].effects).toEqual({ normalizeToAI: false, clearTakeoverLocks: false, bumpEpoch: false });
  });

  it('已挂载 resolved→runtime-unresolved 仅推进一次；重复空 ID 不推进', () => {
    const steps = run([found('active', 'r1'), found('active', ''), found('active', '')]);
    expect(steps[1].observation.phase).toBe('runtime-unresolved');
    expect(steps[1].observation.currentRuntimeID).toBeNull();
    expect(steps[1].effects).toEqual({ normalizeToAI: false, clearTakeoverLocks: false, bumpEpoch: true });
    expect(steps[2].effects.bumpEpoch).toBe(false);
  });

  it('首次 hydrate 即为空 ID：不推进 epoch', () => {
    const [step] = run([found('active', '')]);
    expect(step.effects.bumpEpoch).toBe(false);
    expect(step.observation.phase).toBe('runtime-unresolved');
  });

  it('runtime-unresolved 后同 ID 恢复 current 不归一；不同 ID 归一', () => {
    const same = run([found('active', 'r1'), found('active', ''), found('active', 'r1')]);
    expect(same[2].observation.currentRuntimeID).toBe('r1');
    expect(same[2].effects).toEqual({ normalizeToAI: false, clearTakeoverLocks: false, bumpEpoch: false });

    const diff = run([found('active', 'r1'), found('active', ''), found('active', 'r2')]);
    expect(diff[2].effects).toEqual({ normalizeToAI: true, clearTakeoverLocks: true, bumpEpoch: true });
  });

  it('runtime-unresolved 后首次获得非空 ID 视为首次观察：保留 Shell，不推进 epoch', () => {
    const steps = run([found('active', ''), found('active', 'r1')]);
    expect(steps[1].effects).toEqual({ normalizeToAI: false, clearTakeoverLocks: false, bumpEpoch: false });
    expect(steps[1].observation.currentRuntimeID).toBe('r1');
  });

  it('loading / missing / unresolved 不推进观察态', () => {
    const base = run([found('active', 'r1')])[0].observation;
    for (const r of [{ kind: 'loading' as const }, { kind: 'missing' as const }, { kind: 'unresolved' as const }]) {
      const out = observeRuntime(base, r);
      expect(out.observation).toBe(base);
      expect(out.effects.bumpEpoch).toBe(false);
    }
  });
});

describe('有效选择与连接资格（design D4/D5）', () => {
  const shellSel = { kind: 'shell', shellID: 'sh-1' } as const;
  const resolvedObs = (id: string): RuntimeObservation => ({
    lastObservedRuntimeID: id,
    currentRuntimeID: id,
    initialized: true,
    phase: 'active',
  });
  const unresolvedObs: RuntimeObservation = {
    lastObservedRuntimeID: 'r1',
    currentRuntimeID: null,
    initialized: true,
    phase: 'runtime-unresolved',
  };

  it('runtime-unresolved 时有效选择为 AI，配置中的 Shell 保留', () => {
    expect(effectiveTerminalSelection(shellSel, unresolvedObs)).toEqual(AI);
    expect(effectiveTerminalSelection(shellSel, resolvedObs('r1'))).toEqual(shellSel);
  });

  it('active + 已解析 runtime 时可连接；非 active 或无目标解析不可连接', () => {
    const base = {
      taskID: 'a',
      resolution: found('active', 'r1'),
      observation: resolvedObs('r1'),
      effective: shellSel,
      narrow: false,
      targetResolved: true,
      takeoverBlocked: false,
    };
    expect(isColumnConnectable(base)).toBe(true);
    expect(isColumnConnectable({ ...base, resolution: found('suspended', 'r1') })).toBe(false);
    expect(isColumnConnectable({ ...base, targetResolved: false })).toBe(false);
    expect(isColumnConnectable({ ...base, takeoverBlocked: true })).toBe(false);
  });

  it('runtime-unresolved 的 AI 恢复目标可连接，但 Shell 目标不可连接', () => {
    const base = {
      taskID: 'a',
      resolution: found('active', ''),
      observation: unresolvedObs,
      narrow: false,
      targetResolved: true,
      takeoverBlocked: false,
    };
    expect(isColumnConnectable({ ...base, effective: { kind: 'ai' } })).toBe(true);
    expect(isColumnConnectable({ ...base, effective: shellSel, observation: { ...unresolvedObs, phase: 'active' } })).toBe(false);
  });

  it('窄屏仅当前栏满足资格；桌面不受水平位置影响', () => {
    const base = {
      taskID: 'b',
      resolution: found('active', 'r1'),
      observation: resolvedObs('r1'),
      effective: { kind: 'ai' } as const,
      targetResolved: true,
      takeoverBlocked: false,
    };
    expect(isColumnConnectable({ ...base, narrow: true, currentTaskID: 'a' })).toBe(false);
    expect(isColumnConnectable({ ...base, narrow: true, currentTaskID: 'b' })).toBe(true);
    expect(isColumnConnectable({ ...base, narrow: false, currentTaskID: 'a' })).toBe(true);
  });

  it('terminalKey 对 AI 与 Shell 区分', () => {
    expect(terminalKey(AI)).toBe('ai');
    expect(terminalKey(shellSel)).toBe('shell:sh-1');
  });
});
