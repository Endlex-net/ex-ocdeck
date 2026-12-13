// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, useState } from 'react';
import type { Project, TaskSummary } from '../types';
import type { ProjectsReadState, TerminalSelection } from '../parallel-workspace/model';
import type { TabFocusIntent } from '../terminal/tab-focus-intent';
import { ParallelColumn, type ParallelColumnIdentity } from '../components/ParallelColumn';
import { mount as mountRaw, rerender } from './cm-test-env';

/* 栏组件契约（parallel-orchestration-console tasks 3.2）：
 * 真实 ParallelColumn + 真实控制器，仅替换 api 与 TerminalView（记录 props 与存活实例数）。
 * 覆盖：稳定 key 与单实例上界、保存 Shell 恢复/缺失提示、列表错误不回退、
 * runtime-unresolved 恢复、active oldID→newID 无旧 Shell 瞬时挂载、4009 接管锁、
 * 标签焦点 scope、窄屏连接资格、Shell 操作与 401 透传。 */

const h = vi.hoisted(() => {
  class ApiErrorStub extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ApiErrorStub,
    views: [] as Array<Record<string, unknown>>,
    live: 0,
    maxLive: 0,
    changes: [] as TerminalSelection[],
    api: {
      listTerminals: vi.fn(),
      createTerminal: vi.fn(),
      closeTerminal: vi.fn(),
    },
  };
});

vi.mock('../api', () => ({ api: h.api, ApiError: h.ApiErrorStub }));

vi.mock('../terminal/TerminalView', async () => {
  const React = await import('react');
  return {
    TerminalView: (props: Record<string, unknown>) => {
      h.views.push(props);
      React.useEffect(() => {
        h.live++;
        h.maxLive = Math.max(h.maxLive, h.live);
        return () => {
          h.live--;
        };
      }, []);
      return React.createElement('div', { 'data-testid': 'terminal', 'data-ws': String(props.wsPath) });
    },
  };
});

function task(id: string, status = 'active', runtimeID?: string): TaskSummary {
  return {
    id,
    name: `任务 ${id}`,
    status,
    init_status: 'ok',
    branch: 'feat/x',
    worktree_path: '',
    mode: 'worktree',
    permission_mode: 'ask',
    updated_at: 0,
    attention_count: 0,
    ...(runtimeID !== undefined ? { runtime_instance_id: runtimeID } : {}),
  } as TaskSummary;
}

function snap(tasks: TaskSummary[], error = ''): ProjectsReadState {
  return { projects: [{ id: 'p1', name: '项目A', tasks } as unknown as Project], initialized: true, error };
}

interface HarnessProps {
  snapshot: ProjectsReadState;
  initial?: TerminalSelection;
  narrow?: boolean;
  currentTaskID?: string;
  isActive?: boolean;
  focusIntent?: TabFocusIntent | null;
  onTabFocusIntent?: (intent: TabFocusIntent) => void;
  fallbackIdentity?: ParallelColumnIdentity;
  columnWidth?: number;
  onOpenWorkbench?: (taskID: string) => void;
}

/** 模拟页面层：唯一持有 terminal 选择，写入经 onTerminalChange 回流。 */
function Harness({
  snapshot,
  initial = { kind: 'ai' },
  narrow = false,
  currentTaskID = 't1',
  isActive = false,
  focusIntent = null,
  onTabFocusIntent,
  fallbackIdentity,
  columnWidth,
  onOpenWorkbench,
}: HarnessProps) {
  const [terminal, setTerminal] = useState<TerminalSelection>(initial);
  return (
    <ParallelColumn
      taskID="t1"
      snapshot={snapshot}
      terminal={terminal}
      onTerminalChange={(s) => {
        h.changes.push(s);
        setTerminal(s);
      }}
      onRemove={() => {}}
      onMove={() => {}}
      canMoveEarlier
      canMoveLater
      narrow={narrow}
      currentTaskID={currentTaskID}
      isActive={isActive}
      focusIntent={focusIntent}
      onTabFocusIntent={onTabFocusIntent}
      fallbackIdentity={fallbackIdentity}
      columnWidth={columnWidth}
      onOpenWorkbench={onOpenWorkbench}
    />
  );
}

