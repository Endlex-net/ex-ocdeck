import { useEffect, useRef } from 'react';
import { EditorView } from '@codemirror/view';
import { editorTheme, readOnlyExtensions } from './extensions';
import { loadLanguage } from './language';
import {
  refreshSemanticTokens,
  semanticHighlightExtension,
  type SemanticTokensFetcher,
} from '../diff/semantic-highlight';

/** 浏览模式只读文件视图（review-mode P0 §3.4）：仅展示，不接编辑会话与写回路径。 */
export default function ReadOnlyFileView({
  path,
  content,
  semanticTokens,
}: {
  path: string;
  content: string;
  semanticTokens?: SemanticTokensFetcher;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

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
        ],
      });
      if (semanticTokens) {
        semantic = new AbortController();
        void refreshSemanticTokens({
          fetcher: semanticTokens,
          path,
          signal: semantic.signal,
          next: view,
        });
      }
    })();
    return () => {
      destroyed = true;
      semantic?.abort();
      view?.destroy();
    };
  }, [path, content, semanticTokens]);

  return <div ref={containerRef} className="diff-editor" />;
}
