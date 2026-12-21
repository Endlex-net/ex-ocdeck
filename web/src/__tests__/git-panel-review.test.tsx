// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { GitPanel } from '../components/GitPanel';
import { api, ApiError } from '../api';
import type {
  Annotation,
  AnnotationsListResponse,
  GitDiffResult,
  GitFileEntry,
  GitStatus,
  HumanOp,
} from '../types';
import { mount, stubMatchMedia } from './cm-test-env';

// review-centric 重构前端：双视图、单 diff 状态机、收尾条/human-ops/撤销/阅读现场（契约 §8）。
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
    gitDiscard: vi.fn(),
    gitHumanOps: vi.fn(),
    gitClearHumanOps: vi.fn(),
    createSubmission: vi.fn(),
    getReviewIgnore: vi.fn(),
    getGlobalReviewIgnore: vi.fn(async () => ({ patterns: [] })),
    putReviewIgnore: vi.fn(),
    listAnnotations: vi.fn(),
    createAnnotation: vi.fn(),
    listSubmissions: vi.fn(async () => ({ queue: [], history: [], failures: [] })),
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

// DiffViewer 以桩替换：暴露 diff 指纹（data-fp）与编辑写回触发器（editIO.write），
// 竞态/写回用例只关心 GitPanel 的状态机，不依赖 CodeMirror。
vi.mock('../components/diff/DiffViewer', async () => {
  const { createElement } = await import('react');
  return {
    default: (props: {
      diff: GitDiffResult;
      path: string;
      editIO?: { write: (input: { path: string }) => Promise<unknown> };
    }) =>
      createElement(
        'div',
        { 'data-fp': props.diff.fingerprint, 'data-path': props.path },
        createElement(
          'button',
          { type: 'button', onClick: () => void props.editIO?.write({ path: props.path }) },
          'stub-write',
        ),
      ),
  };
});

const TASK = 't1';

