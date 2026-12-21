// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { GitPanel } from '../components/GitPanel';
import { api } from '../api';
import type { FileEditRead, GitDiffResult, GitFileEntry } from '../types';
import { mount, stubMatchMedia } from './cm-test-env';

// 头部文件路径点击复制：变更 diff 头部与浏览 ReadOnlyFileView 头部共用 CopyablePath。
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

const READY: FileEditRead = {
  editable: true,
  content: 'export const a = 1;\n',
  baseHash: 'h',
  lineEnding: 'lf',
  hasBom: false,
  mode: '100644',
};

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

const headerPath = (container: HTMLElement) =>
  container.querySelector<HTMLButtonElement>('.git-diff-header .git-diff-path');
/** 记录头部路径位出现过的每段文案：反馈仅保留 1.2s 墙钟，轮询可能错过，MutationObserver 在 DOM 变更后的微任务中即记录。 */
function watchHeaderTexts(container: HTMLElement) {
  const seen = new Set<string>();
  const observer = new MutationObserver(() => {
    const text = headerPath(container)?.textContent;
    if (text) seen.add(text);
  });
  observer.observe(container, { subtree: true, childList: true, characterData: true });
  return seen;
}
const browseFileEl = (container: HTMLElement, path: string) =>
  container.querySelector<HTMLElement>(`.git-files .git-file-path[aria-label="${path}"]`);

const writeText = vi.fn((_text: string) => Promise.resolve());

describe('头部文件路径点击复制', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubMatchMedia(false);
    Object.defineProperty(window.navigator, 'clipboard', { value: { writeText }, configurable: true });
    vi.mocked(api.gitStatus).mockResolvedValue({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [entry({ path: 'src/a.ts' })],
    });
    vi.mocked(api.gitDiff).mockResolvedValue(diffOf());
    vi.mocked(api.gitFiles).mockResolvedValue({ files: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }] });
    vi.mocked(api.gitFileRead).mockResolvedValue(READY);
  });

  afterEach(() => {
    delete (window.navigator as { clipboard?: unknown }).clipboard;
  });

  it('变更 diff 头部：点击路径写入完整仓库相对路径，「已复制」后 1.2s 恢复', async () => {
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    const seen = watchHeaderTexts(container);
    await until(() => container.querySelector('.git-review-dot') !== null);
    act(() => container.querySelector<HTMLElement>('.git-file-path')!.click());
    await until(() => headerPath(container)?.textContent === 'src/a.ts');

    act(() => headerPath(container)!.click());
    expect(writeText).toHaveBeenCalledWith('src/a.ts');
    await until(() => seen.has('已复制'));

    await until(() => headerPath(container)?.textContent === 'src/a.ts');
    unmount();
  });

  it('浏览只读头部：点击路径复制完整相对路径，且不重新读取文件', async () => {
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    const seen = watchHeaderTexts(container);
    await until(() => container.querySelector('.git-review-dot') !== null);
    clickButton(container, '浏览');
    await until(() => browseFileEl(container, 'src/a.ts') !== null);
    act(() => browseFileEl(container, 'src/a.ts')!.click());
    await until(() => headerPath(container) !== null);

    act(() => headerPath(container)!.click());
    expect(writeText).toHaveBeenCalledWith('src/a.ts');
    await until(() => seen.has('已复制'));
    expect(api.gitFileRead).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('路径点击不触发 diff 头部的标记已审，也不改变选中文件', async () => {
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    const seen = watchHeaderTexts(container);
    await until(() => container.querySelector('.git-review-dot') !== null);
    act(() => container.querySelector<HTMLElement>('.git-file-path')!.click());
    await until(() => headerPath(container)?.textContent === 'src/a.ts');

    const diffCalls = vi.mocked(api.gitDiff).mock.calls.length;
    act(() => headerPath(container)!.click());
    await until(() => seen.has('已复制'));
    expect(api.gitMarkReviewed).not.toHaveBeenCalled();
    expect(api.gitDiff).toHaveBeenCalledTimes(diffCalls);
    unmount();
  });

  it('路径点击不干扰浏览头部的 ← 返回：复制后返回按钮仍一级返回变更模式', async () => {
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    const seen = watchHeaderTexts(container);
    await until(() => container.querySelector('.git-review-dot') !== null);
    clickButton(container, '浏览');
    await until(() => browseFileEl(container, 'src/a.ts') !== null);
    act(() => browseFileEl(container, 'src/a.ts')!.click());
    await until(() => headerPath(container) !== null);

    act(() => headerPath(container)!.click());
    await until(() => seen.has('已复制'));
    expect(browseFileEl(container, 'src/a.ts')).toBeTruthy();

    clickButton(container, '← 返回');
    await until(() => container.querySelector('.git-review-dot') !== null);
    expect([...container.querySelectorAll('button')].some((b) => b.textContent === '← 返回')).toBe(false);
    unmount();
  });

  it('写入失败：路径位显示「复制失败」，1.2s 后恢复原路径', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    const seen = watchHeaderTexts(container);
    await until(() => container.querySelector('.git-review-dot') !== null);
    act(() => container.querySelector<HTMLElement>('.git-file-path')!.click());
    await until(() => headerPath(container)?.textContent === 'src/a.ts');

    act(() => headerPath(container)!.click());
    await until(() => seen.has('复制失败'));
    await until(() => headerPath(container)?.textContent === 'src/a.ts');
    unmount();
  });
});
