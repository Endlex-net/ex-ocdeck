// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EditorState, Text, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { getChunks, unifiedMergeView } from '@codemirror/merge';
import { syntaxHighlighting } from '@codemirror/language';
import { javascript } from '@codemirror/lang-javascript';
import { classHighlighter } from '@lezer/highlight';
import {
  canRequestSemanticTokens,
  decodeSemanticTokens,
  projectTokens,
  refreshSemanticTokens,
  semanticHighlightExtension,
  semanticRanges,
  setSemanticTokensEffect,
  unchangedLineMap,
} from '../components/diff/semantic-highlight';
import { readOnlyExtensions } from '../components/editor/extensions';
import type { GitDiffResult, LspSemanticTokensResponse } from '../types';

const LEGEND = ['funcDecl', 'type', 'variable'];
async function sha(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
async function okResponse(text: string, data: number[]): Promise<LspSemanticTokensResponse> {
  return { status: 'ok', contentHash: await sha(text), legend: LEGEND, data };
}
const warmingResponse: LspSemanticTokensResponse = {
  status: 'warming',
  contentHash: '',
  legend: [],
  data: [],
};

/** 在 ms 后返回 value；signal abort 时以 reject 结束（模拟后端慢响应）。 */
function delayed(
  ms: number,
  signal: AbortSignal,
  value: LspSemanticTokensResponse,
): Promise<LspSemanticTokensResponse> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(value), ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    });
  });
}

const views: EditorView[] = [];
function mountView(doc: string, extensions: Extension[] = [semanticHighlightExtension]) {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({ parent, doc, extensions });
  views.push(view);
  return view;
}

const textOf = (s: string) => Text.of(s.split('\n'));

function lineMapOf(newDoc: string, oldDoc: string) {
  return unchangedLineMap(textOf(newDoc), textOf(oldDoc), chunksOf(newDoc, oldDoc));
}

function chunksOf(newDoc: string, oldDoc: string) {
  const state = EditorState.create({
    doc: newDoc,
    extensions: [unifiedMergeView({ original: Text.of(oldDoc.split('\n')), mergeControls: false })],
  });
  return getChunks(state)?.chunks ?? [];
}

function semTexts(view: EditorView, category?: string): string[] {
  const sel = category ? `.sem-tok.sem-${category}` : '.sem-tok';
  return [...view.contentDOM.querySelectorAll(sel)].map((el) => el.textContent ?? '');
}

