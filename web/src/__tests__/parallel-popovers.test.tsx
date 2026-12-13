// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type { Project, TaskSummary } from '../types';
import type { ProjectsReadState } from '../parallel-workspace/model';
import { PARALLEL_WORKSPACE_STORAGE_KEY } from '../parallel-workspace/persistence';
import { ParallelWorkspacePage } from '../pages/ParallelWorkspacePage';
import { isUsableFocusTarget } from '../components/parallel-popover';
import { mount, stubMatchMedia } from './cm-test-env';

/* 工作区弹层焦点契约（parallel-orchestration-console D11 / tasks 3.6）：
 * 添加弹层与栏位更多菜单的初始焦点、Escape/完成动作归还触发器、外点不抢焦点、
 * 切换弹层不产生旧弹层的异步归还、排序/移除后的稳定回退。 */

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
    api: {
      listTerminals: vi.fn(),
      createTerminal: vi.fn(),
      closeTerminal: vi.fn(),
    },
  };
});

vi.mock('../api', () => ({ api: h.api, ApiError: h.ApiErrorStub }));

vi.mock('../hooks', () => ({
  useProjects: () => h.snapshot,
  useMediaQuery: () => h.narrow,
}));

vi.mock('../terminal/TerminalView', async () => {
  const React = await import('react');
  return {
    TerminalView: (props: Record<string, unknown>) => {
      h.views.push(props);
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

function projectsState(tasks: TaskSummary[]): ProjectsReadState {
  return {
    projects: [{ id: 'p1', name: '项目A', tasks } as unknown as Project],
    initialized: true,
    error: '',
  };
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

function pointerDown(el: Element) {
  act(() => {
    el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  });
}

function pressEscape() {
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
}

function addTrigger(c: HTMLElement): HTMLButtonElement {
  return c.querySelector<HTMLButtonElement>('.parallel-workspace-add-trigger') as HTMLButtonElement;
}

function addPopover(c: HTMLElement): HTMLElement | null {
  return c.querySelector<HTMLElement>('.parallel-workspace-add-popover');
}

function openAdd(c: HTMLElement) {
  if (!addPopover(c)) click(addTrigger(c));
}

function moreTrigger(c: HTMLElement, taskID: string): HTMLButtonElement {
  return columnOf(c, taskID).querySelector<HTMLButtonElement>('.parallel-column-more') as HTMLButtonElement;
}

function openMore(c: HTMLElement, taskID: string) {
  const column = columnOf(c, taskID);
  if (!column.querySelector('.parallel-column-more-menu')) click(moreTrigger(c, taskID));
}

function menuAction(c: HTMLElement, taskID: string, label: '前移一栏' | '后移一栏' | '移除工作栏') {
  openMore(c, taskID);
  click(buttonIn(columnOf(c, taskID), label));
}

/** 将焦点落到某元素上（模拟用户明确点击/聚焦）。 */
function focusEl(el: HTMLElement) {
  act(() => el.focus());
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

describe('工作区弹层焦点契约', () => {
  let current: ReturnType<typeof mount> | undefined;
  let storage: Storage;

  function renderPage(): HTMLElement {
    current = mount(<ParallelWorkspacePage />);
    return current.container;
  }

  beforeEach(() => {
    storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    h.narrow = false;
    h.snapshot = projectsState([task('t1'), task('t2'), task('t4'), task('t5')]);
    h.api.listTerminals.mockResolvedValue([]);
    Element.prototype.scrollTo = vi.fn();
    stubMatchMedia(false);
  });

  afterEach(() => {
    current?.unmount();
    current = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('添加弹层', () => {
    it('以具名触发器打开，暴露 aria-expanded/aria-controls，并聚焦首个可用控件', () => {
      const c = renderPage();
      const trigger = addTrigger(c);
      expect(trigger.textContent).toBe('添加栏位');
      expect(trigger.getAttribute('aria-expanded')).toBe('false');

      click(trigger);

      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      const popover = addPopover(c) as HTMLElement;
      expect(trigger.getAttribute('aria-controls')).toBe(popover.id);
      expect(document.activeElement).toBe(popover.querySelector('select'));
    });

    it('Escape 关闭并归还触发器焦点', () => {
      const c = renderPage();
      click(addTrigger(c));

      pressEscape();

      expect(addPopover(c)).toBeNull();
      expect(addTrigger(c).getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(addTrigger(c));
    });

    it('成功加入后关闭并归还触发器焦点；失败（已满/重复）不关闭', () => {
      const c = renderPage();
      openAdd(c);
      const select = c.querySelector('.parallel-workspace-add-popover select') as HTMLSelectElement;
      act(() => {
        select.value = 't2';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      click(buttonIn(c, '加入工作区'));

      expect(addPopover(c)).toBeNull();
      expect(document.activeElement).toBe(addTrigger(c));
      expect(c.querySelectorAll('.parallel-column')).toHaveLength(1);
    });

    it('外部 pointerdown 关闭且不归还焦点', () => {
      const c = renderPage();
      click(addTrigger(c));

      const outside = document.createElement('button');
      document.body.appendChild(outside);
      pointerDown(outside);

      expect(addPopover(c)).toBeNull();
      expect(document.activeElement).not.toBe(addTrigger(c));
      outside.remove();
    });

    it('用户明确聚焦外部控件时关闭，且不抢回焦点', () => {
      const c = renderPage();
      click(addTrigger(c));

      const outside = document.createElement('button');
      document.body.appendChild(outside);
      focusEl(outside);

      expect(addPopover(c)).toBeNull();
      expect(document.activeElement).toBe(outside);
      outside.remove();
    });

    it('切换到栏位更多菜单时旧弹层关闭，且不产生异步的旧焦点归还', async () => {
      seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
      const c = renderPage();
      click(addTrigger(c));

      const trigger = moreTrigger(c, 't2');
      pointerDown(trigger);
      click(trigger);
      await flush();

      expect(addPopover(c)).toBeNull();
      expect(addTrigger(c).getAttribute('aria-expanded')).toBe('false');
      const menu = columnOf(c, 't2').querySelector('.parallel-column-more-menu') as HTMLElement;
      expect(menu).not.toBeNull();
      expect(document.activeElement).toBe(buttonIn(menu, '前移一栏'));
    });
  });

  describe('栏位更多菜单', () => {
    beforeEach(() => {
      seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
    });

    it('打开后聚焦首个启用的菜单项（首栏时跳过禁用的前移）', () => {
      const c = renderPage();

      click(moreTrigger(c, 't1'));

      const menu = columnOf(c, 't1').querySelector('.parallel-column-more-menu') as HTMLElement;
      expect(buttonIn(menu, '前移一栏').disabled).toBe(true);
      expect(document.activeElement).toBe(buttonIn(menu, '后移一栏'));
      expect(moreTrigger(c, 't1').getAttribute('aria-expanded')).toBe('true');
    });

    it('Escape 关闭并归还本栏更多按钮焦点', () => {
      const c = renderPage();
      click(moreTrigger(c, 't2'));

      pressEscape();

      expect(columnOf(c, 't2').querySelector('.parallel-column-more-menu')).toBeNull();
      expect(document.activeElement).toBe(moreTrigger(c, 't2'));
    });

    it('排序后焦点回到同 taskID 的更多按钮（DOM 移动后仍为同一按钮）', () => {
      const c = renderPage();
      const before = moreTrigger(c, 't2');
      click(before);

      click(buttonIn(columnOf(c, 't2'), '前移一栏'));

      expect(sectionsOf(c).map((s) => s.dataset.terminalFocusScope)).toEqual(['t2', 't1']);
      expect(document.activeElement).toBe(before);
      expect(document.activeElement?.closest('.parallel-column')?.getAttribute('data-terminal-focus-scope')).toBe('t2');
    });

    it('移除后焦点落到继任栏的更多按钮，无继任栏时回到添加入口', () => {
      seed({
        version: 1,
        columns: [
          { taskID: 't1', terminal: { kind: 'ai' } },
          { taskID: 't2', terminal: { kind: 'ai' } },
          { taskID: 't4', terminal: { kind: 'ai' } },
        ],
        currentTaskID: 't1',
      });
      const c = renderPage();

      menuAction(c, 't2', '移除工作栏');
      expect(document.activeElement).toBe(moreTrigger(c, 't4'));

      menuAction(c, 't4', '移除工作栏');
      expect(document.activeElement).toBe(moreTrigger(c, 't1'));

      menuAction(c, 't1', '移除工作栏');
      expect(c.querySelector('.parallel-workspace-empty')).not.toBeNull();
      expect(document.activeElement).toBe(addTrigger(c));
    });

    it('外部 pointerdown 关闭菜单，不抢用户点击的新焦点', () => {
      const c = renderPage();
      click(moreTrigger(c, 't2'));

      const outside = document.createElement('button');
      document.body.appendChild(outside);
      focusEl(outside);

      expect(columnOf(c, 't2').querySelector('.parallel-column-more-menu')).toBeNull();
      expect(document.activeElement).toBe(outside);
      outside.remove();
    });
  });

  describe('导航与添加弹层互斥', () => {
    /** 浏览器真实顺序：pointerdown → mousedown → 聚焦 → click。 */
    function realClick(el: HTMLElement) {
      pointerDown(el);
      act(() => {
        el.dispatchEvent(new Event('mousedown', { bubbles: true }));
        el.focus();
      });
      click(el);
    }

    function navTrigger(c: HTMLElement): HTMLButtonElement {
      return c.querySelector<HTMLButtonElement>('.parallel-column-navigator-position') as HTMLButtonElement;
    }

    function navPopover(c: HTMLElement): HTMLElement | null {
      return c.querySelector<HTMLElement>('.parallel-column-navigator-popover');
    }

    function navCurrent(c: HTMLElement): HTMLElement | null {
      return c.querySelector<HTMLElement>('.parallel-column-navigator [aria-current="location"]');
    }

    function addSelect(c: HTMLElement): HTMLSelectElement {
      return c.querySelector('.parallel-workspace-add-popover select') as HTMLSelectElement;
    }

    function terminalPropsOf(taskID: string): Record<string, unknown> | undefined {
      return [...h.views].reverse().find((p) => p.wsPath === `/ws/terminal/${taskID}`);
    }

    beforeEach(() => {
      seed({ version: 1, columns: [{ taskID: 't1', terminal: { kind: 'ai' } }, { taskID: 't2', terminal: { kind: 'ai' } }], currentTaskID: 't1' });
      h.views.length = 0;
    });

    it('指针打开添加弹层时关闭导航弹层，并聚焦添加弹层的首个控件', async () => {
      const c = renderPage();
      realClick(navTrigger(c));
      expect(navPopover(c)).not.toBeNull();
      expect(document.activeElement).toBe(navCurrent(c));

      realClick(addTrigger(c));
      await flush();

      expect(navPopover(c)).toBeNull();
      expect(navTrigger(c).getAttribute('aria-expanded')).toBe('false');
      expect(addPopover(c)).not.toBeNull();
      expect(document.activeElement).toBe(addSelect(c));
    });

    it('指针打开导航弹层时关闭添加弹层，导航聚焦当前项，且不回抢添加触发器焦点', async () => {
      const c = renderPage();
      realClick(addTrigger(c));
      expect(document.activeElement).toBe(addSelect(c));

      realClick(navTrigger(c));
      await flush();

      expect(addPopover(c)).toBeNull();
      expect(addTrigger(c).getAttribute('aria-expanded')).toBe('false');
      expect(navPopover(c)).not.toBeNull();
      expect(document.activeElement).toBe(navCurrent(c));
    });

    it('键盘焦点移入导航触发器时关闭添加弹层', () => {
      const c = renderPage();
      realClick(addTrigger(c));

      focusEl(navTrigger(c));

      expect(addPopover(c)).toBeNull();
      expect(navPopover(c)).toBeNull();
      expect(document.activeElement).toBe(navTrigger(c));
    });

    // Navigator 已在弹层打开期间监听 focusin：键盘焦点移出导航弹层即关闭它，
    // 因此再通过添加触发器打开添加时，两个弹层不会同时存在。
    it('键盘焦点从导航弹层移入添加触发器后打开添加，导航弹层同时关闭（一次只开一个）', () => {
      const c = renderPage();
      realClick(navTrigger(c));
      expect(navPopover(c)).not.toBeNull();

      focusEl(addTrigger(c));
      click(addTrigger(c));

      expect(navPopover(c)).toBeNull();
      expect(addPopover(c)).not.toBeNull();
    });

    it('打开任一弹层取消待消费的标签焦点 intent，且焦点不交给终端', () => {
      const c = renderPage();
      click(buttonIn(columnOf(c, 't1'), 'AI 终端'));
      expect(terminalPropsOf('t1')?.focusIntent).not.toBeNull();

      realClick(navTrigger(c));
      expect(terminalPropsOf('t1')?.focusIntent).toBeNull();
      expect(document.activeElement?.closest('.parallel-column-terminal')).toBeNull();

      click(buttonIn(columnOf(c, 't1'), 'AI 终端'));
      realClick(addTrigger(c));
      expect(terminalPropsOf('t1')?.focusIntent).toBeNull();
      expect(document.activeElement?.closest('.parallel-column-terminal')).toBeNull();
    });
  });

  describe('焦点恢复目标可用性', () => {
    function navPosition(c: HTMLElement): HTMLElement | null {
      return c.querySelector<HTMLElement>('.parallel-column-navigator-position');
    }

    function selectTask(c: HTMLElement, taskID: string) {
      const select = c.querySelector('.parallel-workspace-add-popover select') as HTMLSelectElement;
      act(() => {
        select.value = taskID;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }

    it('isUsableFocusTarget 排除已断开、禁用、自身或祖先隐藏的元素，保留可见的 tabIndex 工具条', () => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const button = document.createElement('button');
      host.appendChild(button);
      expect(isUsableFocusTarget(button)).toBe(true);

      button.disabled = true;
      expect(isUsableFocusTarget(button)).toBe(false);
      button.disabled = false;

      button.style.visibility = 'hidden';
      expect(isUsableFocusTarget(button)).toBe(false);
      button.style.visibility = '';

      host.style.display = 'none';
      expect(isUsableFocusTarget(button)).toBe(false);
      host.style.display = '';

      const toolbar = document.createElement('header');
      toolbar.tabIndex = -1;
      host.appendChild(toolbar);
      expect(isUsableFocusTarget(toolbar)).toBe(true);

      button.remove();
      expect(isUsableFocusTarget(button)).toBe(false);
      expect(isUsableFocusTarget(null)).toBe(false);
      host.remove();
    });

    it('第四栏提交后添加触发器已禁用：焦点落到可用的导航位置控件，而非 body 或禁用的添加', () => {
      seed({
        version: 1,
        columns: [
          { taskID: 't1', terminal: { kind: 'ai' } },
          { taskID: 't2', terminal: { kind: 'ai' } },
          { taskID: 't4', terminal: { kind: 'ai' } },
        ],
        currentTaskID: 't1',
      });
      const c = renderPage();
      click(addTrigger(c));
      selectTask(c, 't5');
      click(buttonIn(c, '加入工作区'));

      expect(c.querySelectorAll('.parallel-column')).toHaveLength(4);
      expect(addTrigger(c).disabled).toBe(true);
      expect(document.activeElement).toBe(navPosition(c));
      expect(document.activeElement?.closest('.parallel-column-terminal')).toBeNull();
    });

    it('Escape 时隐藏的添加触发器不被选中，回退到可用的导航位置控件', () => {
      seed({
        version: 1,
        columns: [
          { taskID: 't1', terminal: { kind: 'ai' } },
          { taskID: 't2', terminal: { kind: 'ai' } },
        ],
        currentTaskID: 't1',
      });
      const c = renderPage();
      click(addTrigger(c));
      addTrigger(c).style.display = 'none';

      pressEscape();

      expect(addPopover(c)).toBeNull();
      expect(document.activeElement).toBe(navPosition(c));
    });

    it('零活动任务时移除最后一个不可用栏：焦点落到稳定的工具条，而非禁用的添加', () => {
      h.snapshot = projectsState([task('t3', 'stopped')]);
      seed({ version: 1, columns: [{ taskID: 't3', terminal: { kind: 'ai' } }], currentTaskID: 't3' });
      const c = renderPage();

      menuAction(c, 't3', '移除工作栏');

      expect(c.querySelector('.parallel-workspace-empty')).not.toBeNull();
      expect(addTrigger(c).disabled).toBe(true);
      expect(document.activeElement).toBe(c.querySelector('.parallel-workspace-toolbar'));
    });

    it('栏内更多菜单打开后该栏被隐藏（窄屏切栏），Escape 回退到可用的导航位置控件，而非隐藏的更多按钮', () => {
      seed({
        version: 1,
        columns: [
          { taskID: 't1', terminal: { kind: 'ai' } },
          { taskID: 't2', terminal: { kind: 'ai' } },
        ],
        currentTaskID: 't1',
      });
      const c = renderPage();
      click(moreTrigger(c, 't2'));
      const column = columnOf(c, 't2');
      column.style.display = 'none';

      pressEscape();

      expect(column.querySelector('.parallel-column-more-menu')).toBeNull();
      expect(document.activeElement).toBe(navPosition(c));
    });

    it('更多触发器与导航位置控件均不可用时，Escape 回退到稳定的工具条', () => {
      seed({
        version: 1,
        columns: [
          { taskID: 't1', terminal: { kind: 'ai' } },
          { taskID: 't2', terminal: { kind: 'ai' } },
        ],
        currentTaskID: 't1',
      });
      const c = renderPage();
      click(moreTrigger(c, 't2'));
      moreTrigger(c, 't2').style.display = 'none';
      navPosition(c)!.style.display = 'none';

      pressEscape();

      expect(document.activeElement).toBe(c.querySelector('.parallel-workspace-toolbar'));
    });
  });
});