function entry(over: Partial<GitFileEntry>): GitFileEntry {
  return {
    path: 'a.ts',
    additions: 1,
    deletions: 0,
    isBinary: false,
    reviewState: 'unreviewed',
    committedAhead: false,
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

function makeAnn(over: Partial<Annotation> = {}): Annotation {
  return {
    id: 'ann1',
    path: 'a.ts',
    side: 'new',
    startLine: 1,
    endLine: 1,
    snapshotStartLine: 1,
    snapshotLineCount: 1,
    snapshot: 'a',
    comment: '看这里',
    revision: 1,
    stale: false,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

const HUMAN_OP: HumanOp = {
  path: 'x.ts',
  opType: 'edit',
  discardMode: '',
  diffstat: '+1 −0',
  updatedAt: 1,
};

function clickButton(container: HTMLElement, text: string) {
  const btn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent === text,
  );
  expect(btn, `按钮 ${text}`).toBeTruthy();
  act(() => btn!.click());
}

function clickAria(container: HTMLElement, label: string) {
  const btn = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(btn, `按钮 aria-label=${label}`).toBeTruthy();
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

const rowPaths = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>('.git-files .git-file-path')].map((el) => el.getAttribute('aria-label'));

const STORAGE_KEY = `ocdeck:review-ui:${TASK}`;

/** jsdom 在 vitest + Node 下可能不暴露 localStorage：注入内存实现（同 server-status-banner 模式）。 */
function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    clear: () => m.clear(),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  } as Storage;
}

describe('review-centric 前端：Git 面板（契约 §8）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', memoryStorage());
    stubMatchMedia(false);
    vi.mocked(api.gitStatus).mockResolvedValue({ branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({ path: 'a.ts' })] });
    vi.mocked(api.gitDiff).mockResolvedValue(diffOf());
    vi.mocked(api.listAnnotations).mockResolvedValue({
      annotations: [],
      submitCapability: { state: 'supported', reason: '' },
    });
    vi.mocked(api.gitHumanOps).mockResolvedValue({ ops: [] });
    vi.mocked(api.getReviewIgnore).mockResolvedValue({ patterns: [] });
  });

  it('行首无 checkbox、无 commit 框；push 收进工具栏 ⋯ 溢出菜单', async () => {
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    expect(container.querySelector('.git-commit-box')).toBeNull();
    expect([...container.querySelectorAll('button')].some((b) => b.textContent === '推送')).toBe(false);
    clickAria(container, '更多操作');
    expect([...container.querySelectorAll('button')].some((b) => b.textContent === '推送到远端')).toBe(true);
    unmount();
  });

  it('窄态作用域分段使用短标签，tooltip 保留三种比较范围的完整语义', async () => {
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    const tabs = [...container.querySelectorAll<HTMLButtonElement>('.git-scope-tabs .git-view-tab')];
    expect(tabs.map((el) => el.textContent)).toEqual(['任务', '工作区', 'master']);
    expect(tabs.map((el) => el.title)).toEqual([
      '任务变更：merge-base 以来的全部任务产物',
      '未提交：HEAD 与工作区之间的增量',
      'master 对比：当前工作区相对 master/main 基线',
    ]);
    unmount();
  });

  it('双视图：默认任务变更；切到工作区以 working 作用域重取列表与 diff', async () => {
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    expect(api.gitStatus).toHaveBeenCalledWith(TASK, 'task');
    clickButton(container, '工作区');
    await until(() => vi.mocked(api.gitStatus).mock.calls.some((c) => c[1] === 'working'));
    act(() => container.querySelector<HTMLElement>('.git-file-path')!.click());
    await until(() => vi.mocked(api.gitDiff).mock.calls.some((c) => c[2] === 'working'));
    expect(api.gitDiff).toHaveBeenCalledWith(TASK, 'a.ts', 'working');
    unmount();
  });

  it('待审筛选仅保留未审/需重审条目；顶部已审计数随全量计算', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [entry({ path: 'a.ts', reviewState: 'reviewed' }), entry({ path: 'b.ts' })],
    });
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).length === 2);
    expect(container.textContent).toContain('已审 1/2');
    clickButton(container, '待审');
    await until(() => rowPaths(container).length === 1);
    expect(rowPaths(container)).toEqual(['b.ts']);
    unmount();
  });

  it('批注角标：有未提交批注的文件行显示 💬n', async () => {
    vi.mocked(api.listAnnotations).mockResolvedValue({
      annotations: [makeAnn({ id: 'p1' }), makeAnn({ id: 'p2', startLine: 2, endLine: 2 })],
      submitCapability: { state: 'supported', reason: '' },
    });
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => container.querySelector('.git-file-ann') !== null);
    expect(container.querySelector('.git-file-ann')!.textContent).toBe('💬2');
    unmount();
  });

  it('收尾条：全部已审、无 outdated、无批注时出现；存在 outdated 或批注时隐藏', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [entry({ path: 'a.ts', reviewState: 'reviewed' })],
    });
    const first = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => first.container.querySelector('.git-closing') !== null);
    first.unmount();

    vi.mocked(api.gitStatus).mockResolvedValue({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [entry({ path: 'a.ts', reviewState: 'reviewed' }), entry({ path: 'b.ts', reviewState: 'outdated' })],
    });
    const second = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(second.container).length === 2);
    expect(second.container.querySelector('.git-closing')).toBeNull();
    second.unmount();
  });

  it('human-ops 提示条三态：无记录隐藏 → 有记录显示 → 忽略二次确认后消失', async () => {
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    expect(container.querySelector('.git-human-ops')).toBeNull();

    vi.mocked(api.gitHumanOps).mockResolvedValue({ ops: [HUMAN_OP] });
    clickButton(container, '刷新');
    await until(() => container.querySelector('.git-human-ops') !== null);
    expect(container.querySelector('.git-human-ops')!.textContent).toContain('1 项手动改动未同步');

    clickButton(container, '忽略');
    clickButton(container, '确认忽略');
    await until(() => container.querySelector('.git-human-ops') === null);
    expect(api.gitClearHumanOps).toHaveBeenCalledWith(TASK);
    unmount();
  });

  it('撤销弹窗条件文案：批注清除数 / agentBusy 警告 / 已提交回滚提示', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [entry({ path: 'a.ts', committedAhead: true })],
    });
    vi.mocked(api.listAnnotations).mockResolvedValue({
      annotations: [makeAnn({ id: 'x1' })],
      submitCapability: { state: 'supported', reason: '' },
    });
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active agentBusy />);
    await until(() => rowPaths(container).includes('a.ts'));
    clickAria(container, 'a.ts 更多操作');
    clickButton(container, '撤销此文件的变更');
    const modal = container.querySelector('.modal')!.textContent ?? '';
    expect(modal).toContain('将同时清除该文件的 1 条批注');
    expect(modal).toContain('agent 正在运行');
    expect(modal).toContain('该文件的改动包含已提交部分，撤销将同时回滚');
    unmount();
  });

  it('阅读现场恢复：视图/筛选/选中文件从 localStorage 恢复，选中文件仍在列表则打开 diff', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        view: 'working',
        filter: 'all',
        selectedPath: 'b.ts',
        collapsedDirs: [],
        browseCollapsedDirs: [],
      }),
    );
    vi.mocked(api.gitStatus).mockResolvedValue({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [entry({ path: 'a.ts' }), entry({ path: 'b.ts' })],
    });
    const { unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => vi.mocked(api.gitDiff).mock.calls.length > 0);
    expect(api.gitStatus).toHaveBeenCalledWith(TASK, 'working');
    expect(api.gitDiff).toHaveBeenCalledWith(TASK, 'b.ts', 'working');
    unmount();
  });

  it('阅读现场：选中文件已消失则清除 selectedPath；写入经防抖（变化后 300ms 内不写）', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        view: 'task',
        filter: 'all',
        selectedPath: 'gone.ts',
        collapsedDirs: [],
        browseCollapsedDirs: [],
      }),
    );
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    expect(api.gitDiff).not.toHaveBeenCalled();
    await until(() => JSON.parse(localStorage.getItem(STORAGE_KEY)!).selectedPath === null);

    clickButton(container, '待审');
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!).filter).toBe('all');
    await until(() => JSON.parse(localStorage.getItem(STORAGE_KEY)!).filter === 'pending');
    unmount();
  });

  it('agentBusy true→false 边沿：指纹变化的新 diff 暂存为待应用，不替换当前编辑视图', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        view: 'task',
        filter: 'all',
        selectedPath: 'a.ts',
        collapsedDirs: [],
        browseCollapsedDirs: [],
      }),
    );
    const { container, root, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active agentBusy />);
    await until(() => vi.mocked(api.gitDiff).mock.calls.length > 0);
    vi.mocked(api.gitDiff).mockResolvedValue(diffOf({ fingerprint: 'fp2' }));
    act(() => root.render(<GitPanel taskID={TASK} projectID="p1" active agentBusy={false} />));
    await until(() => container.textContent?.includes('点击刷新') ?? false);
    unmount();
  });
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const clickRow = (container: HTMLElement, path: string) =>
  act(() => container.querySelector<HTMLElement>(`.git-files .git-file-path[aria-label="${path}"]`)!.click());
