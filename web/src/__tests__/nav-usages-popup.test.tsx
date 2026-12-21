// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { NavUsagesPopup, type NavUsagesPopupProps } from '../components/nav/NavUsagesPopup';
import { NavExternalCard } from '../components/nav/NavExternalCard';
import type { LspNavLocation } from '../types';
import { mount, stubMatchMedia } from './cm-test-env';

/* 用法弹窗与库外卡片交互：条目跳转、含测试 toggle（loading 禁用）、excludedTestCount/truncated 提示、Esc 关闭；
 * 卡片复制路径与按钮可见性由 canOpen 决定。 */

// fixture 对齐后端 preview：库内为该行 trim 文本，空行为空串，库外为空串（此处省略字段）
const refs: LspNavLocation[] = [
  { path: 'a.go', line: 3, character: 1, external: false, preview: 'h := newHandler(cfg)' },
  { path: 'b.go', line: 10, character: 0, external: false, preview: '' },
  { path: '', line: 0, character: 0, external: true, externalPath: '/opt/x/y.go' },
];

let mounted: ReturnType<typeof mount> | null = null;
beforeEach(() => stubMatchMedia(false));
afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

function renderPopup(over: Partial<NavUsagesPopupProps> = {}) {
  const props: NavUsagesPopupProps = {
    references: refs,
    includeTests: false,
    excludedTestCount: 2,
    truncated: false,
    loading: false,
    onToggleTests: vi.fn(),
    onPick: vi.fn(),
    onClose: vi.fn(),
    ...over,
  };
  mounted = mount(<NavUsagesPopup {...props} />);
  return { props, c: mounted.container };
}

const buttonByText = (c: HTMLElement, text: string) =>
  Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.includes(text)) as HTMLButtonElement;

describe('NavUsagesPopup', () => {
  it('列出条目：路径 + 1-based 行号；库外条目带「外部」标记', () => {
    const { c } = renderPopup();
    const locs = Array.from(c.querySelectorAll('.nav-usages-list .nav-usages-loc')).map((el) => el.textContent);
    expect(locs).toEqual(['a.go:4', 'b.go:11', '/opt/x/y.go:1外部']);
    expect(c.querySelector('.nav-usages-external .nav-usages-tag')?.textContent).toBe('外部');
  });

  it('preview 非空才渲染（单行省略由 CSS 承担）；空串不留占位元素', () => {
    const { c } = renderPopup();
    const previews = Array.from(c.querySelectorAll('.nav-usages-preview')).map((el) => el.textContent);
    expect(previews).toEqual(['h := newHandler(cfg)']);
    expect(buttonByText(c, 'b.go:11').querySelector('.nav-usages-preview')).toBeNull();
  });

  it('点击库内条目回传原始落点', () => {
    const { c, props } = renderPopup();
    act(() => {
      buttonByText(c, 'b.go:11').click();
    });
    expect(props.onPick).toHaveBeenCalledWith(refs[1]);
  });

  it('库外条目可点击，回传原始条目交由上层外部 IDE 唤起（不站内打开）', () => {
    const { c, props } = renderPopup();
    act(() => {
      buttonByText(c, '/opt/x/y.go').click();
    });
    expect(props.onPick).toHaveBeenCalledWith(refs[2]);
  });

  it('含测试 toggle 调用 onToggleTests，并显示过滤计数', () => {
    const { c, props } = renderPopup();
    expect(buttonByText(c, '含测试 2').getAttribute('aria-pressed')).toBe('false');
    expect(c.textContent).toContain('已过滤 2 条测试引用');
    act(() => {
      buttonByText(c, '含测试 2').click();
    });
    expect(props.onToggleTests).toHaveBeenCalledTimes(1);
  });

  it('includeTests 开启后不再显示过滤提示，toggle 进入按下态', () => {
    const { c } = renderPopup({ includeTests: true, excludedTestCount: 0 });
    expect(buttonByText(c, '已含测试').getAttribute('aria-pressed')).toBe('true');
    expect(c.textContent).not.toContain('已过滤');
  });

  it('loading 时 toggle 禁用', () => {
    const { c } = renderPopup({ loading: true });
    expect(buttonByText(c, '含测试').disabled).toBe(true);
    expect(c.textContent).toContain('加载中');
  });

  it('truncated 显示截断提示', () => {
    const { c } = renderPopup({ truncated: true });
    expect(c.textContent).toContain('结果已截断');
  });

  it('Escape 关闭，点击遮罩关闭', () => {
    const { c, props } = renderPopup();
    const dialog = c.querySelector('[role="dialog"]') as HTMLElement;
    act(() => {
      dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
    act(() => {
      (c.querySelector('.modal-backdrop') as HTMLElement).click();
    });
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });
});

describe('NavExternalCard', () => {
  it('显示末段名、全路径，canOpen=false 时无打开按钮', () => {
    mounted = mount(
      <NavExternalCard externalPath="/opt/x/y.go" canOpen={false} onOpen={vi.fn()} onClose={vi.fn()} />,
    );
    const c = mounted.container;
    expect(c.textContent).toContain('目标在仓库外：y.go');
    expect(c.textContent).toContain('/opt/x/y.go');
    expect(buttonByText(c, '外部 IDE 打开')).toBeUndefined();
    expect(buttonByText(c, '复制路径')).toBeDefined();
  });

  it('canOpen=true 时点击打开', () => {
    const onOpen = vi.fn();
    mounted = mount(
      <NavExternalCard externalPath="C:\\lib\\z.go" canOpen onOpen={onOpen} onClose={vi.fn()} />,
    );
    expect(mounted.container.textContent).toContain('目标在仓库外：z.go');
    act(() => {
      buttonByText(mounted!.container, '外部 IDE 打开').click();
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
