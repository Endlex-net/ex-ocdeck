// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act } from 'react';
import { GitPanel } from '../components/GitPanel';
import { api, ApiError } from '../api';
import type { GitDiffResult, GitFileEntry } from '../types';
import { mount, stubMatchMedia } from './cm-test-env';

// review-mode P0 前端契约（docs/review-mode-p0-contract.md §3）：圆圈点击、头部标记/409、
// 目录级联确认、agentBusy 边沿刷新。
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

const dot = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('.git-review-dot');

describe('review-mode P0 前端：审阅圆圈', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubMatchMedia(false);
  });

  it('未审圆圈点击只打开文件，不盖章', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({ branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({})] });
    vi.mocked(api.gitDiff).mockResolvedValue(diffOf());
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => dot(container) !== null);
    act(() => dot(container)!.click());
    await until(() => vi.mocked(api.gitDiff).mock.calls.length === 1);
    expect(api.gitMarkReviewed).not.toHaveBeenCalled();
    expect(api.gitUnmarkReviewed).not.toHaveBeenCalled();
    unmount();
  });

  it('已审圆圈点击取消标记（DELETE 同路径）', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [entry({ reviewState: 'reviewed' })],
    });
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => dot(container)?.classList.contains('git-review-dot-reviewed') ?? false);
    act(() => dot(container)!.click());
    await until(() => vi.mocked(api.gitUnmarkReviewed).mock.calls.length === 1);
    expect(api.gitUnmarkReviewed).toHaveBeenCalledWith('t1', 'task', 'a.ts');
    unmount();
  });
});

describe('review-mode P0 前端：diff 头部标记与 409', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubMatchMedia(false);
  });

  it('标记已审携带打开 diff 的 fingerprint', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({ branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({})] });
    vi.mocked(api.gitDiff).mockResolvedValue(diffOf());
    vi.mocked(api.gitMarkReviewed).mockResolvedValue(undefined);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => dot(container) !== null);
    act(() => container.querySelector<HTMLElement>('.git-file-path')!.click());
    await until(() => [...container.querySelectorAll('button')].some((b) => b.textContent === '标记已审'));
    clickButton(container, '标记已审');
    await until(() => vi.mocked(api.gitMarkReviewed).mock.calls.length === 1);
    expect(api.gitMarkReviewed).toHaveBeenCalledWith('t1', 'task', 'a.ts', 'fp1');
    unmount();
  });

  it('409 刷新 diff 与状态并提示「文件已变更，请重审」', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({ branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({})] });
    vi.mocked(api.gitDiff).mockResolvedValue(diffOf());
    vi.mocked(api.gitMarkReviewed).mockRejectedValue(new ApiError(409, 'conflict', 'stale'));
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => dot(container) !== null);
    act(() => container.querySelector<HTMLElement>('.git-file-path')!.click());
    await until(() => [...container.querySelectorAll('button')].some((b) => b.textContent === '标记已审'));
    const statusCalls = vi.mocked(api.gitStatus).mock.calls.length;
    clickButton(container, '标记已审');
    await until(() => container.textContent?.includes('文件已变更，请重审') ?? false);
    expect(vi.mocked(api.gitStatus).mock.calls.length).toBeGreaterThan(statusCalls);
    unmount();
  });
});

describe('review-mode P0 前端：目录级联与 agentBusy 边沿', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubMatchMedia(false);
  });

  it('目录溢出菜单 → 确认弹窗（跳过 outdated）→ batch 按作用域提交', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [
        entry({ path: 'src/a.ts' }),
        entry({ path: 'src/b.ts', reviewState: 'outdated' }),
        entry({ path: 'src/c.ts' }),
      ],
    });
    vi.mocked(api.gitBatchMarkReviewed).mockResolvedValue(undefined);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => dot(container) !== null);
    clickButton(container, '目录树');
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="src 更多操作"]')!.click());
    clickButton(container, '将该目录下 2 个未审文件标记为已审');
    expect(container.textContent).toContain('其中 1 个已变更（需重审）的文件将被跳过');
    clickButton(container, '确认标记');
    await until(() => vi.mocked(api.gitBatchMarkReviewed).mock.calls.length === 1);
    expect(api.gitBatchMarkReviewed).toHaveBeenCalledWith('t1', 'task', ['src/a.ts', 'src/c.ts']);
    unmount();
  });

  it('agentBusy true→false 静默刷新状态；diff 指纹变化时仅提示，不替换当前 diff', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({ branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({})] });
    vi.mocked(api.gitDiff)
      .mockResolvedValueOnce(diffOf())
      .mockResolvedValueOnce(diffOf({ fingerprint: 'fp2', newContent: 'a\nc\n' }));
    const { container, root, unmount } = mount(<GitPanel taskID="t1" active agentBusy />);
    await until(() => dot(container) !== null);
    act(() => container.querySelector<HTMLElement>('.git-file-path')!.click());
    await until(() => vi.mocked(api.gitDiff).mock.calls.length === 1);
    // 等首次 diff 响应落到状态后再切 agentBusy（任务忙重试包装增加了微任务跳数）
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const statusCalls = vi.mocked(api.gitStatus).mock.calls.length;
    act(() => root.render(<GitPanel taskID="t1" active agentBusy={false} />));
    await until(() => container.textContent?.includes('文件已变更') ?? false);
    expect(vi.mocked(api.gitStatus).mock.calls.length).toBeGreaterThan(statusCalls);
    expect(container.textContent).toContain('点击刷新');
    unmount();
  });
});