const mounted: Array<() => void> = [];
function mount(props: HarnessProps) {
  const v = mountRaw(<Harness {...props} />);
  let done = false;
  const unmount = () => {
    if (done) return;
    done = true;
    v.unmount();
  };
  mounted.push(unmount);
  return { ...v, unmount, update: (next: HarnessProps) => rerender(v.root, <Harness {...next} />) };
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

function lastView(): Record<string, unknown> {
  return h.views[h.views.length - 1] as Record<string, unknown>;
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent?.trim() === text,
  );
}

function byLabel(container: HTMLElement, label: string): HTMLButtonElement | undefined {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? undefined;
}

function click(el: HTMLElement | undefined) {
  if (!el) throw new Error('button not found');
  act(() => el.click());
}

beforeEach(() => {
  vi.clearAllMocks();
  h.views.length = 0;
  h.changes.length = 0;
  h.live = 0;
  h.maxLive = 0;
  h.api.listTerminals.mockResolvedValue([{ terminal_id: 'sh-a' }, { terminal_id: 'sh-b' }]);
  h.api.createTerminal.mockResolvedValue({ terminal_id: 'sh-new' });
  h.api.closeTerminal.mockResolvedValue(undefined);
});

afterEach(() => {
  while (mounted.length) mounted.pop()?.();
});

describe('ParallelColumn：展示型身份回退与宽度变量', () => {
  it('unresolved 任务保留最后身份展示，但不挂载终端且不视为 found', async () => {
    const v = mount({
      snapshot: snap([], 'boom'),
      fallbackIdentity: { taskName: '旧任务', projectName: '旧项目', branch: 'main' },
    });
    await flush();
    expect(v.container.querySelector('.parallel-column-task-name')?.textContent).toBe('旧任务');
    expect(v.container.querySelector('.parallel-column-project')?.textContent).toBe('旧项目');
    expect(v.container.querySelector('.parallel-column-middle-ellipsis')).toBeNull();
    expect(v.container.querySelector('.parallel-column-branch')).toBeNull();
    expect(v.container.querySelector('.parallel-column-placeholder-title')?.textContent).toContain('任务信息暂不可用');
    expect(h.views).toHaveLength(0);
  });

  it('解析到 found 时以快照为准，不使用回退身份', async () => {
    const v = mount({
      snapshot: snap([task('t1', 'active', 'r1')]),
      fallbackIdentity: { taskName: '旧任务', projectName: '旧项目' },
    });
    await flush();
    expect(v.container.querySelector('.parallel-column-task-name')?.textContent).toBe('任务 t1');
  });

  it('columnWidth 写入 --parallel-column-width', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), columnWidth: 900 });
    await flush();
    const section = v.container.querySelector<HTMLElement>('.parallel-column');
    expect(section?.style.getPropertyValue('--parallel-column-width')).toBe('900px');
  });
});

