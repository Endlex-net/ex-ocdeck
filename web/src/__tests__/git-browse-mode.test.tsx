// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act } from 'react';
import { GitPanel } from '../components/GitPanel';
import { api } from '../api';
import type { FileEditRead, GitDiffResult, GitFileEntry } from '../types';
import { mount, stubMatchMedia } from './cm-test-env';

// review-mode P0 §3.4 浏览模式：全仓树只读打开、降级占位、一级返回、与变更模式状态隔离。
vi.mock('../api', () => ({
  api: {
    gitStatus: vi.fn(),
    gitDiff: vi.fn(),
    gitFiles: vi.fn(),
    gitFileRead: vi.fn(),
    gitFileWrite: vi.fn(),
    gitPush: vi.fn(),
    gitMarkReviewed: vi.fn(),
    gitUnmarkReviewed: vi.fn(),
    gitBatchMarkReviewed: vi.fn(),
    listAnnotations: vi.fn(async () => ({
      annotations: [],
      submitCapability: { state: 'supported', reason: '' },
    })),
    listSubmissions: vi.fn(async () => ({ queue: [], history: [], failures: [] })),
    createAnnotation: vi.fn(),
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

function entry(over: Partial<GitFileEntry>): GitFileEntry {
  return {
    path: 'a.ts',
    committedAhead: false,
    additions: 1,
    deletions: 0,
    isBinary: false,
    reviewState: 'unreviewed',
    ...over,
  };
}

function diffOf(over: Partial<GitDiffResult> = {}): GitDiffResult {
  return {
    oldContent: 'a\n',
    newContent: 'a\nb\n',
    oldExists: true,
    newExists: true,
    oldMode: '100644',
    newMode: '100644',
    isBinary: false,
    truncated: false,
    fingerprint: 'fp1',
    reviewState: 'unreviewed',
    ...over,
  };
}

function clickButton(container: HTMLElement, text: string) {
  const btn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent === text,
  );
  expect(btn, `按钮 ${text}`).toBeTruthy();
  act(() => btn!.click());
}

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

const dirLabels = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>('.git-tree-dir')].map((d) => d.getAttribute('aria-label'));
const browseFileEl = (container: HTMLElement, path: string) =>
  container.querySelector<HTMLElement>(`.git-files .git-file-path[aria-label="${path}"]`);

const BROWSE_FILES = ['README.md', 'src/a.ts', 'src/b.ts'];

describe('review-mode P0 前端：浏览模式', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubMatchMedia(false);
    vi.mocked(api.gitStatus).mockResolvedValue({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [entry({ path: 'src/a.ts' })],
    });
    vi.mocked(api.gitFiles).mockResolvedValue({ files: BROWSE_FILES.map((path) => ({ path })) });
  });

  it('切换浏览：全仓树渲染，隐藏变更专属控件（圆圈/勾选/提交框/标签页）', async () => {
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    clickButton(container, '浏览');
    await until(() => dirLabels(container).includes('折叠 目录 src'));
    expect(api.gitFiles).toHaveBeenCalledWith('t1');
    expect(container.querySelector('.git-review-dot')).toBeNull();
    expect(container.querySelector('.git-files input[type="checkbox"]')).toBeNull();
    expect(container.querySelector('.git-commit-box')).toBeNull();
    expect(container.textContent).not.toContain('未提交');
    expect(browseFileEl(container, 'README.md')).toBeTruthy();
    unmount();
  });

  it('点击文件只读打开：走 git/file 读取，不触发 diff 与写回', async () => {
    vi.mocked(api.gitFileRead).mockResolvedValue({
      editable: true,
      content: 'export const a = 1;\n',
      baseHash: 'h',
      lineEnding: 'lf',
      hasBom: false,
      mode: '100644',
    });
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    clickButton(container, '浏览');
    await until(() => browseFileEl(container, 'src/a.ts') !== null);
    act(() => browseFileEl(container, 'src/a.ts')!.click());
    await until(() => container.querySelector('.cm-content') !== null);
    expect(api.gitFileRead).toHaveBeenCalledWith('t1', 'src/a.ts');
    expect(container.querySelector('.cm-content')!.getAttribute('contenteditable')).toBe('false');
    expect(api.gitFileWrite).not.toHaveBeenCalled();
    expect(api.gitDiff).not.toHaveBeenCalled();
    unmount();
  });

  it('拒绝语义降级：过大/二进制等 editable=false 展示文件名与原因，树仍可用', async () => {
    const denied: FileEditRead = {
      editable: false,
      reasonCode: 'too_large',
      reason: '文件过大，无法展示',
    };
    vi.mocked(api.gitFileRead).mockResolvedValue(denied);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    clickButton(container, '浏览');
    await until(() => browseFileEl(container, 'README.md') !== null);
    act(() => browseFileEl(container, 'README.md')!.click());
    await until(() => container.textContent?.includes('文件过大，无法展示') ?? false);
    expect(container.textContent).toContain('README.md');
    expect(browseFileEl(container, 'src/b.ts')).toBeTruthy();
    unmount();
  });

  it('← 返回：一级返回变更模式，变更列表与选中态恢复', async () => {
    vi.mocked(api.gitDiff).mockResolvedValue(diffOf());
    vi.mocked(api.gitFileRead).mockResolvedValue({
      editable: false,
      reasonCode: 'binary',
      reason: '二进制文件',
    });
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    act(() => container.querySelector<HTMLElement>('.git-file-path')!.click());
    await until(() => container.querySelector('.git-diff-header')?.textContent?.includes('a.ts') ?? false);
    clickButton(container, '浏览');
    await until(() => browseFileEl(container, 'README.md') !== null);
    act(() => browseFileEl(container, 'README.md')!.click());
    await until(() => container.textContent?.includes('二进制文件') ?? false);
    clickButton(container, '← 返回');
    await until(() => container.querySelector('.git-review-dot') !== null);
    expect(container.textContent).toContain('未提交');
    expect(container.querySelector('.git-diff-header')?.textContent).toContain('a.ts');
    unmount();
  });

  it('模式隔离：进入浏览不改变变更视图的 selFile/diff，返回后原样保留且不重取 diff', async () => {
    vi.mocked(api.gitDiff).mockResolvedValue(diffOf());
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    act(() => container.querySelector<HTMLElement>('.git-file-path')!.click());
    await until(() => container.querySelector('.git-diff-header')?.textContent?.includes('a.ts') ?? false);
    const diffCalls = vi.mocked(api.gitDiff).mock.calls.length;
    clickButton(container, '浏览');
    await until(() => dirLabels(container).length > 0);
    clickButton(container, '变更');
    await until(() => container.querySelector('.git-review-dot') !== null);
    expect(vi.mocked(api.gitDiff).mock.calls.length).toBe(diffCalls);
    expect(container.querySelector('.git-diff-header')?.textContent).toContain('a.ts');
    unmount();
  });

  it('浏览模式不拉 annotations：切换浏览前后调用次数不变', async () => {
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    const before = vi.mocked(api.listAnnotations).mock.calls.length;
    clickButton(container, '浏览');
    await until(() => dirLabels(container).length > 0);
    expect(vi.mocked(api.listAnnotations).mock.calls.length).toBe(before);
    unmount();
  });
});
