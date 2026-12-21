import { Component, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Compartment, EditorState, Text, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { getChunks, MergeView, unifiedMergeView } from '@codemirror/merge';
import { openSearchPanel, search } from '@codemirror/search';
import { editableExtensions, editorTheme, readOnlyExtensions } from '../editor/extensions';
import { extractExtension, loadLanguage } from '../editor/language';
import { ResizeHandle, usePersistedSize } from '../resize';
import type {
  Annotation,
  AnnotationCreateInput,
  DiffSide,
  FileEditRead,
  FileEditReadEditable,
  FileEditWriteInput,
  FileEditWriteResult,
  GitDiffResult,
} from '../../types';
import {
  annotationCandidateExtension,
  annotationGestures,
  annotationGutter,
  inlineRegionExtension,
  setAnnotationsEffect,
  setCandidateEffect,
  setInlineRegionEffect,
  sideMarkerMap,
  syncInlineHostWidth,
  unifiedMarkerMap,
  type AnnotationGesture,
  type AnnotationPillTrigger,
} from './annotation-ext';
import AnnotationPill from './annotation-pill';
import { EditSession } from './edit-session';
import { symbolNavExtension, type SymbolPosition } from '../editor/symbol-nav';
import MarkdownPreview, { type BlockLineRange } from './MarkdownPreview';
import { pureAddedLineExtension } from './pure-added-ext';
import {
  buildSnapshot,
  editGateFor,
  filterByPath,
  sideContent,
  sortAnnotations,
} from './review-utils';
import {
  canRequestSemanticTokens,
  refreshSemanticTokens,
  semanticHighlightExtension,
  type SemanticTokensFetcher,
} from './semantic-highlight';

export type DiffViewMode = 'unified' | 'side-by-side';

/** 编辑写回 IO（由 GitPanel 绑定 taskID 后注入，便于测试替换）。 */
export interface EditIO {
  read: () => Promise<FileEditRead>;
  write: (input: FileEditWriteInput) => Promise<FileEditWriteResult>;
}

interface DiffViewerProps {
  diff: GitDiffResult;
  /** 用于语法高亮语言选择的文件路径。 */
  path: string;
  /** 当前任务全部活动批注；本组件按 path 过滤后按 side 打标记。 */
  annotations?: Annotation[];
  /** agent 会话 busy/retry（design D6 编辑警告横幅）。 */
  agentBusy?: boolean;
  /** 创建批注（查看模式手势）；未提供则不挂批注手势。 */
  onCreateAnnotation?: (input: AnnotationCreateInput) => Promise<void>;
  /** 行内标记点击 → 批注列表定位高亮。 */
  onLocateAnnotations?: (ids: string[]) => void;
  /** 离开守卫注册（切换文件/退出编辑前 flush 并等待在途；阻塞未解决 → false）。 */
  onRegisterLeaveGuard?: (fn: (() => Promise<boolean>) | null) => void;
  /** 退出编辑模式前按当前三元组重新拉取 GitDiffResult（F3：查看模式不得停留在旧 diff，
   *  批注快照必须构造自最新原始侧内容，MUST NOT 用规范化后的编辑 GET 文本替代）。 */
  onRefreshDiff?: () => Promise<void>;
  /** 编辑读写端点；未提供则无编辑入口。 */
  editIO?: EditIO;
  /** 语义高亮 token 拉取（GitPanel 绑定 taskID）；未提供则不叠加语义层。 */
  semanticTokens?: SemanticTokensFetcher;
  /** Cmd+Click 符号导航（新侧 / 编辑模式）：回传 0-based UTF-16 落点；与批注手势独立，只读场景同样可用。 */
  onNavigateSymbol?: (at: SymbolPosition) => void;
  /** 批注 3：编辑模式偏好提升到 key 之外（GitPanel）——切文件不丢编辑/查看模式。
   *  true 时本视图资格 eligible 即自动进入编辑（仍走完整预取/门禁/冻结 metadata 流程）；
   *  不可编辑文件自然落回查看并显示原因。 */
  editModePreferred?: boolean;
  /** 模式变更回调（进入/退出编辑时同步给 GitPanel 持久偏好）。 */
  onEditModeChange?: (editing: boolean) => void;
  modeOverride: DiffViewMode | null;
  onModeChange: (mode: DiffViewMode) => void;
  wrapOverride: boolean;
  onWrapChange: (wrap: boolean) => void;
}

/** merge 视图共享配置（design D6）。timeout 为显式配置——merge 默认仅 scanLimit，无超时。
 *  不设 scanLimit：其整段降级阈值为 scanLimit×32 字符，文件稍大即把整段标为变更（大片虚假 diff 块）。 */
const collapseUnchanged = { margin: 3, minSize: 4 };
const diffConfig = { timeout: 500 };
/** git mode 常量（spec「文件 diff 查看」）：120000 symlink、160000 gitlink。 */
const MODE_GITLINK = '160000';

type DiffState =
  | { kind: 'gitlink' }
  | { kind: 'message'; text: string }
  | { kind: 'merge' };

/**
 * 渲染优先级唯一链（spec「文件 diff 查看」派生规则段，I1 修订）：
 * isBinary → gitlink（任一侧 mode=160000，不渲染 merge、不落入不存在/无变更）→ 双侧不存在
 * → 空文件（至少一侧存在 + 内容均空 + mode 相同）→ 无变更（两侧均存在 + truncated=false + 内容与 mode 均相同）
 * → 截断范围内无可见差异 → merge 视图。
 * mode 相同的比较仅在两侧均存在时参与（缺失侧 mode 恒为空串；与 mode 变更横幅「两侧均存在」前提一致，
 * spec scenario「查看空的新文件」「内容为空的已删除文件」一侧缺失仍展示空文件状态）。
 */
function deriveDiffState(diff: GitDiffResult): DiffState {
  if (diff.isBinary) return { kind: 'message', text: '二进制文件，暂不支持查看 diff。' };
  if (diff.oldMode === MODE_GITLINK || diff.newMode === MODE_GITLINK) return { kind: 'gitlink' };
  if (!diff.oldExists && !diff.newExists) return { kind: 'message', text: '文件已不存在。' };
  const modeSame = !diff.oldExists || !diff.newExists || diff.oldMode === diff.newMode;
  if ((diff.oldExists || diff.newExists) && diff.oldContent === '' && diff.newContent === '' && modeSame) {
    return { kind: 'message', text: '空文件。' };
  }
  if (diff.oldExists && diff.newExists && diff.oldContent === diff.newContent) {
    if (diff.truncated) return { kind: 'message', text: '截断范围内无可见差异。' };
    if (modeSame) return { kind: 'message', text: '内容无变化。' };
    // 内容相同但 mode 不同（chmod-only）：不落「无变更」，走 merge 视图 + mode 变更横幅
  }
  return { kind: 'merge' };
}

/**
 * D7：MergeView 无公开 splitter API——比例经 a/b EditorView 的公开 dom 属性定位包装节点，
 * 校验其确为 .cm-mergeViewEditor flex item（a=old、b=new，以构造参数 a/b 为准）后应用内联
 * flex: 0 0 <pct>%。锁定版本 @codemirror/merge 6.12.2 的 DOM 结构已实证：
 * cm-mergeView > cm-mergeViewEditors > cm-mergeViewEditor(wrapA|wrapB) > EditorView.dom，
 * wrapper 样式 flexGrow:1/flexBasis:0（内联 flex 覆盖）。
 * 节点关系校验失败返回 false（安全退出：禁用 handle、console.warn、不写布局/比例）。
 */
/** a/b 两侧的 .cm-mergeViewEditor wrapper（结构校验失败返回 null）。 */
function mergeWrappers(view: MergeView | null): [HTMLElement, HTMLElement] | null {
  if (!view) return null;
  const wrapA = view.a.dom.parentElement;
  const wrapB = view.b.dom.parentElement;
  if (
    !wrapA ||
    !wrapB ||
    !wrapA.classList.contains('cm-mergeViewEditor') ||
    !wrapB.classList.contains('cm-mergeViewEditor') ||
    wrapA.parentElement !== wrapB.parentElement
  ) {
    return null;
  }
  return [wrapA, wrapB];
}

function applySplitRatio(view: MergeView | null, ratio: number): boolean {
  const wrappers = mergeWrappers(view);
  if (!wrappers) {
    console.warn('[DiffViewer] MergeView 实例不可用或 DOM 结构变化，diff 分栏拖宽已禁用');
    return false;
  }
  wrappers[0].style.flex = `0 0 ${(ratio * 100).toFixed(2)}%`;
  wrappers[1].style.flex = `0 0 ${((1 - ratio) * 100).toFixed(2)}%`;
  return true;
}

/** L1：清除已施加的内联比例、恢复 wrapper 主题默认——双侧→单侧转换不一定重建编辑器
 * （重建 deps 不含存在性），不清除则残留比例压过 .diff-collapse-* 空侧坍缩规则产生不可见占位。 */
function clearSplitRatio(view: MergeView | null): void {
  const wrappers = mergeWrappers(view);
  if (!wrappers) return;
  wrappers[0].style.removeProperty('flex');
  wrappers[1].style.removeProperty('flex');
}

type EditorKey = 'a' | 'b' | 'u';

/** 视图侧 → 编辑器键：unified 恒为 'u'；并排 old 侧 = a、new 侧 = b。 */
const editorKeyOf = (side: DiffSide | 'unified'): EditorKey =>
  side === 'unified' ? 'u' : side === 'old' ? 'a' : 'b';

interface InlineDraftState {
  editorKey: EditorKey;
  side: DiffSide;
  startLine: number;
  endLine: number;
  /** 内联批注区的宿主节点（React portal 挂载点，插入最后选中行下方的 CM block widget）。 */
  host: HTMLDivElement;
}

/** 逐侧预览失败隔离（design D6）：仅捕获本侧渲染异常并替换为固定提示，另一侧不受影响；
 *  图片等网络加载失败走 MarkdownPreview 内 img onError 降级，不经过本边界。
 *  重试 = 换 key 重挂，key 以本侧 content 为 reset identity（见渲染分支）。 */
class PreviewErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return <div className="md-preview-failed">渲染失败，请切回源码</div>;
    }
    return this.props.children;
  }
}

