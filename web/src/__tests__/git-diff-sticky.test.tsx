// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { GitPanel } from '../components/GitPanel';
import { api } from '../api';
import type { GitDiffResult, GitFileEntry } from '../types';
import { mount, stubMatchMedia } from './cm-test-env';

/* diff 头部与工具栏钉顶（sticky）：jsdom 不做真实布局，断言样式契约 + DOM 结构前提 + 高度测量写入。 */

vi.mock('../api', () => ({
  api: {
    lspStatus: vi.fn(async () => ({ status: 'idle' })),
    gitStatus: vi.fn(),
    gitDiff: vi.fn(),
    gitPush: vi.fn(),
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

const gitStatusMock = vi.mocked(api.gitStatus);
const gitDiffMock = vi.mocked(api.gitDiff);
const css = readFileSync('src/legacy-components.css', 'utf8');

function makeEntry(path: string): GitFileEntry {
  return {
    path,
    committedAhead: false,
    additions: 1,
    deletions: 1,
    isBinary: false,
    reviewState: 'unreviewed',
  };
}

function makeDiff(oldContent: string, newContent: string): GitDiffResult {
  return {
    oldContent,
    newContent,
    oldExists: true,
    newExists: true,
    oldMode: '100644',
    newMode: '100644',
    isBinary: false,
    truncated: false,
    fingerprint: 'fp',
    reviewState: 'unreviewed',
  };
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

function clickFile(container: HTMLElement, path: string) {
  const el = [...container.querySelectorAll('.git-file-path')].find((n) =>
    (n.getAttribute('title') ?? '').startsWith(path),
  );
  expect(el, `file entry ${path}`).toBeTruthy();
  act(() => el!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}

function ruleBody(selector: string): string {
  const m = css.match(new RegExp(`\\n${selector.replace(/\./g, '\\.')} \\{([^}]*)\\}`));
  expect(m, `rule ${selector}`).not.toBeNull();
  return m![1];
}

describe('diff 头部与工具栏钉顶（sticky）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubMatchMedia(false);
    gitStatusMock.mockResolvedValue({
      branch: 'main', masterAvailable: true, masterRef: '', masterShortOid: '',
      files: [makeEntry('src/a.txt'), makeEntry('src/b.txt')],
    });
    gitDiffMock.mockResolvedValue(makeDiff('a-old\n', 'a-new\n'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('样式契约：头部 sticky top:0 且实底；工具栏 sticky 紧随头部高度', () => {
    const header = ruleBody('.git-diff-header');
    expect(header).toMatch(/position:\s*sticky;/);
    expect(header).toMatch(/top:\s*0;/);
    expect(header).toMatch(/background:\s*var\(--bg\);/);

    const toolbar = ruleBody('.diff-toolbar');
    expect(toolbar).toMatch(/position:\s*sticky;/);
    expect(toolbar).toMatch(/top:\s*var\(--git-diff-head-h, 0px\);/);
    expect(toolbar).toMatch(/background:\s*var\(--bg\);/);
  });

  it('窄屏（≤1024px）恢复 static：.git-panel 为滚动 owner，钉顶会压住文件列表', () => {
    const override = css.search(
      /\.workbench \.git-diff-header,\s*\.workbench \.diff-toolbar \{\s*position: static;/,
    );
    expect(override).toBeGreaterThan(-1);
    // 覆盖规则必须落在最近的 ≤1024px 媒体块内（块顶层闭合前）
    const block = css.lastIndexOf('@media (max-width: 1024px)', override);
    expect(block).toBeGreaterThan(-1);
    expect(css.slice(block, override)).not.toMatch(/\n\}\n/);
  });

  it('DOM 前提：头部与 diff 视图同属一个包裹层，包裹层直接位于 .git-diff 滚动容器内', async () => {
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelectorAll('.git-file-path').length === 2);
    clickFile(container, 'src/a.txt');
    await until(() => container.querySelector('.diff-toolbar') !== null);

    const head = container.querySelector<HTMLElement>('.git-diff-header')!;
    const wrap = head.parentElement!;
    expect(head.textContent).toContain('src/a.txt');
    expect(wrap.parentElement).toBe(container.querySelector('.git-diff'));
    expect(wrap.contains(container.querySelector('.diff-view'))).toBe(true);
    expect(container.querySelector('.diff-view')!.contains(container.querySelector('.diff-toolbar'))).toBe(true);
    unmount();
  });

  it('测量：头部实际高度写入包裹层 --git-diff-head-h，工具栏 top 由其承接', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(36);
    const { container, unmount } = mount(<GitPanel taskID="t1" active />);
    await until(() => container.querySelectorAll('.git-file-path').length === 2);
    clickFile(container, 'src/a.txt');
    await until(() => container.querySelector('.diff-toolbar') !== null);

    const wrap = container.querySelector<HTMLElement>('.git-diff-header')!.parentElement!;
    expect(wrap.style.getPropertyValue('--git-diff-head-h')).toBe('36px');
    unmount();
  });
});
