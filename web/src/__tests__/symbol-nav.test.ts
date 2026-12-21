// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { annotationGestures } from '../components/diff/annotation-ext';
import {
  semanticAt,
  semanticHighlightExtension,
  setSemanticTokensEffect,
  type SemanticRange,
} from '../components/diff/semantic-highlight';
import { symbolNavExtension, type SymbolPosition } from '../components/editor/symbol-nav';
import './cm-test-env'; // jsdom Range 几何 polyfill（CM 真实 posAtCoords 路径需要）

/* 符号导航手势（Cmd+Click）：仅 metaKey；Ctrl 不触发；位移 ≤5px 才跳转；失焦清零；
 * 命中二分（零 RPC）；删除块禁用；批注手势链在 Cmd 按下时被拦截；文档变更后语义数据失效。 */

const DOC = 'const foo = 1;\nfoo();\n';
// "foo" 在首行 offset 6..9；第二行 "foo" 起点 offset 15
const FOO_1 = { from: 6, to: 9, category: 'const' as const };
const FOO_2 = { from: 15, to: 18, category: 'funcCall' as const };

let parent: HTMLElement;
let views: EditorView[] = [];

function makeView(opts: { onNavigate?: (at: SymbolPosition) => void; ranges?: SemanticRange[] } = {}) {
  const onNavigate = opts.onNavigate ?? vi.fn();
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: DOC,
      extensions: [semanticHighlightExtension, symbolNavExtension({ onNavigate })],
    }),
  });
  views.push(view);
  if (opts.ranges) {
    view.dispatch({ effects: setSemanticTokensEffect.of(opts.ranges) });
  }
  return { view, onNavigate };
}

function mouse(target: EventTarget, type: string, init: MouseEventInit = {}) {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
  target.dispatchEvent(ev);
  return ev;
}

/** 固定 posAtCoords 返回值（jsdom 无布局）。 */
function pinPos(view: EditorView, pos: number | null) {
  vi.spyOn(view, 'posAtCoords').mockReturnValue(pos);
}

beforeEach(() => {
  parent = document.createElement('div');
  document.body.appendChild(parent);
});

afterEach(() => {
  for (const v of views) v.destroy();
  views = [];
  parent.remove();
  vi.restoreAllMocks();
});

describe('semanticAt 二分命中', () => {
  const ranges: SemanticRange[] = [
    { from: 2, to: 5, category: 'type' },
    { from: 10, to: 12, category: 'field' },
    { from: 20, to: 25, category: 'funcCall' },
  ];

  it('区间内命中，区间右端开区间不命中', () => {
    expect(semanticAt(ranges, 2)).toBe(ranges[0]);
    expect(semanticAt(ranges, 4)).toBe(ranges[0]);
    expect(semanticAt(ranges, 5)).toBeNull();
    expect(semanticAt(ranges, 24)).toBe(ranges[2]);
  });

  it('间隙、区间之前/之后、空数组均无命中', () => {
    expect(semanticAt(ranges, 0)).toBeNull();
    expect(semanticAt(ranges, 7)).toBeNull();
    expect(semanticAt(ranges, 25)).toBeNull();
    expect(semanticAt([], 3)).toBeNull();
  });
});

