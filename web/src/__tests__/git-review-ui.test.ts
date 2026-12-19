import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  buildFileTree,
  collectRows,
  compareBytewise,
  ignorePrefill,
  isReviewIgnored,
  planCascade,
  readReviewUi,
  type TreeItem,
} from '../components/git-review-ui';

describe('readReviewUi：view 字段兼容（master-view 契约 M1）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const storeWith = (raw: string | null) =>
    vi.stubGlobal('localStorage', { getItem: () => raw, setItem: () => {} });

  it.each([
    ['master', 'master'],
    ['working', 'working'],
    ['task', 'task'],
    ['bogus', 'task'],
  ])('存量/新值 view=%s 解析为 %s', (raw, want) => {
    storeWith(JSON.stringify({ view: raw, filter: 'all', selectedPath: null, collapsedDirs: [], browseCollapsedDirs: [] }));
    expect(readReviewUi('t1').view).toBe(want);
  });
});

describe('compareBytewise（UTF-8 字节序，非 locale、非 UTF-16 序）', () => {
  it('ASCII 大写先于小写，CJK 按码点序', () => {
    expect(compareBytewise('Zebra', 'apple')).toBe(-1);
    expect(compareBytewise('中文', '文档')).toBe(-1);
    expect(compareBytewise('a', 'a')).toBe(0);
  });

  it('增补平面字符按 UTF-8 字节序（UTF-16 `<` 在此相反）', () => {
    expect(compareBytewise('\uE000', '\u{10000}')).toBe(-1);
    expect(compareBytewise('\u{10000}', '\uE000')).toBe(1);
  });
});

describe('buildFileTree：每路径一行的目录投影', () => {
  it('同级目录与文件按路径段字节序排列，目录 key 为目录路径、文件 key 为完整路径', () => {
    const tree = buildFileTree([
      { path: 'src/b.ts' },
      { path: 'README.md' },
      { path: 'src/a.ts' },
      { path: 'docs/x/y.md' },
    ]);
    expect(tree.map((c) => c.key)).toEqual(['README.md', 'docs', 'src']);
    const src = tree[2];
    expect(src.kind === 'dir' && src.children.map((c) => c.key)).toEqual(['src/a.ts', 'src/b.ts']);
  });
});

describe('collectRows / planCascade：目录聚合与级联计划', () => {
  const rows = [
    { path: 'src/a.ts', reviewState: 'unreviewed' as const },
    { path: 'src/b.ts', reviewState: 'outdated' as const },
    { path: 'src/c.ts', reviewState: 'reviewed' as const },
  ];

  it('collectRows 收集子树全部叶子', () => {
    const tree = buildFileTree(rows);
    const dir = tree[0] as Extract<TreeItem<(typeof rows)[number]>, { kind: 'dir' }>;
    expect(collectRows(dir.children).map((r) => r.path)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
  });

  it('未审为目标，outdated 计入跳过数（不作为目标）', () => {
    expect(planCascade(rows)).toEqual({ targets: ['src/a.ts'], skipped: 1 });
  });
});

describe('isReviewIgnored：与服务端 review_ignore.go 语义一致（契约 §2.5.2 修正后）', () => {
  it('不含 / 的模式匹配任意层 basename', () => {
    expect(isReviewIgnored(['*_test.go'], 'internal/task/git_test.go')).toBe(true);
    expect(isReviewIgnored(['*_test.go'], 'git_test.go')).toBe(true);
    expect(isReviewIgnored(['*_test.go'], 'git_test.go.bak')).toBe(false);
    expect(isReviewIgnored(['*.snap'], 'web/__snapshots__/a.snap')).toBe(true);
  });

  it('前导 / 为根锚定：/foo 只命中仓库根 foo，不命中 x/foo', () => {
    expect(isReviewIgnored(['/foo'], 'foo')).toBe(true);
    expect(isReviewIgnored(['/foo'], 'x/foo')).toBe(false);
  });

  it('含 / 的模式相对仓库根；** 可跨目录且可吞零段', () => {
    expect(isReviewIgnored(['web/dist/**'], 'web/dist/a/b.js')).toBe(true);
    expect(isReviewIgnored(['web/dist/**'], 'web/distx/a.js')).toBe(false);
    expect(isReviewIgnored(['web/dist/**'], 'other/web/dist/a.js')).toBe(false);
    expect(isReviewIgnored(['**/gen'], 'gen')).toBe(true);
    expect(isReviewIgnored(['**/gen'], 'a/b/gen')).toBe(true);
    expect(isReviewIgnored(['**/gen'], 'gen/x')).toBe(false);
  });

  it('段内 ? 与字符类；[!x] 取反', () => {
    expect(isReviewIgnored(['a?.go'], 'ab.go')).toBe(true);
    expect(isReviewIgnored(['a?.go'], 'abc.go')).toBe(false);
    expect(isReviewIgnored(['[ab].go'], 'b.go')).toBe(true);
    expect(isReviewIgnored(['[!ab].go'], 'b.go')).toBe(false);
    expect(isReviewIgnored(['[!ab].go'], 'c.go')).toBe(true);
  });

  it('空规则不屏蔽任何路径', () => {
    expect(isReviewIgnored([], 'a.ts')).toBe(false);
  });
});

describe('ignorePrefill：屏蔽此文件模式预填（契约 §2.5.5）', () => {
  it('_test.go 后缀预填 basename 模式，普通文件预填精确路径', () => {
    expect(ignorePrefill('internal/api/git_test.go')).toBe('*_test.go');
    expect(ignorePrefill('web/src/App.tsx')).toBe('web/src/App.tsx');
    expect(ignorePrefill('README.md')).toBe('README.md');
  });
});

describe('窄态作用域分段 CSS：禁止逐字竖排，溢出仅在分段行内横滚', () => {
  const css = readFileSync(fileURLToPath(new URL('../legacy-components.css', import.meta.url)), 'utf8');

  it('标签不收缩、不换行；作用域行 min-width 0 + overflow-x auto，目录树独立不收缩', () => {
    expect(css).toMatch(/\.git-view-tab\s*\{[^}]*flex:\s*0 0 auto/);
    expect(css).toMatch(/\.git-view-tab\s*\{[^}]*white-space:\s*nowrap/);
    expect(css).toMatch(/\.git-scope-tabs\s*\{[^}]*min-width:\s*0/);
    expect(css).toMatch(/\.git-scope-tabs\s*\{[^}]*overflow-x:\s*auto/);
    expect(css).toMatch(/\.git-scope-tabs\s*>\s*\.btn\s*\{[^}]*flex:\s*0 0 auto/);
    expect(css).toMatch(/\.git-scope-tabs\s*>\s*\.btn\s*\{[^}]*white-space:\s*nowrap/);
  });
});
