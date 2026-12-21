import { StateEffect, StateField, type EditorState, type Extension, type Text } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import { getChunks, type Chunk } from '@codemirror/merge';
import {
  SEMANTIC_TOKEN_CATEGORIES,
  type GitDiffResult,
  type LspSemanticTokensResponse,
  type SemanticTokenCategory,
} from '../../types';

/** 语义 token 拉取（GitPanel 绑定 taskID 后注入；signal 随生命周期 abort）。 */
export type SemanticTokensFetcher = (
  path: string,
  signal: AbortSignal,
) => Promise<LspSemanticTokensResponse>;

export interface SemanticToken {
  line: number;
  char: number;
  length: number;
  category: SemanticTokenCategory;
}

export interface SemanticRange {
  from: number;
  to: number;
  category: SemanticTokenCategory;
}

const CATEGORY_SET: ReadonlySet<string> = new Set(SEMANTIC_TOKEN_CATEGORIES);
const WARMING_RETRY_MS = 1500;
/** 后端冷启动预算 10s + 2s 网络/DB 余量：短于此会在后端返回 warming 前 abort，重试永远用不上。 */
const REQUEST_TIMEOUT_MS = 12_000;
/** 只读文档保留行内 `\r`（lineSeparator('\n')）：裸 CR 后端按 LF 切行，前端不切，坐标错位 → 降级。 */
const BARE_CR = /\r(?!\n)/;
/** 与后端 fileedit 规范化一致：CRLF / 裸 CR → LF（hash 输入）。 */
const normalizeLF = (text: string): string => text.replace(/\r\n?/g, '\n');

let warned = false;

/** 降级只告警一次（fail-open：语义层任何异常都回落 legacy 高亮）。 */
function warnOnce(err: unknown): void {
  if (warned) return;
  warned = true;
  console.warn('[semantic-highlight] 语义高亮已降级为 legacy 高亮', err);
}

/** 降级条件：截断 / 新侧不存在 / 二进制 不请求（preview / gitlink / 消息态由调用方判定）。 */
export function canRequestSemanticTokens(diff: GitDiffResult): boolean {
  return !diff.truncated && diff.newExists && !diff.isBinary;
}

/** 扁平 4 元组 `(deltaLine, deltaStart, length, categoryIndex)` 解码为绝对坐标；legend 外类别丢弃；data 长度非 4 的倍数视为整体非法。 */
export function decodeSemanticTokens(
  data: readonly number[],
  legend: readonly string[],
): SemanticToken[] | null {
  if (data.length % 4 !== 0) return null;
  const tokens: SemanticToken[] = [];
  let line = 0;
  let char = 0;
  for (let i = 0; i < data.length; i += 4) {
    const deltaLine = data[i];
    line += deltaLine;
    char = deltaLine === 0 ? char + data[i + 1] : data[i + 1];
    const category = legend[data[i + 3]];
    if (category !== undefined && CATEGORY_SET.has(category)) {
      tokens.push({ line, char, length: data[i + 2], category: category as SemanticTokenCategory });
    }
  }
  return tokens;
}

/** token → 文档 offset；越界（行号、列、跨行）整条丢弃。 */
export function semanticRanges(doc: Text, tokens: readonly SemanticToken[]): SemanticRange[] {
  const ranges: SemanticRange[] = [];
  for (const t of tokens) {
    if (t.line < 0 || t.line >= doc.lines) continue;
    const line = doc.line(t.line + 1);
    if (t.length <= 0 || t.char < 0 || t.char + t.length > line.length) continue;
    ranges.push({
      from: line.from + t.char,
      to: line.from + t.char + t.length,
      category: t.category,
    });
  }
  return ranges;
}

/** 未变更行（不落入任何 chunk 的行）按序一一配对：newLine0 → oldLine0；数量不等返回 null。 */
export function unchangedLineMap(
  newDoc: Text,
  oldDoc: Text,
  chunks: readonly Chunk[],
): Map<number, number> | null {
  const newFree = unchangedLines(newDoc, chunks.map((c) => [c.fromB, c.toB]));
  const oldFree = unchangedLines(oldDoc, chunks.map((c) => [c.fromA, c.toA]));
  if (newFree.length !== oldFree.length) return null;
  return new Map(newFree.map((line, i) => [line, oldFree[i]]));
}

function unchangedLines(doc: Text, spans: [number, number][]): number[] {
  const changed = new Set<number>();
  for (const [from, to] of spans) {
    if (from >= to) continue;
    for (let n = doc.lineAt(from).number; n <= doc.lineAt(to - 1).number; n++) changed.add(n);
  }
  const free: number[] = [];
  for (let n = 1; n <= doc.lines; n++) if (!changed.has(n)) free.push(n - 1);
  return free;
}