const dataFp = (container: HTMLElement) => container.querySelector('[data-fp]')?.getAttribute('data-fp') ?? null;
const hiddenDiff = (container: HTMLElement) => container.querySelector('[data-fp]')!.closest('[hidden]') !== null;

describe('三模式切换竞态与阅读现场（契约 §8：Y2 门控 / loading 清理）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', memoryStorage());
    stubMatchMedia(false);
    vi.mocked(api.listAnnotations).mockResolvedValue({
      annotations: [],
      submitCapability: { state: 'supported', reason: '' },
    });
    vi.mocked(api.gitHumanOps).mockResolvedValue({ ops: [] });
    vi.mocked(api.getReviewIgnore).mockResolvedValue({ patterns: [] });
    vi.mocked(api.gitFiles).mockResolvedValue({ files: [{ path: 'README.md' }] });
    vi.mocked(api.gitFileRead).mockResolvedValue({ editable: false, reasonCode: 'binary', reason: '二进制文件' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('切换视图时在途旧 diff 响应被丢弃，新视图响应写入且 loading 清零', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({ branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({ path: 'a.ts' })] });
    const taskDiff = deferred<GitDiffResult>();
    const workingDiff = deferred<GitDiffResult>();
    vi.mocked(api.gitDiff).mockImplementation((_t, _p, scope) =>
      scope === 'task' ? taskDiff.promise : workingDiff.promise,
    );
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    clickRow(container, 'a.ts');
    await until(() => vi.mocked(api.gitDiff).mock.calls.some((c) => c[2] === 'task'));

    clickButton(container, '工作区');
    await until(() => vi.mocked(api.gitDiff).mock.calls.some((c) => c[2] === 'working'));
    await act(async () => {
      workingDiff.resolve(diffOf({ fingerprint: 'fpW' }));
    });
    await until(() => dataFp(container) === 'fpW');

    // 旧视图（task）的晚到响应不得覆盖新视图的 diff
    await act(async () => {
      taskDiff.resolve(diffOf({ fingerprint: 'fpT' }));
    });
    expect(dataFp(container)).toBe('fpW');
    expect(container.textContent).not.toContain('加载 diff…');
    unmount();
  });

  it('切换视图使选中文件消失：在途旧响应不写入，loading 清零并回到空态', async () => {
    vi.mocked(api.gitStatus).mockImplementation(async (_t, view) => ({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: view === 'task' ? [entry({ path: 'a.ts' }), entry({ path: 'b.ts' })] : [entry({ path: 'a.ts' })],
    }));
    const pendingB = deferred<GitDiffResult>();
    vi.mocked(api.gitDiff).mockImplementation((_t, path) =>
      path === 'b.ts' ? pendingB.promise : Promise.resolve(diffOf()),
    );
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).length === 2);
    clickRow(container, 'b.ts');
    await until(() => container.textContent?.includes('加载 diff…') ?? false);

    clickButton(container, '工作区');
    await until(() => rowPaths(container).length === 1);
    expect(container.textContent).toContain('点击左侧文件查看 diff。');

    await act(async () => {
      pendingB.resolve(diffOf({ fingerprint: 'fpB' }));
    });
    expect(container.querySelector('[data-fp]')).toBeNull();
    expect(container.textContent).not.toContain('加载 diff…');
    unmount();
  });

  it('浏览往返：在途 diff 在隐藏期间写入，打开只读文件后返回，原 diff 现场保留且不重取', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({ branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({ path: 'a.ts' })] });
    const pending = deferred<GitDiffResult>();
    vi.mocked(api.gitDiff).mockReturnValue(pending.promise);
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    clickRow(container, 'a.ts');
    await until(() => vi.mocked(api.gitDiff).mock.calls.length === 1);

    clickButton(container, '浏览');
    await until(() => rowPaths(container).includes('README.md'));
    await act(async () => {
      pending.resolve(diffOf({ fingerprint: 'fp1' }));
    });
    await until(() => dataFp(container) === 'fp1');
    expect(hiddenDiff(container)).toBe(true);

    clickRow(container, 'README.md');
    await until(() => container.textContent?.includes('只读') ?? false);
    clickButton(container, '← 返回');

    expect(hiddenDiff(container)).toBe(false);
    expect(dataFp(container)).toBe('fp1');
    expect(container.querySelector('.git-diff-header')!.textContent).toContain('a.ts');
    expect(api.gitDiff).toHaveBeenCalledTimes(1);
    unmount();
  });
});