describe('symbolNavExtension 手势', () => {
  it('Cmd 按下于内容区即接管（阻止冒泡至 CM 选区手势）；Ctrl 按下不接管、不跳转', () => {
    const { view, onNavigate } = makeView({ ranges: [FOO_1] });
    pinPos(view, 7);
    const bubbled = vi.fn();
    view.contentDOM.addEventListener('mousedown', bubbled);
    const cmd = mouse(view.contentDOM, 'mousedown', { metaKey: true, clientX: 5, clientY: 5 });
    expect(cmd.defaultPrevented).toBe(true);
    expect(bubbled).not.toHaveBeenCalled();
    mouse(view.contentDOM, 'mouseup', { metaKey: true, clientX: 5, clientY: 5 });
    expect(onNavigate).toHaveBeenCalledWith({ line: 0, character: 6, symbol: 'foo' });

    mouse(view.contentDOM, 'mousedown', { ctrlKey: true, clientX: 5, clientY: 5 });
    expect(bubbled).toHaveBeenCalledTimes(1);
    mouse(view.contentDOM, 'mouseup', { ctrlKey: true, clientX: 5, clientY: 5 });
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it('命中第二行符号 → 0-based 行列（character 为 UTF-16 列）', () => {
    const { view, onNavigate } = makeView({ ranges: [FOO_1, FOO_2] });
    pinPos(view, 16);
    mouse(view.contentDOM, 'mousedown', { metaKey: true, clientX: 1, clientY: 1 });
    mouse(view.contentDOM, 'mouseup', { metaKey: true, clientX: 1, clientY: 1 });
    // 第二行从 offset 15 开始，offset 15 即列 0
    expect(onNavigate).toHaveBeenCalledWith({ line: 1, character: 0, symbol: 'foo' });
  });

  it('位移 ≤5px 触发，超过 5px（Cmd+拖动）不触发', () => {
    const { view, onNavigate } = makeView({ ranges: [FOO_1] });
    pinPos(view, 7);
    mouse(view.contentDOM, 'mousedown', { metaKey: true, clientX: 10, clientY: 10 });
    mouse(view.contentDOM, 'mouseup', { metaKey: true, clientX: 13, clientY: 14 }); // 距离 5
    expect(onNavigate).toHaveBeenCalledTimes(1);

    mouse(view.contentDOM, 'mousedown', { metaKey: true, clientX: 10, clientY: 10 });
    mouse(view.contentDOM, 'mouseup', { metaKey: true, clientX: 10, clientY: 17 }); // 距离 7
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it('未命中符号（无语义数据 / 落在间隙）：接管按下但不跳转', () => {
    const { view, onNavigate } = makeView({ ranges: [] });
    pinPos(view, 7);
    const down = mouse(view.contentDOM, 'mousedown', { metaKey: true, clientX: 1, clientY: 1 });
    expect(down.defaultPrevented).toBe(true);
    mouse(view.contentDOM, 'mouseup', { metaKey: true, clientX: 1, clientY: 1 });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('删除块内 Cmd 点击不接管、不跳转', () => {
    const { view, onNavigate } = makeView({ ranges: [FOO_1] });
    pinPos(view, 7);
    const deleted = document.createElement('div');
    deleted.className = 'cm-deletedChunk';
    const line = document.createElement('div');
    line.className = 'cm-deletedLine';
    deleted.appendChild(line);
    view.contentDOM.appendChild(deleted);
    const bubbled = vi.fn();
    view.contentDOM.addEventListener('mousedown', bubbled);
    mouse(line, 'mousedown', { metaKey: true, clientX: 1, clientY: 1 });
    expect(bubbled).toHaveBeenCalledTimes(1); // 未接管：事件照常冒泡
    mouse(line, 'mouseup', { metaKey: true, clientX: 1, clientY: 1 });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('悬停：Cmd 命中显示下划线与 cm-symNavActive；无 Cmd 或离开命中区域即清除', () => {
    const { view } = makeView({ ranges: [FOO_1] });
    pinPos(view, 7);
    mouse(view.contentDOM, 'mousemove', { metaKey: true, clientX: 1, clientY: 1 });
    expect(view.dom.classList.contains('cm-symNavActive')).toBe(true);
    expect(view.dom.querySelector('.cm-symNavLink')).not.toBeNull();

    mouse(view.contentDOM, 'mousemove', { metaKey: false, clientX: 1, clientY: 1 });
    expect(view.dom.classList.contains('cm-symNavActive')).toBe(false);
    expect(view.dom.querySelector('.cm-symNavLink')).toBeNull();
  });

  it('窗口失焦清零悬停态并取消待跳转（防 Cmd+Tab 卡死）', () => {
    const { view, onNavigate } = makeView({ ranges: [FOO_1] });
    pinPos(view, 7);
    mouse(view.contentDOM, 'mousemove', { metaKey: true, clientX: 1, clientY: 1 });
    mouse(view.contentDOM, 'mousedown', { metaKey: true, clientX: 1, clientY: 1 });
    window.dispatchEvent(new Event('blur'));
    expect(view.dom.classList.contains('cm-symNavActive')).toBe(false);
    mouse(view.contentDOM, 'mouseup', { metaKey: true, clientX: 1, clientY: 1 });
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('文档变更后语义数据失效（编辑中不跳转），写回重拉前静默无命中', () => {
    const { view, onNavigate } = makeView({ ranges: [FOO_1] });
    view.dispatch({ changes: { from: 0, insert: ' ' } });
    pinPos(view, 8);
    mouse(view.contentDOM, 'mousedown', { metaKey: true, clientX: 1, clientY: 1 });
    mouse(view.contentDOM, 'mouseup', { metaKey: true, clientX: 1, clientY: 1 });
    expect(onNavigate).not.toHaveBeenCalled();
  });
});

describe('批注手势链在 Cmd 按下时被拦截', () => {
  it('Cmd 行号/代码行手势不产生批注与胶囊', () => {
    const onGesture = vi.fn();
    const onPill = vi.fn();
    const gestures = annotationGestures({
      unified: false,
      side: 'new',
      onGesture,
      onPill,
      onPillDismiss: vi.fn(),
    });
    const state = EditorState.create({ doc: DOC, extensions: [gestures] });
    const view = new EditorView({ parent, state });
    views.push(view);
    // 行号元素（gutter）单击：无 Cmd 时会触发 onGesture
    const gutter = document.createElement('div');
    gutter.className = 'cm-lineNumbers';
    const cell = document.createElement('div');
    cell.className = 'cm-gutterElement';
    cell.textContent = '1';
    gutter.appendChild(cell);
    view.dom.appendChild(gutter);

    mouse(cell, 'mousedown', { metaKey: true });
    expect(onGesture).not.toHaveBeenCalled();
    // 代码行上 Cmd 拖选：不进入拖选批注，发布的只能是收起（null）
    mouse(view.contentDOM, 'mousedown', { metaKey: true });
    mouse(view.contentDOM, 'mouseup', { metaKey: true });
    expect(onPill.mock.calls.every(([t]) => t === null)).toBe(true);
  });
});