describe('ParallelColumn：连接身份与单实例上界', () => {
  it('AI 活跃任务挂载即连接 AI，并传入并行栏专用开关', async () => {
    mount({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    const view = lastView();
    expect(view.wsPath).toBe('/ws/terminal/t1');
    expect(view.active).toBe(true);
    expect(view.navigationFocusEnabled).toBe(false);
    expect(view.suppressTakeoverOverlay).toBe(true);
    expect(view.connectionEpoch).toBe(0);
  });

  it('保存的 Shell 存在于最新成功列表时精确接回该 Shell', async () => {
    mount({ snapshot: snap([task('t1', 'active', 'r1')]), initial: { kind: 'shell', shellID: 'sh-b' } });
    await flush();
    expect(lastView().wsPath).toBe('/ws/terminal/shell/sh-b');
    expect(lastView().active).toBe(true);
    expect(h.changes).toHaveLength(0);
  });

  it('同一栏内切换标签只重建该栏终端，且任一时刻至多一个 TerminalView 存活', async () => {
    h.api.listTerminals.mockResolvedValue([{ terminal_id: 'sh-a' }, { terminal_id: 'sh-b' }, { terminal_id: 'sh-c' }]);
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    expect(h.live).toBe(1);
    click(buttonByText(v.container, 'shell 2'));
    await flush();
    expect(h.live).toBe(1);
    expect(lastView().wsPath).toBe('/ws/terminal/shell/sh-b');
    click(byLabel(v.container, 'AI 终端'));
    await flush();
    expect(lastView().wsPath).toBe('/ws/terminal/t1');
    expect(h.maxLive).toBe(1);
    expect(h.live).toBe(1);
  });

  it('快照刷新（同 runtime、attention 变化）不改变终端身份或重置 epoch', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    const before = h.views.length;
    v.update({ snapshot: { ...snap([task('t1', 'active', 'r1')]), projects: [{ id: 'p1', name: '项目A', tasks: [{ ...task('t1', 'active', 'r1'), attention_count: 3 }] } as unknown as Project] } });
    await flush();
    expect(h.views.length).toBeGreaterThan(before);
    expect(lastView().connectionEpoch).toBe(0);
    expect(h.maxLive).toBe(1);
    expect(h.live).toBe(1);
  });
});

describe('ParallelColumn：保存 Shell 恢复与缺失提示', () => {
  it('列表确认保存的 Shell 缺失：持久提示、回退 AI、不创建 Shell', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), initial: { kind: 'shell', shellID: 'sh-x' } });
    await flush();
    expect(h.changes).toEqual([{ kind: 'ai' }]);
    expect(lastView().wsPath).toBe('/ws/terminal/t1');
    expect(v.container.textContent).toContain('原 Shell 已不可用，已接回 AI 终端；未自动新建 Shell');
    expect(h.api.createTerminal).not.toHaveBeenCalled();
    click(buttonByText(v.container, '关闭'));
    expect(v.container.textContent).not.toContain('原 Shell 已不可用');
  });

  it('列表失败时保留保存的 Shell 选择：不连接 Shell、不回退 AI、显示重试', async () => {
    h.api.listTerminals.mockRejectedValueOnce(new h.ApiErrorStub(500, 'internal', 'down'));
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), initial: { kind: 'shell', shellID: 'sh-b' } });
    await flush();
    expect(h.changes).toHaveLength(0);
    expect(h.views.some((p) => String(p.wsPath).includes('/shell/'))).toBe(false);
    expect(v.container.textContent).toContain('[internal] down');
    h.api.listTerminals.mockResolvedValueOnce([{ terminal_id: 'sh-b' }]);
    click(buttonByText(v.container, '重试'));
    await flush();
    expect(lastView().wsPath).toBe('/ws/terminal/shell/sh-b');
    expect(lastView().active).toBe(true);
  });

  it('运行实例未决（active 空 ID）时保留配置 Shell、临时以 AI 恢复，且不发 Shell 列表请求', async () => {
    mount({ snapshot: snap([task('t1', 'active', '')]), initial: { kind: 'shell', shellID: 'sh-b' } });
    await flush();
    expect(lastView().wsPath).toBe('/ws/terminal/t1');
    expect(lastView().active).toBe(true);
    expect(h.api.listTerminals).not.toHaveBeenCalled();
    expect(h.changes).toHaveLength(0);
  });

  it('运行实例恢复为非空 ID：仅一次 AI 恢复 epoch，随后按保存选择对账', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', '')]), initial: { kind: 'shell', shellID: 'sh-b' } });
    await flush();
    const epochBefore = lastView().connectionEpoch;
    v.update({ snapshot: snap([task('t1', 'active', '')]) });
    await flush();
    expect(lastView().connectionEpoch).toBe(epochBefore);
    expect(h.api.listTerminals).not.toHaveBeenCalled();
    v.update({ snapshot: snap([task('t1', 'active', 'r2')]) });
    await flush();
    expect(h.api.listTerminals).toHaveBeenCalledTimes(1);
    expect(lastView().wsPath).toBe('/ws/terminal/shell/sh-b');
    expect(lastView().active).toBe(true);
    expect(h.changes).toHaveLength(0);
  });
});

