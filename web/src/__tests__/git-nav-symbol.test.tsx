// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act } from 'react';
import { EditorView } from '@codemirror/view';
import { GitPanel } from '../components/GitPanel';
import { setSemanticTokensEffect } from '../components/diff/semantic-highlight';
import { api } from '../api';
import { openExternalUri, resolveExternalOpenUri } from '../components/nav/nav-external';
import type { FileEditRead, GitFileEntry, LspNavigateResponse, LspNavLocation } from '../types';
import { mount, rerender, stubMatchMedia } from './cm-test-env';

vi.mock('../components/nav/nav-external', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../components/nav/nav-external')>()),
  resolveExternalOpenUri: vi.fn((): string | null => null),
  openExternalUri: vi.fn(),
}));

/* Cmd+Click 符号导航（GitPanel 编排）：定义跳转 + 栈返回、用法弹窗 + 含测试 toggle、
 * 库外提示卡片、warming 提示、切任务清空导航栈。浏览模式下用真实 CM 视图驱动手势。 */

vi.mock('../api', () => ({
  api: {
    lspStatus: vi.fn(async () => ({ status: 'idle' })),
    gitStatus: vi.fn(),
    gitDiff: vi.fn(),
    gitFiles: vi.fn(),
    gitFileRead: vi.fn(),
    gitFileWrite: vi.fn(),
    lspNavigate: vi.fn(),
    lspSemanticTokens: vi.fn(async () => ({ status: 'unavailable', contentHash: '', legend: [], data: [] })),
    listAnnotations: vi.fn(async () => ({
      annotations: [],
      submitCapability: { state: 'supported', reason: '' },
    })),
    listSubmissions: vi.fn(async () => ({ queue: [], history: [], failures: [] })),
    gitHumanOps: vi.fn(async () => ({ ops: [] })),
    getGlobalReviewIgnore: vi.fn(async () => ({ patterns: [] })),
    getReviewIgnore: vi.fn(async () => ({ patterns: [] })),
    reportActivity: vi.fn(),
  },
  ApiError: class ApiError extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
}));

const CONTENT: Record<string, string> = {
  'src/a.ts': 'alpha beta\ngamma\n',
  'src/b.ts': 'x\nfoo bar\n',
};
const FILES = Object.keys(CONTENT);

function entry(path: string): GitFileEntry {
  return { path, committedAhead: false, additions: 1, deletions: 0, isBinary: false, reviewState: 'unreviewed' };
}

function clickButton(container: HTMLElement, text: string) {
  const btn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent?.trim() === text,
  );
  expect(btn, `按钮 ${text}`).toBeTruthy();
  act(() => btn!.click());
}

const buttonIncludes = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(text)) ?? null;

