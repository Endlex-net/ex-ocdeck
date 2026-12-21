import { StateEffect, StateField, Transaction, type EditorState, type Extension } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  GutterMarker,
  ViewPlugin,
  WidgetType,
  gutter,
  type DecorationSet,
} from '@codemirror/view';
import { getChunks, getOriginalDoc, uncollapseUnchanged } from '@codemirror/merge';
import type { Annotation, DiffSide } from '../../types';

/* ============================ 批注 CM 扩展（diff-review-workbench tasks 5.2） ============================
 * 查看模式：gutter 弱标记（同行聚合带数量，悬停摘要，点击定位）+ 选区候选高亮 + 手势捕获。
 * 标记按 (path, ref, untracked) 三元组 + side 在上层过滤后传入；本模块只认行号映射。 */

/** 一次批注手势：单侧连续行范围（1-based 闭区间）。 */
export interface AnnotationGesture {
  side: DiffSide;
  startLine: number;
  endLine: number;
}

// ---------- 行号 → 批注聚合 ----------

export const setAnnotationsEffect = StateEffect.define<Map<number, Annotation[]>>();

export const annotationMapField = StateField.define<Map<number, Annotation[]>>({
  create: () => new Map(),
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setAnnotationsEffect)) value = e.value;
    }
    return value;
  },
});

export function pushLine(map: Map<number, Annotation[]>, line: number, a: Annotation): void {
  const arr = map.get(line);
  if (arr) arr.push(a);
  else map.set(line, [a]);
}

/** 侧-by-侧编辑器：批注按本侧行号直接落入（截到文档行数内）。 */
export function sideMarkerMap(annotations: Annotation[], docLines: number): Map<number, Annotation[]> {
  const map = new Map<number, Annotation[]>();
  for (const a of annotations) {
    const from = Math.max(1, a.startLine);
    const to = Math.min(a.endLine, docLines);
    for (let l = from; l <= to; l++) pushLine(map, l, a);
  }
  return map;
}

/** unified 编辑器：new 侧按文档行号；old 侧经 chunks 锚定到删除块所在文档行
 *  （找不到锚点=无法原位显示，仅列表展示，见 spec 批注锚定状态）。 */
export function unifiedMarkerMap(
  annotations: Annotation[],
  view: EditorView,
): Map<number, Annotation[]> {
  const map = new Map<number, Annotation[]>();
  const info = getChunks(view.state);
  const original = info ? getOriginalDoc(view.state) : null;
  for (const a of annotations) {
    if (a.side === 'new') {
      const to = Math.min(a.endLine, view.state.doc.lines);
      for (let l = Math.max(1, a.startLine); l <= to; l++) pushLine(map, l, a);
      continue;
    }
    if (!info || !original || a.startLine > original.lines) continue;
    // 注意 Text.line() 按行号取值；lineAt 按位置（误用会把行号当偏移）
    const pos = original.line(a.startLine).from;
    // endA 为块末行内容结尾（不含换行），用 <= 覆盖空删除行（pos==endA）
    const chunk = info.chunks.find((c) => c.fromA !== c.toA && pos >= c.fromA && pos <= c.endA);
    if (!chunk) continue;
    const docLine = view.state.doc.lineAt(Math.min(chunk.fromB, view.state.doc.length)).number;
    pushLine(map, docLine, a);
  }
  return map;
}

// ---------- gutter 标记 ----------

function markerTitle(items: Annotation[]): string {
  return items
    .map(
      (a) =>
        `${a.stale ? '[已漂移] ' : ''}${a.side === 'old' ? '旧侧' : '新侧'} L${a.startLine}${
          a.endLine > a.startLine ? `-${a.endLine}` : ''
        }：${a.comment}`,
    )
    .join('\n');
}

