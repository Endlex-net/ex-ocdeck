// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import {
  ParallelColumnNavigator,
  type ParallelColumnNavigate,
  type ParallelColumnNavigatorItem,
} from '../components/ParallelColumnNavigator';
import { mount, rerender } from './cm-test-env';

const css = readFileSync('src/parallel-workspace/parallel-workspace.css', 'utf8');
const navigatorSource = readFileSync('src/components/ParallelColumnNavigator.tsx', 'utf8');
const cleanups: Array<() => void> = [];

const items: ParallelColumnNavigatorItem[] = [
  { taskID: 'task-a', taskName: '修复订单结算', projectName: 'storefront', agentStatus: 'busy' },
  { taskID: 'task-b', taskName: '补充接口测试', projectName: 'api', agentStatus: 'idle', attentionCount: 2 },
  { taskID: 'task-c', taskName: '已挂起任务', projectName: 'worker', unavailableLabel: '已挂起' },
  { taskID: 'missing-id', taskName: '', unavailableLabel: '任务不存在' },
];

interface NavigatorOptions {
  offscreenTaskIDs?: readonly string[];
  onOpen?: () => void;
  activeItems?: readonly ParallelColumnNavigatorItem[];
  onOpenWorkbench?: (taskID: string) => void;
}

function desktopUI(position: number, onDesktopNavigate: ParallelColumnNavigate, options: NavigatorOptions = {}) {
  return (
    <ParallelColumnNavigator
      items={items}
      position={position}
      mode="desktop"
      onDesktopNavigate={onDesktopNavigate}
      {...options}
    />
  );
}

function narrowUI(position: number, onNarrowSelect: ParallelColumnNavigate, options: NavigatorOptions = {}) {
  return (
    <ParallelColumnNavigator
      items={items}
      position={position}
      mode="narrow"
      onNarrowSelect={onNarrowSelect}
      {...options}
    />
  );
}

function render(ui: React.ReactElement) {
  const mounted = mount(ui);
  cleanups.push(mounted.unmount);
  return mounted;
}

function update(root: Root, ui: React.ReactElement) {
  rerender(root, ui);
}

function columnButtons(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>('.parallel-column-navigator-button')];
}

function namedButton(container: HTMLElement, name: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.getAttribute('aria-label') === name,
  );
  if (!button) throw new Error(`找不到按钮：${name}`);
  return button;
}

function positionTrigger(container: HTMLElement): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>('.parallel-column-navigator-position')!;
}

function offscreenTrigger(container: HTMLElement): HTMLButtonElement {
  return container.querySelector<HTMLButtonElement>('.parallel-column-navigator-offscreen-trigger')!;
}

function click(button: HTMLButtonElement) {
  act(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}

function keydown(element: HTMLElement, key: string) {
  act(() => element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
}

function openFromPosition(container: HTMLElement) {
  click(positionTrigger(container));
}

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
}

/** jsdom 不执行媒体查询/样式表布局；显式模拟触发器响应式计算态。 */
function simulateComputedStyle(
  element: HTMLElement,
  overrides: { display?: string; visibility?: string },
) {
  const native = window.getComputedStyle;
  vi.spyOn(window, 'getComputedStyle').mockImplementation((target, pseudoElt) => {
    const style = native.call(window, target, pseudoElt);
    if (target !== element) return style;
    return new Proxy(style, {
      get(styleTarget, property) {
        if (property === 'getPropertyValue') {
          return (name: string) =>
            (name === 'display' || name === 'visibility' ? overrides[name] : undefined) ??
            styleTarget.getPropertyValue(name);
        }
        if (property === 'display' || property === 'visibility') {
          return overrides[property] ?? Reflect.get(styleTarget, property, styleTarget);
        }
        const value = Reflect.get(styleTarget, property, styleTarget);
        return typeof value === 'function' ? value.bind(styleTarget) : value;
      },
    });
  });
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  vi.restoreAllMocks();
});