describe('human-ops：同步给 AI 在途禁用 / 编辑写回后计数刷新', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', memoryStorage());
    stubMatchMedia(false);
    vi.mocked(api.gitStatus).mockResolvedValue({ branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({ path: 'a.ts' })] });
    vi.mocked(api.listAnnotations).mockResolvedValue({
      annotations: [],
      submitCapability: { state: 'supported', reason: '' },
    });
    vi.mocked(api.getReviewIgnore).mockResolvedValue({ patterns: [] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 按标签前缀定位：在途时标签为「同步中…」
  const syncButton = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLButtonElement>('.git-human-ops button')].find((b) =>
      b.textContent?.startsWith('同步'),
    )!;

  it('点击「同步给 AI」后到 submission 响应前禁用，成功后恢复', async () => {
    vi.mocked(api.gitHumanOps).mockResolvedValue({ ops: [HUMAN_OP] });
    const submit = deferred<unknown>();
    vi.mocked(api.createSubmission).mockReturnValue(submit.promise as ReturnType<typeof api.createSubmission>);
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => container.querySelector('.git-human-ops') !== null);

    act(() => syncButton(container).click());
    expect(syncButton(container).disabled).toBe(true);
    expect(syncButton(container).textContent).toBe('同步中…');
    expect(api.createSubmission).toHaveBeenCalledWith(TASK, [], '', 'human_ops');

    await act(async () => {
      submit.resolve({ status: 'queued' });
    });
    expect(syncButton(container).disabled).toBe(false);
    expect(syncButton(container).textContent).toBe('同步给 AI');
    expect(container.textContent).toContain('已排队，等待发送给 AI');
    unmount();
  });

  it('提交失败：按钮恢复可点击，错误文案标注可重试', async () => {
    vi.mocked(api.gitHumanOps).mockResolvedValue({ ops: [HUMAN_OP] });
    vi.mocked(api.createSubmission).mockRejectedValueOnce(new ApiError(500, 'internal', '同步失败原因'));
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => container.querySelector('.git-human-ops') !== null);

    act(() => syncButton(container).click());
    await until(() => container.textContent?.includes('同步失败，可重试：同步失败原因') ?? false);
    expect(syncButton(container).disabled).toBe(false);
    unmount();
  });

  it('投递未知：创建响应为 delivery_unknown 时文案提示人工判断且不自动重投', async () => {
    vi.mocked(api.gitHumanOps).mockResolvedValue({ ops: [HUMAN_OP] });
    vi.mocked(api.createSubmission).mockResolvedValue({ status: 'delivery_unknown' } as never);
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => container.querySelector('.git-human-ops') !== null);

    act(() => syncButton(container).click());
    await until(() => container.textContent?.includes('需人工判断') ?? false);
    expect(api.createSubmission).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('编辑写回成功后刷新 human-ops 计数，且不重取 diff', async () => {
    let ops: HumanOp[] = [];
    vi.mocked(api.gitHumanOps).mockImplementation(async () => ({ ops }));
    vi.mocked(api.gitDiff).mockResolvedValue(diffOf({ fingerprint: 'fp1' }));
    vi.mocked(api.gitFileWrite).mockImplementation(async () => {
      ops = [HUMAN_OP];
      return { baseHash: 'h2' } as never;
    });
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    clickRow(container, 'a.ts');
    await until(() => dataFp(container) === 'fp1');
    const diffCalls = vi.mocked(api.gitDiff).mock.calls.length;
    expect(container.querySelector('.git-human-ops')).toBeNull();

    clickButton(container, 'stub-write');
    await until(() => container.querySelector('.git-human-ops') !== null);
    expect(container.querySelector('.git-human-ops')!.textContent).toContain('1 项手动改动未同步');
    expect(api.gitDiff).toHaveBeenCalledTimes(diffCalls);
    expect(dataFp(container)).toBe('fp1');
    unmount();
  });

  it('同步成功后重新拉取人类改动：提示条以服务端列表为准（服务端清空后消失）', async () => {
    let ops: HumanOp[] = [HUMAN_OP];
    vi.mocked(api.gitHumanOps).mockImplementation(async () => ({ ops }));
    vi.mocked(api.createSubmission).mockImplementation(async () => {
      ops = [];
      return { status: 'queued' } as never;
    });
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => container.querySelector('.git-human-ops') !== null);
    const before = vi.mocked(api.gitHumanOps).mock.calls.length;

    act(() => syncButton(container).click());
    await until(() => container.querySelector('.git-human-ops') === null);
    expect(vi.mocked(api.gitHumanOps).mock.calls.length).toBeGreaterThan(before);
    expect(container.textContent).toContain('已排队，等待发送给 AI');
    unmount();
  });
});