describe('ParallelColumn：运行实例切换不泄漏旧 Shell', () => {
  it('active(oldID, 保存 Shell)→active(newID)：新快照提交前不挂载旧 Shell，并归一为 AI', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), initial: { kind: 'shell', shellID: 'sh-b' } });
    await flush();
    expect(lastView().wsPath).toBe('/ws/terminal/shell/sh-b');
    const mark = h.views.length;
    v.update({ snapshot: snap([task('t1', 'active', 'r2')]) });
    await flush();
    const after = h.views.slice(mark);
    expect(after.some((p) => String(p.wsPath).includes('/shell/') && p.active === true)).toBe(false);
    expect(h.changes).toEqual([{ kind: 'ai' }]);
    expect(lastView().wsPath).toBe('/ws/terminal/t1');
    expect(lastView().active).toBe(true);
    expect(h.maxLive).toBe(1);
  });

  it('非 active 后快照：终端卸载为 inactive 占位（不连接），不因迟到快照重连', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    expect(lastView().active).toBe(true);
    v.update({ snapshot: snap([task('t1', 'suspended', '')]) });
    await flush();
    expect(v.container.querySelector('[data-testid="terminal"]')).toBeNull();
    const placeholder = v.container.querySelector('.parallel-column-placeholder--inactive');
    expect(placeholder?.textContent).toBe('任务状态：suspended，终端已停止交互');
  });
});

/* ============ found active → missing/unresolved 时在途请求作废（review follow-up） ============ */

interface PendingList {
  resolve: (v: Array<{ terminal_id: string }>) => void;
  reject: (e: unknown) => void;
}

/** 下一次 listTerminals 挂起，由测试手动决定晚到的结果。 */
function holdNextList(): { pending: () => PendingList | undefined } {
  let pending: PendingList | undefined;
  h.api.listTerminals.mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        pending = { resolve, reject };
      }),
  );
  return { pending: () => pending };
}

function holdNext(method: 'createTerminal' | 'closeTerminal'): { resolve: (v?: unknown) => void; reject: (e: unknown) => void } {
  let slot: { resolve: (v?: unknown) => void; reject: (e: unknown) => void } | undefined;
  h.api[method].mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        slot = { resolve: resolve as (v?: unknown) => void, reject };
      }),
  );
  return {
    resolve: (v) => slot?.resolve(v),
    reject: (e) => slot?.reject(e),
  };
}