describe('ParallelColumnNavigator', () => {
  it('关闭时只有紧凑工具条，没有常驻导航卡片；两个触发器控制同一弹层', () => {
    const view = render(desktopUI(1, vi.fn(), { offscreenTaskIDs: ['task-b', 'missing-id'] }));
    const position = positionTrigger(view.container);
    const offscreen = offscreenTrigger(view.container);

    expect(view.container.querySelectorAll('.parallel-column-navigator-controls > button')).toHaveLength(4);
    expect(view.container.querySelector('.parallel-column-navigator-popover')).toBeNull();
    expect(columnButtons(view.container)).toHaveLength(0);
    expect(position.getAttribute('aria-label')).toBe('打开工作栏与活动任务，当前位置 2 / 4');
    expect(offscreen.getAttribute('aria-label')).toBe('打开工作栏导航，2 栏在屏外');
    expect(position.getAttribute('aria-expanded')).toBe('false');
    expect(offscreen.getAttribute('aria-expanded')).toBe('false');
    expect(position.getAttribute('aria-controls')).toBe(offscreen.getAttribute('aria-controls'));
    expect(position.getAttribute('aria-controls')).not.toBe('');
    expect(position.type).toBe('button');
    expect(offscreen.type).toBe('button');
    expect(namedButton(view.container, '上一工作栏').textContent).not.toContain('上一栏');
    expect(namedButton(view.container, '下一工作栏').textContent).not.toContain('下一栏');

    openFromPosition(view.container);
    expect(view.container.querySelector('.parallel-column-navigator-popover')).not.toBeNull();
    expect(position.getAttribute('aria-expanded')).toBe('true');
    expect(offscreen.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(position.getAttribute('aria-controls')!)).toBe(
      view.container.querySelector('.parallel-column-navigator-popover'),
    );
  });

  it('屏外计数为零时隐藏入口但保留 50px 布局，非零时恢复可见', () => {
    const navigate = vi.fn();
    const view = render(desktopUI(0, navigate));
    const trigger = offscreenTrigger(view.container);
    expect(trigger.dataset.offscreenCount).toBe('0');

    update(view.root, desktopUI(0, navigate, { offscreenTaskIDs: ['task-a'] }));
    expect(offscreenTrigger(view.container)).toBe(trigger);
    expect(trigger.dataset.offscreenCount).toBe('1');

    expect(css).toMatch(
      /\.parallel-column-navigator-offscreen-trigger\s*\{[^}]*flex-basis:\s*50px/,
    );
    expect(css).toMatch(/\.parallel-column-navigator-offscreen-trigger\s*\{[^}]*width:\s*50px/);
    expect(rule(".parallel-column-navigator-offscreen-trigger[data-offscreen-count='0']")).toMatch(
      /visibility:\s*hidden/,
    );
    const narrow = css.slice(css.indexOf('@media (max-width: 767px)'));
    expect(narrow).toMatch(/\.parallel-column-navigator-offscreen-trigger\s*\{[^}]*display:\s*none/);
  });

  it('弹层按配置顺序展示全部栏位、当前项、屏外、attention 和不可用占位', () => {
    const view = render(desktopUI(1, vi.fn(), { offscreenTaskIDs: ['task-b', 'missing-id'] }));
    openFromPosition(view.container);
    const buttons = columnButtons(view.container);

    expect(buttons).toHaveLength(4);
    expect(buttons[0].textContent).toContain('修复订单结算');
    expect(buttons[0].textContent).toContain('storefront');
    expect(buttons[0].textContent).toContain('工作中');
    expect(buttons[1].textContent).toContain('等待人工');
    expect(buttons[1].textContent).toContain('2');
    expect(buttons[1].getAttribute('aria-label')).toContain('2 个待处理请求');
    expect(buttons[1].dataset.offscreen).toBe('true');
    expect(buttons[1].textContent).toContain('屏外');
    expect(buttons[1].getAttribute('aria-label')).toContain('屏外');
    expect(buttons[2].dataset.unavailable).toBe('true');
    expect(buttons[2].textContent).toContain('已挂起');
    expect(buttons[3].textContent).toContain('missing-id');
    expect(buttons[3].textContent).toContain('任务不存在');
    expect(buttons[3].dataset.offscreen).toBe('true');
    expect(buttons[1].getAttribute('aria-current')).toBe('location');
    expect(buttons.filter((button) => button.hasAttribute('aria-current'))).toHaveLength(1);
    expect(document.activeElement).toBe(buttons[1]);

    const position = view.container.querySelector('[role="status"]')!;
    expect(position.textContent).toContain('当前位置 / 总数');
    expect(position.textContent).toContain('2 / 4');
    expect(position.getAttribute('aria-live')).toBe('polite');
  });

  it('desktop 逐项和前/后按钮各发起一次导航请求，选择后关闭并归还位置触发器', () => {
    const onDesktopNavigate = vi.fn();
    const onOpen = vi.fn();
    const view = render(desktopUI(1, onDesktopNavigate, { onOpen }));

    click(namedButton(view.container, '上一工作栏'));
    click(namedButton(view.container, '下一工作栏'));
    openFromPosition(view.container);
    click(columnButtons(view.container)[3]);

    expect(onDesktopNavigate.mock.calls).toEqual([
      [{ index: 0, taskID: 'task-a' }],
      [{ index: 2, taskID: 'task-c' }],
      [{ index: 3, taskID: 'missing-id' }],
    ]);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('.parallel-column-navigator-popover')).toBeNull();
    expect(document.activeElement).toBe(positionTrigger(view.container));
    // 组件不自行改位置，位置仍由父级受控更新。
    expect(view.container.querySelector('[role="status"]')!.textContent).toContain('2 / 4');

    update(view.root, desktopUI(2, onDesktopNavigate, { onOpen }));
    expect(view.container.querySelector('[role="status"]')!.textContent).toContain('3 / 4');
    openFromPosition(view.container);
    expect(columnButtons(view.container)[2].getAttribute('aria-current')).toBe('location');
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('narrow 使用独立选择回调，并允许选择 missing/non-active 占位', () => {
    const onNarrowSelect = vi.fn();
    const view = render(narrowUI(0, onNarrowSelect));
    expect(view.container.querySelector('nav')!.dataset.mode).toBe('narrow');

    openFromPosition(view.container);
    click(columnButtons(view.container)[2]);
    openFromPosition(view.container);
    click(columnButtons(view.container)[3]);
    click(namedButton(view.container, '下一工作栏'));

    expect(onNarrowSelect.mock.calls).toEqual([
      [{ index: 2, taskID: 'task-c' }],
      [{ index: 3, taskID: 'missing-id' }],
      [{ index: 1, taskID: 'task-b' }],
    ]);
  });

  it('首末项边界禁用，不循环；空配置仍可打开弹层查看 0 / 0', () => {
    const navigate = vi.fn();
    const first = render(desktopUI(0, navigate));
    expect(namedButton(first.container, '上一工作栏').disabled).toBe(true);
    expect(namedButton(first.container, '下一工作栏').disabled).toBe(false);

    update(first.root, desktopUI(3, navigate));
    expect(namedButton(first.container, '上一工作栏').disabled).toBe(false);
    expect(namedButton(first.container, '下一工作栏').disabled).toBe(true);
    click(namedButton(first.container, '下一工作栏'));
    expect(navigate).not.toHaveBeenCalled();

    const empty = render(
      <ParallelColumnNavigator items={[]} position={0} mode="desktop" onDesktopNavigate={navigate} />,
    );
    expect(namedButton(empty.container, '上一工作栏').disabled).toBe(true);
    expect(namedButton(empty.container, '下一工作栏').disabled).toBe(true);
    expect(empty.container.querySelector('[role="status"]')!.textContent).toContain('0 / 0');
    expect(columnButtons(empty.container)).toHaveLength(0);
    positionTrigger(empty.container).focus();
    openFromPosition(empty.container);
    expect(empty.container.textContent).toContain('尚未配置工作栏');
    expect(document.activeElement).toBe(positionTrigger(empty.container));
  });

  it('屏外入口打开同一完整列表，Escape 关闭并归还该入口焦点', () => {
    const view = render(desktopUI(0, vi.fn(), { offscreenTaskIDs: ['task-c'] }));
    click(offscreenTrigger(view.container));
    expect(columnButtons(view.container)).toHaveLength(4);
    expect(document.activeElement).toBe(columnButtons(view.container)[0]);

    keydown(columnButtons(view.container)[0], 'Escape');

    expect(view.container.querySelector('.parallel-column-navigator-popover')).toBeNull();
    expect(document.activeElement).toBe(offscreenTrigger(view.container));
    expect(offscreenTrigger(view.container).getAttribute('aria-expanded')).toBe('false');
  });

  it('屏外入口在计数归零后 Escape 归还位置触发器，不聚焦隐藏原点', () => {
    const navigate = vi.fn();
    const view = render(desktopUI(0, navigate, { offscreenTaskIDs: ['task-c'] }));
    click(offscreenTrigger(view.container));
    expect(document.activeElement).toBe(columnButtons(view.container)[0]);

    update(view.root, desktopUI(0, navigate));
    simulateComputedStyle(offscreenTrigger(view.container), { visibility: 'hidden' });
    keydown(columnButtons(view.container)[0], 'Escape');

    expect(view.container.querySelector('.parallel-column-navigator-popover')).toBeNull();
    expect(document.activeElement).toBe(positionTrigger(view.container));
    expect(document.activeElement).not.toBe(offscreenTrigger(view.container));
    expect(navigate).not.toHaveBeenCalled();
  });

  it('屏外入口切换到 narrow 后选择仍调用一次 narrow 回调并归还位置触发器', () => {
    const onDesktopNavigate = vi.fn();
    const onNarrowSelect = vi.fn();
    const view = render(
      desktopUI(0, onDesktopNavigate, { offscreenTaskIDs: ['task-c'] }),
    );
    click(offscreenTrigger(view.container));

    update(view.root, narrowUI(0, onNarrowSelect));
    simulateComputedStyle(offscreenTrigger(view.container), { display: 'none' });
    click(columnButtons(view.container)[2]);

    expect(onNarrowSelect.mock.calls).toEqual([[{ index: 2, taskID: 'task-c' }]]);
    expect(onDesktopNavigate).not.toHaveBeenCalled();
    expect(view.container.querySelector('.parallel-column-navigator-popover')).toBeNull();
    expect(document.activeElement).toBe(positionTrigger(view.container));
  });

  it('屏外入口切换到 narrow 后 Escape 归还位置触发器且不发起选择', () => {
    const onNarrowSelect = vi.fn();
    const view = render(desktopUI(0, vi.fn(), { offscreenTaskIDs: ['task-c'] }));
    click(offscreenTrigger(view.container));

    update(view.root, narrowUI(0, onNarrowSelect));
    simulateComputedStyle(offscreenTrigger(view.container), { display: 'none' });
    keydown(columnButtons(view.container)[0], 'Escape');

    expect(onNarrowSelect).not.toHaveBeenCalled();
    expect(view.container.querySelector('.parallel-column-navigator-popover')).toBeNull();
    expect(document.activeElement).toBe(positionTrigger(view.container));
  });

  it('原生按钮可通过键盘点击激活，弹层项目均保留自然 Tab 顺序', () => {
    const view = render(desktopUI(1, vi.fn()));
    const trigger = positionTrigger(view.container);
    trigger.focus();
    // jsdom 不实现浏览器的 Enter/Space 默认 click 分发；click 即原生按钮激活后的同一处理路径。
    click(trigger);
    const buttons = columnButtons(view.container);
    expect(buttons.every((button) => button.tabIndex === 0)).toBe(true);
    expect(document.activeElement).toBe(buttons[1]);

    buttons[2].focus();
    expect(document.activeElement).toBe(buttons[2]);
    keydown(buttons[2], 'Tab');
    // 不拦截 Tab、不设置 roving tabindex，浏览器可继续访问后续项。
    expect(view.container.querySelector('.parallel-column-navigator-popover')).not.toBeNull();
    expect(document.activeElement).toBe(buttons[2]);
  });

  it('外点关闭不抢回明确点击的新焦点，之后也不会异步归还', () => {
    vi.useFakeTimers();
    const view = render(desktopUI(1, vi.fn()));
    const outside = document.createElement('button');
    outside.textContent = '外部操作';
    document.body.appendChild(outside);
    cleanups.push(() => outside.remove());
    openFromPosition(view.container);
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');

    act(() => {
      outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      outside.focus();
      vi.runAllTimers();
    });

    expect(view.container.querySelector('.parallel-column-navigator-popover')).toBeNull();
    expect(focus).not.toHaveBeenCalledWith({ preventScroll: true });
    expect(document.activeElement).toBe(outside);
    vi.useRealTimers();
  });

  it('键盘 focusin 移出弹层时关闭且不抢回新焦点', () => {
    const view = render(desktopUI(1, vi.fn()));
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    cleanups.push(() => outside.remove());
    openFromPosition(view.container);
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');

    act(() => outside.focus());

    expect(view.container.querySelector('.parallel-column-navigator-popover')).toBeNull();
    expect(document.activeElement).toBe(outside);
    expect(focus).not.toHaveBeenCalledWith({ preventScroll: true });
    expect(positionTrigger(view.container).getAttribute('aria-expanded')).toBe('false');
  });

  it('受控位置更新和模式切换只滚动列表，不重新聚焦或异步抢焦点', () => {
    const view = render(desktopUI(1, vi.fn()));
    openFromPosition(view.container);
    const buttons = columnButtons(view.container);
    buttons[2].focus();
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');

    update(view.root, desktopUI(2, vi.fn()));
    update(view.root, narrowUI(2, vi.fn()));

    expect(view.container.querySelector('.parallel-column-navigator-popover')).not.toBeNull();
    expect(document.activeElement).toBe(buttons[2]);
    expect(columnButtons(view.container)[2].getAttribute('aria-current')).toBe('location');
    expect(focus).not.toHaveBeenCalled();
  });

  it('组件没有把垂直 wheel 转成横向导航，也不直接访问持久化', () => {
    expect(navigatorSource).not.toContain('onWheel');
    expect(navigatorSource).not.toContain('localStorage.');
  });
});

const ITEM_HEIGHT = 48;
const VIEW_HEIGHT = 104;

function rectAt(top: number, height: number): DOMRect {
  return {
    left: 0,
    right: 340,
    top,
    bottom: top + height,
    width: 340,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

/** 4 项 × 48px、视口 104px 的模拟几何：scrollTop 按真实范围夹紧，按钮 rect 随滚动变化。 */
function installListGeometry(container: HTMLElement): HTMLElement {
  const list = container.querySelector<HTMLElement>('.parallel-column-navigator-list')!;
  const maxScroll = Math.max(0, items.length * ITEM_HEIGHT - VIEW_HEIGHT);
  let scroll = 0;
  Object.defineProperties(list, {
    scrollTop: {
      configurable: true,
      get: () => scroll,
      set: (value: number) => {
        scroll = Math.min(maxScroll, Math.max(0, value));
      },
    },
    scrollHeight: { configurable: true, get: () => items.length * ITEM_HEIGHT },
    clientHeight: { configurable: true, get: () => VIEW_HEIGHT },
  });
  list.getBoundingClientRect = () => rectAt(0, VIEW_HEIGHT);
  columnButtons(container).forEach((button, index) => {
    button.getBoundingClientRect = () => rectAt(index * ITEM_HEIGHT - scroll, ITEM_HEIGHT);
  });
  return list;
}

/** 按列表内按钮数量建模的几何（每个按钮一行）；记录每次 scrollTop 赋值，便于断言“未滚动”。 */
function installRowsGeometry(container: HTMLElement, rows: number): { list: HTMLElement; assigned: number[] } {
  const list = container.querySelector<HTMLElement>('.parallel-column-navigator-list')!;
  const maxScroll = Math.max(0, rows * ITEM_HEIGHT - VIEW_HEIGHT);
  const assigned: number[] = [];
  let scroll = 0;
  Object.defineProperties(list, {
    scrollTop: {
      configurable: true,
      get: () => scroll,
      set: (value: number) => {
        scroll = Math.min(maxScroll, Math.max(0, value));
        assigned.push(scroll);
      },
    },
    scrollHeight: { configurable: true, get: () => rows * ITEM_HEIGHT },
    clientHeight: { configurable: true, get: () => VIEW_HEIGHT },
  });
  list.getBoundingClientRect = () => rectAt(0, VIEW_HEIGHT);
  Array.from(list.querySelectorAll<HTMLButtonElement>('button')).forEach((button, index) => {
    button.getBoundingClientRect = () => rectAt(index * ITEM_HEIGHT - scroll, ITEM_HEIGHT);
  });
  return { list, assigned };
}

function activeRows(count: number): ParallelColumnNavigatorItem[] {
  return Array.from({ length: count }, (_, i) => ({ taskID: `task-${i}`, taskName: `任务 ${i}`, projectName: 'api' }));
}

function expectItemVisible(container: HTMLElement, index: number) {
  const view = container.querySelector<HTMLElement>('.parallel-column-navigator-list')!.getBoundingClientRect();
  const rect = columnButtons(container)[index].getBoundingClientRect();
  expect(rect.top).toBeGreaterThanOrEqual(view.top);
  expect(rect.bottom).toBeLessThanOrEqual(view.bottom);
}

describe('ParallelColumnNavigator 当前项可见性（仅弹层列表自身纵向滚动）', () => {
  const scrollIntoView = vi.fn();
  const scrollTo = vi.fn();
  const nativeScrollIntoView = Element.prototype.scrollIntoView;
  const nativeScrollTo = Element.prototype.scrollTo;

  beforeEach(() => {
    scrollIntoView.mockClear();
    scrollTo.mockClear();
    Element.prototype.scrollIntoView = scrollIntoView;
    Element.prototype.scrollTo = scrollTo;
  });

  afterEach(() => {
    Element.prototype.scrollIntoView = nativeScrollIntoView;
    Element.prototype.scrollTo = nativeScrollTo;
  });

  it('当前项移到 4/4 时只纵向滚动弹层列表，不滚动外层或再次聚焦', () => {
    const navigate = vi.fn();
    const view = render(desktopUI(0, navigate));
    openFromPosition(view.container);
    const list = installListGeometry(view.container);
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');
    expect(list.scrollTop).toBe(0);

    update(view.root, desktopUI(3, navigate));

    expect(list.scrollTop).toBe(88);
    expectItemVisible(view.container, 3);
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(scrollTo).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it('手动滚到末端后 previous 回到 1/4 时，被移出的首项重新可见', () => {
    const view = render(desktopUI(3, vi.fn()));
    openFromPosition(view.container);
    const list = installListGeometry(view.container);
    list.scrollTop = 88;

    update(view.root, desktopUI(2, vi.fn()));
    expectItemVisible(view.container, 2);

    update(view.root, desktopUI(1, vi.fn()));
    expectItemVisible(view.container, 1);

    update(view.root, desktopUI(0, vi.fn()));
    expect(list.scrollTop).toBe(0);
    expectItemVisible(view.container, 0);
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('选择项只回调并关闭，父级未更新位置前不滚动外层或聚焦终端', () => {
    const navigate = vi.fn();
    const view = render(desktopUI(0, navigate));
    openFromPosition(view.container);
    const list = installListGeometry(view.container);
    const focus = vi.spyOn(HTMLElement.prototype, 'focus');

    click(columnButtons(view.container)[3]);

    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({ index: 3, taskID: 'missing-id' });
    expect(list.scrollTop).toBe(0);
    expect(scrollIntoView).not.toHaveBeenCalled();
    expect(scrollTo).not.toHaveBeenCalled();
    // 唯一一次 focus 是完成操作后同步归还位置触发器。
    expect(focus).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(positionTrigger(view.container));
  });
});

describe('ParallelColumnNavigator 活动任务入口', () => {
  const unconfiguredActive: ParallelColumnNavigatorItem = {
    taskID: 'task-d',
    taskName: '新功能',
    projectName: 'api',
    agentStatus: 'idle',
    attentionCount: 1,
  };

  it('已配置的活动任务不在导航中重复提供打开按钮，主行仍只切换栏位', () => {
    const onDesktopNavigate = vi.fn();
    const onOpenWorkbench = vi.fn();
    const view = render(desktopUI(0, onDesktopNavigate, { activeItems: [items[0]], onOpenWorkbench }));
    click(positionTrigger(view.container));

    expect(view.container.querySelector('.parallel-column-navigator-open')).toBeNull();
    click(columnButtons(view.container)[1]);
    expect(onDesktopNavigate).toHaveBeenCalledWith({ index: 1, taskID: 'task-b' });
    expect(onOpenWorkbench).not.toHaveBeenCalled();
  });

  it('不为非活动、缺失或未解析的栏位提供打开按钮', () => {
    const view = render(desktopUI(0, vi.fn(), { activeItems: [items[0]], onOpenWorkbench: vi.fn() }));
    click(positionTrigger(view.container));

    for (const id of ['task-b', 'task-c', 'missing-id']) {
      expect(view.container.querySelector(`[data-task-id="${id}"] .parallel-column-navigator-open`)).toBeNull();
    }
    expect(view.container.querySelectorAll('.parallel-column-navigator-open')).toHaveLength(0);
  });

  it('把未配置的活动任务列为一次「其他活动任务」，已配置的活动任务不重复列出', () => {
    const onOpenWorkbench = vi.fn();
    const view = render(desktopUI(0, vi.fn(), { activeItems: [items[0], unconfiguredActive], onOpenWorkbench }));
    click(positionTrigger(view.container));

    const popover = view.container.querySelector<HTMLElement>('.parallel-column-navigator-popover')!;
    expect(popover.querySelectorAll('[data-task-id="task-a"]')).toHaveLength(1);
    expect(popover.querySelectorAll('[data-task-id="task-d"]')).toHaveLength(1);
    expect(popover.textContent).toContain('其他活动任务');
    click(namedButton(view.container, '打开任务工作台：api / 新功能，1 个待处理请求'));
    expect(onOpenWorkbench).toHaveBeenCalledWith('task-d');
  });

  it('没有活动任务时显示静默说明；全部活动任务均已配置时省略其他活动任务区', () => {
    const none = render(desktopUI(0, vi.fn(), { activeItems: [] }));
    click(positionTrigger(none.container));
    expect(none.container.textContent).toContain('暂无正在执行的任务');
    expect(none.container.textContent).not.toContain('其他活动任务');

    const allConfigured = render(desktopUI(0, vi.fn(), { activeItems: [items[0]] }));
    click(positionTrigger(allConfigured.container));
    expect(allConfigured.container.textContent).not.toContain('其他活动任务');
    expect(allConfigured.container.textContent).not.toContain('暂无正在执行的任务');
  });

  it('空工作区只显示打开活动任务入口，列表仅含活动任务并把焦点给首个活动项', () => {
    const onOpenWorkbench = vi.fn();
    const view = render(
      <ParallelColumnNavigator
        mode="empty"
        items={[]}
        position={0}
        activeItems={[unconfiguredActive, { taskID: 'task-e', taskName: '另一个任务', projectName: 'api' }]}
        onOpenWorkbench={onOpenWorkbench}
      />,
    );

    const entry = view.container.querySelector<HTMLButtonElement>('.parallel-column-navigator-entry')!;
    expect(entry.getAttribute('aria-label')).toBe('打开活动任务列表，共 2 个');
    expect(view.container.querySelector('.parallel-column-navigator-position')).toBeNull();
    expect(view.container.querySelector('.parallel-column-navigator-step')).toBeNull();

    click(entry);
    expect(view.container.textContent).not.toContain('尚未配置工作栏');
    const first = view.container.querySelector<HTMLButtonElement>('.parallel-column-navigator-active')!;
    expect(document.activeElement).toBe(first);
    click(first);
    expect(onOpenWorkbench).toHaveBeenCalledWith('task-d');
    expect(view.container.querySelector('.parallel-column-navigator-popover')).toBeNull();
  });

  it('空态弹层可用高度按入口顶边、间距与 8px 视口边距测量，窗口变化时重新测量', () => {
    const innerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 500 });
    try {
      const view = render(
        <ParallelColumnNavigator
          mode="empty"
          items={[]}
          position={0}
          activeItems={[unconfiguredActive]}
          onOpenWorkbench={vi.fn()}
        />,
      );
      const entry = view.container.querySelector<HTMLButtonElement>('.parallel-column-navigator-entry')!;
      let top = 433.2;
      const rect = () => ({ top, bottom: top + 44, left: 192, right: 308, height: 44, width: 116, x: 192, y: top });
      Object.defineProperty(entry, 'getBoundingClientRect', { configurable: true, value: rect });

      click(entry);
      const popover = view.container.querySelector<HTMLElement>('.parallel-column-navigator-popover')!;
      const available = '--parallel-empty-popover-available-height';
      // 500px 视口属于窄屏：间距 4px，顶部边距 8px，433.2 - 4 - 8 = 421.2。
      expect(parseFloat(popover.style.getPropertyValue(available))).toBeCloseTo(421.2, 5);

      top = 300;
      act(() => window.dispatchEvent(new Event('resize')));
      expect(parseFloat(popover.style.getPropertyValue(available))).toBeCloseTo(288, 5);
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
    }
  });

  it('焦点所在的其他活动任务被移除且无同栏主按钮时回落到位置触发器', () => {
    const view = render(desktopUI(0, vi.fn(), { activeItems: [unconfiguredActive], onOpenWorkbench: vi.fn() }));
    click(positionTrigger(view.container));
    act(() => namedButton(view.container, '打开任务工作台：api / 新功能，1 个待处理请求').focus());

    update(view.root, desktopUI(0, vi.fn(), { activeItems: [], onOpenWorkbench: vi.fn() }));

    expect(view.container.querySelector('.parallel-column-navigator-active')).toBeNull();
    expect(document.activeElement).toBe(positionTrigger(view.container));
  });

  it('滚动后移除焦点行，回落到的首个活动项被滚入本列表可视区', () => {
    const view = render(
      <ParallelColumnNavigator mode="empty" items={[]} position={0} activeItems={activeRows(20)} onOpenWorkbench={vi.fn()} />,
    );
    click(view.container.querySelector<HTMLButtonElement>('.parallel-column-navigator-entry')!);
    const { list, assigned } = installRowsGeometry(view.container, 20);
    list.scrollTop = 500;
    assigned.length = 0;
    act(() => view.container.querySelector<HTMLButtonElement>('[data-task-id="task-19"] button')!.focus());

    update(
      view.root,
      <ParallelColumnNavigator mode="empty" items={[]} position={0} activeItems={activeRows(19)} onOpenWorkbench={vi.fn()} />,
    );

    const first = view.container.querySelector<HTMLButtonElement>('[data-task-id="task-0"] button')!;
    expect(document.activeElement).toBe(first);
    expect(list.scrollTop).toBe(0);
    expect(first.getBoundingClientRect().top).toBeGreaterThanOrEqual(list.getBoundingClientRect().top);
    expect(first.getBoundingClientRect().bottom).toBeLessThanOrEqual(list.getBoundingClientRect().bottom);
  });

  it('回落项已在可视区内时不改变活动列表滚动位置', () => {
    const view = render(
      <ParallelColumnNavigator mode="empty" items={[]} position={0} activeItems={activeRows(20)} onOpenWorkbench={vi.fn()} />,
    );
    click(view.container.querySelector<HTMLButtonElement>('.parallel-column-navigator-entry')!);
    const { list, assigned } = installRowsGeometry(view.container, 20);
    act(() => view.container.querySelector<HTMLButtonElement>('[data-task-id="task-19"] button')!.focus());

    update(
      view.root,
      <ParallelColumnNavigator mode="empty" items={[]} position={0} activeItems={activeRows(19)} onOpenWorkbench={vi.fn()} />,
    );

    expect(document.activeElement).toBe(view.container.querySelector('[data-task-id="task-0"] button'));
    expect(list.scrollTop).toBe(0);
    expect(assigned).toEqual([]);
  });
});

describe('parallel-workspace.css presentational contracts', () => {
  it('桌面由 .parallel-columns 横向滚动，栏宽不设上限（呈现宽度可填满），保留 560px 最小宽与 6px 把手', () => {
    const columns = rule('.parallel-columns');
    expect(columns).toMatch(/display:\s*flex/);
    expect(columns).toMatch(/overflow-x:\s*auto/);
    expect(columns).toMatch(/overflow-y:\s*hidden/);
    expect(columns).toMatch(/overscroll-behavior-x:\s*contain/);

    const column = rule('.parallel-column');
    expect(column).toMatch(/flex:\s*0 0 var\(--parallel-column-width, 560px\)/);
    expect(column).toMatch(/min-width:\s*560px/);
    expect(column).toMatch(/max-width:\s*none/);
    expect(column).toMatch(/min-height:\s*0/);

    const handle = rule('.parallel-columns > .od-resize-handle.parallel-column-resize-handle');
    expect(handle).toMatch(/flex:\s*0 0 6px/);
    expect(handle).toMatch(/width:\s*6px/);

    expect(css).not.toMatch(/\.parallel-workspace\s+\.terminal-host[^}]*overflow/);
  });

  it('桌面单栏由 parallel-columns-single 填满可用宽度，多栏基础规则保留内联呈现宽度', () => {
    const single = rule('.parallel-columns.parallel-columns-single > .parallel-column');
    expect(single).toMatch(/flex:\s*1 1 0/);
    expect(single).toMatch(/width:\s*auto/);
    expect(single).toMatch(/max-width:\s*none/);
    expect(single).not.toMatch(/min-width/);

    const column = rule('.parallel-column');
    expect(column).toMatch(/flex:\s*0 0 var\(--parallel-column-width, 560px\)/);
    expect(column).toMatch(/max-width:\s*none/);
  });

  it('空态活动入口不参与栏位弹性布局，弹层以入口为锚点向上展开、水平居中且不使用 transform', () => {
    const nav = rule(".parallel-column-navigator[data-mode='empty']");
    expect(nav).toMatch(/flex:\s*0 0 auto/);
    expect(nav).toMatch(/height:\s*auto/);

    const popover = rule(".parallel-column-navigator[data-mode='empty'] .parallel-column-navigator-popover");
    expect(popover).toMatch(/top:\s*auto/);
    expect(popover).toMatch(/bottom:\s*calc\(100% \+ 6px\)/);
    expect(popover).toMatch(/left:\s*50%/);
    expect(popover).toMatch(/translate:\s*-50% 0/);
    expect(popover).not.toMatch(/transform/);
    expect(popover).toMatch(/max-height:\s*min\(360px, var\(--parallel-empty-popover-available-height, 360px\)\)/);

    const list = rule(".parallel-column-navigator[data-mode='empty'] .parallel-column-navigator-list");
    expect(list).toMatch(
      /max-height:\s*calc\(min\(360px, var\(--parallel-empty-popover-available-height, 360px\)\) - 8px\)/,
    );

    // 窄屏基础弹层 top 为 calc(100% + 4px)；空态覆盖必须在媒体查询内以更高特异性关闭 top 并改为 4px 间距，
    // 且窄屏上限为 60dvh 而非桌面 360px。
    const media = css.slice(css.indexOf('@media (max-width: 767px)'));
    const narrowEmpty = media.match(
      /\.parallel-column-navigator\[data-mode='empty'\] \.parallel-column-navigator-popover\s*\{([^}]*)\}/,
    )?.[1] ?? '';
    expect(narrowEmpty).toMatch(/top:\s*auto/);
    expect(narrowEmpty).toMatch(/bottom:\s*calc\(100% \+ 4px\)/);
    expect(narrowEmpty).toMatch(/max-height:\s*min\(60dvh, var\(--parallel-empty-popover-available-height, 60dvh\)\)/);

    const narrowList = media.match(
      /\.parallel-column-navigator\[data-mode='empty'\] \.parallel-column-navigator-list\s*\{([^}]*)\}/,
    )?.[1] ?? '';
    expect(narrowList).toMatch(
      /max-height:\s*calc\(min\(60dvh, var\(--parallel-empty-popover-available-height, 60dvh\)\) - 8px\)/,
    );
    expect(narrowList).not.toMatch(/360px/);

    expect(css).toMatch(/\.parallel-workspace-empty:has\(\.parallel-column-navigator-popover\)\s*\{[^}]*overflow:\s*visible/);
  });

  it('窄屏以同一祖先中的 current 类显示一栏，并临时忽略桌面保存宽度', () => {
    const media = css.slice(css.indexOf('@media (max-width: 767px)'));
    expect(media).not.toBe('');
    const narrowColumn = media.match(/\.parallel-column\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(narrowColumn).toMatch(/display:\s*none/);
    expect(narrowColumn).toMatch(/width:\s*100%/);
    expect(narrowColumn).toMatch(/min-width:\s*0/);
    expect(narrowColumn).toMatch(/max-width:\s*none/);

    const current = rule('.parallel-column.parallel-column-current');
    expect(current).toMatch(/display:\s*flex/);
    expect(rule('.parallel-columns > .od-resize-handle.parallel-column-resize-handle')).toMatch(
      /flex:\s*0 0 6px/,
    );
    expect(media).toMatch(
      /\.parallel-columns > \.od-resize-handle\.parallel-column-resize-handle\s*\{[^}]*display:\s*none/,
    );
    expect(media).toMatch(/\.parallel-columns\s*\{[^}]*overflow-x:\s*hidden/);
  });

  it('弱活动栏内嵌线与真实终端输入强调分离，不用 hover 或栏级 focus-within', () => {
    expect(rule('.parallel-column.parallel-column-active')).toMatch(/box-shadow:\s*inset 2px 0 0/);
    expect(css).toContain(
      '.parallel-column:has(.terminal-host[data-terminal-input-focused]) .parallel-column-terminal',
    );
    expect(css).not.toMatch(/\.parallel-column[^{]*:focus-within/);
    expect(css).not.toContain('.parallel-column:hover');
  });

  it('栏头工作台按钮为仅箭头的 28px 图标（与 + / ⋯ 同档），窄屏 44×44 命中区，不新增栏头行', () => {
    const button = rule('.parallel-column-workbench.btn');
    expect(button).toMatch(/width:\s*28px/);
    expect(button).toMatch(/height:\s*28px/);
    expect(button).toMatch(/color:\s*var\(--muted\)/);
    expect(button).toMatch(/border:\s*1px solid transparent/);
    expect(css).toMatch(/\.parallel-column-workbench:focus-visible/);
    expect(css).not.toMatch(/\.parallel-column-workbench\.btn:disabled/);
    expect(rule('.parallel-column-header-actions')).not.toMatch(/58px/);

    const media = css.slice(css.indexOf('@media (max-width: 767px)'));
    const narrowButton = media.match(/\.parallel-column-workbench\.btn\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(narrowButton).toMatch(/width:\s*44px/);
    expect(narrowButton).toMatch(/min-width:\s*44px/);
    expect(narrowButton).toMatch(/height:\s*44px/);
    expect(narrowButton).toMatch(/grid-column:\s*2/);
    expect(narrowButton).toMatch(/grid-row:\s*1 \/ span 2/);

    expect(media).toMatch(/\.parallel-column-header\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) 44px 32px/);
    expect(media).toMatch(/\.parallel-column-header\s*\{[^}]*grid-template-rows:\s*36px 36px/);
    expect(media).toMatch(/\.parallel-column-new-shell\.btn\s*\{[^}]*grid-column:\s*3/);
    expect(media).toMatch(/\.parallel-column-header-actions > \.parallel-popover-anchor\s*\{[^}]*grid-column:\s*3/);
  });

  it('导航已移除配置栏的打开按钮样式，仅保留其他活动任务与空态入口样式', () => {
    expect(css).not.toMatch(/\.parallel-column-navigator-open[\s,:{]/);
    expect(css).toContain('.parallel-column-navigator-open-label');
    expect(css).toContain('.parallel-column-navigator-entry');
  });

  it('D11 使用 44/52px 桌面 chrome、统一弹层和纵向 48px 导航行', () => {
    const toolbar = rule('.parallel-workspace-header');
    expect(toolbar).toMatch(/flex:\s*0 0 44px/);
    expect(toolbar).toMatch(/height:\s*44px/);
    expect(toolbar).toMatch(/overflow:\s*visible/);
    expect(rule('.parallel-workspace-title')).toMatch(/font:\s*600 13px/);

    const header = rule('.parallel-column-header');
    expect(header).toMatch(/flex:\s*0 0 52px/);
    expect(header).toMatch(/height:\s*52px/);
    expect(rule('.parallel-column-identity')).toContain('clamp(160px, 32%, 200px)');

    const navigation = rule('.parallel-column-navigator-popover');
    expect(navigation).toMatch(/width:\s*340px/);
    expect(navigation).toMatch(/max-height:\s*360px/);
    expect(navigation).toMatch(/border-radius:\s*10px/);
    expect(navigation).toMatch(/box-shadow:\s*var\(--shadow-pop\)/);
    expect(rule('.parallel-column-navigator-list')).toMatch(/overflow-y:\s*auto/);
    expect(rule('.parallel-column-navigator-button')).toMatch(/height:\s*48px/);

    expect(rule('.parallel-workspace-add-popover')).toMatch(/width:\s*320px/);
    expect(rule('.parallel-popover')).toMatch(/border-radius:\s*10px/);
    expect(css).not.toMatch(/transition:[^}]*\bwidth\b/);
  });

  it('窄屏工具条/栏头为 48/72px，主操作至少 44px 且 reduced-motion 取消动效', () => {
    const media = css.slice(css.indexOf('@media (max-width: 767px)'));
    expect(media).toMatch(/\.parallel-workspace-header\s*\{[^}]*height:\s*48px/);
    expect(media).toMatch(/\.parallel-column-header\s*\{[^}]*grid-template-rows:\s*36px 36px/);
    expect(media).toMatch(/\.parallel-column-header\s*\{[^}]*height:\s*72px/);
    expect(media).toMatch(/\.parallel-column-navigator-step\s*\{[^}]*height:\s*44px/);
    expect(media).toMatch(/\.parallel-workspace-add-popover select,[\s\S]*?height:\s*44px/);
    expect(media).toMatch(/\.parallel-column-navigator-popover\s*\{[^}]*max-height:\s*60dvh/);
    expect(media).toMatch(/\.parallel-column-new-shell\.btn,[\s\S]*?min-height:\s*32px/);

    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    expect(reduced).toMatch(/scroll-behavior:\s*auto !important/);
    expect(reduced).toMatch(/animation:\s*none !important/);
    expect(reduced).toMatch(/transition:\s*none !important/);
  });

  it('项目名完整展示不做省略或裁切，不再有分支片段样式，标签条独立横滚，任务名可最后收缩', () => {
    const project = rule('.parallel-column-project');
    expect(project).toMatch(/white-space:\s*nowrap/);
    expect(project).not.toMatch(/overflow|text-overflow/);
    expect(css).not.toContain('.parallel-column-branch');
    expect(css).not.toContain('.parallel-column-middle-ellipsis');
    expect(rule('.parallel-column-task-name')).toMatch(/text-overflow:\s*ellipsis/);
    expect(rule('.parallel-column-task-name')).toMatch(/min-width:\s*0/);
    expect(rule('.parallel-column .tabstrip-scroll')).toMatch(/overflow-x:\s*auto/);
    expect(rule('.parallel-column .tabstrip-scroll')).toMatch(/min-width:\s*0/);
  });

  it('B 方案标签条预览：选中项用中性表面，标签与 Shell 关闭按钮保持一致且不使用强调色下划线', () => {
    const active = rule('.parallel-column .parallel-column-terminal-tabs .tab-active:hover');
    expect(active).toMatch(/background:\s*var\(--surface-hover\)/);
    expect(active).toMatch(/color:\s*var\(--fg\)/);
    expect(active).toMatch(/box-shadow:\s*none/);
    expect(active).not.toMatch(/accent|inset 0 -2px/);
    expect(rule('.parallel-column .parallel-column-terminal-tabs .tab')).toMatch(/background:\s*transparent/);
    expect(rule('.parallel-column .parallel-column-terminal-tabs .tab-close')).toMatch(/opacity:\s*0\.6/);
    expect(rule('.parallel-column .parallel-column-terminal-tabs .tab-close:hover:not\(:disabled\)')).toMatch(
      /color:\s*var\(--fg\)/,
    );
  });

  it('包含持久 Shell 提示、单一父层接管 CTA、占位与存储警告样式', () => {
    for (const selector of [
      '.parallel-column-notice',
      '.parallel-column-notice-dismiss',
      '.parallel-column-takeover',
      '.parallel-column-takeover-button',
      '.parallel-column-placeholder--missing',
      '.parallel-column-placeholder--unresolved',
      '.parallel-column-placeholder--inactive',
      '.parallel-workspace-storage-warning',
    ]) {
      expect(css).toContain(selector);
    }
  });
});
