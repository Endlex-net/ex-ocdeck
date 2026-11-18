// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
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

function desktopUI(position: number, onDesktopNavigate: ParallelColumnNavigate) {
  return (
    <ParallelColumnNavigator
      items={items}
      position={position}
      mode="desktop"
      onDesktopNavigate={onDesktopNavigate}
    />
  );
}

function narrowUI(position: number, onNarrowSelect: ParallelColumnNavigate) {
  return (
    <ParallelColumnNavigator items={items} position={position} mode="narrow" onNarrowSelect={onNarrowSelect} />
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

function click(button: HTMLButtonElement) {
  act(() => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? '';
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  vi.restoreAllMocks();
});

describe('ParallelColumnNavigator', () => {
  it('按配置顺序展示全部栏位、任务身份、attention 和不可用占位', () => {
    const view = render(desktopUI(1, vi.fn()));
    const buttons = columnButtons(view.container);

    expect(buttons).toHaveLength(4);
    expect(buttons[0].textContent).toContain('修复订单结算');
    expect(buttons[0].textContent).toContain('storefront');
    expect(buttons[0].textContent).toContain('工作中');
    expect(buttons[1].textContent).toContain('等待人工');
    expect(buttons[1].textContent).toContain('2');
    expect(buttons[1].getAttribute('aria-label')).toContain('2 个待处理请求');
    expect(buttons[2].dataset.unavailable).toBe('true');
    expect(buttons[2].textContent).toContain('已挂起');
    expect(buttons[3].textContent).toContain('missing-id');
    expect(buttons[3].textContent).toContain('任务不存在');
    expect(buttons[1].getAttribute('aria-current')).toBe('location');
    expect(buttons.filter((button) => button.hasAttribute('aria-current'))).toHaveLength(1);

    const position = view.container.querySelector('[role="status"]')!;
    expect(position.textContent).toContain('当前位置 / 总数');
    expect(position.textContent).toContain('2 / 4');
    expect(position.getAttribute('aria-live')).toBe('polite');
  });

  it('desktop 逐项和前/后按钮只发起导航请求，位置由父级受控更新', () => {
    const onDesktopNavigate = vi.fn();
    const view = render(desktopUI(1, onDesktopNavigate));
    const currentButton = columnButtons(view.container)[1];
    currentButton.focus();

    click(namedButton(view.container, '上一工作栏'));
    click(namedButton(view.container, '下一工作栏'));
    click(columnButtons(view.container)[3]);

    expect(onDesktopNavigate.mock.calls).toEqual([
      [{ index: 0, taskID: 'task-a' }],
      [{ index: 2, taskID: 'task-c' }],
      [{ index: 3, taskID: 'missing-id' }],
    ]);
    // 组件不自行改位置、不滚动、不聚焦其他元素。
    expect(view.container.querySelector('[role="status"]')!.textContent).toContain('2 / 4');
    expect(document.activeElement).toBe(currentButton);

    update(view.root, desktopUI(2, onDesktopNavigate));
    expect(view.container.querySelector('[role="status"]')!.textContent).toContain('3 / 4');
    expect(columnButtons(view.container)[2].getAttribute('aria-current')).toBe('location');
  });

  it('narrow 使用独立选择回调，并允许选择 missing/non-active 占位', () => {
    const onNarrowSelect = vi.fn();
    const view = render(narrowUI(0, onNarrowSelect));
    expect(view.container.querySelector('nav')!.dataset.mode).toBe('narrow');

    click(columnButtons(view.container)[2]);
    click(columnButtons(view.container)[3]);
    click(namedButton(view.container, '下一工作栏'));

    expect(onNarrowSelect.mock.calls).toEqual([
      [{ index: 2, taskID: 'task-c' }],
      [{ index: 3, taskID: 'missing-id' }],
      [{ index: 1, taskID: 'task-b' }],
    ]);
  });

  it('首末项边界禁用，不循环；空配置仍显示 0 / 0', () => {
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
    expect(empty.container.textContent).toContain('尚未配置工作栏');
  });

  it('组件没有把垂直 wheel 转成横向导航，也不直接访问持久化', () => {
    expect(navigatorSource).not.toContain('onWheel');
    expect(navigatorSource).not.toContain('localStorage.');
  });
});

describe('parallel-workspace.css presentational contracts', () => {
  it('桌面由 .parallel-columns 横向滚动并保留 560–1200px 栏宽与 6px 把手', () => {
    const columns = rule('.parallel-columns');
    expect(columns).toMatch(/display:\s*flex/);
    expect(columns).toMatch(/overflow-x:\s*auto/);
    expect(columns).toMatch(/overflow-y:\s*hidden/);
    expect(columns).toMatch(/overscroll-behavior-x:\s*contain/);

    const column = rule('.parallel-column');
    expect(column).toMatch(/flex:\s*0 0 var\(--parallel-column-width, 560px\)/);
    expect(column).toMatch(/min-width:\s*560px/);
    expect(column).toMatch(/max-width:\s*1200px/);
    expect(column).toMatch(/min-height:\s*0/);

    const handle = rule('.parallel-columns > .od-resize-handle.parallel-column-resize-handle');
    expect(handle).toMatch(/flex:\s*0 0 6px/);
    expect(handle).toMatch(/width:\s*6px/);

    expect(css).not.toMatch(/\.parallel-workspace\s+\.terminal-host[^}]*overflow/);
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

  it('弱活动栏边框与真实终端输入强调分离，不用 hover 或栏级 focus-within', () => {
    expect(rule('.parallel-column.parallel-column-active')).toMatch(/border-color:/);
    expect(css).toContain(
      '.parallel-column:has(.terminal-host[data-terminal-input-focused]) .parallel-column-terminal',
    );
    expect(css).not.toMatch(/\.parallel-column[^{]*:focus-within/);
    expect(css).not.toContain('.parallel-column:hover');
  });

  it('栏头提供中间省略片段，标签条独立横滚，任务名可最后收缩', () => {
    expect(rule('.parallel-column-middle-ellipsis-head')).toMatch(/text-overflow:\s*ellipsis/);
    expect(rule('.parallel-column-middle-ellipsis-tail')).toMatch(/flex:\s*0 0 auto/);
    expect(rule('.parallel-column-task-name')).toMatch(/text-overflow:\s*ellipsis/);
    expect(rule('.parallel-column-task-name')).toMatch(/min-width:\s*0/);
    expect(rule('.parallel-column .tabstrip-scroll')).toMatch(/overflow-x:\s*auto/);
    expect(rule('.parallel-column .tabstrip-scroll')).toMatch(/min-width:\s*0/);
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