class AnnotationMarker extends GutterMarker {
  constructor(
    readonly items: Annotation[],
    private readonly onLocate: (ids: string[]) => void,
  ) {
    super();
  }
  override eq(other: AnnotationMarker): boolean {
    return (
      other.items.length === this.items.length &&
      other.items.every(
        (o, i) =>
          o.id === this.items[i].id &&
          o.revision === this.items[i].revision &&
          o.stale === this.items[i].stale &&
          o.comment === this.items[i].comment,
      )
    );
  }
  override toDOM(): Node {
    const span = document.createElement('span');
    const stale = this.items.some((a) => a.stale);
    span.className = `cm-annotationDot${stale ? ' cm-annotationDot-stale' : ''}`;
    if (this.items.length > 1) span.textContent = String(this.items.length);
    span.title = markerTitle(this.items);
    // 点击定位挂在标记自身：gutter 级 domEventHandlers 按高度反推行号（jsdom 无布局恒为行 1），不可用
    span.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onLocate(this.items.map((a) => a.id));
    });
    return span;
  }
}

/** 批注 gutter（行号右侧弱标记；点击定位列表）。 */
export function annotationGutter(onLocate: (ids: string[]) => void): Extension {
  return [
    annotationMapField,
    gutter({
      class: 'cm-annotationGutter',
      lineMarker(view, line) {
        const items = view.state.field(annotationMapField).get(view.state.doc.lineAt(line.from).number);
        return items && items.length > 0 ? new AnnotationMarker(items, onLocate) : null;
      },
      lineMarkerChange(update) {
        return update.transactions.some((tr) => tr.effects.some((e) => e.is(setAnnotationsEffect)));
      },
    }),
  ];
}

// ---------- 选区候选高亮 ----------

export const setCandidateEffect = StateEffect.define<{ from: number; to: number } | null>();

