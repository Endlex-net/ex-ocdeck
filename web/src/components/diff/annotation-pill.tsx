import { useEffect, useRef } from 'react';
import type { EditorView } from '@codemirror/view';
import type { AnnotationPillTrigger } from './annotation-ext';

/* ============================ 选区批注胶囊（查看模式，tasks 5.2 返工） ============================
 * .diff-editor 内绝对定位：锚定选区末行下方（底部不够翻转到首行上方），横向落在松手 X 附近并钳制在
 * 内容区左缘与可视区右缘之间。滚动（scroller）与尺寸变化经 passive 监听 + rAF 重算；锚点滚出
 * 可视区/不可布局时隐藏，状态保留。胶囊 mousedown 阻止默认，不抢焦点、不改动选区。 */

const GAP = 6;
const EDGE = 4;
const RIGHT_INSET = 8;

interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export default function AnnotationPill({
  view,
  trigger,
  onActivate,
  onDismiss,
}: {
  view: EditorView | undefined;
  trigger: AnnotationPillTrigger;
  onActivate: () => void;
  onDismiss: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !view) return;
    const doc = el.ownerDocument;
    const scroller = view.scrollDOM;
    let frame = 0;

    const lineBox = (line: number): Box | null => {
      const c = view.coordsAtPos(view.state.doc.line(line).from);
      return c ? { top: c.top, bottom: c.bottom, left: c.left, right: c.right } : null;
    };
    /** 选区首/末行视口矩形；删除块文本不在 CM 文档内，取原生选区矩形。 */
    const anchor = (): { first: Box; last: Box } | null => {
      if (trigger.deleted) {
        const sel = doc.getSelection();
        if (!sel || sel.rangeCount === 0) return null;
        const r = sel.getRangeAt(0).getBoundingClientRect();
        return r.height > 0 ? { first: r, last: r } : null;
      }
      const first = lineBox(trigger.startLine);
      const last = lineBox(trigger.endLine);
      return first && last ? { first, last } : null;
    };

    const place = () => {
      frame = 0;
      const host = el.parentElement?.getBoundingClientRect();
      const a = anchor();
      const s = scroller.getBoundingClientRect();
      if (!host || !a || a.last.top < s.top || a.last.bottom > s.bottom) {
        el.style.visibility = 'hidden';
        return;
      }
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      let top = a.last.bottom + GAP;
      if (top + h > s.bottom) top = a.first.top - GAP - h;
      const want = trigger.clientX ?? a.first.left;
      const lo = view.contentDOM.getBoundingClientRect().left + EDGE;
      const hi = s.right - w - RIGHT_INSET;
      const left = Math.max(lo, Math.min(want - w / 2, hi));
      el.style.top = `${top - host.top}px`;
      el.style.left = `${left - host.left}px`;
      el.style.visibility = 'visible';
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation(); // 收起胶囊但不让 CM 清空选区
      onDismiss();
    };

    scroller.addEventListener('scroll', schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(scroller);
    doc.addEventListener('keydown', onKey, true);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      scroller.removeEventListener('scroll', schedule);
      doc.removeEventListener('keydown', onKey, true);
    };
  }, [view, trigger, onDismiss]);

  const { startLine, endLine } = trigger;
  return (
    <button
      ref={ref}
      type="button"
      className="ann-pill"
      style={{ visibility: 'hidden' }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onActivate}
    >
      + 批注 L{startLine}
      {endLine > startLine ? `-${endLine}` : ''}
    </button>
  );
}
