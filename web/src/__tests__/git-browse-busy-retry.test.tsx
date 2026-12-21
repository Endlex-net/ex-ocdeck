// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act } from 'react';
import { GitPanel } from '../components/GitPanel';
import { api, ApiError } from '../api';
import type { FileEditRead, GitDiffResult, GitFileEntry } from '../types';
import { mount, stubMatchMedia } from './cm-test-env';

// 任务锁冲突（409 conflict）瞬时态：浏览读取/diff 打开有限退避重试；全部失败才降级占位。
vi.mock('../api', () => ({
  api: {
    lspStatus: vi.fn(async () => ({ status: 'idle' })),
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

const BUSY_MESSAGE = 'task t1 is busy (another operation in progress)';
const busyErr = () => new ApiError(409, 'conflict', BUSY_MESSAGE);

function entry(over: Partial<GitFileEntry>): GitFileEntry {
  return {
    path: 'src/a.ts',
    committedAhead: false,
    additions: 1,
    deletions: 0,
    isBinary: false,
    reviewState: 'unreviewed',
    ...over,
  };
}

function diffOf(): GitDiffResult {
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
  };
}

const editable = (content: string): FileEditRead => ({
  editable: true,
  content,
  baseHash: 'h',
  lineEnding: 'lf',
  hasBom: false,
  mode: '100644',
});

const unavailable = (path: string): FileEditRead => ({
  editable: false,
  reasonCode: 'too_large',
  reason: `reason:${path}`,
});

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

async function settle(ms: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

const browseFileEl = (container: HTMLElement, path: string) =>
  container.querySelector<HTMLElement>(`.git-files .git-file-path[aria-label="${path}"]`);

const BROWSE_FILES = ['README.md', 'src/a.ts', 'src/b.ts'];

/** 进入浏览模式并等待文件树可点。 */
async function enterBrowse(container: HTMLElement) {
  await until(() => container.querySelector('.git-review-dot') !== null);
  clickButton(container, '浏览');
  await until(() => browseFileEl(container, 'src/a.ts') !== null);
}

describe('浏览读取与 diff 打开：任务忙（409 conflict）重试', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.gitFileRead).mockReset();
    vi.mocked(api.gitDiff).mockReset();
    stubMatchMedia(false);
    vi.mocked(api.gitStatus).mockResolvedValue({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [entry({ path: 'src/a.ts' })],
    });
    vi.mocked(api.gitFiles).mockResolvedValue({ files: BROWSE_FILES.map((path) => ({ path })) });
  });

  it('第一次 409 忙、第二次成功：退避期间保持 loading 不闪占位，最终展示只读内容', async () => {
    vi.mocked(api.gitFileRead)
      .mockRejectedValueOnce(busyErr())
      .mockResolvedValueOnce(editable('export const a = 1;\n'));
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await enterBrowse(container);
    act(() => browseFileEl(container, 'src/a.ts')!.click());
    await until(() => vi.mocked(api.gitFileRead).mock.calls.length === 1);
    // 第一次失败后、退避窗口内：仍是 loading，未出现占位
    expect(container.textContent).toContain('加载文件…');
    expect(container.textContent).not.toContain(BUSY_MESSAGE);
    await until(() => container.querySelector('.cm-content') !== null);
    expect(api.gitFileRead).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain(BUSY_MESSAGE);
    unmount();
  });

  it('三次全部 409 忙：才降级为占位，占位文件名与原因分元素排版', async () => {
    vi.mocked(api.gitFileRead).mockRejectedValue(busyErr());
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await enterBrowse(container);
    act(() => browseFileEl(container, 'src/a.ts')!.click());
    await until(() => container.textContent?.includes(BUSY_MESSAGE) ?? false);
    expect(api.gitFileRead).toHaveBeenCalledTimes(3);

    const pathEl = [...container.querySelectorAll<HTMLElement>('p.mono')].find(
      (p) => p.textContent === 'src/a.ts',
    );
    expect(pathEl).toBeTruthy();
    const box = pathEl!.parentElement!;
    // 占位容器只有一个子节点（不被 .git-diff .empty 的 flex 行排版横向拼接），内部文件名与原因各占一个 <p>
    expect(box.parentElement!.classList.contains('empty')).toBe(true);
    expect(box.parentElement!.children).toHaveLength(1);
    expect(box.children).toHaveLength(2);
    expect(pathEl!.nextElementSibling?.tagName).toBe('P');
    expect(pathEl!.nextElementSibling?.textContent).toBe(BUSY_MESSAGE);
    unmount();
  });

  it('非任务忙错误不重试，直接降级占位', async () => {
    vi.mocked(api.gitFileRead).mockRejectedValueOnce(new ApiError(500, 'internal', 'boom'));
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await enterBrowse(container);
    act(() => browseFileEl(container, 'src/a.ts')!.click());
    await until(() => container.textContent?.includes('boom') ?? false);
    expect(api.gitFileRead).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('串行化：前一读取未 settle 时不发后续读取；过期点击直接跳过，只展示最新', async () => {
    let resolveA!: (v: FileEditRead) => void;
    vi.mocked(api.gitFileRead).mockImplementation((_t: string, path: string) => {
      if (path === 'src/a.ts') return new Promise<FileEditRead>((r) => (resolveA = r));
      return Promise.resolve(unavailable(path));
    });
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await enterBrowse(container);
    act(() => browseFileEl(container, 'src/a.ts')!.click());
    await until(() => vi.mocked(api.gitFileRead).mock.calls.length === 1);
    act(() => browseFileEl(container, 'README.md')!.click());
    act(() => browseFileEl(container, 'src/b.ts')!.click());
    await settle(50);
    expect(api.gitFileRead).toHaveBeenCalledTimes(1);

    act(() => resolveA(unavailable('src/a.ts')));
    await until(() => vi.mocked(api.gitFileRead).mock.calls.length === 2);
    await until(() => container.textContent?.includes('reason:src/b.ts') ?? false);
    expect(vi.mocked(api.gitFileRead).mock.calls.map((c) => c[1])).toEqual(['src/a.ts', 'src/b.ts']);
    expect(container.textContent).not.toContain('reason:src/a.ts');
    expect(container.textContent).not.toContain('reason:README.md');
    unmount();
  });

  it('diff 打开同构：首次 409 忙后重试成功，不展示 diffError', async () => {
    vi.mocked(api.gitDiff).mockRejectedValueOnce(busyErr()).mockResolvedValue(diffOf());
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    act(() => container.querySelector<HTMLElement>('.git-file-path')!.click());
    await until(() => vi.mocked(api.gitDiff).mock.calls.length === 2);
    await settle(20);
    expect(container.querySelector('.git-error')).toBeNull();
    expect(container.textContent).not.toContain(BUSY_MESSAGE);
    unmount();
  });
});
