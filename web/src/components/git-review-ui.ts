import type { GitFileEntry, ReviewScope, ReviewState } from '../types';

/** 阅读现场（契约 §6）：文件级 UI 状态，不含滚动/光标/diff 内部状态。 */
export type ReviewFilter = 'all' | 'pending';

export interface ReviewUiState {
  view: ReviewScope;
  filter: ReviewFilter;
  selectedPath: string | null;
  collapsedDirs: string[];
  browseCollapsedDirs: string[];
}

export const DEFAULT_REVIEW_UI: ReviewUiState = {
  view: 'task',
  filter: 'all',
  selectedPath: null,
  collapsedDirs: [],
  browseCollapsedDirs: [],
};

export const REVIEW_UI_WRITE_DEBOUNCE_MS = 300;

const reviewUiKey = (taskID: string) => `ocdeck:review-ui:${taskID}`;

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

export function readReviewUi(taskID: string): ReviewUiState {
  try {
    const raw = localStorage.getItem(reviewUiKey(taskID));
    if (!raw) return DEFAULT_REVIEW_UI;
    const o = JSON.parse(raw) as Partial<Record<keyof ReviewUiState, unknown>>;
    return {
      view: o.view === 'working' ? 'working' : o.view === 'master' ? 'master' : 'task',
      filter: o.filter === 'pending' ? 'pending' : 'all',
      selectedPath: typeof o.selectedPath === 'string' ? o.selectedPath : null,
      collapsedDirs: isStringArray(o.collapsedDirs) ? o.collapsedDirs : [],
      browseCollapsedDirs: isStringArray(o.browseCollapsedDirs) ? o.browseCollapsedDirs : [],
    };
  } catch {
    return DEFAULT_REVIEW_UI;
  }
}

export function writeReviewUi(taskID: string, state: ReviewUiState): void {
  try {
    localStorage.setItem(reviewUiKey(taskID), JSON.stringify(state));
  } catch {
    /* 存储不可用（隐私模式/配额）时降级为不持久化 */
  }
}

const textEncoder = new TextEncoder();

/** UTF-8 byte-wise 字典序（与服务端排序同一比较规则；MUST NOT localeCompare，
 *  也 MUST NOT 用 JS 字符串 `<`——其按 UTF-16 code unit 比较，增补平面字符次序相反）。 */
export function compareBytewise(a: string, b: string): number {
  const ua = textEncoder.encode(a);
  const ub = textEncoder.encode(b);
  const n = Math.min(ua.length, ub.length);
  for (let i = 0; i < n; i++) {
    if (ua[i] !== ub[i]) return ua[i] < ub[i] ? -1 : 1;
  }
  if (ua.length === ub.length) return 0;
  return ua.length < ub.length ? -1 : 1;
}

export type TreeItem<T extends { path: string }> =
  | { kind: 'dir'; key: string; name: string; children: TreeItem<T>[] }
  | { kind: 'file'; key: string; name: string; row: T };

/** 纯前端目录投影：目录 key=目录路径，文件 key=路径；同级按路径段 UTF-8 byte-wise 排序。 */
export function buildFileTree<T extends { path: string }>(rows: T[]): TreeItem<T>[] {
  type Dir = Extract<TreeItem<T>, { kind: 'dir' }>;
  const root: Dir = { kind: 'dir', key: '', name: '', children: [] };
  for (const row of rows) {
    const segs = row.path.split('/');
    let dir = root;
    for (let i = 0; i < segs.length - 1; i++) {
      const key = segs.slice(0, i + 1).join('/');
      let child = dir.children.find((c): c is Dir => c.kind === 'dir' && c.key === key);
      if (!child) {
        child = { kind: 'dir', key, name: segs[i], children: [] };
        dir.children.push(child);
      }
      dir = child;
    }
    dir.children.push({ kind: 'file', key: row.path, name: segs[segs.length - 1], row });
  }
  const sortDir = (d: Dir) => {
    d.children.sort((a, b) => compareBytewise(a.name, b.name));
    for (const c of d.children) if (c.kind === 'dir') sortDir(c);
  };
  sortDir(root);
  return root.children;
}

/** 目录子树的全部叶子（聚合计数与级联目标来源）。 */
export function collectRows<T extends { path: string }>(items: TreeItem<T>[]): T[] {
  const out: T[] = [];
  for (const item of items) {
    if (item.kind === 'file') out.push(item.row);
    else out.push(...collectRows(item.children));
  }
  return out;
}

/** 目录级联计划（契约 §3.3）：未审路径为目标，outdated 计入跳过数。 */
export function planCascade(rows: Pick<GitFileEntry, 'path' | 'reviewState'>[]): {
  targets: string[];
  skipped: number;
} {
  const targets: string[] = [];
  let skipped = 0;
  for (const row of rows) {
    if (row.reviewState === 'unreviewed') targets.push(row.path);
    else if (row.reviewState === 'outdated') skipped++;
  }
  return { targets, skipped };
}

export const isPending = (state: ReviewState): boolean => state !== 'reviewed';

/** 单段 glob（语义对齐后端 path.Match：`*` `?` `[class]`/`[!class]`，均不跨 `/`）。 */
function segmentMatch(pat: string, name: string): boolean {
  let re = '';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = pat.indexOf(']', i + 2); // 与 path.Match 一致：首个字符（含 `!`）之后的 `]` 结束字符类
      if (end === -1) return false;
      const body = pat.slice(i + 1, end);
      re += body.startsWith('!') ? `[^${body.slice(1)}]` : `[${body}]`;
      i = end;
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  try {
    return new RegExp(`^${re}$`).test(name);
  } catch {
    return false;
  }
}

/** 按路径段匹配：`**` 段可吞零到多个路径段（对齐后端 matchReviewIgnoreSegs）。 */
function segsMatch(pat: string[], segs: string[]): boolean {
  if (pat.length === 0) return segs.length === 0;
  if (pat[0] === '**') {
    for (let i = 0; i <= segs.length; i++) if (segsMatch(pat.slice(1), segs.slice(i))) return true;
    return false;
  }
  if (segs.length === 0) return false;
  return segmentMatch(pat[0], segs[0]) && segsMatch(pat.slice(1), segs.slice(1));
}

/** 屏蔽规则命中判定（契约 §2.5.2，语义与服务端 internal/task/review_ignore.go 一致）：
 *  不含 `/` 的模式匹配任意层 basename；含 `/`（含前导 `/`，如 `/foo`）的模式相对仓库根完整匹配。 */
export function isReviewIgnored(patterns: string[], path: string): boolean {
  const segs = path.split('/');
  const base = segs[segs.length - 1];
  return patterns.some((p) =>
    p.includes('/') ? segsMatch(p.replace(/^\//, '').split('/'), segs) : segmentMatch(p, base),
  );
}

/** 屏蔽规则预填（契约 §2.5.5）：`_test.go` 后缀预填 basename 模式，其余预填精确路径。 */
export function ignorePrefill(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name.endsWith('_test.go') ? '*_test.go' : path;
}