async function settle(fn: () => void) {
  await act(async () => {
    fn();
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('ParallelColumn：失去运行就绪时在途 Shell 回包不产生副作用', () => {
  it('GET 在途时 active→missing：晚到的缺失结果不回退 AI、不提示、不写选择', async () => {
    const list = holdNextList();
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), initial: { kind: 'shell', shellID: 'sh-b' } });
    await flush();
    v.update({ snapshot: snap([]) });
    await flush();
    expect(v.container.querySelector('.parallel-column-placeholder--missing')).not.toBeNull();
    await settle(() => list.pending()?.resolve([{ terminal_id: 'sh-a' }]));
    expect(h.changes).toHaveLength(0);
    expect(v.container.textContent).not.toContain('原 Shell 已不可用');
    expect(h.api.createTerminal).not.toHaveBeenCalled();
  });

  it('GET 在途时 active→unresolved：晚到的错误不写列表错误，保存选择不变', async () => {
    const list = holdNextList();
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), initial: { kind: 'shell', shellID: 'sh-b' } });
    await flush();
    v.update({ snapshot: snap([], 'boom') });
    await flush();
    expect(v.container.querySelector('.parallel-column-placeholder--unresolved')).not.toBeNull();
    await settle(() => list.pending()?.reject(new h.ApiErrorStub(500, 'internal', 'late')));
    expect(h.changes).toHaveLength(0);
    expect(v.container.textContent).not.toContain('[internal] late');
    expect(v.container.querySelector('.parallel-column-notice')).toBeNull();
  });

  it('POST 在途时 active→missing：晚到成功不选中新 Shell、不再对账', async () => {
    h.api.listTerminals.mockResolvedValue([{ terminal_id: 'sh-a' }]);
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    const listsBefore = h.api.listTerminals.mock.calls.length;
    const create = holdNext('createTerminal');
    click(byLabel(v.container, '新建 Shell'));
    v.update({ snapshot: snap([]) });
    await flush();
    await settle(() => create.resolve({ terminal_id: 'sh-new' }));
    expect(h.changes).toHaveLength(0);
    expect(h.api.listTerminals.mock.calls.length).toBe(listsBefore);
    expect(h.api.createTerminal).toHaveBeenCalledTimes(1);
  });

  it('POST 在途时 active→unresolved：晚到失败不显示结果未知，且不补偿、不重试', async () => {
    h.api.listTerminals.mockResolvedValue([{ terminal_id: 'sh-a' }]);
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    const listsBefore = h.api.listTerminals.mock.calls.length;
    const create = holdNext('createTerminal');
    click(byLabel(v.container, '新建 Shell'));
    v.update({ snapshot: snap([], 'boom') });
    await flush();
    await settle(() => create.reject(new h.ApiErrorStub(0, 'network_error', 'offline')));
    expect(v.container.textContent).not.toContain('操作结果未知');
    expect(h.api.listTerminals.mock.calls.length).toBe(listsBefore);
    expect(h.api.createTerminal).toHaveBeenCalledTimes(1);
    expect(h.changes).toHaveLength(0);
  });

  it('DELETE 在途时 active→unresolved：晚到成功不回退 AI、不补偿关闭、不对账', async () => {
    h.api.listTerminals.mockResolvedValue([{ terminal_id: 'sh-a' }]);
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), initial: { kind: 'shell', shellID: 'sh-a' } });
    await flush();
    const listsBefore = h.api.listTerminals.mock.calls.length;
    const close = holdNext('closeTerminal');
    click(byLabel(v.container, '关闭 shell 1'));
    v.update({ snapshot: snap([], 'boom') });
    await flush();
    await settle(() => close.resolve(undefined));
    expect(h.changes).toHaveLength(0);
    expect(h.api.listTerminals.mock.calls.length).toBe(listsBefore);
    expect(h.api.closeTerminal).toHaveBeenCalledTimes(1);
    expect(v.container.querySelector('.parallel-column-placeholder--unresolved')).not.toBeNull();
  });

  it('DELETE 在途时 active→missing：晚到失败不显示结果未知，保存选择不变', async () => {
    h.api.listTerminals.mockResolvedValue([{ terminal_id: 'sh-a' }]);
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), initial: { kind: 'shell', shellID: 'sh-a' } });
    await flush();
    const close = holdNext('closeTerminal');
    click(byLabel(v.container, '关闭 shell 1'));
    v.update({ snapshot: snap([]) });
    await flush();
    await settle(() => close.reject(new h.ApiErrorStub(500, 'internal', 'late')));
    expect(h.changes).toHaveLength(0);
    expect(v.container.textContent).not.toContain('操作结果未知');
  });
});