describe('M4 修订：全局 + 项目级屏蔽规则取并集（展示层）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', memoryStorage());
    stubMatchMedia(false);
    vi.mocked(api.gitStatus).mockResolvedValue({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [entry({ path: 'a.ts', reviewState: 'reviewed' })],
    });
    vi.mocked(api.gitHumanOps).mockResolvedValue({ ops: [] });
    vi.mocked(api.getGlobalReviewIgnore).mockResolvedValue({ patterns: ['*.snap'] });
    vi.mocked(api.getReviewIgnore).mockResolvedValue({ patterns: ['*_test.go'] });
    vi.mocked(api.listAnnotations).mockResolvedValue({
      annotations: [
        makeAnn({ id: 'v', path: 'a.ts' }),
        makeAnn({ id: 'g', path: 'x.snap' }),
        makeAnn({ id: 'p', path: 'y_test.go' }),
      ],
      submitCapability: { state: 'supported', reason: '' },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    // 全局规则 mock 不泄漏到其他用例
    vi.mocked(api.getGlobalReviewIgnore).mockResolvedValue({ patterns: [] });
  });

  it('计数为全局与项目规则并集；屏蔽弹窗明示项目级补充、与全局规则叠加', async () => {
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => container.textContent?.includes('已屏蔽 2 条规则') ?? false);
    clickButton(container, '已屏蔽 2 条规则');
    const modal = container.querySelector('.modal')!.textContent ?? '';
    expect(modal).toContain('屏蔽规则（项目级）');
    expect(modal).toContain('项目级补充规则：与全局规则叠加生效，仅影响本项目的 review 列表。');
    // 草稿只含项目级规则（全局规则不进入项目级编辑）
    expect((container.querySelector('.review-ignore-input') as HTMLTextAreaElement).value).toBe('*_test.go');
    unmount();
  });

  it('批注展示层：任一规则（全局或项目级）命中的批注不进入批注面板与角标', async () => {
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => container.textContent?.includes('已屏蔽 2 条规则') ?? false);
    expect(container.querySelector('.git-file-ann')!.textContent).toBe('💬1');
    expect(container.textContent).not.toContain('x.snap');
    expect(container.textContent).not.toContain('y_test.go');
    // 唯一可见批注（a.ts）存在 → 收尾条不出现
    expect(container.querySelector('.git-closing')).toBeNull();
    unmount();
  });
});

