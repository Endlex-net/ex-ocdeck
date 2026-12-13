// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { readFileSync } from 'node:fs';
import type { Project, TaskSummary } from '../types';
import type { ProjectsReadState } from '../parallel-workspace/model';
import { PARALLEL_WORKSPACE_STORAGE_KEY } from '../parallel-workspace/persistence';
import { ParallelWorkspacePage } from '../pages/ParallelWorkspacePage';
import { mount } from './cm-test-env';

/* 页面布局契约（parallel-orchestration-console tasks 3.4）：
 * 宽度公式、handle 与栏的同级结构、保存宽度恢复、键盘提交、导航位于滚动容器之外、
 * 窄屏隐藏 handle 但保留全部栏挂载。仅替换 api、TerminalView、hooks 与 ResizeObserver。 */

const h = vi.hoisted(() => ({
  snapshot: {} as ProjectsReadState,
  narrow: false,
  api: {
    listTerminals: vi.fn(),
    createTerminal: vi.fn(),
    closeTerminal: vi.fn(),
  },
}));

vi.mock('../api', () => ({ api: h.api, ApiError: class extends Error {} }));

vi.mock('../hooks', () => ({
  useProjects: () => h.snapshot,
  useMediaQuery: () => h.narrow,
}));

vi.mock('../terminal/TerminalView', async () => {
  const React = await import('react');
  return {
    TerminalView: (props: Record<string, unknown>) =>
      React.createElement('div', { 'data-testid': 'terminal', 'data-ws': String(props.wsPath) }),
  };
});

/* 透传真实 Navigator，同时记录页面传入的 props（offscreenTaskIDs / onOpen）。 */
const navCalls = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock('../components/ParallelColumnNavigator', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../components/ParallelColumnNavigator')>();
  const React = await import('react');
  return {
    ...actual,
    ParallelColumnNavigator: (props: Parameters<typeof actual.ParallelColumnNavigator>[0]) => {
      navCalls.push(props as unknown as Record<string, unknown>);
      return React.createElement(actual.ParallelColumnNavigator, props);
    },
  };
});

const KEY = PARALLEL_WORKSPACE_STORAGE_KEY;
const observers: ResizeObserverCallback[] = [];