const candidateField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setCandidateEffect)) {
        deco = e.value
          ? Decoration.set([
              Decoration.mark({ class: 'cm-annotationCandidate' }).range(e.value.from, e.value.to),
            ])
          : Decoration.none;
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export const annotationCandidateExtension: Extension = candidateField;

// ---------- 内联批注区（批注 6：参考 GitLab，在最后选中行下方切开内联卡片，替代悬浮气泡） ----------

/** 打开/关闭内联批注区：line=1-based 目标行（区域插入该行下方）；host 由调用方持有（React portal 挂载点）。 */
export const setInlineRegionEffect = StateEffect.define<{ line: number; host: HTMLElement } | null>();

class InlineRegionWidget extends WidgetType {
  constructor(readonly host: HTMLElement) {
    super();
  }
  override eq(other: InlineRegionWidget): boolean {
    return other.host === this.host;
  }
  override toDOM(): HTMLElement {
    this.host.classList.add('ann-inline-host');
    return this.host;
  }
  override get estimatedHeight(): number {
    return 140;
  }
  // 不覆盖 ignoreEvent：默认全部忽略 = 编辑器不拦截 widget 内事件，
  // textarea/按钮等表单控件获得原生交互（覆盖为 false 反而会让编辑器抢事件）
}

const inlineRegionField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setInlineRegionEffect)) {
        if (e.value) {
          const line = Math.min(Math.max(1, e.value.line), tr.state.doc.lines);
          deco = Decoration.set([
            Decoration.widget({
              widget: new InlineRegionWidget(e.value.host),
              side: 1, // 目标行之后
              block: true,
            }).range(tr.state.doc.line(line).to),
          ]);
        } else {
          deco = Decoration.none;
        }
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export const inlineRegionExtension: Extension = inlineRegionField;

/**
 * 不换行长行修复：内联批注区宿主嵌在 .cm-content 内容流内，块级宽度跟随内容宽度
 * （不换行时 = 最长行，远超可视宽度），横向滚动会把卡片右缘（取消/发布按钮）推出视口。
 * 这里把宿主宽度钉到 scroller 可视宽度（clientWidth 减去 gutters 等左侧静态偏移），
 * 配合 CSS `position: sticky; left: 0` 让卡片横向滚动时整体钉在可视区内。
 * jsdom 等无真实布局环境量到 0 → 清除内联宽度，回退默认块级行为（换行场景不受影响）。
 */
export function syncInlineHostWidth(view: EditorView, host: HTMLElement): void {
  const scroller = view.scrollDOM;
  // content 相对 scroller 内容原点的静态左偏移（gutters 宽度）：
  // 渲染 rect 已含 scrollLeft 平移，加回即得静态偏移
  const left =
    view.contentDOM.getBoundingClientRect().left -
    scroller.getBoundingClientRect().left +
    scroller.scrollLeft -
    scroller.clientLeft;
  const width = scroller.clientWidth - Math.max(0, left);
  host.style.width = width > 0 ? `${width}px` : '';
  // sticky 偏移 = gutters 静态宽度：卡片钉在内容区左缘（而非滚到 scroller 左缘被
  // sticky gutters 遮住左边条/输入区）
  host.style.left = width > 0 && left > 0 ? `${left}px` : '';
}

// ---------- 手势捕获 ----------

/** unified 视图删除行（.cm-deletedLine widget）→ 旧侧行号（经 chunks 映射，spec side 映射规则）。 */
export function oldLineForDeleted(view: EditorView, el: Element): number | null {
  const info = getChunks(view.state);
  if (!info) return null;
  const original = getOriginalDoc(view.state);
  let pos: number;
  try {
    pos = view.posAtDOM(el, 0);
  } catch {
    return null;
  }
  for (const chunk of info.chunks) {
    if (chunk.fromA === chunk.toA) continue; // 纯插入块无删除行
    if (pos < chunk.fromB || pos > chunk.endB) continue;
    const firstLine = original.lineAt(chunk.fromA).number;
    const lastLine = original.lineAt(chunk.endA).number;
    return Math.min(firstLine + deletedLineIndex(el), lastLine);
  }
  return null;
}

function deletedLineIndex(el: Element): number {
  const parent = el.parentElement;
  if (!parent) return 0;
  let i = 0;
  for (const child of Array.from(parent.children)) {
    if (!child.classList.contains('cm-deletedLine')) continue;
    if (child === el) return i;
    i++;
  }
  return 0;
}

// ---------- 选区批注胶囊：选区完成后浮出，点击才开批注（复制优先，不抢拖选） ----------

/** 选区触发的批注胶囊候选：行范围（1-based 闭区间）+ 锚点形态。 */
export interface AnnotationPillTrigger extends AnnotationGesture {
  /** 删除块选区：锚点取原生 DOM 选区（删除块文本不在 CM 文档内）。 */
  deleted: boolean;
  /** 鼠标松手 X（胶囊水平落点）；键盘选区为 null。 */
  clientX: number | null;
}

/** 选区行范围（1-based 闭区间）；末行恰好落在下一行行首（整行选择）时不计入下一行。 */
function selectedLines(state: EditorState): { startLine: number; endLine: number } {
  const sel = state.selection.main;
  const startLine = state.doc.lineAt(sel.from).number;
  let endLine = state.doc.lineAt(sel.to).number;
  if (endLine > startLine && sel.to === state.doc.line(endLine).from) endLine--;
  return { startLine, endLine };
}

/** F15：跨编辑器拖拽标记——document 级捕获监听先于目标编辑器的 view.dom mouseup 触发，
 *  标记后目标编辑器跳过本次 mouseup。 */
const crossSideMarked = new WeakSet<MouseEvent>();

/**
 * 查看模式批注手势（tasks 5.2，spec「框选段落+点击行双支持」）：
 * - 行号 gutter 点击 → 单行批注直接开卡片（unified 恒 new 侧；并排按编辑器所在侧）；
 * - 代码行拖选完成 → 发布选区胶囊候选（onPill），点击胶囊才以行范围开批注（复制优先，不抢拖选）；
 * - 键盘 Shift 扩选非空 → 同样发布候选（不抢焦点）；右键/零宽点击/清空选区/失焦/文档变更 → 收起；
 * - unified 删除块（.cm-deletedBlock）不在 CM 文档内：用原生 DOM 选区判定，块内选区 → old 侧范围，
 *   与普通内容混合 → onCrossSide 拒绝（spec「跨侧不创建并提示」）；删除块不拦截 mousedown，原生可选可复制。
 *
 * 注意：EditorView.domEventHandlers 挂在 contentDOM 上，gutter 在其之外、删除块是
 * DeletionWidget（ignoreEvent 吞掉事件）——这两类事件永远到不了编辑器级 handler。
 * 因此手势统一用 view.dom 捕获阶段监听（ViewPlugin）；跨编辑器释放经 ownerDocument 级监听协调（F15）。
 */
export function annotationGestures(opts: {
  unified: boolean;
  side: DiffSide;
  onGesture: (g: AnnotationGesture) => void;
  /** 选区胶囊候选发布（新按下时全局收起由 null 表达）。 */
  onPill: (t: AnnotationPillTrigger | null) => void;
  /** 本编辑器自身的胶囊收起（失焦/选区清空/文档变更/销毁）：不得清掉其他编辑器的胶囊。 */
  onPillDismiss: () => void;
  /** 混合侧选区拒绝提示（不产生批注）。 */
  onCrossSide?: () => void;
}): Extension {
  const captureGestures = ViewPlugin.define((view) => {
    /** 本编辑器内左键起手于真实行的拖选进行中（跨编辑器释放由 document 级监听收尾）。 */
    let dragging = false;
    /** F14：mousedown 已触发批注（行号单击）的序列，mouseup 不再发布胶囊。 */
    let firedOnDown = false;
    let pendingFrame = 0;
    let alive = true;
    const contentSide: DiffSide = opts.unified ? 'new' : opts.side;

    const fire = (side: DiffSide, startLine: number, endLine: number) =>
      opts.onGesture({ side, startLine, endLine });
    const publish = (t: AnnotationPillTrigger | null) => {
      if (alive) opts.onPill(t);
    };
    const dismissOwn = () => {
      if (alive) opts.onPillDismiss();
    };
    const contentTrigger = (clientX: number | null): AnnotationPillTrigger | null => {
      if (view.state.selection.main.empty) return null;
      return { side: contentSide, ...selectedLines(view.state), deleted: false, clientX };
    };

    /** 原生 DOM 节点所属删除块行（unified）：块元素 + 旧侧行号。 */
    const deletedAt = (node: Node): { chunk: Element; line: number } | null => {
      const el = node instanceof Element ? node : node.parentElement;
      const row = el?.closest('.cm-deletedLine');
      const chunk = el?.closest('.cm-deletedChunk');
      if (!row || !chunk) return null;
      const line = oldLineForDeleted(view, row);
      return line === null ? null : { chunk, line };
    };

    /** 拖选完成的候选：删除块两端由原生选区判定（同块 → old 侧范围；与普通内容混合 → 拒绝）。 */
    const pointerTrigger = (clientX: number | null): AnnotationPillTrigger | null => {
      if (opts.unified) {
        const sel = view.dom.ownerDocument.getSelection();
        const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
        const a = range ? deletedAt(range.startContainer) : null;
        const b = range ? deletedAt(range.endContainer) : null;
        if (a || b) {
          if (range?.collapsed) return null; // 删除行零宽点击：不出现
          if (a && b && a.chunk === b.chunk) {
            return {
              side: 'old',
              startLine: Math.min(a.line, b.line),
              endLine: Math.max(a.line, b.line),
              deleted: true,
              clientX,
            };
          }
          opts.onCrossSide?.();
          return null;
        }
      }
      return contentTrigger(clientX);
    };

    const onMouseDown = (event: MouseEvent) => {
      if (event.button !== 0) return; // 右键/中键不改动选区与胶囊（右键菜单复制保留选区）
      dragging = false;
      firedOnDown = false;
      publish(null); // 新一次按下：收起既有胶囊
      // Cmd/Meta 按下属于符号导航手势（symbol-nav）：不起行号单击与拖选批注
      if (event.metaKey) return;
      const target = event.target as HTMLElement | null;
      if (!target || target.closest('.cm-annotationGutter')) return; // 标记 gutter 自有定位逻辑
      const gutterEl = target.closest('.cm-lineNumbers .cm-gutterElement');
      if (gutterEl) {
        // 行号元素文本即行号（默认 formatNumber=String），不依赖布局几何（jsdom 友好）
        const ln = Number.parseInt((gutterEl.textContent ?? '').trim(), 10);
        if (Number.isInteger(ln) && ln >= 1 && ln <= view.state.doc.lines) {
          fire(contentSide, ln, ln);
          firedOnDown = true;
          event.preventDefault();
        }
        return;
      }
      // 起手须落在真实行（代码行或删除行）；对齐空白/间隙 widget 按下不参与拖选批注
      dragging = !!target.closest('.cm-line, .cm-deletedLine');
    };

    const onMouseUp = (event: MouseEvent) => {
      if (event.button !== 0 || crossSideMarked.has(event)) return; // F15：已被起点编辑器判为跨侧
      const started = dragging;
      const fired = firedOnDown;
      dragging = false;
      firedOnDown = false;
      if (!started || fired) return;
      const x = event.clientX;
      // 下一帧读取：CM 的 document 级 mouseup（MouseSelection.up）可能在本监听之后折叠点击选区，
      // 须等其处理完再以最终选区为准（microtask 在原生监听器之间即会执行，不够晚）
      cancelAnimationFrame(pendingFrame);
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = 0;
        publish(pointerTrigger(x));
      });
    };

    /** F15：document 级 mouseup——释放在本编辑器之外时收尾：落在另一编辑器 = 跨侧拒绝并标记事件。 */
    const onDocMouseUp = (event: MouseEvent) => {
      if (!dragging) return;
      const target = event.target as HTMLElement | null;
      if (target && view.dom.contains(target)) return; // 本编辑器释放，由 onMouseUp 处理
      dragging = false;
      if (target?.closest('.cm-editor')) {
        crossSideMarked.add(event);
        opts.onCrossSide?.();
      }
    };

    const doc = view.dom.ownerDocument;
    view.dom.addEventListener('mousedown', onMouseDown, true);
    view.dom.addEventListener('mouseup', onMouseUp, true);
    doc.addEventListener('mouseup', onDocMouseUp, true);

    return {
      update(u) {
        if (u.docChanged || u.transactions.some((tr) => tr.effects.some((e) => e.is(uncollapseUnchanged)))) {
          dismissOwn();
          return;
        }
        if (u.focusChanged && !u.view.hasFocus) {
          dismissOwn(); // 失焦收起（胶囊点击已 preventDefault，不会触发失焦）
          return;
        }
        if (!u.selectionSet) return;
        if (u.state.selection.main.empty) {
          dismissOwn();
          return;
        }
        // 鼠标拖选完成由 mouseup 发布；搜索/程序化等非键盘来源的选区不弹出胶囊
        if (u.transactions.some((tr) => tr.isUserEvent('select.pointer'))) return;
        if (u.transactions.some((tr) => tr.annotation(Transaction.userEvent) === 'select')) {
          publish(contentTrigger(null));
        } else {
          dismissOwn();
        }
      },
      destroy() {
        dismissOwn();
        alive = false;
        cancelAnimationFrame(pendingFrame);
        view.dom.removeEventListener('mousedown', onMouseDown, true);
        view.dom.removeEventListener('mouseup', onMouseUp, true);
        doc.removeEventListener('mouseup', onDocMouseUp, true);
      },
    };
  });

  return captureGestures;
}