describe('M1：与 master视图（master-view 契约）', () => {
  const MASTER_TIP = '仓库无 master/main 分支';
  const segment = (container: HTMLElement, text: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('.git-view-tabs button')].find(
      (b) => b.textContent === text,
    )!;
  // 基线消失的一致状态：task/working 响应 masterAvailable=false，master 请求 invalid_state
  const mockMasterGone = () =>
    vi.mocked(api.gitStatus).mockImplementation(async (_t, view) => {
      if (view === 'master') throw new ApiError(422, 'invalid_state', MASTER_TIP);
      return {
        branch: 'main',
        masterAvailable: false,
        masterRef: '',
        masterShortOid: '',
        files: [entry({ path: 'a.ts' })],
      };
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', memoryStorage());
    stubMatchMedia(false);
    vi.mocked(api.gitStatus).mockImplementation(async (_t, view) => {
      if (view === 'master') throw new ApiError(422, 'invalid_state', MASTER_TIP);
      return { branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({ path: 'a.ts' })] };
    });
    vi.mocked(api.gitDiff).mockResolvedValue(diffOf({ fingerprint: 'fp1' }));
    vi.mocked(api.gitHumanOps).mockResolvedValue({ ops: [] });
    vi.mocked(api.getReviewIgnore).mockResolvedValue({ patterns: [] });
    vi.mocked(api.listAnnotations).mockResolvedValue({
      annotations: [],
      submitCapability: { state: 'supported', reason: '' },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('分段第三项「master」：选中后以 master 作用域重取列表与 diff，标记已审携带 scope=master', async () => {
    vi.mocked(api.gitStatus).mockImplementation(async () => ({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [entry({ path: 'a.ts' })],
    }));
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    clickButton(container, 'master');
    await until(() => vi.mocked(api.gitStatus).mock.calls.some((c) => c[1] === 'master'));
    clickRow(container, 'a.ts');
    await until(() => vi.mocked(api.gitDiff).mock.calls.some((c) => c[2] === 'master'));
    expect(api.gitDiff).toHaveBeenCalledWith(TASK, 'a.ts', 'master');

    await until(() => [...container.querySelectorAll('button')].some((b) => b.textContent === '标记已审'));
    clickButton(container, '标记已审');
    await until(() => vi.mocked(api.gitMarkReviewed).mock.calls.length === 1);
    expect(api.gitMarkReviewed).toHaveBeenCalledWith(TASK, 'master', 'a.ts', 'fp1');
    unmount();
  });

  it('master 请求竞态（字段可用、请求返回 invalid_state）：回落任务变更，不自动重试 master', async () => {
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    clickButton(container, 'master');
    await until(() => segment(container, '任务').className.includes('git-view-tab-active'));
    // 回落后不做任何自动重试：master 只请求一次
    await until(() => vi.mocked(api.gitStatus).mock.calls.some((c) => c[1] === 'task'));
    expect(vi.mocked(api.gitStatus).mock.calls.filter((c) => c[1] === 'master')).toHaveLength(1);
    unmount();
  });

  it('masterAvailable=false 后分段保持禁用：点击禁用项不触发任何 master 请求', async () => {
    mockMasterGone();
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    expect(segment(container, 'master').title).toBe(MASTER_TIP);
    act(() => segment(container, 'master').click());
    expect(vi.mocked(api.gitStatus).mock.calls.filter((c) => c[1] === 'master')).toHaveLength(0);
    unmount();
  });

  it('阅读现场 view=master 且基线不可用：恢复时只请求一次 master，随后回落任务变更', async () => {
    mockMasterGone();
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ view: 'master', filter: 'all', selectedPath: null, collapsedDirs: [], browseCollapsedDirs: [] }),
    );
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    await until(() => segment(container, 'master').disabled);
    expect(vi.mocked(api.gitStatus).mock.calls.filter((c) => c[1] === 'master')).toHaveLength(1);
    const calls = vi.mocked(api.gitStatus).mock.calls;
    expect(calls[calls.length - 1]).toEqual([TASK, 'task']);
    unmount();
  });

  it('阅读现场 view=master 且基线可用：以 master 作用域恢复', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({ branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({ path: 'a.ts' })] });
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ view: 'master', filter: 'all', selectedPath: null, collapsedDirs: [], browseCollapsedDirs: [] }),
    );
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    expect(vi.mocked(api.gitStatus)).toHaveBeenCalledWith(TASK, 'master');
    expect(segment(container, 'master').className).toContain('git-view-tab-active');
    unmount();
  });

  it('master 视图下文件行 ⋯ 菜单不渲染撤销项，仍保留屏蔽项', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({ branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({ path: 'a.ts' })] });
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    clickButton(container, 'master');
    await until(() => vi.mocked(api.gitStatus).mock.calls.some((c) => c[1] === 'master'));
    await until(() => rowPaths(container).includes('a.ts'));
    clickAria(container, 'a.ts 更多操作');
    const menu = container.querySelector('.git-tree-menu')!.textContent ?? '';
    expect(menu).not.toContain('撤销此文件的变更');
    expect(menu).toContain('屏蔽此文件模式…');
    unmount();
  });

  it('status 字段 masterAvailable=false：分段禁用 + tooltip，且不发起 master 请求', async () => {
    vi.mocked(api.gitStatus).mockImplementation(async () => ({
      branch: 'main',
      masterAvailable: false,
      masterRef: '',
      masterShortOid: '',
      files: [entry({ path: 'a.ts' })],
    }));
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    expect(segment(container, 'master').disabled).toBe(true);
    expect(segment(container, 'master').title).toBe(MASTER_TIP);
    expect(vi.mocked(api.gitStatus).mock.calls.some((c) => c[1] === 'master')).toBe(false);
    // 不可用时不展示基线行
    expect(container.querySelector('.git-master-base')).toBeNull();
    unmount();
  });

  it('master 视图头部：refs/remotes 前缀去掉后展示「基线 短名@短 OID」', async () => {
    vi.mocked(api.gitStatus).mockImplementation(async () => ({
      branch: 'main',
      masterAvailable: true,
      masterRef: 'refs/remotes/origin/master',
      masterShortOid: 'a1b2c3d',
      files: [entry({ path: 'a.ts' })],
    }));
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    expect(container.querySelector('.git-master-base')).toBeNull();
    clickButton(container, 'master');
    await until(() => container.querySelector('.git-master-base') !== null);
    expect(container.querySelector('.git-master-base')!.textContent).toBe('基线 origin/master@a1b2c3d');
    unmount();
  });

  it('master 视图头部：refs/heads 前缀同样去掉，本地 main 显示为 main@OID', async () => {
    vi.mocked(api.gitStatus).mockImplementation(async () => ({
      branch: 'main',
      masterAvailable: true,
      masterRef: 'refs/heads/main',
      masterShortOid: 'ffeedd0',
      files: [entry({ path: 'a.ts' })],
    }));
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => rowPaths(container).includes('a.ts'));
    clickButton(container, 'master');
    await until(() => container.querySelector('.git-master-base') !== null);
    expect(container.querySelector('.git-master-base')!.textContent).toBe('基线 main@ffeedd0');
    unmount();
  });
});