afterEach(() => {
  for (const v of views.splice(0)) v.dom.parentElement?.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('decodeSemanticTokens', () => {
  it('扁平 4 元组 delta 解码：跨行重置列、同行累加', () => {
    const data = [0, 2, 3, 0, 2, 4, 5, 1, 0, 6, 2, 0];
    expect(decodeSemanticTokens(data, LEGEND)).toEqual([
      { line: 0, char: 2, length: 3, category: 'funcDecl' },
      { line: 2, char: 4, length: 5, category: 'type' },
      { line: 2, char: 10, length: 2, category: 'funcDecl' },
    ]);
  });

  it('legend 外的类别丢弃', () => {
    expect(decodeSemanticTokens([0, 0, 1, 0, 0, 2, 1, 1], ['foo', 'type'])).toEqual([
      { line: 0, char: 2, length: 1, category: 'type' },
    ]);
  });

  it('data 长度不是 4 的倍数视为整体非法', () => {
    expect(decodeSemanticTokens([0, 0, 1], LEGEND)).toBeNull();
    expect(decodeSemanticTokens([0, 0, 1, 0, 0], LEGEND)).toBeNull();
  });

  it('越界 categoryIndex（legend 长度外）丢弃', () => {
    expect(decodeSemanticTokens([0, 0, 1, 9], LEGEND)).toEqual([]);
  });
});

describe('semanticRanges', () => {
  it('行列映射到文档 offset', () => {
    const doc = Text.of(['ab', 'cd efg', '']);
    const [range] = semanticRanges(doc, [{ line: 1, char: 3, length: 3, category: 'variable' }]);
    expect(doc.sliceString(range.from, range.to)).toBe('efg');
  });

  it('越界行、跨行、长度为 0 的 token 丢弃', () => {
    const doc = Text.of(['ab', 'cd efg']);
    expect(
      semanticRanges(doc, [
        { line: 9, char: 0, length: 1, category: 'variable' },
        { line: 0, char: 1, length: 5, category: 'variable' },
        { line: 1, char: 6, length: 3, category: 'variable' },
        { line: 0, char: 0, length: 0, category: 'variable' },
      ]),
    ).toEqual([]);
  });
});

describe('unchangedLineMap / projectTokens', () => {
  it('未变更行按序配对，修改行与新增行不参与', () => {
    const map = lineMapOf('a\nB\nc\nd\ne\n', 'a\nb\nc\nd\n');
    expect(map).toEqual(
      new Map([
        [0, 0],
        [2, 2],
        [3, 3],
        [5, 4],
      ]),
    );
  });

  it('删除行不投影：仅 old 中存在的行不出现在映射中', () => {
    const map = lineMapOf('a\nc', 'a\nx\nc');
    expect(map).toEqual(
      new Map([
        [0, 0],
        [1, 2],
      ]),
    );
  });

  it('未变更行数量不等（结构不可对齐）返回 null', () => {
    expect(unchangedLineMap(textOf('a\nb'), textOf('a'), [])).toBeNull();
  });

  it('projectTokens 只保留映射内的行并改写为 old 行号', () => {
    const tokens = [
      { line: 0, char: 0, length: 1, category: 'variable' as const },
      { line: 1, char: 0, length: 1, category: 'variable' as const },
      { line: 2, char: 0, length: 1, category: 'variable' as const },
    ];
    expect(projectTokens(tokens, new Map([[0, 0], [2, 1]]))).toEqual([
      { line: 0, char: 0, length: 1, category: 'variable' },
      { line: 1, char: 0, length: 1, category: 'variable' },
    ]);
  });
});

describe('refreshSemanticTokens', () => {
  it('contentHash 匹配时叠加 .sem-tok 装饰', async () => {
    const doc = 'func Foo() {}\n';
    const view = mountView(doc);
    const fetcher = vi.fn(async () => okResponse(doc, [0, 5, 3, 0]));
    await refreshSemanticTokens({ fetcher, path: 'a.go', signal: new AbortController().signal, next: view });
    expect(semTexts(view, 'funcDecl')).toEqual(['Foo']);
  });

  it('contentHash 与文档不一致不应用', async () => {
    const doc = 'func Foo() {}\n';
    const view = mountView(doc);
    const fetcher = async () => okResponse('other content', [0, 5, 3, 0]);
    await refreshSemanticTokens({ fetcher, path: 'a.go', signal: new AbortController().signal, next: view });
    expect(semTexts(view)).toEqual([]);
  });

  it('warming 等待 1.5s 后重试一次，仍 warming 则停止', async () => {
    vi.useFakeTimers();
    const view = mountView('x\n');
    const fetcher = vi.fn(async () => warmingResponse);
    const done = refreshSemanticTokens({ fetcher, path: 'a.go', signal: new AbortController().signal, next: view });
    await vi.advanceTimersByTimeAsync(1500);
    await done;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(semTexts(view)).toEqual([]);
  });

  it('warming 重试成功则应用', async () => {
    vi.useFakeTimers();
    const doc = 'func Foo() {}\n';
    const view = mountView(doc);
    const ok = await okResponse(doc, [0, 5, 3, 0]);
    const fetcher = vi
      .fn<(p: string, s: AbortSignal) => Promise<LspSemanticTokensResponse>>()
      .mockResolvedValueOnce(warmingResponse)
      .mockResolvedValueOnce(ok);
    const done = refreshSemanticTokens({ fetcher, path: 'a.go', signal: new AbortController().signal, next: view });
    await vi.advanceTimersByTimeAsync(1500);
    await done;
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(semTexts(view, 'funcDecl')).toEqual(['Foo']);
  });

  it('warming 等待期间 abort 则不再重试', async () => {
    vi.useFakeTimers();
    const view = mountView('x\n');
    const ctl = new AbortController();
    const fetcher = vi.fn(async () => warmingResponse);
    const done = refreshSemanticTokens({ fetcher, path: 'a.go', signal: ctl.signal, next: view });
    await vi.advanceTimersByTimeAsync(10);
    ctl.abort();
    await done;
    await vi.advanceTimersByTimeAsync(5000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('abort 后迟到的响应不写入编辑器', async () => {
    const doc = 'func Foo() {}\n';
    const view = mountView(doc);
    const ctl = new AbortController();
    let resolve!: (r: LspSemanticTokensResponse) => void;
    const fetcher = () => new Promise<LspSemanticTokensResponse>((r) => (resolve = r));
    const done = refreshSemanticTokens({ fetcher, path: 'a.go', signal: ctl.signal, next: view });
    ctl.abort();
    resolve(await okResponse(doc, [0, 5, 3, 0]));
    await done;
    expect(semTexts(view)).toEqual([]);
  });

  it('请求期间文档已变更则丢弃旧响应', async () => {
    const doc = 'func Foo() {}\n';
    const view = mountView(doc);
    let resolve!: (r: LspSemanticTokensResponse) => void;
    const fetcher = () => new Promise<LspSemanticTokensResponse>((r) => (resolve = r));
    const done = refreshSemanticTokens({ fetcher, path: 'a.go', signal: new AbortController().signal, next: view });
    view.dispatch({ changes: { from: 0, insert: 'x' } });
    resolve(await okResponse(doc, [0, 5, 3, 0]));
    await done;
    expect(semTexts(view)).toEqual([]);
  });

  it('失败静默降级，console.warn 至多一次', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const view = mountView('x\n');
    const fetcher = async () => {
      throw new Error('network');
    };
    const signal = new AbortController().signal;
    await refreshSemanticTokens({ fetcher, path: 'a.go', signal, next: view });
    await refreshSemanticTokens({ fetcher, path: 'a.go', signal, next: view });
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
    expect(semTexts(view)).toEqual([]);
  });

  it('side-by-side：新侧全量叠加，旧侧只投影未变更行', async () => {
    const newDoc = 'a\nB\nc\n';
    const oldDoc = 'a\nb\nc\n';
    const bView = mountView(newDoc, [
      semanticHighlightExtension,
      unifiedMergeView({ original: Text.of(oldDoc.split('\n')), mergeControls: false }),
    ]);
    const aView = mountView(oldDoc);
    const fetcher = async () =>
      okResponse(newDoc, [0, 0, 1, 2, 1, 0, 1, 1, 1, 0, 1, 2]);
    await refreshSemanticTokens({
      fetcher,
      path: 'a.go',
      signal: new AbortController().signal,
      next: bView,
      prev: aView,
    });
    expect(semTexts(bView)).toEqual(['a', 'B', 'c']);
    expect(semTexts(aView)).toEqual(['a', 'c']);
  });
});

describe('canRequestSemanticTokens', () => {
  const base = { truncated: false, newExists: true, isBinary: false } as GitDiffResult;

  it('截断 / 新侧不存在 / 二进制不请求，正常文件请求', () => {
    expect(canRequestSemanticTokens(base)).toBe(true);
    expect(canRequestSemanticTokens({ ...base, truncated: true })).toBe(false);
    expect(canRequestSemanticTokens({ ...base, newExists: false })).toBe(false);
    expect(canRequestSemanticTokens({ ...base, isBinary: true })).toBe(false);
  });
});

describe('semantic 装饰与编辑 / 语法高亮叠加', () => {
  it('编辑前插入文本后，装饰随 decorations.map 跟随', () => {
    const view = mountView('func Foo() {}\n');
    view.dispatch({
      effects: setSemanticTokensEffect.of([{ from: 5, to: 8, category: 'funcDecl' }]),
    });
    view.dispatch({ changes: { from: 0, insert: 'xx' } });
    expect(semTexts(view, 'funcDecl')).toEqual(['Foo']);
  });

  it('与 classHighlighter 叠加时，sem-tok 文本仍可见', () => {
    const view = mountView('const x = 1;\n', [
      semanticHighlightExtension,
      javascript(),
      syntaxHighlighting(classHighlighter),
    ]);
    view.dispatch({
      effects: setSemanticTokensEffect.of([{ from: 6, to: 7, category: 'variable' }]),
    });
    const sem = view.contentDOM.querySelector('.sem-tok.sem-variable');
    expect(sem?.textContent).toBe('x');
  });

  // 以下三例挂真实 readOnlyExtensions（lineSeparator('\n')，保留行内 \r），不用默认 CM 切行行为
  it('只读 CRLF 文件：文档保留 \\r，hash 按 LF 规范化后匹配并应用', async () => {
    const raw = 'func Foo()\r\n{}\r\n';
    const view = mountView(raw, [...readOnlyExtensions, semanticHighlightExtension]);
    expect(view.state.doc.toString()).toBe(raw);
    const fetcher = async () => okResponse('func Foo()\n{}\n', [0, 5, 3, 0]);
    await refreshSemanticTokens({ fetcher, path: 'a.go', signal: new AbortController().signal, next: view });
    expect(semTexts(view, 'funcDecl')).toEqual(['Foo']);
  });

  it('只读混合行尾（CRLF + LF，无裸 CR）：规范化后匹配并应用', async () => {
    const view = mountView('func Foo()\r\n{}\n', [...readOnlyExtensions, semanticHighlightExtension]);
    const fetcher = async () => okResponse('func Foo()\n{}\n', [0, 5, 3, 0]);
    await refreshSemanticTokens({ fetcher, path: 'a.go', signal: new AbortController().signal, next: view });
    expect(semTexts(view, 'funcDecl')).toEqual(['Foo']);
  });

  it('只读裸 CR 文件：请求前检测后直接降级，不发请求', async () => {
    const view = mountView('func Foo()\r{}\n', [...readOnlyExtensions, semanticHighlightExtension]);
    const fetcher = vi.fn(async () => okResponse('func Foo()\n{}\n', [0, 5, 3, 0]));
    await refreshSemanticTokens({ fetcher, path: 'a.go', signal: new AbortController().signal, next: view });
    expect(fetcher).not.toHaveBeenCalled();
    expect(semTexts(view)).toEqual([]);
  });

  it('后端冷启动 10.5s 返回 warming：前端不超时，进入一次重试并应用', async () => {
    const doc = 'func Foo() {}\n';
    const view = mountView(doc);
    const ok = await okResponse(doc, [0, 5, 3, 0]);
    vi.useFakeTimers();
    const fetcher = vi
      .fn<(p: string, s: AbortSignal) => Promise<LspSemanticTokensResponse>>()
      .mockImplementationOnce((_p, s) => delayed(10_500, s, warmingResponse))
      .mockImplementationOnce(async () => ok);
    const done = refreshSemanticTokens({ fetcher, path: 'a.go', signal: new AbortController().signal, next: view });
    await vi.advanceTimersByTimeAsync(10_500);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][1].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    await done;
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(semTexts(view, 'funcDecl')).toEqual(['Foo']);
  });

  it('请求挂起超过 12s 才由前端超时 abort', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const view = mountView('x\n');
    let seen: AbortSignal | undefined;
    const fetcher = (_p: string, s: AbortSignal) => {
      seen = s;
      return new Promise<LspSemanticTokensResponse>((_, reject) =>
        s.addEventListener('abort', () => reject(new Error('timeout'))),
      );
    };
    const done = refreshSemanticTokens({ fetcher, path: 'a.go', signal: new AbortController().signal, next: view });
    await vi.advanceTimersByTimeAsync(11_999);
    expect(seen?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen?.aborted).toBe(true);
    await done;
  });

  it('sem-tok 规则只覆盖前景色，不写 background', async () => {
    // node:fs 经变量动态导入：web 包未装 @types/node，且 jsdom 下 fs 不接受 URL 对象
    const nodeFs = 'node:fs';
    const { readFileSync } = (await import(/* @vite-ignore */ nodeFs)) as {
      readFileSync: (path: string, encoding: 'utf8') => string;
    };
    // 相对 web 包根目录（pnpm test 的 cwd）
    const rules = readFileSync('src/legacy-components.css', 'utf8')
      .split('\n').filter((line) => line.includes('.sem-tok'));
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      expect(rule).not.toMatch(/background/);
      if (rule.includes('.tok-string')) {
        expect(rule).toContain('color: var(--syntax-string)');
        continue;
      }
      if (rule.includes('.tok-className')) {
        expect(rule).toContain('color: var(--syntax-class)');
        continue;
      }
      if (rule.includes('.tok-interfaceName')) {
        expect(rule).toContain('color: var(--syntax-type)');
        continue;
      }
      expect(rule).toMatch(/^\.cm-line \.sem-tok\.sem-\w+, \.cm-line \.sem-tok\.sem-\w+ \* \{ color: /);
    }
    expect(rules.some((rule) => rule.includes('.tok-string .sem-tok'))).toBe(true);
  });
});
