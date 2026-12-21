import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, type DecorationSet } from '@codemirror/view';
import { semanticAt, semanticRangesOf, type SemanticRange } from '../diff/semantic-highlight';

/** Cmd+Click 符号导航（GoLand 式）：0-based UTF-16 落点（与 lsp/navigate 请求坐标一致）。 */
export interface SymbolPosition {
  line: number;
  character: number;
  /** 命中的标识符文本，用于用法弹窗标题。 */
  symbol?: string;
}

/** mouseup 与 mousedown 的位移上限（超出视为拖动，不触发跳转）。 */
const CLICK_SLOP_PX = 5;

const setHoverEffect = StateEffect.define<SemanticRange | null>();

const hoverField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setHoverEffect)) {
        deco = e.value
          ? Decoration.set([Decoration.mark({ class: 'cm-symNavLink' }).range(e.value.from, e.value.to)])
          : Decoration.none;
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/**
 * 符号导航手势（仅 metaKey；Ctrl 保留为右键菜单）：
 * - Cmd 悬停命中语义 token → 下划线 + pointer 光标（本地二分，零 RPC）；
 * - Cmd 按下于内容区即接管（preventDefault + stopPropagation，阻止 CM6 选区手势）；
 * - 命中符号且 mouseup 位移 ≤ 5px → onNavigate(落点)；拖动不触发；
 * - 窗口失焦 / Cmd 松开 / 离开编辑器 → 清除悬停态，防止 Cmd+Tab 后残留。
 * 删除块与 gutter 不参与（删除块坐标不在新文档内，已删/已改行禁用跳转）。
 */
export function symbolNavExtension(opts: { onNavigate: (at: SymbolPosition) => void }): Extension {
  const plugin = ViewPlugin.define((view) => {
    const dom = view.dom;
    const doc = dom.ownerDocument;
    let hover: SemanticRange | null = null;
    let pending: { x: number; y: number; at: SymbolPosition } | null = null;

    const setHover = (next: SemanticRange | null) => {
      if (next === hover || (next && hover && next.from === hover.from && next.to === hover.to)) return;
      hover = next;
      dom.classList.toggle('cm-symNavActive', next !== null);
      view.dispatch({ effects: setHoverEffect.of(next) });
    };

    const hitAt = (event: MouseEvent): SemanticRange | null => {
      const target = event.target as Element | null;
      if (!target?.closest('.cm-content') || target.closest('.cm-deletedChunk, .cm-deletedLine')) return null;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos === null) return null;
      return semanticAt(semanticRangesOf(view.state), pos);
    };

    const onDown = (event: MouseEvent) => {
      if (!event.metaKey || event.button !== 0) return;
      const target = event.target as Element | null;
      if (!target?.closest('.cm-content') || target.closest('.cm-deletedChunk, .cm-deletedLine')) return;
      event.preventDefault();
      event.stopPropagation();
      const hit = hitAt(event);
      if (!hit) {
        pending = null;
        return;
      }
      const line = view.state.doc.lineAt(hit.from);
      pending = {
        x: event.clientX,
        y: event.clientY,
        at: {
          line: line.number - 1,
          character: hit.from - line.from,
          symbol: view.state.sliceDoc(hit.from, hit.to),
        },
      };
    };

    const onMove = (event: MouseEvent) => {
      setHover(event.metaKey ? hitAt(event) : null);
    };

    const onUp = (event: MouseEvent) => {
      const p = pending;
      pending = null;
      if (!p || event.button !== 0) return;
      if (!dom.contains(event.target as Node | null)) return;
      if (Math.hypot(event.clientX - p.x, event.clientY - p.y) > CLICK_SLOP_PX) return;
      opts.onNavigate(p.at);
    };

    const clear = () => {
      pending = null;
      setHover(null);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Meta') setHover(null);
    };

    dom.addEventListener('mousedown', onDown, true);
    dom.addEventListener('mousemove', onMove);
    dom.addEventListener('mouseleave', clear);
    doc.addEventListener('mouseup', onUp, true);
    doc.addEventListener('keyup', onKeyUp);
    const win = doc.defaultView;
    win?.addEventListener('blur', clear);

    return {
      destroy() {
        dom.removeEventListener('mousedown', onDown, true);
        dom.removeEventListener('mousemove', onMove);
        dom.removeEventListener('mouseleave', clear);
        doc.removeEventListener('mouseup', onUp, true);
        doc.removeEventListener('keyup', onKeyUp);
        win?.removeEventListener('blur', clear);
        dom.classList.remove('cm-symNavActive');
      },
    };
  });

  return [hoverField, plugin];
}