describe('ParallelColumn：DOM 类名契约（designer parallel-workspace.css）', () => {
  it('根节点的 active/current 类、中间省略结构与持久提示/接管类名与 CSS 一致', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), narrow: true, currentTaskID: 't1', isActive: true });
    await flush();
    const root = v.container.querySelector<HTMLElement>('section.parallel-column');
    expect(root?.classList.contains('parallel-column-active')).toBe(true);
    expect(root?.classList.contains('parallel-column-current')).toBe(true);
    expect(root?.classList.contains('is-active')).toBe(false);
    const project = v.container.querySelector<HTMLElement>('.parallel-column-project');
    expect(project?.textContent).toBe('项目A');
    expect(project?.querySelector('.parallel-column-middle-ellipsis')).toBeNull();
    expect(v.container.querySelector('.parallel-column-branch')).toBeNull();
    expect(v.container.querySelector('.parallel-column-header')?.textContent).not.toContain('feat/x');
    expect(v.container.querySelector('.parallel-column-task-name')?.textContent).toBe('任务 t1');
    expect(v.container.querySelector('.parallel-column-header-actions')).not.toBeNull();
    expect(v.container.querySelector('.parallel-column-task-line .parallel-column-status')).not.toBeNull();
  });

  it('工作台按钮仅显示箭头，位于 + 与 ⋯ 之间，点击只回调 taskID 且不改终端选择', () => {
    const onOpenWorkbench = vi.fn();
    const v = mount({ snapshot: snap([task('t1')]), onOpenWorkbench });

    const actions = v.container.querySelector<HTMLElement>('.parallel-column-header-actions')!;
    const buttons = [...actions.querySelectorAll<HTMLButtonElement>('button')];
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      '新建 Shell',
      '打开任务工作台：项目A / 任务 t1',
      '任务 t1 更多操作',
    ]);

    const workbench = buttons[1];
    expect(workbench.disabled).toBe(false);
    expect(workbench.title).toBe('打开任务工作台：项目A / 任务 t1');
    expect(workbench.textContent?.trim()).toBe('→');
    expect(workbench.querySelector('[aria-hidden]')?.textContent).toBe('→');
    click(workbench);

    expect(onOpenWorkbench).toHaveBeenCalledTimes(1);
    expect(onOpenWorkbench).toHaveBeenCalledWith('t1');
    expect(h.changes).toHaveLength(0);
  });

  it('任何解析或状态的工作台按钮都可点击，名称与标题一致，并逐一回调 taskID', () => {
    const onOpenWorkbench = vi.fn();
    const cases: Array<[string, ProjectsReadState, string]> = [
      ['活动', snap([task('t1')]), '打开任务工作台：项目A / 任务 t1'],
      ['挂起', snap([task('t1', 'suspended')]), '打开任务工作台：项目A / 任务 t1'],
      ['缺失', snap([]), '打开任务工作台：t1'],
      ['未解析', snap([], 'boom'), '打开任务工作台：t1'],
      ['加载中', { projects: [], initialized: false, error: '' }, '打开任务工作台：t1'],
    ];
    for (const [, state, name] of cases) {
      const v = mount({ snapshot: state, onOpenWorkbench });
      const workbench = v.container.querySelector<HTMLButtonElement>('.parallel-column-workbench')!;
      expect(workbench.disabled).toBe(false);
      expect(workbench.getAttribute('aria-label')).toBe(name);
      expect(workbench.title).toBe(name);
      expect(workbench.textContent?.trim()).toBe('→');
      click(workbench);
      v.unmount();
    }
    expect(onOpenWorkbench.mock.calls).toEqual([['t1'], ['t1'], ['t1'], ['t1'], ['t1']]);
  });

  it('非当前窄屏栏不带 current 类', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), narrow: true, currentTaskID: 't2' });
    await flush();
    expect(v.container.querySelector('section.parallel-column')?.classList.contains('parallel-column-current')).toBe(false);
  });

  it('接管与 notice 使用 designer 类名，接管文案保持原样', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    act(() => {
      (lastView().onState as (s: string) => void)('replaced');
    });
    const takeover = v.container.querySelector('.parallel-column-takeover');
    expect(takeover?.querySelector('.parallel-column-takeover-copy')?.textContent).toBe(
      '此 AI 终端已在其他标签页打开。接管后，另一标签页将断开。',
    );
    expect(takeover?.querySelector('.parallel-column-takeover-button')?.textContent).toBe('接管 AI 终端');
    expect(v.container.querySelector('.parallel-column-takeover-copy')).not.toBeNull();
  });
});