class FakeResizeObserver {
  constructor(cb: ResizeObserverCallback) {
    observers.push(cb);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

function setPageWidth(width: number) {
  const cb = observers[observers.length - 1];
  act(() => cb([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver));
}

function task(id: string): TaskSummary {
  return {
    id,
    name: `任务 ${id}`,
    status: 'active',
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

/** 单项目下前 count 个活动任务（用于 3/4 栏场景）。 */
function activeTasksOf(count: number): ProjectsReadState {
  const tasks = Array.from({ length: count }, (_, i) => task(`t${i + 1}`));
  return { projects: [{ id: 'p1', name: '项目A', tasks }] as unknown as Project[], initialized: true, error: '' };
}

function allProjects(): ProjectsReadState {
  return {
    projects: [
      { id: 'p1', name: '项目A', tasks: [task('t1'), task('t2')] },
    ] as unknown as Project[],
    initialized: true,
    error: '',
  };
}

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

function saved(): { columns: Array<{ taskID: string; width?: number }> } {
  return JSON.parse(localStorage.getItem(KEY) ?? 'null');
}

function sectionsOf(c: HTMLElement): HTMLElement[] {
  return Array.from(c.querySelectorAll<HTMLElement>('.parallel-column'));
}

function handlesOf(c: HTMLElement): HTMLElement[] {
  return Array.from(c.querySelectorAll<HTMLElement>('.od-resize-handle'));
}

function widthVar(el: HTMLElement): string {
  return el.style.getPropertyValue('--parallel-column-width');
}

/** jsdom 无布局：以水平边界模拟元素在视口坐标中的位置。 */
function place(el: HTMLElement, left: number, right: number) {
  const rect = { left, right, x: left, top: 0, bottom: 10, y: 0, width: right - left, height: 10 };
  Object.defineProperty(el, 'getBoundingClientRect', { configurable: true, value: () => rect });
}

function lastNavProps(): Record<string, unknown> {
  return navCalls[navCalls.length - 1];
}

function click(el: HTMLElement) {
  act(() => el.click());
}

function buttonIn(scope: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.trim() === text);
  if (!found) throw new Error(`button not found: ${text}`);
  return found;
}

/** 通过添加弹层加入任务。 */
function addTask(c: HTMLElement, taskID: string) {
  click(c.querySelector<HTMLElement>('.parallel-workspace-add-trigger')!);
  const select = c.querySelector('.parallel-workspace-add-popover select') as HTMLSelectElement;
  act(() => {
    select.value = taskID;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  click(buttonIn(c, '加入工作区'));
}

/** 通过指定栏的更多菜单移除该栏。 */
function removeTask(c: HTMLElement, taskID: string) {
  const column = sectionsOf(c).find((s) => s.dataset.terminalFocusScope === taskID)!;
  click(column.querySelector<HTMLElement>('.parallel-column-more')!);
  click(buttonIn(column, '移除工作栏'));
}

function isSingle(c: HTMLElement): boolean {
  return c.querySelector('.parallel-columns')?.classList.contains('parallel-columns-single') ?? false;
}

/** jsdom 无 PointerEvent 与 pointer capture：用 MouseEvent + 自定义属性合成（同 resize.test）。 */
function pointer(type: string, clientX: number): Event {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY: 10, button: 0 });
  Object.defineProperty(ev, 'pointerId', { value: 1 });
  Object.defineProperty(ev, 'isPrimary', { value: true });
  return ev;
}

describe('ParallelWorkspacePage layout', () => {
  let current: ReturnType<typeof mount> | undefined;
  let storage: Storage;

  function renderPage(): HTMLElement {
    current = mount(<ParallelWorkspacePage />);
    return current.container;
  }

  beforeEach(() => {
    storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    observers.length = 0;
    navCalls.length = 0;
    h.narrow = false;
    h.snapshot = allProjects();
    h.api.listTerminals.mockResolvedValue([]);
    Element.prototype.scrollTo = vi.fn();
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => true);
  });

  afterEach(() => {
    current?.unmount();
    current = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('divides the available width between columns and clamps to 560..1200', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();

    setPageWidth(1300);
    expect(sectionsOf(c).map(widthVar)).toEqual(['647px', '647px']);
    expect(handlesOf(c)).toHaveLength(1);

    setPageWidth(500);
    expect(sectionsOf(c).map(widthVar)).toEqual(['560px', '560px']);
  });

  it('restores a saved 1200px width on a 375px narrow mount without overwriting it', () => {
    h.narrow = true;
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' }, width: 1200 }], currentTaskID: 't1' });
    const spy = vi.spyOn(storage, 'setItem');
    const c = renderPage();

    setPageWidth(375);

    expect(sectionsOf(c)[0].classList.contains('parallel-column-current')).toBe(true);
    expect(widthVar(sectionsOf(c)[0])).toBe('1200px');
    expect(handlesOf(c)).toHaveLength(0);
    expect(saved().columns[0].width).toBe(1200);
    expect(spy).not.toHaveBeenCalled();
  });

  it('fills a wide desktop viewport with one column whose saved 1200px width is kept in storage', () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' }, width: 1200 }], currentTaskID: 't1' });
    const spy = vi.spyOn(storage, 'setItem');
    const c = renderPage();

    setPageWidth(1600);

    expect(isSingle(c)).toBe(true);
    expect(widthVar(sectionsOf(c)[0])).toBe('');
    expect(handlesOf(c)).toHaveLength(0);
    expect(saved().columns[0].width).toBe(1200);
    expect(spy).not.toHaveBeenCalled();
  });

  it('fills a 954px desktop viewport with one column whose saved 560px width is ignored', () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' }, width: 560 }], currentTaskID: 't1' });
    const spy = vi.spyOn(storage, 'setItem');
    const c = renderPage();

    setPageWidth(954);

    expect(isSingle(c)).toBe(true);
    expect(widthVar(sectionsOf(c)[0])).toBe('');
    expect(saved().columns[0].width).toBe(560);
    expect(spy).not.toHaveBeenCalled();
  });

  it('restores saved widths when a second column is added and fills again after it is removed', () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' }, width: 900 }], currentTaskID: 't1' });
    const c = renderPage();
    setPageWidth(1300);
    expect(isSingle(c)).toBe(true);
    expect(widthVar(sectionsOf(c)[0])).toBe('');

    addTask(c, 't2');
    expect(isSingle(c)).toBe(false);
    expect(sectionsOf(c).map(widthVar)).toEqual(['900px', '647px']);
    expect(handlesOf(c)).toHaveLength(1);

    removeTask(c, 't2');
    expect(isSingle(c)).toBe(true);
    expect(widthVar(sectionsOf(c)[0])).toBe('');
    expect(handlesOf(c)).toHaveLength(0);
    expect(saved().columns).toHaveLength(1);
    expect(saved().columns[0].width).toBe(900);
  });

  it('does not apply the desktop single-column fill in narrow mode', () => {
    h.narrow = true;
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' }, width: 1200 }], currentTaskID: 't1' });
    const c = renderPage();

    setPageWidth(1600);

    expect(isSingle(c)).toBe(false);
    expect(widthVar(sectionsOf(c)[0])).toBe('1200px');
  });

  it('absorbs leftover desktop width in the last column for two saved 560px columns without writing to storage', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' }, width: 560 },
        { taskID: 't2', terminal: { kind: 'ai' }, width: 560 },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();
    const spy = vi.spyOn(storage, 'setItem');

    setPageWidth(1354);

    expect(sectionsOf(c).map(widthVar)).toEqual(['560px', '788px']);
    expect(saved().columns.map((col) => col.width)).toEqual([560, 560]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('absorbs a wide 2800px viewport in the last of two default columns and keeps the base width in storage', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();
    const spy = vi.spyOn(storage, 'setItem');

    setPageWidth(2800);

    expect(sectionsOf(c).map(widthVar)).toEqual(['1200px', '1594px']);
    expect(spy).not.toHaveBeenCalled();
  });

  it('keeps the non-last saved width and absorbs the leftover in the last column, leaving storage exact', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' }, width: 700 },
        { taskID: 't2', terminal: { kind: 'ai' }, width: 900 },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();

    setPageWidth(2800);

    expect(sectionsOf(c).map(widthVar)).toEqual(['700px', '2094px']);
    expect(saved().columns.map((col) => col.width)).toEqual([700, 900]);
  });

  it('keeps saved widths unchanged when their sum already reaches the columns area', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' }, width: 1200 },
        { taskID: 't2', terminal: { kind: 'ai' }, width: 1200 },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();

    setPageWidth(2000);

    expect(sectionsOf(c).map(widthVar)).toEqual(['1200px', '1200px']);
  });

  it('keeps saved widths unchanged when the columns area is below the combined minimum', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' }, width: 560 },
        { taskID: 't2', terminal: { kind: 'ai' }, width: 560 },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();

    setPageWidth(1000);

    expect(sectionsOf(c).map(widthVar)).toEqual(['560px', '560px']);
  });

