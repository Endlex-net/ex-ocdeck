import { useEffect, useRef } from 'react';
import { EditorView } from '@codemirror/view';
import { editorTheme, readOnlyExtensions } from './extensions';
import { loadLanguage } from './language';

/** 浏览模式只读文件视图（review-mode P0 §3.4）：仅展示，不接编辑会话与写回路径。 */
export default function ReadOnlyFileView({ path, content }: { path: string; content: string }) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let destroyed = false;
    let view: EditorView | null = null;
    void (async () => {
      const lang = await loadLanguage(path);
      if (destroyed) return;
      view = new EditorView({
        parent: container,
        doc: content,
        extensions: [...readOnlyExtensions, editorTheme, ...(lang ? [lang] : [])],
      });
    })();
    return () => {
      destroyed = true;
      view?.destroy();
    };
  }, [path, content]);

  return <div ref={containerRef} className="diff-editor" />;
}