describe('ParallelColumn：接管锁与 Shell 操作', () => {
  it('4009 replaced 后不自动重连，仅显式接管清除锁', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    act(() => {
      (lastView().onState as (s: string) => void)('replaced');
    });
    expect(lastView().active).toBe(false);
    expect(v.container.textContent).toContain('此 AI 终端已在其他标签页打开。接管后，另一标签页将断开。');
    click(buttonByText(v.container, '接管 AI 终端'));
    await flush();
    expect(lastView().active).toBe(true);
    expect(lastView().suppressTakeoverOverlay).toBe(true);
  });

  it('Shell 接管锁跨标签往返保留，且 CTA 文案为 Shell 版', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), initial: { kind: 'shell', shellID: 'sh-a' } });
    await flush();
    act(() => {
      (lastView().onState as (s: string) => void)('replaced');
    });
    expect(v.container.textContent).toContain('此 Shell 终端已在其他标签页打开。接管后，另一标签页将断开。');
    click(byLabel(v.container, 'AI 终端'));
    click(buttonByText(v.container, 'shell 1'));
    await flush();
    expect(lastView().active).toBe(false);
    click(buttonByText(v.container, '接管 Shell'));
    await flush();
    expect(lastView().active).toBe(true);
  });

  it('删除当前 Shell 成功后父层选择回退 AI，并保持其他栏不受影响（同栏内）', async () => {
    h.api.listTerminals.mockResolvedValue([{ terminal_id: 'sh-a' }]);
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), initial: { kind: 'shell', shellID: 'sh-a' } });
    await flush();
    click(byLabel(v.container, '关闭 shell 1'));
    await flush();
    expect(h.api.closeTerminal).toHaveBeenCalledWith('sh-a');
    expect(h.changes).toEqual([{ kind: 'ai' }]);
    expect(lastView().wsPath).toBe('/ws/terminal/t1');
  });

  it('新建 Shell 成功后对账并选中新 Shell（用户未切换标签）', async () => {
    h.api.listTerminals.mockResolvedValue([{ terminal_id: 'sh-a' }, { terminal_id: 'sh-new' }]);
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    click(byLabel(v.container, '新建 Shell'));
    await flush();
    expect(h.changes).toEqual([{ kind: 'shell', shellID: 'sh-new' }]);
    expect(lastView().wsPath).toBe('/ws/terminal/shell/sh-new');
    expect(lastView().active).toBe(true);
    expect(h.api.listTerminals.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('Shell 操作失败：显示结果未知，并仅对账一次', async () => {
    h.api.createTerminal.mockRejectedValueOnce(new h.ApiErrorStub(0, 'network_error', 'offline'));
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    const listsBefore = h.api.listTerminals.mock.calls.length;
    click(byLabel(v.container, '新建 Shell'));
    await flush();
    expect(v.container.textContent).toContain('操作结果未知，已重新读取 Shell 列表');
    expect(h.api.listTerminals.mock.calls.length).toBe(listsBefore + 1);
    expect(h.api.createTerminal).toHaveBeenCalledTimes(1);
    expect(h.changes).toHaveLength(0);
  });

  it('新建 Shell 忙碌时以 spinner 替代 + 图标并切换无障碍名称，完成后恢复', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    const create = holdNext('createTerminal');
    click(byLabel(v.container, '新建 Shell'));

    const busy = byLabel(v.container, '新建 Shell，处理中');
    expect(busy?.querySelector('.parallel-column-spinner')).not.toBeNull();
    expect(busy?.textContent).toBe('');

    await settle(() => create.resolve({ terminal_id: 'sh-new' }));
    const idle = byLabel(v.container, '新建 Shell');
    expect(idle?.textContent).toBe('+');
    expect(idle?.querySelector('.parallel-column-spinner')).toBeNull();
  });

  it('REST 401 不显示本栏错误，留给全局认证失效流程', async () => {
    h.api.createTerminal.mockRejectedValueOnce(new h.ApiErrorStub(401, 'unauthorized', 'x'));
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    click(byLabel(v.container, '新建 Shell'));
    await flush();
    expect(v.container.textContent).not.toContain('操作结果未知');
    expect(h.changes).toHaveLength(0);
  });
});

