// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act } from 'react';
import { GitPanel } from '../components/GitPanel';
import { api, ApiError } from '../api';
import type { GitDiffResult, GitFileEntry } from '../types';
import { mount, stubMatchMedia } from './cm-test-env';

// 待审模式盖章后接续打开下一个待审文件（GitPanel toggleReviewed → nextPendingPath）。
vi.mock('../api', () => ({
  api: {
    lspStatus: vi.fn(async () => ({ status: 'idle' })),
    gitStatus: vi.fn(),
    gitDiff: vi.fn(),
    gitPush: vi.fn(),
    gitMarkReviewed: vi.fn(),
    gitUnmarkReviewed: vi.fn(),
    gitBatchMarkReviewed: vi.fn(),
    listAnnotations: vi.fn(async () => ({
      annotations: [],
      submitCapability: { state: 'supported', reason: '' },
    })),
    listSubmissions: vi.fn(async () => ({ queue: [], history: [], failures: [] })),
    gitFileRead: vi.fn(),
    gitFileWrite: vi.fn(),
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

type Row = { path: string; reviewState: GitFileEntry['reviewState'] };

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
    fingerprint: 'fp',
    reviewState: 'unreviewed',
    ...over,
  };
}

// 有状态假后端：盖章/取消改写文件审阅态，status 与 diff 随之变化
function fakeReview(rows: Row[]) {
  const setState = (path: string, reviewState: Row['reviewState']) => {
    rows.find((r) => r.path === path)!.reviewState = reviewState;
  };
  vi.mocked(api.gitStatus).mockImplementation(async () => ({
    branch: 'main',
    masterAvailable: true,
    masterRef: '',
    masterShortOid: '',
    files: rows.map((r) => ({
      path: r.path,
      committedAhead: false,
      additions: 1,
      deletions: 0,
      isBinary: false,
      reviewState: r.reviewState,
    })),
  }));
  vi.mocked(api.gitDiff).mockImplementation(async (_task, path) =>
    diffOf({ fingerprint: `fp-${path}`, reviewState: rows.find((r) => r.path === path)!.reviewState }),
  );
  vi.mocked(api.gitMarkReviewed).mockImplementation(async (_task, _scope, path) => setState(path, 'reviewed'));
  vi.mocked(api.gitUnmarkReviewed).mockImplementation(async (_task, _scope, path) => setState(path, 'unreviewed'));
}

function clickButton(container: HTMLElement, text: string) {
  const btn = [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === text);
  expect(btn, `按钮 ${text}`).toBeTruthy();
  act(() => btn!.click());
}

const headerPath = (container: HTMLElement) => container.querySelector('.git-diff-path')?.textContent ?? '';
const headerButton = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLButtonElement>('.git-review-action')][0]?.textContent ?? '';

function openRow(container: HTMLElement, path: string) {
  act(() => container.querySelector<HTMLElement>(`.git-file-path[aria-label="${path}"]`)!.click());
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

// 让在途的刷新/跳转请求落定后再断言「未发生跳转」
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
}

const diffPaths = () => vi.mocked(api.gitDiff).mock.calls.map((c) => c[1]);
const lastDiffCall = () => {
  const calls = vi.mocked(api.gitDiff).mock.calls;
  return calls[calls.length - 1];
};

describe('待审模式盖章后接续下一个待审文件', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubMatchMedia(false);
  });

  it('待审模式盖章后打开之后第一个待审文件', async () => {
    const rows: Row[] = [
      { path: 'a.ts', reviewState: 'unreviewed' },
      { path: 'b.ts', reviewState: 'unreviewed' },
      { path: 'c.ts', reviewState: 'unreviewed' },
    ];
    fakeReview(rows);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-file-path') !== null);
    clickButton(container, '待审');
    openRow(container, 'a.ts');
    await until(() => headerButton(container) === '标记已审');
    clickButton(container, '标记已审');
    await until(() => headerPath(container) === 'b.ts' && headerButton(container) === '标记已审');
    expect(api.gitMarkReviewed).toHaveBeenCalledWith('t1', 'task', 'a.ts', 'fp-a.ts');
    expect(lastDiffCall()).toEqual(['t1', 'b.ts', 'task']);
    unmount();
  });

  it('跳过已审文件，选中之后第一个待审', async () => {
    const rows: Row[] = [
      { path: 'a.ts', reviewState: 'unreviewed' },
      { path: 'b.ts', reviewState: 'reviewed' },
      { path: 'c.ts', reviewState: 'unreviewed' },
      { path: 'd.ts', reviewState: 'unreviewed' },
    ];
    fakeReview(rows);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-file-path') !== null);
    clickButton(container, '待审');
    openRow(container, 'a.ts');
    await until(() => headerButton(container) === '标记已审');
    clickButton(container, '标记已审');
    await until(() => headerPath(container) === 'c.ts' && headerButton(container) === '标记已审');
    expect(lastDiffCall()).toEqual(['t1', 'c.ts', 'task']);
    unmount();
  });

  it('列表末尾盖章后向上回看最近的待审文件', async () => {
    const rows: Row[] = [
      { path: 'a.ts', reviewState: 'unreviewed' },
      { path: 'b.ts', reviewState: 'unreviewed' },
      { path: 'c.ts', reviewState: 'unreviewed' },
    ];
    fakeReview(rows);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-file-path') !== null);
    clickButton(container, '待审');
    openRow(container, 'c.ts');
    await until(() => headerButton(container) === '标记已审');
    clickButton(container, '标记已审');
    await until(() => headerPath(container) === 'b.ts' && headerButton(container) === '标记已审');
    expect(lastDiffCall()).toEqual(['t1', 'b.ts', 'task']);
    unmount();
  });

  it('outdated 文件计入待审候选', async () => {
    const rows: Row[] = [
      { path: 'a.ts', reviewState: 'unreviewed' },
      { path: 'b.ts', reviewState: 'outdated' },
      { path: 'c.ts', reviewState: 'reviewed' },
    ];
    fakeReview(rows);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-file-path') !== null);
    clickButton(container, '待审');
    openRow(container, 'a.ts');
    await until(() => headerButton(container) === '标记已审');
    clickButton(container, '标记已审');
    await until(() => headerPath(container) === 'b.ts' && headerButton(container) === '需重审');
    expect(lastDiffCall()).toEqual(['t1', 'b.ts', 'task']);
    unmount();
  });

  it('最后一个待审盖章后不跳转，收尾条出现', async () => {
    const rows: Row[] = [
      { path: 'a.ts', reviewState: 'reviewed' },
      { path: 'b.ts', reviewState: 'unreviewed' },
    ];
    fakeReview(rows);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-file-path') !== null);
    clickButton(container, '待审');
    openRow(container, 'b.ts');
    await until(() => headerButton(container) === '标记已审');
    clickButton(container, '标记已审');
    await until(() => container.querySelector('.git-closing') !== null);
    await settle();
    expect(diffPaths().every((p) => p === 'b.ts')).toBe(true);
    unmount();
  });

  it('全部模式盖章不跳转', async () => {
    const rows: Row[] = [
      { path: 'a.ts', reviewState: 'unreviewed' },
      { path: 'b.ts', reviewState: 'unreviewed' },
    ];
    fakeReview(rows);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-file-path') !== null);
    openRow(container, 'a.ts');
    await until(() => headerButton(container) === '标记已审');
    clickButton(container, '标记已审');
    await until(() => headerButton(container) === '已审 ✓');
    await settle();
    expect(diffPaths().every((p) => p === 'a.ts')).toBe(true);
    unmount();
  });

  it('取消标记不跳转', async () => {
    const rows: Row[] = [
      { path: 'a.ts', reviewState: 'reviewed' },
      { path: 'b.ts', reviewState: 'unreviewed' },
    ];
    fakeReview(rows);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-file-path') !== null);
    openRow(container, 'a.ts');
    await until(() => headerButton(container) === '已审 ✓');
    clickButton(container, '待审');
    clickButton(container, '已审 ✓');
    await until(() => headerButton(container) === '标记已审');
    await settle();
    expect(api.gitUnmarkReviewed).toHaveBeenCalledWith('t1', 'task', 'a.ts');
    expect(api.gitMarkReviewed).not.toHaveBeenCalled();
    expect(diffPaths().every((p) => p === 'a.ts')).toBe(true);
    unmount();
  });

  it('409 冲突不跳转', async () => {
    const rows: Row[] = [
      { path: 'a.ts', reviewState: 'unreviewed' },
      { path: 'b.ts', reviewState: 'unreviewed' },
    ];
    fakeReview(rows);
    vi.mocked(api.gitMarkReviewed).mockRejectedValue(new ApiError(409, 'conflict', 'stale'));
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-file-path') !== null);
    clickButton(container, '待审');
    openRow(container, 'a.ts');
    await until(() => headerButton(container) === '标记已审');
    clickButton(container, '标记已审');
    await until(() => container.textContent?.includes('文件已变更，请重审') ?? false);
    await settle();
    expect(diffPaths().every((p) => p === 'a.ts')).toBe(true);
    unmount();
  });
});
