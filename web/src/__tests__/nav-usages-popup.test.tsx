// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { NavUsagesPopup, type NavUsagesPopupProps } from '../components/nav/NavUsagesPopup';
import { NavExternalCard } from '../components/nav/NavExternalCard';
import type { LspNavLocation } from '../types';
import { mount, stubMatchMedia } from './cm-test-env';

/* 用法弹窗：用途/文件分组、确定性排序、双过滤开关、库内与库外跳转、折叠及关闭；
 * 外部卡片复制路径与按钮可见性由 canOpen 决定。 */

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
    symbolName: 'QueryCustomTableData',
    symbolKind: 'field',
    includeTests: false,
    includeGenerated: false,
    excludedTestCount: 2,
    excludedGeneratedCount: 3,
    truncated: false,
    loading: false,
    onToggleTests: vi.fn(),
    onToggleGenerated: vi.fn(),
    onPick: vi.fn(),
    onClose: vi.fn(),
    ...over,
  };
  mounted = mount(<NavUsagesPopup {...props} />);
  return { props, c: mounted.container };
}

const buttonByText = (c: HTMLElement, text: string) =>
  Array.from(c.querySelectorAll('button')).find((b) => b.textContent?.includes(text)) as HTMLButtonElement;
const itemByPath = (c: HTMLElement, text: string) =>
  c.querySelector(`button[title="${text}"]`) as HTMLButtonElement;
const groupNames = (c: HTMLElement) =>
  Array.from(c.querySelectorAll('.nav-usages-group-head .nav-usages-group-name')).map((el) => el.textContent);