describe('ParallelColumn：焦点 scope 与窄屏资格', () => {
  it('根节点带 taskID scope；标签真实点击生成 scope=taskID 的 intent 并先聚焦按钮', async () => {
    const onTabFocusIntent = vi.fn();
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), onTabFocusIntent });
    await flush();
    const root = v.container.querySelector<HTMLElement>('[data-terminal-focus-scope]');
    expect(root?.dataset.terminalFocusScope).toBe('t1');
    const shellTab = buttonByText(v.container, 'shell 1');
    expect(shellTab).toBeDefined();
    click(shellTab);
    expect(document.activeElement).toBe(shellTab);
    expect(onTabFocusIntent).toHaveBeenCalledTimes(1);
    expect(onTabFocusIntent.mock.calls[0][0]).toMatchObject({ scope: 't1', target: 'sh-a' });
  });

  it('只有 scope 匹配的 intent 才下发给本栏终端', async () => {
    const intent: TabFocusIntent = { seq: 1, ts: Date.now(), target: 'tui', scope: 't2' };
    mount({ snapshot: snap([task('t1', 'active', 'r1')]), focusIntent: intent });
    await flush();
    expect(lastView().focusIntent).toBeNull();
    const matched: TabFocusIntent = { seq: 2, ts: Date.now(), target: 'tui', scope: 't1' };
    mount({ snapshot: snap([task('t1', 'active', 'r1')]), focusIntent: matched });
    await flush();
    expect(lastView().focusIntent).toEqual(matched);
  });

  it('窄屏非当前栏不连接，切为当前栏后连接', async () => {
    const v = mount({ snapshot: snap([task('t1', 'active', 'r1')]), narrow: true, currentTaskID: 't2' });
    await flush();
    expect(lastView().active).toBe(false);
    v.update({ snapshot: snap([task('t1', 'active', 'r1')]), narrow: true, currentTaskID: 't1' });
    await flush();
    expect(lastView().active).toBe(true);
  });

  it('missing 占位不渲染终端、不建立连接，并显示不可用文案', async () => {
    const v = mount({ snapshot: snap([]) });
    await flush();
    expect(h.views).toHaveLength(0);
    expect(v.container.textContent).toContain('任务已不可用，可移除此栏');
  });
});

describe('ParallelColumn：首次确认非 active 后的保存 Shell 归一', () => {
  it('恢复的 Shell 在首次 suspended 观察即归一 AI；随后 active 时 Shell 列表 GET 挂起并失败，AI 仍直接接回且不聚焦', async () => {
    const v = mount({ snapshot: snap([task('t1', 'suspended')]), initial: { kind: 'shell', shellID: 'sh-b' } });
    await flush();
    expect(h.changes).toEqual([{ kind: 'ai' }]);
    expect(h.api.listTerminals).not.toHaveBeenCalled();

    const focusBefore = document.activeElement;
    const list = holdNextList();
    v.update({ snapshot: snap([task('t1', 'active', 'r1')]) });
    await flush();
    expect(list.pending()).toBeDefined();
    expect(lastView().wsPath).toBe('/ws/terminal/t1');
    expect(lastView().active).toBe(true);

    await settle(() => list.pending()?.reject(new h.ApiErrorStub(500, 'internal', 'down')));
    expect(lastView().wsPath).toBe('/ws/terminal/t1');
    expect(lastView().active).toBe(true);
    expect(h.views.some((p) => String(p.wsPath).includes('/shell/') && p.active === true)).toBe(false);
    expect(h.changes).toEqual([{ kind: 'ai' }]);
    expect(h.api.createTerminal).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(focusBefore);
  });
});