  it('keeps the first two default columns at base and absorbs the remainder in the last of three columns', () => {
    h.snapshot = activeTasksOf(3);
    seed({
      version: 1,
      columns: ['t1', 't2', 't3'].map((taskID) => ({ taskID, terminal: { kind: 'ai' } })),
      currentTaskID: 't1',
    });
    const c = renderPage();

    setPageWidth(2000);

    expect(sectionsOf(c).map(widthVar)).toEqual(['662px', '662px', '664px']);
  });

  it('keeps the first three default columns at base and absorbs the remainder in the last of four columns', () => {
    h.snapshot = activeTasksOf(4);
    seed({
      version: 1,
      columns: ['t1', 't2', 't3', 't4'].map((taskID) => ({ taskID, terminal: { kind: 'ai' } })),
      currentTaskID: 't1',
    });
    const c = renderPage();

    setPageWidth(2400);

    expect(sectionsOf(c).map(widthVar)).toEqual(['595px', '595px', '595px', '597px']);
  });

  it('drags the first base width with a 1:1 handle while the last column absorbs the remainder, committing only the base', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();
    setPageWidth(2800);
    const spy = vi.spyOn(storage, 'setItem');
    const handle = handlesOf(c)[0];

    act(() => handle.dispatchEvent(pointer('pointerdown', 100)));
    act(() => handle.dispatchEvent(pointer('pointermove', 50)));
    expect(handle.getAttribute('aria-valuenow')).toBe('1150');
    expect(sectionsOf(c).map(widthVar)).toEqual(['1150px', '1644px']);
    expect(spy).not.toHaveBeenCalled();

    act(() => handle.dispatchEvent(pointer('pointerup', 50)));
    act(() => handle.dispatchEvent(pointer('lostpointercapture', 50)));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(saved().columns.map((col) => col.width)).toEqual([1150, undefined]);
    expect(sectionsOf(c).map(widthVar)).toEqual(['1150px', '1644px']);
  });

  it('cancelling a drag from the expanded state returns to the base geometry without writing storage', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();
    setPageWidth(2800);
    const spy = vi.spyOn(storage, 'setItem');
    const handle = handlesOf(c)[0];

    act(() => handle.dispatchEvent(pointer('pointerdown', 100)));
    act(() => handle.dispatchEvent(pointer('pointermove', 50)));
    expect(sectionsOf(c).map(widthVar)).toEqual(['1150px', '1644px']);

    act(() => handle.dispatchEvent(pointer('pointercancel', 50)));
    act(() => handle.dispatchEvent(pointer('lostpointercapture', 50)));
    expect(handle.getAttribute('aria-valuenow')).toBe('1200');
    expect(sectionsOf(c).map(widthVar)).toEqual(['1200px', '1594px']);
    expect(spy).not.toHaveBeenCalled();
    expect(saved().columns.map((col) => col.width)).toEqual([undefined, undefined]);
  });

  it('left-dragging a saved 560px base clamps at the minimum and keeps the geometry unchanged after commit', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' }, width: 560 },
        { taskID: 't2', terminal: { kind: 'ai' }, width: 560 },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();
    setPageWidth(1354);
    const handle = handlesOf(c)[0];

    act(() => handle.dispatchEvent(pointer('pointerdown', 100)));
    act(() => handle.dispatchEvent(pointer('pointermove', 50)));
    expect(handle.getAttribute('aria-valuenow')).toBe('560');
    expect(sectionsOf(c).map(widthVar)).toEqual(['560px', '788px']);

    act(() => handle.dispatchEvent(pointer('pointerup', 50)));
    act(() => handle.dispatchEvent(pointer('lostpointercapture', 50)));
    expect(saved().columns.map((col) => col.width)).toEqual([560, 560]);
    expect(sectionsOf(c).map(widthVar)).toEqual(['560px', '788px']);
  });

  it('right-dragging a saved 560px base widens the first column 1:1 and the last column absorbs the remainder', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' }, width: 560 },
        { taskID: 't2', terminal: { kind: 'ai' }, width: 560 },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();
    setPageWidth(1354);
    const handle = handlesOf(c)[0];

    act(() => handle.dispatchEvent(pointer('pointerdown', 100)));
    act(() => handle.dispatchEvent(pointer('pointermove', 150)));
    expect(handle.getAttribute('aria-valuenow')).toBe('610');
    expect(sectionsOf(c).map(widthVar)).toEqual(['610px', '738px']);
  });

  it('pointer movement stays in memory and a cancel restores the default width without persisting', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();
    setPageWidth(1300);
    const spy = vi.spyOn(storage, 'setItem');
    const handle = handlesOf(c)[0];

    act(() => handle.dispatchEvent(pointer('pointerdown', 100)));
    act(() => handle.dispatchEvent(pointer('pointermove', 150)));
    expect(widthVar(sectionsOf(c)[0])).toBe('697px');
    expect(spy).not.toHaveBeenCalled();

    act(() => handle.dispatchEvent(pointer('pointercancel', 150)));
    act(() => handle.dispatchEvent(pointer('lostpointercapture', 150)));
    expect(widthVar(sectionsOf(c)[0])).toBe('647px');
    expect(spy).not.toHaveBeenCalled();

    setPageWidth(1500);
    expect(sectionsOf(c).map(widthVar)).toEqual(['747px', '747px']);
    expect(saved().columns[0].width).toBeUndefined();
  });

  it('pointer drag persists only the committed width on pointerup', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();
    setPageWidth(1300);
    const spy = vi.spyOn(storage, 'setItem');
    const handle = handlesOf(c)[0];

    act(() => handle.dispatchEvent(pointer('pointerdown', 100)));
    act(() => handle.dispatchEvent(pointer('pointermove', 150)));
    expect(spy).not.toHaveBeenCalled();

    act(() => handle.dispatchEvent(pointer('pointerup', 150)));
    act(() => handle.dispatchEvent(pointer('lostpointercapture', 150)));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(saved().columns[0].width).toBe(697);
    expect(widthVar(sectionsOf(c)[0])).toBe('697px');
  });

  it('commits a keyboard resize once and persists the new width', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();
    setPageWidth(1300);

    act(() => {
      handlesOf(c)[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });

    expect(saved().columns[0].width).toBe(657);
    expect(widthVar(sectionsOf(c)[0])).toBe('657px');
    expect(widthVar(sectionsOf(c)[1])).toBe('647px');
  });

  it('renders neither columns nor handles, and only the active-task entry, when no column is configured', () => {
    const c = renderPage();

    expect(c.querySelector('.parallel-columns')).toBeNull();
    expect(handlesOf(c)).toHaveLength(0);
    expect(c.querySelector('.parallel-column-navigator-position')).toBeNull();
    expect(c.querySelector('.parallel-column-navigator-entry')).not.toBeNull();
    expect(c.querySelector('.parallel-workspace-empty')).not.toBeNull();
  });

  it('places the navigator outside the scroll container and lists every column', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();

    const nav = c.querySelector('.parallel-column-navigator') as HTMLElement;
    const scroller = c.querySelector('.parallel-columns') as HTMLElement;
    expect(nav.closest('.parallel-workspace-toolbar')).not.toBeNull();
    expect(scroller.contains(nav)).toBe(false);
    click(nav.querySelector<HTMLElement>('.parallel-column-navigator-position')!);
    expect(nav.querySelectorAll('.parallel-column-navigator-item')).toHaveLength(2);
  });

  it('fuses identity, the terminal tabstrip, new-shell and more into one column header', () => {
    seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    const c = renderPage();

    const header = c.querySelector<HTMLElement>('.parallel-column-header') as HTMLElement;
    expect(header.querySelector('.parallel-column-identity')).not.toBeNull();
    expect(header.querySelector('.parallel-column-terminal-tabs .tabstrip-scroll')).not.toBeNull();
    expect(header.querySelector('.parallel-column-new-shell')).not.toBeNull();
    expect(header.querySelector('.parallel-column-workbench')).not.toBeNull();
    expect(header.querySelector('.parallel-column-more')).not.toBeNull();
    // 新建与更多不得进入 .tabstrip，避免扩大既有标签焦点白名单。
    const strip = header.querySelector<HTMLElement>('.tabstrip') as HTMLElement;
    expect(strip.querySelector('.parallel-column-new-shell, .parallel-column-more, .parallel-column-workbench')).toBeNull();
    expect(c.querySelector('.parallel-column-header-actions .parallel-column-remove')).toBeNull();
  });

  it('counts a column as offscreen unless it is fully inside the desktop viewport and refreshes on scroll', () => {
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't1',
    });
    const c = renderPage();
    const scroller = c.querySelector<HTMLElement>('.parallel-columns') as HTMLElement;
    const [first, second] = sectionsOf(c);
    place(scroller, 0, 800);
    place(first, 0, 600);
    place(second, 600, 1200);

    act(() => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(lastNavProps().offscreenTaskIDs).toEqual(['t2']);

    place(first, -600, 0);
    place(second, 0, 600);
    act(() => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(lastNavProps().offscreenTaskIDs).toEqual(['t1']);
  });

  it('passes an empty offscreen list to the narrow navigator and an onOpen callback in both modes', () => {
    h.narrow = true;
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't1',
    });
    renderPage();

    expect(lastNavProps().mode).toBe('narrow');
    expect(lastNavProps().offscreenTaskIDs).toEqual([]);
    expect(typeof lastNavProps().onOpen).toBe('function');
  });

  it('hides handles in narrow mode while keeping every column mounted', () => {
    h.narrow = true;
    seed({
      version: 1,
      columns: [
        { taskID: 't1', terminal: { kind: 'ai' } },
        { taskID: 't2', terminal: { kind: 'ai' } },
      ],
      currentTaskID: 't2',
    });
    const c = renderPage();

    expect(sectionsOf(c)).toHaveLength(2);
    expect(handlesOf(c)).toHaveLength(0);
  });

  it('defines every stylesheet class the page renders', () => {
    const css = readFileSync('src/parallel-workspace/parallel-workspace.css', 'utf8');

    for (const cls of [
      '.parallel-workspace-header',
      '.parallel-workspace-toolbar',
      '.parallel-workspace-add',
      '.parallel-workspace-add-trigger',
      '.parallel-workspace-add-popover',
      '.parallel-workspace-add-hint',
      '.parallel-workspace-storage-warning',
      '.parallel-workspace-empty',
      '.parallel-popover-anchor',
      '.parallel-popover',
      '.parallel-columns',
      '.parallel-column-navigator',
      '.parallel-column-navigator-offscreen-trigger',
      '.parallel-column-navigator-popover',
      '.parallel-column-navigator-offscreen',
      '.parallel-column-terminal-tabs',
      '.parallel-column-new-shell',
      '.parallel-column-workbench',
      '.parallel-column-spinner',
      '.parallel-column-more',
      '.parallel-column-more-menu',
      '.parallel-column-menu-item',
      '.parallel-column-menu-danger',
      '.parallel-column-resize-handle',
    ]) {
      expect(css).toContain(cls);
    }
  });
});