async function until(cond: () => boolean, timeoutMs = 4000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition timeout');
    // eslint-disable-next-line no-await-in-loop
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

const editorOf = (container: HTMLElement) => {
  const el = container.querySelector<HTMLElement>('.cm-content');
  return el ? EditorView.findFromDOM(el) : null;
};

const browseFileEl = (container: HTMLElement, path: string) =>
  container.querySelector<HTMLElement>(`.git-files .git-file-path[aria-label="${path}"]`);

function readOf(path: string): FileEditRead {
  return { editable: true, content: CONTENT[path], baseHash: 'h', lineEnding: '\n', hasBom: false, mode: '100644' } as unknown as FileEditRead;
}

/** 进入浏览模式并打开文件，等待真实 CM 视图渲染完成。 */
async function openBrowse(container: HTMLElement, path: string) {
  clickButton(container, '浏览');
  await until(() => browseFileEl(container, path) !== null);
  act(() => browseFileEl(container, path)!.click());
  await until(() => editorOf(container)?.state.doc.toString() === CONTENT[path]);
  return editorOf(container)!;
}

/** 把 [from,to) 标记为语义符号，并固定 posAtCoords 使 Cmd+点击命中 pos。 */
function armSymbol(view: EditorView, from: number, to: number, pos: number) {
  view.dispatch({ effects: setSemanticTokensEffect.of([{ from, to, category: 'funcCall' }]) });
  vi.spyOn(view, 'posAtCoords').mockReturnValue(pos);
}

function cmdClick(view: EditorView) {
  const init = { bubbles: true, cancelable: true, button: 0, metaKey: true, clientX: 1, clientY: 1 };
  act(() => {
    view.contentDOM.dispatchEvent(new MouseEvent('mousedown', init));
  });
  act(() => {
    view.contentDOM.dispatchEvent(new MouseEvent('mouseup', init));
  });
}

const navCalls = () => vi.mocked(api.lspNavigate).mock.calls;
const lastNavCall = () => navCalls()[navCalls().length - 1];

beforeEach(() => {
  vi.clearAllMocks();
  stubMatchMedia(false);
  vi.mocked(api.gitStatus).mockResolvedValue({
    branch: 'main',
    masterAvailable: true,
    masterRef: '',
    masterShortOid: '',
    files: [entry('src/a.ts')],
  });
  vi.mocked(api.gitFiles).mockResolvedValue({ files: FILES.map((path) => ({ path })) });
  vi.mocked(api.gitFileRead).mockImplementation(async (_t: string, path: string) => readOf(path));
  vi.mocked(resolveExternalOpenUri).mockReturnValue(null);
});

describe('符号导航：定义跳转与栈返回', () => {
  it('Cmd+点击定义 → 落点到目标文件行列；← 返回回到来源文件', async () => {
    vi.mocked(api.lspNavigate).mockResolvedValue({
      status: 'ok',
      kind: 'definition',
      target: { path: 'src/b.ts', line: 1, character: 4, external: false },
    } as LspNavigateResponse);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);

    const view = await openBrowse(container, 'src/a.ts');
    armSymbol(view, 0, 5, 1); // "alpha"
    cmdClick(view);

    await until(() => editorOf(container)?.state.doc.toString() === CONTENT['src/b.ts']);
    expect(navCalls()[0]).toEqual(['t1', 'src/a.ts', 0, 0, false, false]);
    await until(() => editorOf(container)!.state.selection.main.head === 'x\n'.length + 4);

    clickButton(container, '← 返回');
    await until(() => editorOf(container)?.state.doc.toString() === CONTENT['src/a.ts']);
    unmount();
  });

  it('切任务清空导航栈：清空后 ← 不再回到旧来源（回到变更视图）', async () => {
    vi.mocked(api.lspNavigate).mockResolvedValue({
      status: 'ok',
      kind: 'definition',
      target: { path: 'src/b.ts', line: 0, character: 0, external: false },
    } as LspNavigateResponse);
    const { container, root, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    const view = await openBrowse(container, 'src/a.ts');
    armSymbol(view, 0, 5, 1);
    cmdClick(view);
    await until(() => editorOf(container)?.state.doc.toString() === CONTENT['src/b.ts']);

    rerender(root, <GitPanel taskID="t2" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    await openBrowse(container, 'src/a.ts');
    clickButton(container, '← 返回');
    // 栈已清空：回到变更视图（无「只读」头部）；未清空会回到旧来源的浏览页，此断言即失败
    await until(() => container.textContent?.includes('只读') !== true);
    unmount();
  });

  it('浏览页「在 Diff 中查看」桥接：切回变更模式并加载该文件 diff', async () => {
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    await openBrowse(container, 'src/a.ts');
    vi.mocked(api.gitDiff).mockClear();
    vi.mocked(api.gitDiff).mockResolvedValue({
      oldContent: 'a\n', newContent: 'a\nb\n', oldExists: true, newExists: true, oldMode: '100644', newMode: '100644',
      isBinary: false, truncated: false, fingerprint: 'fp', reviewState: 'unreviewed',
    });
    clickButton(container, '在 Diff 中查看');
    await until(() => vi.mocked(api.gitDiff).mock.calls.some(([, p]) => p === 'src/a.ts'));
    await until(() => container.textContent?.includes('只读') !== true);
    unmount();
  });
});

describe('符号导航：用法弹窗', () => {
  it('references：弹窗列表、含测试 toggle 带 includeTests 重新请求、选中条目跳转', async () => {
    const refs: LspNavLocation[] = [
      { path: 'src/a.ts', line: 0, character: 0, external: false, preview: 'alpha beta' },
      { path: 'src/b.ts', line: 1, character: 4, external: false },
    ];
    vi.mocked(api.lspNavigate).mockImplementation(async (_t, _p, _l, _c, includeTests) =>
      includeTests
        ? ({ status: 'ok', kind: 'references', symbolKind: 'func', references: [...refs, { path: 'src/t.ts', line: 2, character: 0, external: false }], excludedTestCount: 0, excludedGeneratedCount: 0, truncated: false } as LspNavigateResponse)
        : ({ status: 'ok', kind: 'references', symbolKind: 'func', references: refs, excludedTestCount: 2, excludedGeneratedCount: 3, truncated: true } as LspNavigateResponse),
    );
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    const view = await openBrowse(container, 'src/a.ts');
    armSymbol(view, 0, 5, 1);
    cmdClick(view);

    await until(() => container.querySelector('[role="dialog"][aria-label="用法"]') !== null);
    expect(container.textContent).toContain('alpha· 2');
    expect(container.textContent).toContain('含测试 2');
    expect(container.textContent).toContain('含生成 3');
    expect(container.textContent).not.toContain('已过滤');
    expect(container.textContent).toContain('结果已截断');
    expect(container.querySelector('.nav-usages-preview')?.textContent).toBe('alpha beta');

    clickButton(container, '含测试 2');
    await until(() => buttonIncludes(container, '已含测试') !== null);
    expect(lastNavCall()).toEqual(['t1', 'src/a.ts', 0, 0, true, false]);
    expect(container.textContent).not.toContain('已过滤');

    clickButton(container, '含生成');
    await until(() => vi.mocked(api.lspNavigate).mock.calls.length >= 3);
    expect(lastNavCall()).toEqual(['t1', 'src/a.ts', 0, 0, true, true]);

    const target = container.querySelector<HTMLButtonElement>('button[title="src/b.ts:2"]');
    expect(target).not.toBeNull();
    act(() => target!.click());
    await until(() => editorOf(container)?.state.doc.toString() === CONTENT['src/b.ts']);
    expect(container.querySelector('[role="dialog"][aria-label="用法"]')).toBeNull();
    unmount();
  });

  it('references 为空且无测试/生成过滤：提示未找到用法，不弹窗', async () => {
    vi.mocked(api.lspNavigate).mockResolvedValue({
      status: 'ok', kind: 'references', references: [], excludedTestCount: 0, excludedGeneratedCount: 0, truncated: false,
    } as LspNavigateResponse);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    const view = await openBrowse(container, 'src/a.ts');
    armSymbol(view, 0, 5, 1);
    cmdClick(view);
    await until(() => container.textContent?.includes('未找到用法') === true);
    expect(container.querySelector('[role="dialog"][aria-label="用法"]')).toBeNull();
    unmount();
  });

  it('references 为空但存在生成代码过滤：仍弹窗并允许单独展开', async () => {
    vi.mocked(api.lspNavigate).mockResolvedValue({
      status: 'ok', kind: 'references', references: [], excludedTestCount: 0, excludedGeneratedCount: 2, truncated: false,
    } as LspNavigateResponse);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    const view = await openBrowse(container, 'src/a.ts');
    armSymbol(view, 0, 5, 1);
    cmdClick(view);
    await until(() => container.querySelector('[role="dialog"][aria-label="用法"]') !== null);
    expect(container.textContent).toContain('当前筛选下没有用法');
    expect(buttonIncludes(container, '含生成 2')).not.toBeNull();
    unmount();
  });
});

describe('符号导航：外部目标与语义索引状态', () => {
  it('库外目标显示提示卡片（不入栈、不打开文件）', async () => {
    vi.mocked(api.lspNavigate).mockResolvedValue({
      status: 'ok',
      kind: 'definition',
      target: { path: '', line: 3, character: 0, external: true, externalPath: '/opt/lib/x.go' },
    } as LspNavigateResponse);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    const view = await openBrowse(container, 'src/a.ts');
    armSymbol(view, 0, 5, 1);
    cmdClick(view);
    await until(() => container.textContent?.includes('目标在仓库外：x.go') === true);
    expect(container.textContent).toContain('/opt/lib/x.go');
    // 未配置默认外部 IDE：无打开按钮，复制路径仍可用
    expect(buttonIncludes(container, '外部 IDE 打开')).toBeNull();
    expect(buttonIncludes(container, '复制路径')).not.toBeNull();
    unmount();
  });

  it('warming：轻量提示「LSP 启动中，稍后重试」，不打开任何目标；navigate 完成后补拉 LSP 状态', async () => {
    vi.mocked(api.lspNavigate).mockResolvedValue({ status: 'warming' } as LspNavigateResponse);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    const statusBefore = vi.mocked(api.lspStatus).mock.calls.length;
    const view = await openBrowse(container, 'src/a.ts');
    armSymbol(view, 0, 5, 1);
    cmdClick(view);
    await until(() => container.textContent?.includes('LSP 启动中，稍后重试') === true);
    expect(editorOf(container)?.state.doc.toString()).toBe(CONTENT['src/a.ts']);
    await until(() => vi.mocked(api.lspStatus).mock.calls.length > statusBefore);
    unmount();
  });

  it('库外定义带 hover：信息卡展示签名（首个代码块）与文档正文', async () => {
    vi.mocked(api.lspNavigate).mockResolvedValue({
      status: 'ok',
      kind: 'definition',
      target: { path: '', line: 3, character: 0, external: true, externalPath: '/opt/lib/x.go' },
      hover: { contents: '```go\nfunc Open(p string) error\n```\n\nOpen 打开文件。' },
    } as LspNavigateResponse);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    const view = await openBrowse(container, 'src/a.ts');
    armSymbol(view, 0, 5, 1);
    cmdClick(view);
    await until(() => container.querySelector('.nav-external-sig') !== null);
    expect(container.querySelector('.nav-external-sig')?.textContent).toBe('func Open(p string) error');
    expect(container.querySelector('.nav-external-doc')?.textContent).toContain('Open 打开文件。');
    unmount();
  });
});

describe('符号导航：用法弹窗库外条目', () => {
  const externalRef: LspNavLocation = { path: '', line: 3, character: 0, external: true, externalPath: '/opt/lib/x.go' };

  async function clickExternalRef(container: HTMLElement) {
    vi.mocked(api.lspNavigate).mockResolvedValue({
      status: 'ok', kind: 'references', references: [externalRef], excludedTestCount: 0, truncated: false,
    } as LspNavigateResponse);
    const view = await openBrowse(container, 'src/a.ts');
    armSymbol(view, 0, 5, 1);
    cmdClick(view);
    await until(() => container.querySelector('button[title="/opt/lib/x.go:4"]') !== null);
    act(() => container.querySelector<HTMLButtonElement>('button[title="/opt/lib/x.go:4"]')!.click());
  }

  it('库外条目：按行号唤起外部 IDE，不入栈、不站内打开、弹窗关闭', async () => {
    const uri = 'goland://open?file=%2Fopt%2Flib%2Fx.go&line=4';
    vi.mocked(resolveExternalOpenUri).mockReturnValue(uri);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    await clickExternalRef(container);

    expect(resolveExternalOpenUri).toHaveBeenLastCalledWith('/opt/lib/x.go', 4);
    expect(openExternalUri).toHaveBeenCalledWith(uri);
    expect(container.querySelector('[role="dialog"][aria-label="用法"]')).toBeNull();
    expect(container.querySelector('[role="dialog"][aria-label="仓库外目标"]')).toBeNull();
    expect(editorOf(container)?.state.doc.toString()).toBe(CONTENT['src/a.ts']);
    unmount();
  });

  it('无可用外部工具：退回提示卡（仅复制路径），不调用唤起', async () => {
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    await clickExternalRef(container);

    await until(() => container.textContent?.includes('目标在仓库外：x.go') === true);
    expect(buttonIncludes(container, '外部 IDE 打开')).toBeNull();
    expect(buttonIncludes(container, '复制路径')).not.toBeNull();
    expect(openExternalUri).not.toHaveBeenCalled();
    unmount();
  });
});

/** 静默分支：不跳转、不弹窗、不出提示；等待一次 lspNavigate 调用落定后再断言。 */
async function expectSilentNav(setup: () => void) {
  setup();
  const before = navCalls().length;
  const { container, unmount } = mount(<GitPanel taskID="t1" active />);
  await until(() => container.querySelector('.git-review-dot') !== null);
  const view = await openBrowse(container, 'src/a.ts');
  armSymbol(view, 0, 5, 1);
  cmdClick(view);
  await until(() => navCalls().length === before + 1);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  expect(editorOf(container)?.state.doc.toString()).toBe(CONTENT['src/a.ts']);
  expect(container.querySelector('.nav-hint')).toBeNull();
  expect(container.querySelector('[role="dialog"]')).toBeNull();
  unmount();
}

describe('符号导航：静默分支与多级返回', () => {
  it('status=ok 但 target=null（点击非标识符）：静默不动作', async () => {
    await expectSilentNav(() => {
      vi.mocked(api.lspNavigate).mockResolvedValue({ status: 'ok', kind: 'definition', target: null } as LspNavigateResponse);
    });
  });

  it('unavailable / unsupported：静默不动作', async () => {
    await expectSilentNav(() => {
      vi.mocked(api.lspNavigate).mockResolvedValue({ status: 'unavailable' } as LspNavigateResponse);
    });
    await expectSilentNav(() => {
      vi.mocked(api.lspNavigate).mockResolvedValue({ status: 'unsupported' } as LspNavigateResponse);
    });
  });

  it('请求失败：静默（不打断阅读，无提示）', async () => {
    await expectSilentNav(() => {
      vi.mocked(api.lspNavigate).mockRejectedValue(new Error('network down'));
    });
  });

  it('多级返回：连续两次跳转后 ← 逐级回退，栈底回到变更视图', async () => {
    vi.mocked(api.lspNavigate).mockImplementation(async (_t, path) =>
      path === 'src/a.ts'
        ? ({ status: 'ok', kind: 'definition', target: { path: 'src/b.ts', line: 1, character: 4, external: false } } as LspNavigateResponse)
        : ({ status: 'ok', kind: 'definition', target: { path: 'src/a.ts', line: 0, character: 0, external: false } } as LspNavigateResponse),
    );
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    const va = await openBrowse(container, 'src/a.ts');
    armSymbol(va, 0, 5, 1);
    cmdClick(va);
    await until(() => editorOf(container)?.state.doc.toString() === CONTENT['src/b.ts']);

    const vb = editorOf(container)!;
    armSymbol(vb, 2, 5, 2);
    cmdClick(vb);
    await until(() => navCalls().length === 2 && editorOf(container)?.state.doc.toString() === CONTENT['src/a.ts']);

    clickButton(container, '← 返回');
    await until(() => editorOf(container)?.state.doc.toString() === CONTENT['src/b.ts']);
    clickButton(container, '← 返回');
    await until(() => editorOf(container)?.state.doc.toString() === CONTENT['src/a.ts']);
    clickButton(container, '← 返回');
    await until(() => container.textContent?.includes('只读') !== true);
    unmount();
  });
});
