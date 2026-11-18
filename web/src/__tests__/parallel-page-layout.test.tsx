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

  it('renders neither columns, handles nor navigator when no column is configured', () => {
    const c = renderPage();

    expect(c.querySelector('.parallel-columns')).toBeNull();
    expect(handlesOf(c)).toHaveLength(0);
    expect(c.querySelector('.parallel-column-navigator')).toBeNull();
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
    expect(nav.parentElement).toBe(c.querySelector('.parallel-workspace'));
    expect(scroller.contains(nav)).toBe(false);
    expect(nav.querySelectorAll('.parallel-column-navigator-item')).toHaveLength(2);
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
      '.parallel-workspace-storage-warning',
      '.parallel-workspace-empty',
      '.parallel-columns',
      '.parallel-column-navigator',
      '.parallel-column-resize-handle',
    ]) {
      expect(css).toContain(cls);
    }
  });
});