/** 单文件 diff 渲染 + 查看模式批注手势 + 编辑模式写回（diff-review-workbench tasks 5.2/5.3）。 */
export default function DiffViewer({
  diff,
  path,
  annotations = [],
  agentBusy = false,
  onCreateAnnotation,
  onLocateAnnotations,
  onRegisterLeaveGuard,
  onRefreshDiff,
  editIO,
  semanticTokens,
  onNavigateSymbol,
  editModePreferred = false,
  onEditModeChange,
  modeOverride,
  onModeChange,
  wrapOverride,
  onWrapChange,
}: DiffViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  // 编辑器创建 effect 不把回调纳入 deps：经 ref 取最新落点处理函数
  const navigateSymbolRef = useRef(onNavigateSymbol);
  navigateSymbolRef.current = onNavigateSymbol;
  const wrapRef = useRef<HTMLDivElement>(null);
  const editorsRef = useRef<{ a?: EditorView; b?: EditorView; u?: EditorView }>({});
  const sessionRef = useRef<EditSession | null>(null);
  /** D7：当前 side-by-side MergeView 实例（比例应用目标；销毁-重建时同步替换）。 */
  const mergeViewRef = useRef<MergeView | null>(null);
  /** 语义高亮刷新入口（创建 effect 注册；写回成功后调用，见 sessionIO）。 */
  const semanticRefreshRef = useRef<(() => void) | null>(null);
  // 写回成功即刷新语义 token：写回后磁盘与编辑器一致，hash 可比对；EditSession 内部不感知
  const withSemanticRefresh = (io: EditIO): EditIO => ({
    read: io.read,
    write: async (input: FileEditWriteInput) => {
      const r = await io.write(input);
      semanticRefreshRef.current?.();
      return r;
    },
  });
  /** D1：横向滚动协同在途 echo 偏移（按 pane 分离、允许同侧多个在途值）。
   *  组件级 ref 而非创建 effect 闭包：创建 effect cleanup 与启用谓词 effect 两条独立清理路径均可触达。 */
  const pendingRef = useRef<{ a: Set<number>; b: Set<number> }>({ a: new Set(), b: new Set() });
  /** F3：退出事务期间经 compartment 把新侧编辑器切只读过渡态（保留 session 直至刷新完成）。 */
  const editLockCompartment = useRef(new Compartment());

  const [draft, setDraft] = useState<InlineDraftState | null>(null);
  const [draftComment, setDraftComment] = useState('');
  const [draftBusy, setDraftBusy] = useState(false);
  const [draftError, setDraftError] = useState('');
  const [crossSideHint, setCrossSideHint] = useState('');
  /** 选区批注胶囊（全局单实例，与 draft 同级互斥）；editorKey 标明所在编辑器，并排任一侧新选区即替换旧侧。 */
  const [pill, setPill] = useState<(AnnotationPillTrigger & { editorKey: EditorKey }) | null>(null);
  const dismissPill = useCallback(() => setPill(null), []);

  // 编辑模式：view（查看）→ edit
  const [editPhase, setEditPhase] = useState<'view' | 'edit'>('view');
  /** F7：编辑资格态（按视图三元组预取 GET 编辑读取）——仅 eligible 提供编辑命令；
   *  denied=服务端持久拒绝（editable=false，显示原因不提供命令）；
   *  error=瞬时请求错误（提示 + 重试入口）。deniedReason/enterError 双态语义沿用。 */
  const [eligibility, setEligibility] = useState<'checking' | 'eligible' | 'denied' | 'error'>(
    'checking',
  );
  /** eligible 时的 GET 结果：进入编辑直接复用为编辑基线（不重复 GET）。 */
  const firstReadRef = useRef<FileEditReadEditable | null>(null);
  /** F10：资格请求代际——仅最新代际的响应可提交状态（旧响应丢弃）。 */
  const eligibilitySeq = useRef(0);
  /** 持久资格拒绝（GET editable=false）：不提供编辑命令，直至 diff 刷新重新判定。 */
  const [deniedReason, setDeniedReason] = useState('');
  /** 瞬时资格请求失败（网络/任务锁等）：提示 + 重试，不写资格态（F8）。 */
  const [enterError, setEnterError] = useState('');
  /** F3：退出事务进行中（flush + 刷新 diff），编辑器只读锁定、操作禁用。 */
  const [exiting, setExiting] = useState(false);
  const [exitError, setExitError] = useState('');
  /** F9：编辑器创建 effect 不经 exiting 依赖重建；重建时经 ref 读取当前锁态初始化 compartment。 */
  const exitingRef = useRef(false);
  const [sessionTick, setSessionTick] = useState(0);
  const [docEpoch, setDocEpoch] = useState(0); // discard/restore 后强制重建编辑器
  const [restoreArmed, setRestoreArmed] = useState(false);
  const [restoreBusy, setRestoreBusy] = useState(false);

  // markdown 渲染预览（design D3）：默认源码模式；不持久化、不跨文件保留（GitPanel 以三元组 key 重挂载，自然回默认）
  const [preview, setPreview] = useState(false);
  // D8：块级批注草稿（锚定范围）；F1：评论/busy/错误与源码草稿完全独立（blockXxx 三态），
  // 两类提交的并发终态互不污染；全局单草稿语义由生命周期互斥保证（块级草稿仅存在于预览态）。
  // F2：提交代际——草稿状态任何切换（开启/关闭/换目标）使在途提交的终态清理失效
  const [blockDraft, setBlockDraft] = useState<{ side: DiffSide; startLine: number; endLine: number } | null>(null);
  const [blockComment, setBlockComment] = useState('');
  const [blockBusy, setBlockBusy] = useState(false);
  const [blockError, setBlockError] = useState('');
  const blockSubmitSeq = useRef(0);
  // hunk 导航（契约 §3.5）：chunk 总数与当前序号（0 = 尚未跳转）；编辑器重建时复位
  const [hunkCount, setHunkCount] = useState(0);
  const [hunkIndex, setHunkIndex] = useState(0);

  const state = deriveDiffState(diff);
  const singleSided = diff.oldExists !== diff.newExists;
  // 形态选择保持用户语义：null = 未选择（按视口默认）；单侧存在不再默认切单列——
  // 并排形态下空侧坍缩铺满（见 collapseSide），视觉像单列但语义仍是并排 MergeView。
  const mode: DiffViewMode =
    modeOverride ??
    (window.matchMedia('(max-width: 1024px)').matches ? 'unified' : 'side-by-side');
  /* 单侧存在（纯新增/纯删除）+ 并排：不存在侧坍缩为零宽不可见，存在侧编辑器铺满全宽。
     MergeView 无单侧配置面（merge 包恒建 a/b 两 EditorView），坍缩走 CSS（diff-collapse-*）：
     空侧 wrapper flex:0 0 0 + visibility:hidden——保留高度测量维持 merge 对齐计算，
     但不可见不占宽、不可交互不成为焦点目标；手势/编辑/内联批注区全走既有并排路径。 */
  const collapseSide: 'a' | 'b' | null =
    mode === 'side-by-side' && singleSided ? (diff.oldExists ? 'b' : 'a') : null;
  // mode 变更横幅独立叠加（spec：两侧均存在且 mode 不同；可与 merge 视图或状态提示同时出现）
  const modeChanged = diff.oldExists && diff.newExists && diff.oldMode !== diff.newMode;

  const gate = editGateFor(
    diff,
    state.kind === 'merge',
    state.kind === 'message' ? state.text : null,
  );

  // D3 谓词契约（spec 逐字）：预览资格 canPreview = isMarkdown && merge && !truncated && 查看模式；
  // 渲染激活 previewActive = preview && canPreview。「预览」开关出现条件 = canPreview；
  // aria-pressed、实际渲染分支、编辑器创建短路及相应 effect 依赖 MUST 使用 previewActive。
  // D2：isMarkdown 复用 extractExtension（与语法高亮同一扩展名提取规则，不引入第二套判定）。
  const isMarkdown = ['.md', '.markdown'].includes(extractExtension(path));
  const canPreview = isMarkdown && state.kind === 'merge' && !diff.truncated && editPhase === 'view';
  const previewActive = preview && canPreview;
  // 预览侧清单：双侧均存在 → 左右两栏等宽并标注「旧侧/新侧」；单侧存在 → 仅渲染存在侧（flex:1 占满宽度）
  const previewSides: Array<{ side: DiffSide; label: string; content: string }> = [];
  if (diff.oldExists) previewSides.push({ side: 'old', label: '旧侧', content: diff.oldContent });
  if (diff.newExists) previewSides.push({ side: 'new', label: '新侧', content: diff.newContent });
  // F2：过滤结果按引用稳定（避免每次渲染触发 MarkdownPreview 重聚合）
  const previewAnnotations = useMemo(
    () => filterByPath(annotations, path),
    [annotations, path],
  );

  // ---------- D7：diff 并排分栏比例（design D7） ----------
  // enabled 谓词 = 源码模式（非预览）+ merge 渲染状态 + side-by-side + 双侧文件均存在。
  // 单侧坍缩 MUST NOT 应用比例（既有 .diff-collapse-a/b 空侧 flex:0 0 0 优先，内联比例会产生
  // 不可见占位区）、不显示 handle、不访问存储；已加载内存偏好保留供返回双侧时恢复。
  const ratioEnabled =
    state.kind === 'merge' && !previewActive && mode === 'side-by-side' && !singleSided;
  const ratio = usePersistedSize('ocdeck:diff-split-ratio', 0.5, 0.2, 0.8, ratioEnabled);
  const ratioRef = useRef(ratio.value);
  ratioRef.current = ratio.value; // 异步创建完成时读取最新比例（同 selFileRef 模式）
  const singleSidedRef = useRef(singleSided);
  singleSidedRef.current = singleSided; // 异步创建完成时读取最新存在性（存在性不进重建 deps）
  /** 中缝就绪代际 token = 已创建且 DOM 校验通过的那轮编辑器重建的对象身份（L2）。
   *  handle 渲染条件在 render 期按引用比对：重建输入变化的那次提交 token 变化 → handle 即刻卸载——
   *  layout cleanup 先于旧实例 passive cleanup（view.destroy）取消在途拖拽事务（L3 / D4 失效先于销毁）；
   *  回切到相同输入（A→B→A）得到新 token，旧就绪代际不再匹配（L5：新实例创建+校验完成前不暴露 handle）。 */
  const [seamGenToken, setSeamGenToken] = useState<object | null>(null);
  // 编辑器重建代际 token：deps 与下方创建 effect 严格一致（两处改动须同步；比例 MUST NOT 进重建 deps）。
  // 用对象身份而非输入值序列化——输入不变时 memo 命中同一引用，回切相同输入（值相等）得到新引用。
  const rebuildToken = useMemo(
    () => ({}),
    [state.kind, mode, wrapOverride, diff.oldContent, diff.newContent, path, editPhase, docEpoch, previewActive],
  );
  /** 有效容器宽度 = .diff-editor contentBox 宽（ratio 换算 10px/宽度与中缝 left 定位）。 */
  const [editorWidth, setEditorWidth] = useState(0);

  // 中缝有效宽度跟踪：.diff-editor 左右 padding 为 0，clientWidth 即内容盒宽；
  // 宽度为 0（未完成布局测量）时不启动拖拽/键盘步进
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !ratioEnabled) return;
    const sync = () => setEditorWidth(el.clientWidth);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ratioEnabled]);

  // 比例变化（存储载入/拖拽/键盘）应用到已创建的 MergeView——比例不在重建 deps 中（见创建 effect），
  // 经 mergeViewRef 取当前实例。禁用转换（双侧→单侧可能不重建编辑器）时清除已施加的内联比例（L1）；
  // 应用失败（DOM 结构变化）→ 就绪代际作废，handle 随即卸载并取消在途拖拽事务（L2/L3）
  useEffect(() => {
    if (!ratioEnabled) {
      clearSplitRatio(mergeViewRef.current);
      return;
    }
    const view = mergeViewRef.current;
    if (!view) return;
    setSeamGenToken(applySplitRatio(view, ratio.value) ? rebuildToken : null);
  }, [ratioEnabled, ratio.value, rebuildToken]);

  /** L2：提交前同步校验当前实例关系——失败作废就绪代际并拒绝提交（不写布局/存储）。 */
  const commitRatio = (next: number) => {
    if (!applySplitRatio(mergeViewRef.current, next)) {
      setSeamGenToken(null);
      return;
    }
    ratio.commitSize(next);
  };

  const session = sessionRef.current;
  void sessionTick; // session 事件驱动重渲染

  // ---------- 批注 ----------

  const clearCandidates = () => {
    for (const v of Object.values(editorsRef.current)) {
      v?.dispatch({
        effects: [setCandidateEffect.of(null), setInlineRegionEffect.of(null)],
      });
    }
  };

  const closeDraft = () => {
    setDraft(null);
    setDraftComment('');
    setDraftError('');
    setDraftBusy(false);
    setPill(null);
    clearCandidates();
  };

  const openGesture = (editorKey: EditorKey, g: AnnotationGesture) => {
    setPill(null); // 胶囊与内联批注区互斥：开卡片即收起胶囊
    if (editPhase !== 'view' || !onCreateAnnotation) return;
    if (g.startLine > g.endLine) {
      // 防御：跨侧/倒置映射不创建批注（spec 跨侧选区拒绝）
      setCrossSideHint('选区跨越两侧，请改为单侧选择。');
      return;
    }
    setCrossSideHint('');
    setDraftComment('');
    setDraftError('');
    // 批注 6：内联批注区插入最后选中行下方（CM block widget），随滚动自然移动
    const v = editorsRef.current[editorKey];
    const host = document.createElement('div');
    if (v) {
      const line = Math.min(Math.max(1, g.endLine), v.state.doc.lines);
      v.dispatch({ effects: setInlineRegionEffect.of({ line, host }) });
      // 选区候选高亮（空行范围 from==to 时回退到前一行，mark decoration 不允许空区间）
      const s = Math.min(Math.max(1, g.startLine), v.state.doc.lines);
      const e = Math.min(Math.max(s, g.endLine), v.state.doc.lines);
      let from = v.state.doc.line(s).from;
      const to = v.state.doc.line(e).to;
      if (from >= to) from = v.state.doc.line(Math.max(1, s - 1)).from;
      if (from < to) {
        v.dispatch({ effects: setCandidateEffect.of({ from, to }) });
      }
    }
    setDraft({
      editorKey,
      side: g.side,
      startLine: g.startLine,
      endLine: g.endLine,
      host,
    });
  };

  /* 不换行长行修复：批注区宿主宽度跟随 scroller 可视宽度（而非内容宽度），
   * 配合 .ann-inline-host 的 sticky left:0，保证取消/发布按钮恒在可视区右缘内。
   * 窗口 resize / gutter 宽度变化（行数位数增长）时经 ResizeObserver 重量。 */
  useEffect(() => {
    if (!draft) return;
    const view = editorsRef.current[draft.editorKey];
    if (!view) return;
    const host = draft.host;
    const sync = () => syncInlineHostWidth(view, host);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(view.scrollDOM);
    const gutters = view.scrollDOM.querySelector('.cm-gutters');
    if (gutters) observer.observe(gutters);
    return () => {
      observer.disconnect();
      host.style.width = '';
      host.style.left = '';
    };
  }, [draft]);

  const submitDraft = async () => {
    // fail-closed：仅查看模式可提交批注（F7：草稿不得带入编辑模式）
    if (!draft || !onCreateAnnotation || editPhase !== 'view') {
      if (editPhase !== 'view') closeDraft();
      return;
    }
    // 空评论丢弃（spec：未输入任何评论的批注不留存）
    if (!draftComment.trim()) {
      closeDraft();
      return;
    }
    setDraftBusy(true);
    setDraftError('');
    try {
      const win = buildSnapshot(sideContent(diff, draft.side), draft.startLine, draft.endLine);
      await onCreateAnnotation({
        path,
        side: draft.side,
        startLine: draft.startLine,
        endLine: draft.endLine,
        snapshotStartLine: win.snapshotStartLine,
        snapshotLineCount: win.snapshotLineCount,
        snapshot: win.snapshot,
        comment: draftComment,
      });
      closeDraft();
    } catch (err) {
      setDraftError(err instanceof Error ? err.message : '创建批注失败');
      setDraftBusy(false);
    }
  };

  /** D8：块级草稿提交——复用既有批注数据契约（±3 快照窗口 buildSnapshot、stale 与 ReviewPanel 行为不变）。
   *  F1：读写独立的 blockXxx 状态，与源码批注提交并发互不污染。 */
  const submitBlockDraft = useCallback(async () => {
    // fail-closed：仅预览激活的查看模式可提交；重入拒绝；空评论丢弃（与源码草稿同一语义）
    if (!blockDraft || !previewActive || editPhase !== 'view' || !onCreateAnnotation || blockBusy) {
      return;
    }
    if (!blockComment.trim()) {
      closeBlockDraft();
      return;
    }
    const target = blockDraft;
    const seq = ++blockSubmitSeq.current;
    setBlockBusy(true);
    setBlockError('');
    try {
      const win = buildSnapshot(sideContent(diff, target.side), target.startLine, target.endLine);
      await onCreateAnnotation({
        path,
        side: target.side,
        startLine: target.startLine,
        endLine: target.endLine,
        snapshotStartLine: win.snapshotStartLine,
        snapshotLineCount: win.snapshotLineCount,
        snapshot: win.snapshot,
        comment: blockComment,
      });
      // F2：草稿已切换/关闭（代际推进）时，旧提交不得关闭新草稿或复位新会话状态
      if (seq !== blockSubmitSeq.current) return;
      closeBlockDraft();
    } catch (err) {
      if (seq !== blockSubmitSeq.current) return;
      setBlockError(err instanceof Error ? err.message : '创建批注失败');
      setBlockBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockDraft, blockComment, blockBusy, previewActive, editPhase, onCreateAnnotation, diff, path]);

  /** 把当前 props 的批注（三元组过滤 + 排序后）下发到各编辑器 gutter。 */
  const applyAnnotations = () => {
    const eds = editorsRef.current;
    const filtered = sortAnnotations(filterByPath(annotations, path));
    if (eds.a) {
      eds.a.dispatch({
        effects: setAnnotationsEffect.of(
          sideMarkerMap(filtered.filter((x) => x.side === 'old'), eds.a.state.doc.lines),
        ),
      });
    }
    if (eds.b) {
      eds.b.dispatch({
        effects: setAnnotationsEffect.of(
          sideMarkerMap(filtered.filter((x) => x.side === 'new'), eds.b.state.doc.lines),
        ),
      });
    }
    if (eds.u) {
      eds.u.dispatch({ effects: setAnnotationsEffect.of(unifiedMarkerMap(filtered, eds.u)) });
    }
  };
  const applyAnnotationsRef = useRef(applyAnnotations);
  applyAnnotationsRef.current = applyAnnotations;

  // 批注 prop 变化 → 仅 dispatch 更新 gutter，不重建编辑器
  useEffect(() => {
    applyAnnotationsRef.current();
  }, [annotations]);

  // ---------- markdown 预览（design D3/D4/D6/D8） ----------

  // D6 动态失效：同一组件 key 下 diff 刷新导致资格失效（非 merge/truncated/进入编辑）时，
  // 渲染取 previewActive 交集立即按源码/既有派生状态显示，并在此清除预览状态——资格恢复 MUST NOT 自动重进预览；
  // D8：预览资格失效同样丢弃块级草稿（退出预览即丢弃，含此自动退出路径）
  useEffect(() => {
    if (!canPreview) {
      setPreview(false);
      closeBlockDraft();
    }
  }, [canPreview]);

  // D8：同一组件 key 下 diff 刷新使任一侧内容或存在性变化时，清除该侧块级草稿
  //（草稿锚定的行范围属于旧内容，继续提交会构造错误快照）；
  // F3：仅变化侧命中当前草稿时执行完整清理（范围/评论/错误/busy），他侧变化不得修改任何草稿状态
  const seenPreviewSide = useRef({
    old: diff.oldContent,
    new: diff.newContent,
    oldExists: diff.oldExists,
    newExists: diff.newExists,
  });
  useEffect(() => {
    const seen = seenPreviewSide.current;
    const oldChanged = seen.old !== diff.oldContent || seen.oldExists !== diff.oldExists;
    const newChanged = seen.new !== diff.newContent || seen.newExists !== diff.newExists;
    if (!oldChanged && !newChanged) return;
    seenPreviewSide.current = {
      old: diff.oldContent,
      new: diff.newContent,
      oldExists: diff.oldExists,
      newExists: diff.newExists,
    };
    const hitsDraft =
      !!blockDraft &&
      ((blockDraft.side === 'old' && oldChanged) || (blockDraft.side === 'new' && newChanged));
    if (hitsDraft) closeBlockDraft();
  }, [diff.oldContent, diff.newContent, diff.oldExists, diff.newExists]);

  // D4：进入预览关闭源码批注草稿并清除跨侧选区提示；D8：退出预览丢弃块级草稿；
  // 两个方向各自冗余的清理动作对应必然为空的状态，MUST NOT 清除 editModePreferred
  /** hunk 导航（契约 §3.5）：滚动到目标 chunk 起点并置于视口中部。chunk 起点不落入
   *  collapseUnchanged 折叠区（折叠仅覆盖 chunk 之间的未变更行），故无需额外展开。 */
  const jumpHunk = (dir: 1 | -1) => {
    const view = editorsRef.current.b ?? editorsRef.current.u;
    const chunks = view ? (getChunks(view.state)?.chunks ?? []) : [];
    if (!view || chunks.length === 0) return;
    const next =
      dir === 1
        ? (hunkIndex % chunks.length) + 1
        : hunkIndex <= 1
          ? chunks.length
          : hunkIndex - 1;
    const pos = chunks[next - 1].fromB;
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: 'center' }),
    });
    setHunkIndex(next);
  };

  /** 文件内搜索面板（@codemirror/search）：仅通过工具栏按钮打开，不绑定快捷键（契约 §4）。 */
  const openSearch = () => {
    const view = editorsRef.current.b ?? editorsRef.current.u;
    if (view) openSearchPanel(view);
  };

  const togglePreview = () => {
    if (!canPreview) return;
    closeDraft();
    closeBlockDraft();
    setCrossSideHint('');
    setPreview((p) => !p);
  };

  // D8：块级草稿开启（owner 绑定侧别）；全局单草稿语义由生命周期互斥保证（块级草稿仅存在于预览态）。
  // F2：开新草稿推进提交代际并复位 busy/评论/错误——旧提交完成不得关闭新草稿。
  // F1/F2：仅操作独立的 blockXxx 状态；useCallback 稳定外层函数（per-side 闭包另经 useMemo 缓存，
  //  避免渲染分支按侧调用时每次渲染创建新引用）
  const openBlockDraft = useCallback(
    (side: DiffSide) => (range: BlockLineRange) => {
      if (!previewActive || editPhase !== 'view' || !onCreateAnnotation) return;
      blockSubmitSeq.current++;
      setBlockBusy(false);
      setBlockComment('');
      setBlockError('');
      setBlockDraft({ side, startLine: range.startLine, endLine: range.endLine });
    },
    [previewActive, editPhase, onCreateAnnotation],
  );

  /** D8/F2：关闭块级草稿的统一终态清理（成功/取消/失效路径一致）：丢弃评论、错误并复位 busy。 */
  const closeBlockDraft = useCallback(() => {
    blockSubmitSeq.current++;
    setBlockDraft(null);
    setBlockComment('');
    setBlockError('');
    setBlockBusy(false);
  }, []);

  // F2：per-side 回调按侧缓存（渲染分支按侧取用，引用跨渲染稳定）
  const openBlockDraftFor = useMemo(
    () => ({ old: openBlockDraft('old'), new: openBlockDraft('new') }),
    [openBlockDraft],
  );

  // ---------- 编辑模式 ----------

  /** F7：资格预取（进入编辑前完成服务端判定）。eligible 结果缓存为编辑基线。
   *  F10：代际防护——effect 可因 diff/editIO 变化重复启动，旧代际响应一律丢弃。 */
  const checkEligibility = async () => {
    if (!editIO) return;
    const seq = ++eligibilitySeq.current;
    setEligibility('checking');
    setDeniedReason('');
    setEnterError('');
    firstReadRef.current = null;
    try {
      const r = await editIO.read();
      if (seq !== eligibilitySeq.current) return; // 已有更新请求，丢弃本响应
      if (!r.editable) {
        setEligibility('denied');
        setDeniedReason(r.reason);
        return;
      }
      firstReadRef.current = r;
      setEligibility('eligible');
    } catch (err) {
      if (seq !== eligibilitySeq.current) return;
      setEligibility('error');
      setEnterError(err instanceof Error ? err.message : '读取文件失败');
    }
  };

  // F7：按视图身份预取资格（diff 刷新/视图变化即重新判定，资格拒绝随之作废）。
  // D4：diff 刷新后门禁或 merge 状态不再成立时，作废缓存的资格结果与编辑基线（唯一动作，不新增枚举值）
  useEffect(() => {
    if (!editIO) return;
    if (!gate.ok || state.kind !== 'merge') {
      eligibilitySeq.current++;
      firstReadRef.current = null;
      setEligibility('checking');
      setDeniedReason('');
      setEnterError('');
      return;
    }
    void checkEligibility();
    return () => {
      eligibilitySeq.current++; // effect 重跑/卸载：作废旧代际在途请求
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editIO, gate.ok, state.kind, diff]);

  /** 进入编辑（D4 前置集，spec 逐字）：非预览状态、merge 渲染状态、编辑门禁成立、
   *  资格为可编辑且持有有效编辑基线；复用预取 GET 结果作为编辑基线（不重复 GET）。 */
  const enterEdit = () => {
    const firstRead = firstReadRef.current;
    if (
      preview ||
      state.kind !== 'merge' ||
      !gate.ok ||
      !editIO ||
      editPhase !== 'view' ||
      eligibility !== 'eligible' ||
      !firstRead
    ) {
      return;
    }
    closeDraft(); // F7(旧)：进入编辑前关闭内联批注区与候选高亮（编辑模式无批注手势）
    setCrossSideHint('');
    sessionRef.current = new EditSession({
      path,
      firstRead,
      io: withSemanticRefresh(editIO),
      onChange: () => setSessionTick((t) => t + 1),
    });
    setEditPhase('edit');
    onEditModeChange?.(true); // 批注 3：编辑偏好同步到 GitPanel（跨文件保持）
  };

  // 批注 3：编辑偏好为 true 且本视图资格 eligible → 自动进入编辑（切文件免再选）。
  // D4：显式进入与自动进入共用 enterEdit 同一前置集（预览中资格请求完成 MUST NOT 触发进入编辑）；
  // 依赖至少含 preview、gate.ok、state.kind，切回源码后偏好与资格仍成立时自然恢复
  useEffect(() => {
    if (editModePreferred && editPhase === 'view' && eligibility === 'eligible') {
      enterEdit();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editModePreferred, editPhase, eligibility, preview, gate.ok, state.kind]);

  /** 退出事务开始：新侧编辑器切只读过渡态（session 保留，输入不会静默丢失）。 */
  const lockEditors = (locked: boolean) => {
    const v = editorsRef.current.u ?? editorsRef.current.b;
    v?.dispatch({
      effects: editLockCompartment.current.reconfigure(
        locked ? [EditorView.editable.of(false), EditorState.readOnly.of(true)] : [],
      ),
    });
  };

  const exitEdit = async () => {
    const s = sessionRef.current;
    if (!s || exiting || discardBusyRef.current) return; // discard 在途：退出被拒（按钮已禁用）
    setExiting(true);
    exitingRef.current = true;
    setExitError('');
    lockEditors(true);
    if (!(await s.canLeave())) {
      // 阻塞未解决：解除过渡锁定，冲突横幅引导重试或放弃
      lockEditors(false);
      setExiting(false);
      exitingRef.current = false;
      return;
    }
    // F3：回查看模式前按当前三元组刷新原始 diff；失败保持编辑模式（可重试退出），
    // MUST NOT 静默开放旧 diff 的查看与批注（会创建立即漂移的批注）
    try {
      await onRefreshDiff?.();
    } catch (err) {
      lockEditors(false);
      setExiting(false);
      exitingRef.current = false;
      setExitError(
        `刷新 diff 失败（${err instanceof Error ? err.message : '未知错误'}），仍停留在编辑模式。可重试退出或继续编辑。`,
      );
      return;
    }
    s.dispose();
    sessionRef.current = null;
    setEditPhase('view');
    setRestoreArmed(false);
    setExiting(false);
    exitingRef.current = false;
    onEditModeChange?.(false); // 批注 3：显式退出 → 偏好回查看
  };

  const retrySave = async () => {
    await sessionRef.current?.retry();
  };

  /** F11：discard 在途锁（state 驱动按钮禁用，ref 防重入）。 */
  const [discardBusy, setDiscardBusy] = useState(false);
  const discardBusyRef = useRef(false);

  const discardChanges = async () => {
    const s = sessionRef.current;
    if (!s || !editIO || discardBusyRef.current) return; // 重入拒绝
    discardBusyRef.current = true;
    setDiscardBusy(true);
    lockEditors(true); // F11：discard 在途期间编辑器只读过渡态（输入不得被服务端内容覆盖）
    try {
      // F8/F11：discard 返回完整新读取 + 编辑代际栅栏
      const res = await s.discard();
      if (res === null) {
        lockEditors(false); // 重读请求失败：保持阻塞态，可重试
        return;
      }
      if (sessionRef.current !== s) {
        lockEditors(false); // F11：session 已被替换，迟到结果丢弃
        return;
      }
      const { read: r, editedDuring } = res;
      if (r.editable && editedDuring) {
        // F11：discard 等待期间有新编辑——保留用户文本，以新 session（新冻结元数据）补发，
        // MUST NOT 用服务端内容覆盖；旧 session 不 flush 销毁（补发唯一 owner 是新 session）
        const preserved = s.latest;
        s.dispose({ flush: false });
        sessionRef.current = null;
        firstReadRef.current = r;
        const ns = new EditSession({
          path,
          firstRead: r,
          io: withSemanticRefresh(editIO),
          onChange: () => setSessionTick((t) => t + 1),
        });
        sessionRef.current = ns;
        ns.onEdit(preserved); // 新基线排程补发
        setEligibility('eligible');
        setDocEpoch((e) => e + 1); // 重建编辑器显示 preserved（新实例未锁）
        return;
      }
      // 无在途编辑：旧 session 无未确认内容，常规销毁
      s.dispose();
      sessionRef.current = null;
      if (r.editable) {
        // 以完整新读取创建新 session（新冻结元数据 + 新基线），编辑器重建为服务端内容
        firstReadRef.current = r;
        sessionRef.current = new EditSession({
          path,
          firstRead: r,
          io: withSemanticRefresh(editIO),
          onChange: () => setSessionTick((t) => t + 1),
        });
        setEligibility('eligible');
        setDocEpoch((e) => e + 1);
      } else {
        // 安全退出路径：文件已不可编辑 → 回查看模式并显示原因（用户不被困在编辑态）
        try {
          await onRefreshDiff?.();
        } catch {
          /* 工具栏刷新可补救 */
        }
        setEligibility('denied');
        setDeniedReason(r.reason);
        setEditPhase('view');
        setRestoreArmed(false);
      }
    } finally {
      discardBusyRef.current = false;
      setDiscardBusy(false);
    }
  };

  const restoreSnapshot = async () => {
    const s = sessionRef.current;
    if (!s || restoreBusy) return;
    setRestoreBusy(true);
    try {
      const content = await s.restore();
      if (content !== null) {
        setRestoreArmed(false);
        setDocEpoch((e) => e + 1); // 编辑器重建为 session.latest（还原快照或在途补发后的最新文本）
      }
    } finally {
      setRestoreBusy(false);
    }
  };

  // 离开守卫注册：GitPanel 切换文件前调用
  useEffect(() => {
    onRegisterLeaveGuard?.(async () => {
      if (discardBusyRef.current) return false; // F11：discard 在途拒绝切换（无双 session 窗口）
      const s = sessionRef.current;
      if (!s) return true;
      return s.canLeave();
    });
    return () => onRegisterLeaveGuard?.(null);
  }, [onRegisterLeaveGuard]);

  // 卸载：清理 debounce 计时器
  useEffect(() => {
    return () => sessionRef.current?.dispose();
  }, []);

  // ---------- 编辑器创建（销毁-重建路径：形态/换行/编辑模式/文档纪元 变化） ----------

  useEffect(() => {
    // D3：预览激活时短路，不创建 CodeMirror 实例（预览分支不渲染 containerRef）
    if (state.kind !== 'merge' || previewActive || !containerRef.current) return;
    // L3：handle 失效已在 render 期判定（seamGenToken !== rebuildToken → 本次提交即卸载 handle，
    // layout cleanup 先于本 effect 的 passive cleanup 取消在途拖拽事务），此处无需再翻状态
    const gen = rebuildToken; // 本轮创建对应的代际 token（async 期间以闭包固定）
    // 批注 6：编辑器销毁-重建时关闭内联批注区——宿主 block widget 随旧编辑器销毁，
    // 草稿锚点无法跨重建保留（进入编辑前 enterEdit 已先行关闭，此处覆盖形态/换行切换）
    closeDraft();
    const container = containerRef.current;
    let destroyed = false;
    let view: MergeView | EditorView | null = null;
    // D1：协同监听移除句柄（async 安装完成前 cleanup 触发时为 null，无监听可移除）
    let removeScrollSync: (() => void) | null = null;
    // 语义高亮在途请求（切文件/销毁/内容变化经 cleanup abort；写回后重拉前 abort 旧请求）
    let semantic: AbortController | null = null;
    void (async () => {
      const lang = await loadLanguage(path);
      if (destroyed) return;
      const s = sessionRef.current;
      const editing = editPhase === 'edit' && s !== null;
      const wrapExt = wrapOverride ? [EditorView.lineWrapping] : [];
      const langExt = lang ? [lang] : [];

      const updateListener = EditorView.updateListener.of((u) => {
        if (!u.docChanged) return;
        sessionRef.current?.onEdit(u.state.doc.toString());
        setHunkCount(getChunks(u.state)?.chunks.length ?? 0);
      });

      const viewExtensions = (side: 'old' | 'new' | 'unified'): Extension[] => [
        ...readOnlyExtensions,
        search({ top: true }),
        editorTheme,
        ...wrapExt,
        ...langExt,
        annotationCandidateExtension,
        inlineRegionExtension,
        semanticHighlightExtension,
        // 旧侧（a）不挂导航：旧侧未变更行映射本期不做（D4）；删除块在符号导航内部禁用
        ...(side === 'old'
          ? []
          : [symbolNavExtension({ onNavigate: (at) => navigateSymbolRef.current?.(at) })]),
        ...(onCreateAnnotation
          ? [
              annotationGutter((ids) => onLocateAnnotations?.(ids)),
              annotationGestures({
                unified: side === 'unified',
                side: side === 'old' ? 'old' : 'new',
                onGesture: (g) => openGesture(editorKeyOf(side), g),
                onPill: (t) => setPill(t && { ...t, editorKey: editorKeyOf(side) }),
                onPillDismiss: () =>
                  setPill((p) => (p && p.editorKey === editorKeyOf(side) ? null : p)),
                onCrossSide: () => setCrossSideHint('选区跨越两侧，请改为单侧选择。'),
              }),
            ]
          : []),
        // 纯新增行标记放最后：只读 diff 的行级装饰类，不影响上方批注/手势扩展；
        // a 侧不挂——chunk 偏移是 b 文档坐标，施到 a 文档会误标行
        ...(side === 'old' ? [] : [pureAddedLineExtension]),
      ];

      const editExtensions: Extension[] = [
        ...editableExtensions,
        search({ top: true }),
        editorTheme,
        ...wrapExt,
        ...langExt,
        semanticHighlightExtension,
        symbolNavExtension({ onNavigate: (at) => navigateSymbolRef.current?.(at) }),
        editLockCompartment.current.of(
          // F9/F18：退出或 discard 事务期间的任何重建（形态/换行/prop 变化）仍以只读锁态初始化
          exitingRef.current || discardBusyRef.current
            ? [EditorView.editable.of(false), EditorState.readOnly.of(true)]
            : [],
        ),
        updateListener,
      ];

      if (mode === 'side-by-side') {
        const mergeView = new MergeView({
          parent: container,
          a: { doc: diff.oldContent, extensions: editing ? [...readOnlyExtensions, editorTheme, ...wrapExt, ...langExt, semanticHighlightExtension] : viewExtensions('old') },
          b: editing
            ? { doc: s.latest, extensions: editExtensions }
            : { doc: diff.newContent, extensions: viewExtensions('new') },
          highlightChanges: true,
          gutter: true,
          collapseUnchanged,
          diffConfig,
        });
        view = mergeView;
        editorsRef.current = { a: mergeView.a, b: mergeView.b };
        mergeViewRef.current = mergeView;

        // D1 横向滚动协同：scrollDOM 双向 passive 监听 + clamp + 程序性 echo 抑制（不用布尔
        // guard / domEventHandlers / rAF / 比例同步；不触碰 scrollTop，不调 syncInlineHostWidth）。
        // sync = clamp + 相等短路；实际位移时把写入值记入 to 侧 pending（浏览器将异步派发 echo）。
        const sync = (from: HTMLElement, to: HTMLElement, toSide: 'a' | 'b') => {
          const next = Math.max(0, Math.min(from.scrollLeft, to.scrollWidth - to.clientWidth));
          if (to.scrollLeft === next) return; // 相等短路：两侧已对齐（回环防护之一）
          const prev = to.scrollLeft;
          to.scrollLeft = next;
          if (to.scrollLeft !== prev) pendingRef.current[toSide].add(to.scrollLeft);
        };
        // 启用态判定 MUST 先于 pending membership；禁用态兜底清空两侧在途 echo。
        // singleSided 经 ref 取实时值（存在性不进重建 deps，单侧坍缩不重建编辑器）。
        const onPaneScroll =
          (side: 'a' | 'b', other: 'a' | 'b') => () => {
            if (
              mode !== 'side-by-side' ||
              wrapOverride ||
              singleSidedRef.current ||
              state.kind !== 'merge'
            ) {
              pendingRef.current.a.clear();
              pendingRef.current.b.clear();
              return;
            }
            const pending = pendingRef.current[side];
            if (pending.has(mergeView[side].scrollDOM.scrollLeft)) {
              pending.clear(); // 程序性 echo：消费即可，MUST NOT 反向改写另一侧（同值竞态例外见 spec）
              return;
            }
            pending.clear(); // 用户事件：迟到旧 echo 已被浏览器合并/覆盖（值不匹配落入此分支）
            sync(mergeView[side].scrollDOM, mergeView[other].scrollDOM, other);
          };
        const onScrollA = onPaneScroll('a', 'b');
        const onScrollB = onPaneScroll('b', 'a');
        mergeView.a.scrollDOM.addEventListener('scroll', onScrollA, { passive: true });
        mergeView.b.scrollDOM.addEventListener('scroll', onScrollB, { passive: true });
        removeScrollSync = () => {
          mergeView.a.scrollDOM.removeEventListener('scroll', onScrollA);
          mergeView.b.scrollDOM.removeEventListener('scroll', onScrollB);
        };
      } else {
        view = new EditorView({
          parent: container,
          doc: editing ? s.latest : diff.newContent,
          extensions: [
            ...(editing ? editExtensions : viewExtensions('unified')),
            unifiedMergeView({
              // Text.of 保留旧侧行尾字符；string original 会被 merge 规范化，吞掉 CRLF（design D6）。
              original: Text.of(diff.oldContent.split('\n')),
              mergeControls: false,
              collapseUnchanged,
              diffConfig,
            }),
          ],
        });
        editorsRef.current = { u: view };
      }
      if (!editing) applyAnnotationsRef.current();
      const primary = editorsRef.current.b ?? editorsRef.current.u;
      setHunkCount(primary ? (getChunks(primary.state)?.chunks.length ?? 0) : 0);
      setHunkIndex(0);
      if (semanticTokens && canRequestSemanticTokens(diff)) {
        const runSemantic = () => {
          const next = editorsRef.current.b ?? editorsRef.current.u;
          if (!next) return;
          semantic?.abort();
          semantic = new AbortController();
          void refreshSemanticTokens({
            fetcher: semanticTokens,
            path,
            signal: semantic.signal,
            next,
            prev: editorsRef.current.a,
          });
        };
        semanticRefreshRef.current = runSemantic;
        runSemantic();
      }
      // D7：MergeView 实际创建完成后（loadLanguage await、destroyed 检查通过）应用持久化比例，
      // 校验通过才标记本轮代际就绪（handle 恢复交互）；存在性经 ref 取最新值（异步窗口内可能翻转
      // 且不触发重建）；单侧坍缩不应用；失败保持不可交互
      if (
        mergeViewRef.current &&
        !singleSidedRef.current &&
        applySplitRatio(mergeViewRef.current, ratioRef.current)
      ) {
        setSeamGenToken(gen);
      }
    })();
    return () => {
      destroyed = true;
      removeScrollSync?.();
      semantic?.abort();
      semanticRefreshRef.current = null;
      pendingRef.current.a.clear();
      pendingRef.current.b.clear();
      view?.destroy();
      editorsRef.current = {};
      mergeViewRef.current = null;
    };
    // state 为每次 render 新建对象，deps 取 kind 原始值避免无关 rerender 重建编辑器；
    // 此 deps 与上方 rebuildToken 的 memo deps 严格一致（改动须两处同步；比例 MUST NOT 进重建 deps）；
    // 编辑模式进出与 discard/restore（docEpoch）走同一销毁-重建路径；进出预览经 previewActive 短路/重建（D3）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.kind, mode, wrapOverride, diff.oldContent, diff.newContent, path, editPhase, docEpoch, previewActive]);

  // D1 启用谓词 effect（pending 清理路径之二，与创建 effect cleanup 独立）：谓词变 false 时
  // 渲染提交后无条件清空两侧在途 echo——不依赖 scroll 事件，保证「双侧→单侧→双侧（单侧期间
  // 零滚动事件）」重新启用前 pending 必为空。MUST NOT 触碰 editor 实例与监听安装：
  // 存在性不进重建 deps，单侧坍缩不触发编辑器重建；依赖渲染期 singleSided 布尔而非 ref。
  // preview 激活走创建 effect 的销毁-重建路径（previewActive 在重建 deps 中）。
  const scrollSyncEnabled =
    state.kind === 'merge' && mode === 'side-by-side' && !wrapOverride && !singleSided;
  useEffect(() => {
    if (scrollSyncEnabled) return;
    pendingRef.current.a.clear();
    pendingRef.current.b.clear();
  }, [scrollSyncEnabled]);

  const editStatusText = (s: EditSession | null): string => {
    if (!s) return '';
    switch (s.status) {
      case 'saving':
        return '保存中…';
      case 'pending':
        return '待保存…';
      case 'blocked':
        return '保存已暂停';
      default:
        return '已保存';
    }
  };

  return (
    <div className="diff-view" ref={wrapRef}>
      {modeChanged && (
        <div className="alert-bar alert-info">
          权限/类型变更：{diff.oldMode} → {diff.newMode}
        </div>
      )}
      {diff.truncated && (
        <div className="alert-bar alert-notice">内容过大，已被服务端截断。</div>
      )}
      {state.kind === 'gitlink' && (
        <div className="empty">
          子模块（gitlink）变更，不支持内容 diff。
          <div className="diff-gitlink mono">
            <span>{diff.oldContent || '（空）'}</span>
            <span>→</span>
            <span>{diff.newContent || '（空）'}</span>
          </div>
          {gate.reason && <div className="edit-gate-note">不可编辑：{gate.reason}</div>}
        </div>
      )}
      {state.kind === 'message' && (
        <div className="empty">
          {state.text}
          {gate.reason && <div className="edit-gate-note">不可编辑：{gate.reason}</div>}
        </div>
      )}
      {state.kind === 'merge' && (
        <>
          <div className="diff-toolbar">
            {/* D3：开关出现条件 = canPreview；aria-pressed = previewActive */}
            {canPreview && (
              <button
                type="button"
                className="btn btn-small btn-ghost"
                aria-pressed={previewActive}
                onClick={togglePreview}
              >
                预览
              </button>
            )}
            {/* D3：预览态工具栏仅保留「预览」开关，不显示单列/并排/换行与编辑相关控件 */}
            {!previewActive && (
              <>
                <button
                  type="button"
                  className="btn btn-small btn-ghost"
                  aria-pressed={mode === 'unified'}
                  disabled={exiting || discardBusy}
                  onClick={() => onModeChange('unified')}
                >
                  单列
                </button>
                <button
                  type="button"
                  className="btn btn-small btn-ghost"
                  aria-pressed={mode === 'side-by-side'}
                  disabled={exiting || discardBusy}
                  onClick={() => onModeChange('side-by-side')}
                >
                  并排
                </button>
                <button
                  type="button"
                  className="btn btn-small btn-ghost"
                  aria-pressed={wrapOverride}
                  disabled={exiting || discardBusy}
                  onClick={() => onWrapChange(!wrapOverride)}
                >
                  换行
                </button>
                <span className="header-spacer" />
                {hunkCount > 0 && (
                  <>
                    <button
                      type="button"
                      className="btn btn-small btn-ghost"
                      aria-label="上一处变更"
                      onClick={() => jumpHunk(-1)}
                    >
                      ↑
                    </button>
                    <span className="diff-hunk-pos mono">
                      {Math.min(hunkIndex, hunkCount)}/{hunkCount}
                    </span>
                    <button
                      type="button"
                      className="btn btn-small btn-ghost"
                      aria-label="下一处变更"
                      onClick={() => jumpHunk(1)}
                    >
                      ↓
                    </button>
                  </>
                )}
                <button type="button" className="btn btn-small btn-ghost" onClick={openSearch}>
                  搜索
                </button>
                {editIO && editPhase === 'view' && !gate.ok && (
                  <button
                    type="button"
                    className="btn btn-small btn-ghost"
                    disabled
                    title={gate.reason}
                  >
                    编辑
                  </button>
                )}
                {/* F7：仅 eligible 提供编辑命令；denied 不提供命令（原因见下方提示条） */}
                {editIO && editPhase === 'view' && gate.ok && eligibility === 'eligible' && (
                  <button
                    type="button"
                    className="btn btn-small btn-ghost"
                    title="直接编辑工作区文件"
                    onClick={enterEdit}
                  >
                    编辑
                  </button>
                )}
                {editIO && editPhase === 'view' && gate.ok && eligibility === 'checking' && (
                  <button type="button" className="btn btn-small btn-ghost" disabled>
                    检查中…
                  </button>
                )}
                {editIO && editPhase === 'view' && gate.ok && eligibility === 'error' && (
                  <button
                    type="button"
                    className="btn btn-small btn-ghost"
                    title={enterError}
                    onClick={() => void checkEligibility()}
                  >
                    重试
                  </button>
                )}
              </>
            )}
            {editPhase === 'edit' && session && (
              <>
                <span className="edit-status">
                  {exiting ? '退出中…' : editStatusText(session)}
                </span>
                {!restoreArmed ? (
                  <button
                    type="button"
                    className="btn btn-small btn-ghost"
                    disabled={exiting || discardBusy}
                    title="恢复到本次编辑会话开始前的内容（仅本次会话内有效）"
                    onClick={() => setRestoreArmed(true)}
                  >
                    还原我的改动
                  </button>
                ) : (
                  <>
                    <span className="edit-restore-confirm">还原到进入编辑前的内容？</span>
                    <button
                      type="button"
                      className="btn btn-small"
                      disabled={restoreBusy || exiting || discardBusy}
                      onClick={() => void restoreSnapshot()}
                    >
                      {restoreBusy ? '还原中…' : '确认还原'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-small btn-ghost"
                      disabled={exiting || discardBusy}
                      onClick={() => setRestoreArmed(false)}
                    >
                      取消
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="btn btn-small btn-ghost"
                  disabled={exiting || discardBusy}
                  onClick={() => void exitEdit()}
                >
                  {exiting ? '退出中…' : '退出编辑'}
                </button>
              </>
            )}
            {!previewActive && editIO && editPhase === 'view' && !gate.ok && (
              <span className="edit-gate-reason">{gate.reason}</span>
            )}
          </div>
          {deniedReason && editPhase === 'view' && !previewActive && (
            <div className="alert-bar alert-notice">
              <span>不可编辑：{deniedReason}</span>
            </div>
          )}
          {enterError && editPhase === 'view' && !previewActive && (
            <div className="alert-bar alert-notice">
              <span>进入编辑失败：{enterError}（可直接重试）</span>
            </div>
          )}
          {exitError && editPhase === 'edit' && (
            <div className="alert-bar alert-error">
              <span>{exitError}</span>
            </div>
          )}
          {crossSideHint && editPhase === 'view' && !previewActive && (
            <div className="alert-bar alert-notice">
              <span>{crossSideHint}</span>
            </div>
          )}
          {editPhase === 'edit' && agentBusy && (
            <div className="alert-bar alert-warn">
              <span>agent 正在修改代码，你的保存可能因冲突被拒。</span>
            </div>
          )}
          {editPhase === 'edit' && session?.status === 'blocked' && (
            <div className="alert-bar alert-error edit-conflict-bar">
              <span>{session.blockedReason}</span>
              <span className="edit-conflict-actions">
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={discardBusy}
                  onClick={() => void retrySave()}
                >
                  重试保存
                </button>
                <button
                  type="button"
                  className="btn btn-small btn-ghost"
                  disabled={discardBusy}
                  onClick={() => void discardChanges()}
                >
                  {discardBusy ? '放弃中…' : '放弃本地改动'}
                </button>
              </span>
            </div>
          )}
          {previewActive && blockError && (
            <div className="alert-bar alert-error">
              <span>{blockError}</span>
            </div>
          )}
          {previewActive ? (
            // D5/D6：预览激活时替代 CodeMirror 容器（容器分支不渲染，编辑器创建 effect 短路）；
            // 每侧独立 ErrorBoundary 失败隔离，边界 key 以本侧 content 为 reset identity——
            // 仅本侧内容变化时重挂本侧边界重试（逐侧隔离，未变化侧不重试、图片失败登记不丢失）；
            // 切回源码再进入预览 = 卸载重挂、切换文件 = 组件重挂载，二者整体重置。
            // D8：批注数据/草稿状态 owner 为本组件，MarkdownPreview 只做受控渲染；
            // F2：过滤后的 annotations 与回调经 useMemo/useCallback 稳定引用
            <div className="md-diff">
              {previewSides.map((s) => (
                <section key={s.side} className="md-diff-pane">
                  <div className="md-diff-pane-label">{s.label}</div>
                  <PreviewErrorBoundary key={`${s.side}:${s.content}`}>
                    <MarkdownPreview
                      content={s.content}
                      side={onCreateAnnotation || onLocateAnnotations ? s.side : undefined}
                      annotations={previewAnnotations}
                      draft={
                        blockDraft && blockDraft.side === s.side
                          ? {
                              startLine: blockDraft.startLine,
                              endLine: blockDraft.endLine,
                              comment: blockComment,
                            }
                          : null
                      }
                      onAnnotateBlock={
                        onCreateAnnotation ? openBlockDraftFor[s.side] : undefined
                      }
                      onDraftCommentChange={setBlockComment}
                      onSubmitDraft={submitBlockDraft}
                      onCancelDraft={closeBlockDraft}
                      onLocateAnnotations={onLocateAnnotations}
                    />
                  </PreviewErrorBoundary>
                </section>
              ))}
            </div>
          ) : (
            <div
              ref={containerRef}
              className={collapseSide ? `diff-editor diff-collapse-${collapseSide}` : 'diff-editor'}
            >
              {/* D7：中缝拖宽把手——绝对定位于比例处（left = ratio × 容器内容盒宽）；
                  仅当前轮代际 token 就绪时渲染（异步创建窗口/单侧坍缩/预览/校验失败均不渲染） */}
              {ratioEnabled && seamGenToken === rebuildToken && (
                <ResizeHandle
                  mode="ratio"
                  value={ratio.value}
                  min={0.2}
                  max={0.8}
                  containerWidth={editorWidth}
                  onDrag={ratio.setSize}
                  onCommit={commitRatio}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: `calc(${(ratio.value * 100).toFixed(2)}% - 3px)`,
                    zIndex: 30,
                  }}
                />
              )}
              {pill && !draft && (
                <AnnotationPill
                  view={editorsRef.current[pill.editorKey]}
                  trigger={pill}
                  onActivate={() =>
                    openGesture(pill.editorKey, {
                      side: pill.side,
                      startLine: pill.startLine,
                      endLine: pill.endLine,
                    })
                  }
                  onDismiss={dismissPill}
                />
              )}
            </div>
          )}
          {/* 批注 6：内联批注区（参考 GitLab 变更评论）——portal 挂进 CM block widget 宿主，
              在该侧最后选中行下方切开，随编辑器滚动，无悬浮浮层；D4：仅在非预览激活时显示 */}
          {draft &&
            editPhase === 'view' &&
            !previewActive &&
            createPortal(
              <div
                className="ann-inline"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') closeDraft();
                }}
              >
                <div className="ann-inline-head">
                  <span className="ann-inline-title">发布评论</span>
                  <span className="ann-inline-side">
                    {draft.side === 'old' ? '旧侧' : '新侧'}
                  </span>
                </div>
                <textarea
                  className="input ann-inline-input"
                  autoFocus
                  rows={3}
                  placeholder="添加此更改的上下文"
                  value={draftComment}
                  onChange={(e) => setDraftComment(e.target.value)}
                  onKeyDown={(e) => {
                    // 批注 4：⌘/Ctrl+Enter 快速提交（与点击同语义，空评论仍丢弃）；Esc 由外层关闭
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      void submitDraft();
                    }
                  }}
                />
                {draftError && <div className="error-line">{draftError}</div>}
                <div className="ann-inline-actions">
                  <span className="ann-inline-range">
                    第 {draft.startLine}
                    {draft.endLine > draft.startLine ? `-${draft.endLine}` : ''} 行
                  </span>
                  <span className="ann-inline-hint">⌘/Ctrl+Enter 提交 · Esc 取消</span>
                  <button
                    type="button"
                    className="btn btn-small btn-ghost"
                    onClick={closeDraft}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-small btn-primary"
                    disabled={draftBusy}
                    onClick={() => void submitDraft()}
                  >
                    {draftBusy ? '发布中…' : '发布评论'}
                  </button>
                </div>
              </div>,
              draft.host,
            )}
        </>
      )}
    </div>
  );
}