function setTextarea(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('屏蔽规则展示层过滤（契约 §2.5.1）与任务代际栅栏（P1-5）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', memoryStorage());
    stubMatchMedia(false);
    vi.mocked(api.gitStatus).mockResolvedValue({ branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({ path: 'a.ts', reviewState: 'reviewed' })] });
    vi.mocked(api.gitHumanOps).mockResolvedValue({ ops: [] });
    vi.mocked(api.getReviewIgnore).mockResolvedValue({ patterns: [] });
    vi.mocked(api.putReviewIgnore).mockImplementation(async (_p, patterns) => ({ patterns }));
    vi.mocked(api.listAnnotations).mockResolvedValue({
      annotations: [],
      submitCapability: { state: 'supported', reason: '' },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('命中屏蔽的文件批注不进入批注面板、不计收尾统计；解除屏蔽后恢复显示', async () => {
    vi.mocked(api.getReviewIgnore).mockResolvedValue({ patterns: ['*_test.go'] });
    vi.mocked(api.listAnnotations).mockResolvedValue({
      annotations: [makeAnn({ id: 'h1', path: 'x_test.go', comment: '测试批注' })],
      submitCapability: { state: 'supported', reason: '' },
    });
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => container.querySelector('.git-closing') !== null);
    expect(container.textContent).not.toContain('x_test.go');

    clickButton(container, '已屏蔽 1 条规则');
    setTextarea(container.querySelector<HTMLTextAreaElement>('.review-ignore-input')!, '');
    clickButton(container, '保存');
    await until(() => container.textContent?.includes('x_test.go') ?? false);
    expect(api.putReviewIgnore).toHaveBeenCalledWith('p1', []);
    expect(container.querySelector('.git-closing')).toBeNull();
    unmount();
  });

  it('文件行角标只计未屏蔽的批注', async () => {
    vi.mocked(api.gitStatus).mockResolvedValue({ branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '', files: [entry({ path: 'a.ts' })] });
    vi.mocked(api.getReviewIgnore).mockResolvedValue({ patterns: ['*_test.go'] });
    vi.mocked(api.listAnnotations).mockResolvedValue({
      annotations: [makeAnn({ id: 'v1', path: 'a.ts' }), makeAnn({ id: 'h2', path: 'y_test.go' })],
      submitCapability: { state: 'supported', reason: '' },
    });
    const { container, unmount } = mount(<GitPanel taskID={TASK} projectID="p1" active />);
    await until(() => container.querySelector('.git-file-ann') !== null);
    expect(container.querySelector('.git-file-ann')!.textContent).toBe('💬1');
    unmount();
  });

  it('代际栅栏：t1 挂起的回包在切到 t2 后晚到，不污染 t2 的列表/批注/屏蔽/人类改动', async () => {
    const t1Status = deferred<GitStatus>();
    const t1Ann = deferred<AnnotationsListResponse>();
    const t1Ops = deferred<{ ops: HumanOp[] }>();
    const t1Ignore = deferred<{ patterns: string[] }>();
    const t2Ann: AnnotationsListResponse = {
      annotations: [makeAnn({ id: 't2-ann', path: 'b.ts' })],
      submitCapability: { state: 'supported', reason: '' },
    };
    vi.mocked(api.gitStatus).mockImplementation((tid) =>
      tid === 't1'
        ? t1Status.promise
        : Promise.resolve({
            branch: 't2-branch',
            masterAvailable: true,
            masterRef: '',
            masterShortOid: '',
            files: [entry({ path: 'b.ts' })],
          }),
    );
    vi.mocked(api.listAnnotations).mockImplementation((tid) =>
      tid === 't1' ? t1Ann.promise : Promise.resolve(t2Ann),
    );
    vi.mocked(api.gitHumanOps).mockImplementation((tid) =>
      tid === 't1' ? t1Ops.promise : Promise.resolve({ ops: [] }),
    );
    vi.mocked(api.getReviewIgnore).mockImplementation((pid) =>
      pid === 'p1' ? t1Ignore.promise : Promise.resolve({ patterns: [] }),
    );
    const { container, root, unmount } = mount(<GitPanel taskID="t1" projectID="p1" active />);
    act(() => root.render(<GitPanel taskID="t2" projectID="p2" active />));
    await until(() => rowPaths(container).includes('b.ts'));
    await until(() => container.querySelector('.git-file-ann') !== null);

    await act(async () => {
      t1Status.resolve({
        branch: 't1-branch',
        masterAvailable: true,
        masterRef: '',
        masterShortOid: '',
        files: [entry({ path: 'a.ts' })],
      });
      t1Ann.resolve({
        annotations: [makeAnn({ id: 't1-ann', path: 'a.ts', comment: 'T1污染' })],
        submitCapability: { state: 'supported', reason: '' },
      });
      t1Ops.resolve({ ops: [HUMAN_OP] });
      t1Ignore.resolve({ patterns: ['b.ts'] });
    });

    expect(rowPaths(container)).toEqual(['b.ts']);
    expect(container.textContent).not.toContain('t1-branch');
    expect(container.textContent).not.toContain('T1污染');
    expect(container.querySelector('.git-human-ops')).toBeNull();
    expect(container.textContent).not.toContain('已屏蔽');
    expect(container.querySelector('.git-file-ann')!.textContent).toBe('💬1');
    unmount();
  });
});
