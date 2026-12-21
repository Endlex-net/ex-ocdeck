import { useEffect, useRef } from 'react';
import { StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import { editorTheme, readOnlyExtensions } from './extensions';
import { loadLanguage } from './language';
import { symbolNavExtension, type SymbolPosition } from './symbol-nav';
import {
  refreshSemanticTokens,
  semanticHighlightExtension,
  type SemanticTokensFetcher,
} from '../diff/semantic-highlight';

/** 导航落点（0-based）；seq 每次导航递增，同一落点重复跳转也会重新定位。 */
export interface ReadOnlyLocate extends SymbolPosition {
  seq: number;
}

/** 定位行的短暂高亮时长（参考 GoLand：闪一下后消失，不长期占用视觉）。 */
const FLASH_MS = 1500;

const setFlashLine = StateEffect.define<number | null>();

const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setFlashLine)) {
        deco =
          e.value === null
            ? Decoration.none
            : Decoration.set([Decoration.line({ class: 'cm-navFlashLine' }).range(e.value)]);
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** 浏览模式只读文件视图（review-mode P0 §3.4）：仅展示，不接编辑会话与写回路径。
 *  locate 非空时滚动到落点并闪烁该行；onNavigateSymbol 接收 Cmd+Click 符号落点。 */
export default function ReadOnlyFileView({
  path,
  content,
  semanticTokens,
  locate,
  onNavigateSymbol,
}: {
  path: string;
  content: string;
  semanticTokens?: SemanticTokensFetcher;
  locate?: ReadOnlyLocate;
  onNavigateSymbol?: (at: SymbolPosition) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout>>();
  // 创建/定位 effect 不把回调与落点纳入 deps：经 ref 取最新值
  const locateRef = useRef(locate);
  locateRef.current = locate;
  const navigateRef = useRef(onNavigateSymbol);
  navigateRef.current = onNavigateSymbol;

  const applyLocate = (view: EditorView, at: ReadOnlyLocate) => {
    if (at.line < 0 || at.line >= view.state.doc.lines) return;
    const line = view.state.doc.line(at.line + 1);
    const pos = line.from + Math.min(Math.max(0, at.character), line.length);
    view.dispatch({
      selection: { anchor: pos },
      effects: [EditorView.scrollIntoView(pos, { y: 'center' }), setFlashLine.of(line.from)],
    });
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => {
      flashTimer.current = undefined;
      if (viewRef.current === view) view.dispatch({ effects: setFlashLine.of(null) });
    }, FLASH_MS);
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let destroyed = false;
    let view: EditorView | null = null;
    let semantic: AbortController | null = null;
    void (async () => {
      const lang = await loadLanguage(path);
      if (destroyed) return;
      view = new EditorView({
        parent: container,
        doc: content,
        extensions: [
          ...readOnlyExtensions,
          editorTheme,
          ...(lang ? [lang] : []),
          semanticHighlightExtension,
          flashField,
          symbolNavExtension({ onNavigate: (at) => navigateRef.current?.(at) }),
        ],
      });
      viewRef.current = view;
      if (semanticTokens) {
        semantic = new AbortController();
        void refreshSemanticTokens({
          fetcher: semanticTokens,
          path,
          signal: semantic.signal,
          next: view,
        });
      }
      if (locateRef.current) applyLocate(view, locateRef.current);
    })();
    return () => {
      destroyed = true;
      semantic?.abort();
      clearTimeout(flashTimer.current);
      flashTimer.current = undefined;
      viewRef.current = null;
      view?.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, content, semanticTokens]);

  // 同一文件内的新落点（视图已创建）：直接定位；未创建时由创建流程消费 locateRef
  useEffect(() => {
    const view = viewRef.current;
    if (view && locate) applyLocate(view, locate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locate]);

  return <div ref={containerRef} className="diff-editor" />;
}
