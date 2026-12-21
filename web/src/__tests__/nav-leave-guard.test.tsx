// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act } from 'react';
import { GitPanel } from '../components/GitPanel';
import { api } from '../api';
import type { FileEditRead, GitFileEntry, LspNavigateResponse } from '../types';
import { mount, stubMatchMedia } from './cm-test-env';

/* 变更模式符号跳转的编辑离开守卫：守卫拒绝 → 不请求、不跳转、给出提示；通过 → 正常请求。
 * DiffViewer 以桩替换，仅暴露 onRegisterLeaveGuard / onNavigateSymbol 两个接线点。 */

const diffCtl = vi.hoisted(() => ({
  leave: (async () => true) as () => Promise<boolean>,
  onNavigateSymbol: null as null | ((at: { line: number; character: number }) => void),
}));

vi.mock('../components/diff/DiffViewer', async () => {
  const React = await import('react');
  return {
    default: (props: {
      path: string;
      onRegisterLeaveGuard?: (fn: () => Promise<boolean>) => void;
      onNavigateSymbol?: (at: { line: number; character: number }) => void;
    }) => {
      React.useEffect(() => {
        props.onRegisterLeaveGuard?.(() => diffCtl.leave());
      }, [props]);
      diffCtl.onNavigateSymbol = props.onNavigateSymbol ?? null;
      return React.createElement('div', { 'data-testid': 'diff-stub' }, props.path);
    },
  };
});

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

function entry(path: string): GitFileEntry {
  return { path, committedAhead: false, additions: 1, deletions: 0, isBinary: false, reviewState: 'unreviewed' };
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

function clickButton(container: HTMLElement, text: string) {
  const btn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent?.trim() === text,
  );
  expect(btn, `按钮 ${text}`).toBeTruthy();
  act(() => btn!.click());
}

/** 经浏览页「在 Diff 中查看」进入变更模式，使 DiffViewer 桩挂载并注册守卫。 */
async function enterChangesWithDiff(container: HTMLElement) {
  clickButton(container, '浏览');
  await until(() => container.querySelector('.git-files .git-file-path[aria-label="src/a.ts"]') !== null);
  act(() => {
    container.querySelector<HTMLElement>('.git-files .git-file-path[aria-label="src/a.ts"]')!.click();
  });
  await until(() => container.querySelector('.cm-content') !== null);
  clickButton(container, '在 Diff 中查看');
  await until(() => container.querySelector('[data-testid="diff-stub"]') !== null);
}

beforeEach(() => {
  vi.clearAllMocks();
  stubMatchMedia(false);
  diffCtl.leave = async () => true;
  diffCtl.onNavigateSymbol = null;
  vi.mocked(api.gitStatus).mockResolvedValue({
    branch: 'main',
    masterAvailable: true,
    masterRef: '',
    masterShortOid: '',
    files: [entry('src/a.ts')],
  });
  vi.mocked(api.gitFiles).mockResolvedValue({ files: [{ path: 'src/a.ts' }] });
  vi.mocked(api.gitFileRead).mockResolvedValue({
    editable: true,
    content: 'alpha\n',
    baseHash: 'h',
    lineEnding: '\n',
    hasBom: false,
    mode: '100644',
  } as unknown as FileEditRead);
  vi.mocked(api.gitDiff).mockResolvedValue({
    oldContent: 'alpha\n', newContent: 'alpha\nbeta\n', oldExists: true, newExists: true, oldMode: '100644', newMode: '100644',
    isBinary: false, truncated: false, fingerprint: 'fp', reviewState: 'unreviewed',
  });
  vi.mocked(api.lspNavigate).mockResolvedValue({
    status: 'ok',
    kind: 'definition',
    target: { path: 'src/a.ts', line: 0, character: 0, external: false },
  } as LspNavigateResponse);
});

describe('变更模式符号跳转：编辑离开守卫', () => {
  it('守卫拒绝（编辑未保存/冲突未解决）：不请求导航、不跳转，给出取消提示', async () => {
    let blocked = false;
    diffCtl.leave = async () => !blocked;
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    await enterChangesWithDiff(container);

    blocked = true;
    act(() => diffCtl.onNavigateSymbol?.({ line: 0, character: 0 }));
    await until(() => container.querySelector('.nav-hint')?.textContent === '编辑未保存，已取消跳转');
    expect(api.lspNavigate).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="diff-stub"]')).not.toBeNull();
    unmount();
  });

  it('守卫通过：先过守卫再请求导航（变更来源帧）', async () => {
    const order: string[] = [];
    diffCtl.leave = async () => {
      order.push('guard');
      return true;
    };
    vi.mocked(api.lspNavigate).mockImplementation(async () => {
      order.push('navigate');
      return { status: 'ok', kind: 'definition', target: null } as LspNavigateResponse;
    });
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelector('.git-review-dot') !== null);
    await enterChangesWithDiff(container);
    order.length = 0; // 仅统计符号跳转自身经过的守卫与请求顺序

    act(() => diffCtl.onNavigateSymbol?.({ line: 2, character: 3 }));
    await until(() => order.includes('navigate'));
    expect(order).toEqual(['guard', 'navigate']);
    expect(vi.mocked(api.lspNavigate).mock.calls[0]).toEqual(['t1', 'src/a.ts', 2, 3, false, false]);
    unmount();
  });
});