/** side-by-side old 侧投影：只投未变更行，被删/改行保持 legacy。 */
export function projectTokens(
  tokens: readonly SemanticToken[],
  lineMap: ReadonlyMap<number, number>,
): SemanticToken[] {
  const projected: SemanticToken[] = [];
  for (const t of tokens) {
    const oldLine = lineMap.get(t.line);
    if (oldLine !== undefined) projected.push({ ...t, line: oldLine });
  }
  return projected;
}

export const setSemanticTokensEffect = StateEffect.define<SemanticRange[]>();

const semanticTokensField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setSemanticTokensEffect)) {
        deco = Decoration.set(
          e.value.map((r) =>
            Decoration.mark({ class: `sem-tok sem-${r.category}` }).range(r.from, r.to),
          ),
          true,
        );
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/**
 * 原始 SemanticRange[]（按 from 升序）：供导航命中测试（Cmd+Click 下划线 / 点击），零 RPC。
 * 文档变更即清空——编辑后 token 坐标与磁盘不再对应，写回后由 refreshSemanticTokens 重拉；
 * 清空期间导航静默无命中（fail-open）。
 */
const semanticRangesField = StateField.define<SemanticRange[]>({
  create: () => [],
  update(ranges, tr) {
    for (const e of tr.effects) {
      if (e.is(setSemanticTokensEffect)) return [...e.value].sort((a, b) => a.from - b.from);
    }
    return tr.docChanged ? [] : ranges;
  },
});

export const semanticHighlightExtension: Extension = [semanticTokensField, semanticRangesField];

/** 按 from 升序二分定位包含 pos 的 token（区间 [from, to)）；无命中返回 null。 */
export function semanticAt(ranges: readonly SemanticRange[], pos: number): SemanticRange | null {
  let lo = 0;
  let hi = ranges.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid].from <= pos) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found < 0) return null;
  const r = ranges[found];
  return pos < r.to ? r : null;
}

/** 读取当前编辑器的原始 token 区间（无语义数据时为空数组）。 */
export function semanticRangesOf(state: EditorState): SemanticRange[] {
  return state.field(semanticRangesField);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 单次请求带超时的 signal（父 signal abort 时同步 abort）。 */
async function fetchOnce(
  fetcher: SemanticTokensFetcher,
  path: string,
  parent: AbortSignal,
): Promise<LspSemanticTokensResponse> {
  const ctl = new AbortController();
  const abort = () => ctl.abort();
  parent.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, REQUEST_TIMEOUT_MS);
  try {
    return await fetcher(path, ctl.signal);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', abort);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** 拉取并校验：warming 后重试一次；非 ok / hash 与文档不一致 → null。 */
async function fetchSemanticTokens(
  fetcher: SemanticTokensFetcher,
  path: string,
  text: string,
  signal: AbortSignal,
): Promise<SemanticToken[] | null> {
  let res = await fetchOnce(fetcher, path, signal);
  if (res.status === 'warming') {
    await sleep(WARMING_RETRY_MS, signal);
    if (signal.aborted) return null;
    res = await fetchOnce(fetcher, path, signal);
  }
  if (res.status !== 'ok' || signal.aborted) return null;
  if ((await sha256Hex(normalizeLF(text))) !== res.contentHash) return null;
  return decodeSemanticTokens(res.data, res.legend);
}

/**
 * 请求并原地叠加语义高亮：next 为新侧（unified 唯一编辑器 / side-by-side b 侧），
 * prev 为 side-by-side old 侧（投影未变更行）。任何失败 / abort / 文档已变更均静默丢弃。
 */
export async function refreshSemanticTokens(opts: {
  fetcher: SemanticTokensFetcher;
  path: string;
  signal: AbortSignal;
  next: EditorView;
  prev?: EditorView;
}): Promise<void> {
  const { fetcher, path, signal, next, prev } = opts;
  const doc = next.state.doc;
  try {
    const text = doc.toString();
    if (BARE_CR.test(text)) return;
    const tokens = await fetchSemanticTokens(fetcher, path, text, signal);
    // 编辑中文档已变更：旧响应与当前 offset 不再对应，丢弃（写回后会重新拉取）
    if (!tokens || signal.aborted || next.state.doc !== doc) return;
    next.dispatch({ effects: setSemanticTokensEffect.of(semanticRanges(doc, tokens)) });
    if (!prev) return;
    const oldDoc = prev.state.doc;
    const lineMap = unchangedLineMap(doc, oldDoc, getChunks(next.state)?.chunks ?? []);
    if (!lineMap) return;
    prev.dispatch({
      effects: setSemanticTokensEffect.of(
        semanticRanges(oldDoc, projectTokens(tokens, lineMap)),
      ),
    });
  } catch (err) {
    if (!signal.aborted) warnOnce(err);
  }
}
