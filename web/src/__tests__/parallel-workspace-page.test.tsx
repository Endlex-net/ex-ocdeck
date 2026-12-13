// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { Project, TaskSummary } from '../types';
import type { ProjectsReadState } from '../parallel-workspace/model';
import { PARALLEL_WORKSPACE_STORAGE_KEY } from '../parallel-workspace/persistence';
import { ParallelWorkspacePage } from '../pages/ParallelWorkspacePage';
import { mount, rerender, stubMatchMedia } from './cm-test-env';

/* 页面集成契约（parallel-orchestration-console tasks 3.3 / 3.6 / 3.7）：
 * 真实页面 + 真实 ParallelColumn / Navigator / 持久化，仅替换 api、TerminalView 与共享 hooks。
 * 覆盖：跨项目加入与去重、max 4、栏内菜单排序/移除（无生命周期调用）、损坏与写失败、
 * 导航回调（桌面/窄屏）、断点自动 current 仅内存、离屏连接、稳定实例、占位身份与焦点取消、
 * 菜单按所属 taskID 操作（导航停在 A 操作 B）、减少动效下的即时横向滚动。 */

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
    snapshot: {} as ProjectsReadState,
    narrow: false,
    views: [] as Array<Record<string, unknown>>,
    mounts: [] as string[],
    navigate: vi.fn(),
    api: {
      listTerminals: vi.fn(),
      createTerminal: vi.fn(),
      closeTerminal: vi.fn(),
    },
  };
});

vi.mock('../api', () => ({ api: h.api, ApiError: h.ApiErrorStub }));

vi.mock('../router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../router')>()),
  navigate: h.navigate,
}));

vi.mock('../hooks', () => ({
  useProjects: () => h.snapshot,
  useMediaQuery: () => h.narrow,
}));

vi.mock('../terminal/TerminalView', async () => {
  const React = await import('react');
  return {
    TerminalView: (props: Record<string, unknown>) => {
      h.views.push(props);
      React.useEffect(() => {
        h.mounts.push(String(props.wsPath));
      }, []);
      return React.createElement('div', { 'data-testid': 'terminal', 'data-ws': String(props.wsPath) });
    },
  };
});

function task(id: string, status = 'active'): TaskSummary {
  return {
    id,
    name: `任务 ${id}`,
    status,
    init_status: 'ok',
    branch: `feat/${id}`,
    worktree_path: '',
    mode: 'worktree',
    permission_mode: 'ask',
    updated_at: 0,
    attention_count: 0,
    runtime_instance_id: `rt-${id}`,
  } as TaskSummary;
}

function projectsState(
  projects: Array<{ id: string; name: string; tasks: TaskSummary[] }>,
  error = '',
): ProjectsReadState {
  return { projects: projects as unknown as Project[], initialized: true, error };
}

function allProjects(): ProjectsReadState {
  return projectsState([
    { id: 'p1', name: '项目A', tasks: [task('t1'), task('t3', 'stopped')] },
    { id: 'p2', name: '项目B', tasks: [task('t2'), task('t4'), task('t5')] },
  ]);
}

const KEY = PARALLEL_WORKSPACE_STORAGE_KEY;

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => data.clear(),
  };
}

function seed(value: unknown) {
  localStorage.setItem(KEY, JSON.stringify(value));
}

function saved(): { columns: Array<{ taskID: string; width?: number }>; currentTaskID?: string } | null {
  const raw = localStorage.getItem(KEY);
  return raw === null ? null : JSON.parse(raw);
}

function sectionsOf(c: HTMLElement): HTMLElement[] {
  return Array.from(c.querySelectorAll<HTMLElement>('.parallel-column'));
}

function columnOf(c: HTMLElement, taskID: string): HTMLElement {
  const found = sectionsOf(c).find((s) => s.dataset.terminalFocusScope === taskID);
  if (!found) throw new Error(`column not found: ${taskID}`);
  return found;
}