describe('NavUsagesPopup', () => {
  it('标题显示符号与总数；文件头拆分 basename/目录，行号使用 1-based', () => {
    const { c } = renderPopup();
    expect(c.querySelector('.nav-usages-heading h2')?.textContent).toBe('QueryCustomTableData· 3');
    const heads = Array.from(c.querySelectorAll('.nav-usages-file-head'));
    const localHead = heads.find((el) => el.querySelector('strong')?.textContent === 'a.go')!;
    const externalHead = heads.find((el) => el.querySelector('strong')?.textContent === 'y.go')!;
    expect(localHead.querySelector('.nav-usages-dir')).toBeNull();
    expect(externalHead.querySelector('.nav-usages-dir')?.textContent).toBe('/opt/x');
    expect(Array.from(c.querySelectorAll('.nav-usages-loc')).map((el) => el.textContent)).toEqual(['1', '4', '11']);
    expect(itemByPath(c, '/opt/x/y.go:1')).not.toBeNull();
    expect(c.querySelector('.nav-usages-external')).not.toBeNull();
    expect(externalHead.querySelector('.nav-usages-tag')?.textContent).toBe('外部');
  });

  it('preview 非空展示代码；空 preview 保留行号栅格但不留文本', () => {
    const { c } = renderPopup();
    const previews = Array.from(c.querySelectorAll('.nav-usages-preview:not(.nav-usages-preview-empty)')).map((el) => el.textContent);
    expect(previews).toEqual(['在外部 IDE 中打开 ↗', 'h := newHandler(cfg)']);
    expect(c.querySelector('.nav-usages-open-hint')?.textContent).toBe('在外部 IDE 中打开 ↗');
    expect(itemByPath(c, 'b.go:11').querySelector('.nav-usages-preview-empty')).not.toBeNull();
  });

  it('点击库内条目回传原始落点', () => {
    const { c, props } = renderPopup();
    act(() => itemByPath(c, 'b.go:11').click());
    expect(props.onPick).toHaveBeenCalledWith(refs[1]);
  });

  it('库外条目可点击，回传原始条目交由上层外部 IDE 唤起（不站内打开）', () => {
    const { c, props } = renderPopup();
    act(() => itemByPath(c, '/opt/x/y.go:1').click());
    expect(props.onPick).toHaveBeenCalledWith(refs[2]);
  });

  it('含测试 toggle 显示排除计数，底部不再重复过滤提示', () => {
    const { c, props } = renderPopup();
    expect(buttonByText(c, '含测试 2').getAttribute('aria-pressed')).toBe('false');
    expect(c.textContent).not.toContain('已过滤');
    act(() => buttonByText(c, '含测试 2').click());
    expect(props.onToggleTests).toHaveBeenCalledTimes(1);
  });

  it('含生成 toggle 独立工作；开启后两个开关均进入按下态', () => {
    const { c, props } = renderPopup({ includeTests: true, includeGenerated: true });
    expect(buttonByText(c, '已含测试').getAttribute('aria-pressed')).toBe('true');
    expect(buttonByText(c, '已含生成').getAttribute('aria-pressed')).toBe('true');
    act(() => buttonByText(c, '已含生成').click());
    expect(props.onToggleGenerated).toHaveBeenCalledTimes(1);
    expect(props.onToggleTests).not.toHaveBeenCalled();
  });

  it('loading 时两个 toggle 禁用、列表弱化并展示状态', () => {
    const { c } = renderPopup({ loading: true });
    expect(buttonByText(c, '含测试').disabled).toBe(true);
    expect(buttonByText(c, '含生成').disabled).toBe(true);
    expect(c.querySelector('[role="dialog"]')?.getAttribute('aria-busy')).toBe('true');
    expect(c.querySelector('.nav-usages-groups')?.classList.contains('is-loading')).toBe(true);
    expect(c.textContent).toContain('正在更新用法');
  });

  it('field：写入→读取→声明→其他，测试/生成沉底；同文件合并且 path→line 确定性排序', () => {
    const mixed: LspNavLocation[] = [
      { path: 'z.go', line: 8, character: 0, external: false, usageKind: 'read', preview: 'return s.Count' },
      { path: 'a.go', line: 9, character: 0, external: false, usageKind: 'write', preview: 's.Count = n' },
      { path: 'a.go', line: 2, character: 0, external: false, usageKind: 'write', preview: 's.Count++' },
      { path: 'b.go', line: 1, character: 0, external: false, usageKind: 'decl', preview: 'Count int' },
      { path: '', line: 0, character: 0, external: true, externalPath: '/opt/lib/ext.go' },
      { path: 'a_test.go', line: 5, character: 0, external: false, usageKind: 'write', preview: 's.Count = 2' },
      { path: 'zz_generated.go', line: 4, character: 0, external: false, usageKind: 'read', generated: true, preview: 's.Count' },
    ];
    const { c } = renderPopup({ references: mixed, includeTests: true, includeGenerated: true });
    expect(groupNames(c)).toEqual(['写入', '读取', '声明', '其他', '测试引用', '生成代码']);
    const writeGroup = c.querySelector('.nav-usages-kind-write')!;
    expect(writeGroup.querySelectorAll('.nav-usages-file-head')).toHaveLength(1);
    expect(writeGroup.querySelector('.nav-usages-file-count')?.textContent).toBe('2');
    expect(Array.from(writeGroup.querySelectorAll('.nav-usages-loc')).map((el) => el.textContent)).toEqual(['3', '10']);
    expect(c.querySelector('.nav-usages-tests .nav-usages-tag')?.textContent).toBe('测试');
    expect(c.querySelector('.nav-usages-generated .nav-usages-tag')?.textContent).toBe('生成');
  });

  it('func：调用→实现→接口声明→值引用', () => {
    const funcRefs: LspNavLocation[] = ['read', 'decl', 'impl', 'call'].map((usageKind, i) => ({
      path: `${usageKind}.go`, line: i, character: 0, external: false, usageKind: usageKind as LspNavLocation['usageKind'],
    }));
    const { c } = renderPopup({ references: funcRefs, symbolKind: 'func' });
    expect(groupNames(c)).toEqual(['调用', '实现', '接口声明', '值引用']);
  });

  it('type：实现优先于引用', () => {
    const typeRefs: LspNavLocation[] = [
      { path: 'read.go', line: 0, character: 0, external: false, usageKind: 'read' },
      { path: 'impl.go', line: 0, character: 0, external: false, usageKind: 'impl' },
    ];
    const { c } = renderPopup({ references: typeRefs, symbolKind: 'type' });
    expect(groupNames(c)).toEqual(['实现', '引用']);
  });

  it('仅单一分组时隐藏分组头，保留文件列表', () => {
    const { c } = renderPopup({ references: [refs[0]] });
    expect(c.querySelector('.nav-usages-group-head')).toBeNull();
    expect(c.querySelector('.nav-usages-file-head strong')?.textContent).toBe('a.go');
  });

  it('多分组可折叠，再点击恢复', () => {
    const mixed: LspNavLocation[] = [
      { ...refs[0], usageKind: 'write' },
      { ...refs[1], usageKind: 'read' },
    ];
    const { c } = renderPopup({ references: mixed });
    const writeHead = c.querySelector('.nav-usages-kind-write .nav-usages-group-head') as HTMLButtonElement;
    act(() => writeHead.click());
    expect(writeHead.getAttribute('aria-expanded')).toBe('false');
    expect(c.querySelector('.nav-usages-kind-write .nav-usages-files')).toBeNull();
    act(() => writeHead.click());
    expect(c.querySelector('.nav-usages-kind-write .nav-usages-files')).not.toBeNull();
  });

  it('空结果显示针对筛选的引导', () => {
    const { c } = renderPopup({ references: [] });
    expect(c.textContent).toContain('当前筛选下没有用法');
    expect(c.textContent).toContain('测试或生成代码');
  });

  it('truncated 显示截断提示', () => {
    const { c } = renderPopup({ truncated: true });
    expect(c.textContent).toContain('结果已截断');
  });

  it('Escape、关闭按钮与点击遮罩均可关闭', () => {
    const { c, props } = renderPopup();
    const dialog = c.querySelector('[role="dialog"]') as HTMLElement;
    act(() => dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    act(() => (c.querySelector('.nav-usages-close') as HTMLButtonElement).click());
    act(() => (c.querySelector('.modal-backdrop') as HTMLElement).click());
    expect(props.onClose).toHaveBeenCalledTimes(3);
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
    act(() => buttonByText(mounted!.container, '外部 IDE 打开').click());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