/** 按可见文本或无障碍名称（aria-label）查找按钮。 */
function buttonIn(scope: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll('button')).find(
    (b) => b.getAttribute('aria-label') === text || b.textContent?.trim() === text,
  );
  if (!found) throw new Error(`button not found: ${text}`);
  return found;
}

function click(el: HTMLElement) {
  act(() => el.click());
}

function pointerDown(el: HTMLElement) {
  act(() => {
    el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  });
}

/** 打开添加弹层（已打开则保持）。 */
function openAdd(c: HTMLElement) {
  if (!c.querySelector('.parallel-workspace-add-popover')) click(c.querySelector<HTMLElement>('.parallel-workspace-add-trigger')!);
}

function choose(c: HTMLElement, taskID: string) {
  openAdd(c);
  const select = c.querySelector('.parallel-workspace-add-popover select') as HTMLSelectElement;
  act(() => {
    select.value = taskID;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

/** 通过添加弹层加入任务（成功后弹层关闭）。 */
function addTask(c: HTMLElement, taskID: string) {
  choose(c, taskID);
  click(buttonIn(c, '加入工作区'));
}

/** 打开导航弹层（列表仅在打开时渲染）。 */
function openNav(c: HTMLElement) {
  if (!c.querySelector('.parallel-column-navigator-popover')) {
    click(c.querySelector<HTMLElement>('.parallel-column-navigator-position')!);
  }
}

function navItems(c: HTMLElement): HTMLButtonElement[] {
  openNav(c);
  return Array.from(c.querySelectorAll<HTMLButtonElement>('.parallel-column-navigator-button'));
}

/** 导航条位置文本（`N / M`）。 */
function navStatus(c: HTMLElement): string | undefined {
  return c.querySelector('.parallel-column-navigator-position strong')?.textContent ?? undefined;
}

/** 当前位置项的无障碍名称（弹层内 aria-current="location"）。 */
function navCurrentLabel(c: HTMLElement): string | null | undefined {
  openNav(c);
  return c.querySelector('.parallel-column-navigator [aria-current="location"]')?.getAttribute('aria-label');
}

function navStep(c: HTMLElement, label: '上一工作栏' | '下一工作栏'): HTMLButtonElement {
  const button = c.querySelector<HTMLButtonElement>(`.parallel-column-navigator button[aria-label="${label}"]`);
  if (!button) throw new Error(`navigator step not found: ${label}`);
  return button;
}

/** 打开某栏的更多菜单（已打开则保持），返回菜单元素。 */
function openMore(c: HTMLElement, taskID: string): HTMLElement {
  const column = columnOf(c, taskID);
  if (!column.querySelector('.parallel-column-more-menu')) click(column.querySelector<HTMLElement>('.parallel-column-more')!);
  return column.querySelector<HTMLElement>('.parallel-column-more-menu')!;
}

/** 在指定栏的更多菜单中执行一项（菜单目标只能是该栏 taskID）。 */
function menuAction(c: HTMLElement, taskID: string, label: '前移一栏' | '后移一栏' | '移除工作栏') {
  click(buttonIn(openMore(c, taskID), label));
}

function mountsOf(path: string): number {
  return h.mounts.filter((p) => p === path).length;
}

function lastProps(ws: string): Record<string, unknown> | undefined {
  return [...h.views].reverse().find((p) => p.wsPath === ws);
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('ParallelWorkspacePage', () => {
  let current: ReturnType<typeof mount> | undefined;
  let storage: Storage;

  function renderPage(): HTMLElement {
    current = mount(<ParallelWorkspacePage />);
    return current.container;
  }

  function rerenderPage() {
    if (!current) throw new Error('page is not mounted');
    rerender(current.root, <ParallelWorkspacePage />);
  }

  beforeEach(() => {
    storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    h.narrow = false;
    h.views.length = 0;
    h.mounts.length = 0;
    h.snapshot = allProjects();
    h.navigate.mockClear();
    h.api.listTerminals.mockResolvedValue([]);
    h.api.createTerminal.mockReset();
    h.api.closeTerminal.mockReset();
    Element.prototype.scrollTo = vi.fn();
    stubMatchMedia(false);
  });

  afterEach(() => {
    current?.unmount();
    current = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows the empty guidance with a projects link, the add entry and no fake columns', () => {
    const c = renderPage();

    expect(sectionsOf(c)).toHaveLength(0);
    expect(c.querySelector('.parallel-workspace-empty a')?.getAttribute('href')).toBe('#/projects');
    expect(c.querySelector('.parallel-workspace-add-trigger')).not.toBeNull();
    expect(c.querySelector('.parallel-column-navigator-position')).toBeNull();
    expect(c.querySelector('.od-resize-handle')).toBeNull();
    expect(c.querySelector('.parallel-workspace-toolbar')?.getAttribute('tabindex')).toBe('-1');
  });

  it('opens a configured active task workbench from its column header without changing layout or storage', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();
    const before = localStorage.getItem(KEY);
    const spy = vi.spyOn(storage, 'setItem');

    click(buttonIn(columnOf(c, 't1'), '打开任务工作台：项目A / 任务 t1'));

    expect(h.navigate).toHaveBeenCalledTimes(1);
    expect(h.navigate).toHaveBeenCalledWith('/task/t1?from=parallel');
    expect(spy).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBe(before);
    expect(sectionsOf(c).map((s) => s.dataset.terminalFocusScope)).toEqual(['t1', 't2']);
    expect(c.querySelector('.parallel-column-navigator-open')).toBeNull();
  });

  it('opens the workbench of a configured non-active task from its header without changing layout or storage', () => {
    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t1'), task('t3', 'stopped')] }]);
    seed({ version: 1, columns: [{ taskID: 't3', terminal: { kind: 'ai' } }], currentTaskID: 't3' });
    const c = renderPage();
    const before = localStorage.getItem(KEY);
    const spy = vi.spyOn(storage, 'setItem');

    const workbench = columnOf(c, 't3').querySelector<HTMLButtonElement>('.parallel-column-workbench')!;
    expect(workbench.disabled).toBe(false);
    click(workbench);

    expect(h.navigate).toHaveBeenCalledTimes(1);
    expect(h.navigate).toHaveBeenCalledWith('/task/t3?from=parallel');
    expect(spy).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBe(before);
  });

  it('lists unconfigured active tasks once under 其他活动任务 and opens them without adding a column', () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    const c = renderPage();

    openNav(c);
    const popover = c.querySelector<HTMLElement>('.parallel-column-navigator-popover')!;
    expect(popover.querySelectorAll('[data-task-id="t1"]')).toHaveLength(1);
    expect(popover.querySelectorAll('[data-task-id="t2"]')).toHaveLength(1);
    expect(popover.querySelector('[data-task-id="t3"]')).toBeNull();
    expect(popover.textContent).toContain('其他活动任务');

    click(buttonIn(c, '打开任务工作台：项目B / 任务 t2'));

    expect(h.navigate).toHaveBeenCalledWith('/task/t2?from=parallel');
    expect(sectionsOf(c).map((s) => s.dataset.terminalFocusScope)).toEqual(['t1']);
    expect(saved()?.columns.map((col) => col.taskID)).toEqual(['t1']);
  });

  it('offers an active-task entry in an empty workspace that lists only active tasks', () => {
    const c = renderPage();

    const entry = c.querySelector<HTMLElement>('.parallel-column-navigator-entry')!;
    expect(entry.getAttribute('aria-label')).toBe('打开活动任务列表，共 4 个');
    expect(c.querySelector('.parallel-column-navigator-position')).toBeNull();

    click(entry);
    const popover = c.querySelector<HTMLElement>('.parallel-column-navigator-popover')!;
    expect(popover.textContent).not.toContain('尚未配置工作栏');
    expect(popover.querySelectorAll('.parallel-column-navigator-active')).toHaveLength(4);
    expect(popover.textContent).not.toContain('任务 t3');

    click(buttonIn(c, '打开任务工作台：项目B / 任务 t4'));
    expect(h.navigate).toHaveBeenCalledWith('/task/t4?from=parallel');
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('shows a muted note when columns exist but no task is active', () => {
    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t3', 'stopped')] }]);
    seed({ version: 1, columns: [{ taskID: 't3', terminal: { kind: 'ai' } }], currentTaskID: 't3' });
    const c = renderPage();

    openNav(c);
    const popover = c.querySelector<HTMLElement>('.parallel-column-navigator-popover')!;
    expect(popover.textContent).toContain('暂无正在执行的任务');
    expect(popover.querySelector('.parallel-column-navigator-open')).toBeNull();
  });

  it('restores toolbar focus when the last active task removes the focused empty-workspace item', () => {
    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t1')] }]);
    const c = renderPage();

    click(c.querySelector<HTMLElement>('.parallel-column-navigator-entry')!);
    expect(document.activeElement).toBe(c.querySelector('.parallel-column-navigator-active'));

    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t1', 'stopped')] }]);
    rerenderPage();

    expect(c.querySelector('.parallel-column-navigator')).toBeNull();
    expect(document.activeElement).toBe(c.querySelector('.parallel-workspace-toolbar'));
  });

  it('restores toolbar focus when the last active task removes an empty-workspace entry focused after Escape', () => {
    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t1')] }]);
    const c = renderPage();
    const entry = c.querySelector<HTMLElement>('.parallel-column-navigator-entry')!;

    click(entry);
    act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(entry);

    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t1', 'stopped')] }]);
    rerenderPage();

    expect(document.activeElement).toBe(c.querySelector('.parallel-workspace-toolbar'));
  });

  it('keeps normal open from the empty-workspace list to navigation only, without a focus fallback', () => {
    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t1')] }]);
    const c = renderPage();

    click(c.querySelector<HTMLElement>('.parallel-column-navigator-entry')!);
    click(buttonIn(c, '打开任务工作台：项目A / 任务 t1'));
    expect(h.navigate).toHaveBeenCalledWith('/task/t1?from=parallel');
    expect(c.querySelector('.parallel-column-navigator-popover')).toBeNull();

    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t1', 'stopped')] }]);
    rerenderPage();

    expect(c.querySelector('.parallel-column-navigator')).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it('does not move focus that is outside the empty-workspace entry when the last active task is removed', () => {
    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t1')] }]);
    const c = renderPage();
    click(c.querySelector<HTMLElement>('.parallel-column-navigator-entry')!);

    const outside = document.createElement('input');
    document.body.append(outside);
    act(() => outside.focus());
    expect(c.querySelector('.parallel-column-navigator-popover')).toBeNull();

    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t1', 'stopped')] }]);
    rerenderPage();

    expect(c.querySelector('.parallel-column-navigator')).toBeNull();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it('shows no active-task entry in an empty workspace when no task is active', () => {
    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t3', 'stopped')] }]);
    const c = renderPage();

    expect(c.querySelector('.parallel-workspace-empty')).not.toBeNull();
    expect(c.querySelector('.parallel-column-navigator')).toBeNull();
  });

  it('adds active tasks across projects, keeps add non-activating and disables occupied options', () => {
    const c = renderPage();

    addTask(c, 't2');

    expect(sectionsOf(c).map((s) => s.dataset.terminalFocusScope)).toEqual(['t2']);
    expect(c.querySelector('.parallel-column-active')).toBeNull();
    expect(saved()).toEqual({ version: 1, columns: [{ taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't2' });
    expect(c.querySelector('.parallel-workspace-add-popover')).toBeNull();

    addTask(c, 't1');

    openAdd(c);
    expect((c.querySelector('option[value="t2"]') as HTMLOptionElement).disabled).toBe(true);
    expect(c.querySelector('option[value="t3"]')).toBeNull();
  });

  it('enforces the max of four columns and disables the add trigger with the max reason', () => {
    const c = renderPage();

    for (const id of ['t1', 't2', 't4', 't5']) addTask(c, id);

    expect(sectionsOf(c)).toHaveLength(4);
    const trigger = c.querySelector<HTMLButtonElement>('.parallel-workspace-add-trigger') as HTMLButtonElement;
    expect(trigger.textContent).toBe('添加栏位');
    expect(trigger.disabled).toBe(true);
    expect(trigger.title).toBe('已达 4 栏上限');
    click(trigger);
    expect(c.querySelector('.parallel-workspace-add-popover')).toBeNull();
    expect(saved()?.columns).toHaveLength(4);
  });

  it('disables the add trigger with the no-active reason on empty setup and keeps the entry visible', () => {
    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t3', 'stopped')] }]);
    const c = renderPage();

    const trigger = c.querySelector<HTMLButtonElement>('.parallel-workspace-add-trigger') as HTMLButtonElement;
    expect(trigger.textContent).toBe('添加栏位');
    expect(trigger.disabled).toBe(true);
    expect(trigger.title).toBe('暂无可加入的活动任务');
    expect(c.querySelector('.parallel-workspace-empty')).not.toBeNull();
  });

  it('an already-open add popover keeps its in-popup hint when active tasks disappear', () => {
    const c = renderPage();
    openAdd(c);
    expect(c.querySelector('.parallel-workspace-add-hint')).toBeNull();

    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [task('t3', 'stopped')] }]);
    rerenderPage();

    expect(c.querySelector('.parallel-workspace-add-popover')).not.toBeNull();
    expect(c.querySelector('.parallel-workspace-add-hint')?.textContent).toBe('暂无可加入的活动任务');
    expect((c.querySelector('.parallel-workspace-add-popover select') as HTMLSelectElement).disabled).toBe(true);
  });

  it('moves and removes through each column menu, removing the last column back to empty without lifecycle calls', () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    const c = renderPage();

    menuAction(c, 't1', '后移一栏');
    expect(sectionsOf(c).map((s) => s.dataset.terminalFocusScope)).toEqual(['t2', 't1']);
    expect(saved()).toEqual({
      version: 1,
      columns: [{ taskID: 't2', terminal: { kind: 'ai' } }, { taskID: 't1', terminal: { kind: 'ai' } }],
      currentTaskID: 't1',
    });

    menuAction(c, 't1', '前移一栏');
    expect(sectionsOf(c).map((s) => s.dataset.terminalFocusScope)).toEqual(['t1', 't2']);

    menuAction(c, 't1', '移除工作栏');
    menuAction(c, 't2', '移除工作栏');
    expect(sectionsOf(c)).toHaveLength(0);
    expect(c.querySelector('.parallel-workspace-empty')).not.toBeNull();
    expect(saved()).toEqual({ version: 1, columns: [] });

    expect(h.api.createTerminal).not.toHaveBeenCalled();
    expect(h.api.closeTerminal).not.toHaveBeenCalled();
  });

  it('enters empty setup on corrupted storage with 布局未恢复 and keeps the original value', () => {
    localStorage.setItem(KEY, '{bad json');
    const spy = vi.spyOn(storage, 'setItem');

    const c = renderPage();

    expect(c.textContent).toContain('布局未恢复');
    expect(sectionsOf(c)).toHaveLength(0);
    expect(localStorage.getItem(KEY)).toBe('{bad json');
    expect(spy).not.toHaveBeenCalled();
  });

  it('shows the sanitized warning when stored entries were cleaned', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't1', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't1',
    });

    const c = renderPage();

    expect(c.textContent).toContain('布局已清理');
    expect(sectionsOf(c).map((s) => s.dataset.terminalFocusScope)).toEqual(['t1']);
  });

  it('shows 布局无法持久保存 on write failure and keeps the in-memory columns', () => {
    vi.spyOn(storage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    const c = renderPage();

    addTask(c, 't2');

    expect(c.querySelector('[role="alert"]')?.textContent).toContain('布局无法持久保存');
    expect(sectionsOf(c).map((s) => s.dataset.terminalFocusScope)).toEqual(['t2']);
  });

  it('desktop navigation scrolls only the columns container and persists nothing', () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    const c = renderPage();
    const scroller = c.querySelector<HTMLElement>('.parallel-columns') as HTMLElement;
    const scrollTo = vi.fn();
    Object.defineProperty(scroller, 'scrollTo', { value: scrollTo });
    const spy = vi.spyOn(storage, 'setItem');

    click(navItems(c)[1]);

    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo.mock.calls[0][0]).toMatchObject({ behavior: 'smooth' });
    expect(spy).not.toHaveBeenCalled();
    expect(saved()?.currentTaskID).toBe('t1');
  });

  it('desktop navigation uses an immediate JS scroll when prefers-reduced-motion is set', () => {
    stubMatchMedia(true);
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    const c = renderPage();
    const scroller = c.querySelector<HTMLElement>('.parallel-columns') as HTMLElement;
    const scrollTo = vi.fn();
    Object.defineProperty(scroller, 'scrollTo', { value: scrollTo });

    click(navItems(c)[1]);

    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo.mock.calls[0][0]).toMatchObject({ behavior: 'auto' });
  });

  it('narrow navigation persists currentTaskID without moving focus', () => {
    h.narrow = true;
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    const c = renderPage();

    click(navItems(c)[1]);

    expect(saved()?.currentTaskID).toBe('t2');
    expect(sectionsOf(c)[1].classList.contains('parallel-column-current')).toBe(true);
    expect(sectionsOf(c)[1].contains(document.activeElement)).toBe(false);
  });

  it('desktop to narrow picks the activated column in memory only', () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    const c = renderPage();
    pointerDown(sectionsOf(c)[1]);
    const spy = vi.spyOn(storage, 'setItem');

    h.narrow = true;
    rerenderPage();

    expect(sectionsOf(c)[1].classList.contains('parallel-column-current')).toBe(true);
    expect(sectionsOf(c)[0].classList.contains('parallel-column-current')).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(saved()?.currentTaskID).toBe('t1');
  });

  it('narrow mount keeps offscreen columns mounted, connects only the current one and keeps instances stable', () => {
    h.narrow = true;
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't2' });
    const c = renderPage();
    const first = sectionsOf(c)[0];

    expect(lastProps('/ws/terminal/t1')?.active).toBe(false);
    expect(lastProps('/ws/terminal/t2')?.active).toBe(true);

    h.narrow = false;
    rerenderPage();

    expect(sectionsOf(c)[0]).toBe(first);
  });

  it('keeps the last identity for a vanished task and marks it unavailable in the navigator', () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    const c = renderPage();

    h.snapshot = projectsState([
      { id: 'p1', name: '项目A', tasks: [task('t1')] },
      { id: 'p2', name: '项目B', tasks: [task('t4')] },
    ]);
    rerenderPage();

    const column = sectionsOf(c)[1];
    expect(column.querySelector('.parallel-column-task-name')?.textContent).toBe('任务 t2');
    expect(column.querySelector('.parallel-column-placeholder-title')?.textContent).toContain('任务已不可用');
    openNav(c);
    expect(c.querySelector('[data-unavailable="true"]')?.getAttribute('aria-label')).toContain('任务 t2');
  });

  it('desktop to narrow prefers the focused column over activation and current, without writing storage', () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't2' });
    const c = renderPage();
    act(() => buttonIn(sectionsOf(c)[0], 'AI 终端').focus());
    pointerDown(sectionsOf(c)[1]);
    const spy = vi.spyOn(storage, 'setItem');

    h.narrow = true;
    rerenderPage();

    expect(sectionsOf(c)[0].classList.contains('parallel-column-current')).toBe(true);
    expect(sectionsOf(c)[1].classList.contains('parallel-column-current')).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(saved()?.currentTaskID).toBe('t2');
  });

  it('a runtime new-instance AI normalization persists the full config', async () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'shell', shellID: 'sh-b' } }], currentTaskID: 't1' });
    h.api.listTerminals.mockResolvedValue([{ terminal_id: 'sh-b' }]);
    const c = renderPage();
    await flush();
    expect(lastProps('/ws/terminal/shell/sh-b')).toBeDefined();
    const spy = vi.spyOn(storage, 'setItem');

    h.snapshot = projectsState([{ id: 'p1', name: '项目A', tasks: [{ ...task('t1'), runtime_instance_id: 'rt-t1-new' }] }]);
    rerenderPage();
    await flush();

    expect(spy).toHaveBeenCalled();
    expect(saved()).toEqual({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    expect(lastProps('/ws/terminal/t1')).toBeDefined();
    expect(c.textContent).not.toContain('原 Shell 已不可用');
  });

  it('a confirmed-missing Shell normalization persists the AI selection', async () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'shell', shellID: 'sh-gone' } }], currentTaskID: 't1' });
    h.api.listTerminals.mockResolvedValue([]);
    const c = renderPage();
    await flush();

    expect(c.textContent).toContain('原 Shell 已不可用');
    expect(saved()).toEqual({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
  });

  it('narrow remove-current-last then add follows the visible current task instead of a stale position', () => {
    h.narrow = true;
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
        { taskID: 't4', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't4',
    });
    const c = renderPage();
    expect(navStatus(c)).toBe('3 / 3');
    expect(navCurrentLabel(c)).toContain('任务 t4');

    menuAction(c, 't4', '移除工作栏');

    expect(navStatus(c)).toBe('2 / 2');
    expect(navCurrentLabel(c)).toContain('任务 t2');
    expect(navStep(c, '下一工作栏').disabled).toBe(true);
    expect(navStep(c, '上一工作栏').disabled).toBe(false);

    addTask(c, 't5');

    expect(navStatus(c)).toBe('2 / 3');
    expect(navCurrentLabel(c)).toContain('任务 t2');
    expect(saved()).toEqual({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
        { taskID: 't5', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't2',
    });
    expect(sectionsOf(c).some((s) => s.contains(document.activeElement))).toBe(false);
  });

  it('narrow 前移/后移 from the current column respect the edges and keep the visible current task', () => {
    h.narrow = true;
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
        { taskID: 't4', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't2',
    });
    const c = renderPage();

    menuAction(c, 't2', '前移一栏');
    expect(saved()?.columns.map((col) => col.taskID)).toEqual(['t2', 't1', 't4']);
    expect(saved()?.currentTaskID).toBe('t2');
    expect(navStatus(c)).toBe('1 / 3');
    expect(navCurrentLabel(c)).toContain('任务 t2');
    expect(buttonIn(openMore(c, 't2'), '前移一栏').disabled).toBe(true);
    expect(navStep(c, '上一工作栏').disabled).toBe(true);

    menuAction(c, 't2', '后移一栏');
    expect(saved()?.columns.map((col) => col.taskID)).toEqual(['t1', 't2', 't4']);
    expect(navStatus(c)).toBe('2 / 3');
    expect(navCurrentLabel(c)).toContain('任务 t2');
  });

  it('narrow clear-all then repopulate restarts at the new current task with prev/next disabled', () => {
    h.narrow = true;
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    const c = renderPage();

    menuAction(c, 't1', '移除工作栏');
    expect(saved()).toEqual({ version: 1, columns: [] });
    expect(c.querySelector('.parallel-column-navigator-position')).toBeNull();

    addTask(c, 't2');

    expect(navStatus(c)).toBe('1 / 1');
    expect(navCurrentLabel(c)).toContain('任务 t2');
    expect(navStep(c, '上一工作栏').disabled).toBe(true);
    expect(navStep(c, '下一工作栏').disabled).toBe(true);
    expect(saved()?.currentTaskID).toBe('t2');
  });

  it('menu reorder/remove target the owning column while navigation stays on A and currentTaskID is unchanged', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
        { taskID: 't4', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't4',
    });
    const c = renderPage();
    const t1 = columnOf(c, 't1');
    const t4 = columnOf(c, 't4');
    const t1Mounts = mountsOf('/ws/terminal/t1');
    const t4Mounts = mountsOf('/ws/terminal/t4');

    // 导航停在 A（t1），而非 currentTaskID（t4）。
    click(navItems(c)[0]);
    expect(navStatus(c)).toBe('1 / 3');

    // 操作 B（t2）的菜单：后移一栏。
    menuAction(c, 't2', '后移一栏');
    expect(saved()?.columns.map((col) => col.taskID)).toEqual(['t1', 't4', 't2']);
    expect(saved()?.currentTaskID).toBe('t4');
    expect(navStatus(c)).toBe('1 / 3');

    // 再操作 B（t2）的菜单：移除。
    menuAction(c, 't2', '移除工作栏');
    expect(saved()?.columns.map((col) => col.taskID)).toEqual(['t1', 't4']);
    expect(saved()?.currentTaskID).toBe('t4');
    expect(navStatus(c)).toBe('1 / 2');

    // 既有栏 DOM 实例不重建，终端实例不重复挂载。
    expect(columnOf(c, 't1')).toBe(t1);
    expect(columnOf(c, 't4')).toBe(t4);
    expect(mountsOf('/ws/terminal/t1')).toBe(t1Mounts);
    expect(mountsOf('/ws/terminal/t4')).toBe(t4Mounts);
    expect(lastProps('/ws/terminal/t4')?.active).toBe(true);
  });

  it('cancels a pending tab focus intent when another column activates but keeps it for the same column', () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    const c = renderPage();

    click(buttonIn(sectionsOf(c)[0], 'AI 终端'));
    expect(lastProps('/ws/terminal/t1')?.focusIntent).not.toBeNull();

    pointerDown(sectionsOf(c)[0]);
    expect(lastProps('/ws/terminal/t1')?.focusIntent).not.toBeNull();

    pointerDown(sectionsOf(c)[1]);
    expect(lastProps('/ws/terminal/t1')?.focusIntent).toBeNull();
  });

  it('opening the add or a more popover cancels a pending tab focus intent; a menu move creates none', () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    const c = renderPage();

    click(buttonIn(sectionsOf(c)[0], 'AI 终端'));
    expect(lastProps('/ws/terminal/t1')?.focusIntent).not.toBeNull();
    openAdd(c);
    expect(lastProps('/ws/terminal/t1')?.focusIntent).toBeNull();

    click(buttonIn(sectionsOf(c)[0], 'AI 终端'));
    expect(lastProps('/ws/terminal/t1')?.focusIntent).not.toBeNull();
    openMore(c, 't1');
    expect(lastProps('/ws/terminal/t1')?.focusIntent).toBeNull();

    click(buttonIn(sectionsOf(c)[0], 'AI 终端'));
    expect(lastProps('/ws/terminal/t1')?.focusIntent).not.toBeNull();
    menuAction(c, 't1', '后移一栏');
    expect(saved()?.columns.map((col) => col.taskID)).toEqual(['t2', 't1']);
    expect(lastProps('/ws/terminal/t1')?.focusIntent).toBeNull();
  });
});
