import { lazy, Suspense, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { api, ApiError } from '../api';
import { useMediaQuery } from '../hooks';
import type {
  Annotation,
  AnnotationCreateInput,
  GitDiffResult,
  GitFileEntry,
  GitStatus,
  HumanOp,
  LspNavigateResponse,
  LspNavLocation,
  LspNavSymbolKind,
  ReviewScope,
  SubmissionStatus,
  SubmitCapability,
} from '../types';
import type { DiffViewMode } from './diff/DiffViewer';
import type { SymbolPosition } from './editor/symbol-nav';
import type { ReadOnlyLocate } from './editor/ReadOnlyFileView';
import { NavUsagesPopup } from './nav/NavUsagesPopup';
import { NavExternalCard } from './nav/NavExternalCard';
import { LspStatusBadge } from './nav/LspStatusBadge';
import { openExternalUri, resolveExternalOpenUri } from './nav/nav-external';
import {
  originFrame,
  popNavFrame,
  pushNavFrame,
  type NavFrame,
} from './nav/nav-stack';
import { BranchIcon, SidebarCollapseIcon, SidebarExpandIcon } from '../icons';
import { FileTypeIcon, FolderTreeIcon } from '../file-icons';
import { ResizeHandle, usePersistedSize } from './resize';
import { ReviewPanel } from './ReviewPanel';
import {
  buildFileTree,
  collectRows,
  compareBytewise,
  DEFAULT_REVIEW_UI,
  ignorePrefill,
  isPending,
  isReviewIgnored,
  planCascade,
  readReviewUi,
  REVIEW_UI_WRITE_DEBOUNCE_MS,
  writeReviewUi,
  type ReviewFilter,
  type ReviewUiState,
  type TreeItem,
} from './git-review-ui';
import { ReviewIgnoreEditor } from './ReviewIgnoreEditor';
import { baseRefShortName } from '../pages/workbench-branch';
import { retryTaskBusy } from '../task-busy-retry';
import { writeTextToClipboard } from '../clipboard';

// 编辑器代码（CodeMirror 及语言包）整 chunk 懒加载，与主 bundle 分离（design D8）。
const DiffViewerLazy = lazy(() => import('./diff/DiffViewer'));
// 浏览模式只读文件视图同样懒加载（CodeMirror 与主 bundle 分离）
const ReadOnlyFileViewLazy = lazy(() => import('./editor/ReadOnlyFileView'));

const REVIEW_TITLE = {
  unreviewed: '未审',
  reviewed: '已审',
  outdated: '已变更·需重审',
} as const;

/** 头部路径点击复制后的「已复制」/「复制失败」反馈时长。 */
const PATH_COPY_FLASH_MS = 1200;
const VIEW_LABEL: Record<ReviewScope, string> = { task: '任务', working: '工作区', master: 'master' };
const VIEW_TITLE: Record<ReviewScope, string> = {
  task: '任务变更：merge-base 以来的全部任务产物',
  working: '未提交：HEAD 与工作区之间的增量',
  master: 'master 对比：当前工作区相对 master/main 基线',
};
const MASTER_UNAVAILABLE_TIP = '仓库无 master/main 分支';
const COMMIT_NOTICE = '请检查并提交当前改动。';
/** 「同步给 AI」提交结果文案（按创建响应的 submission 状态区分，契约 §5.4）。 */
const SYNC_SUBMIT_TEXT: Record<SubmissionStatus, string> = {
  queued: '已排队，等待发送给 AI',
  sending: '正在发送给 AI',
  sent: '已发送给 AI',
  failed: '发送失败，可在提交历史中重试',
  delivery_unknown: '投递结果未知，需人工判断，不会自动重投',
};

/** 侧栏模式（review-mode P0 §3.4）：变更（审阅列表）与浏览（全仓只读树）。 */
type GitSideMode = 'changes' | 'browse';

/** 浏览模式当前打开的只读文件：读取期 / 可展示 / 不可展示（按 git/file 拒绝语义降级）。 */
type BrowseFile =
  | { path: string; state: 'loading' }
  | { path: string; state: 'ready'; content: string }
  | { path: string; state: 'unavailable'; reason: string };

/** 符号导航用法弹窗状态：frame 为跳转来源（选中条目时入栈），path/at 用于过滤开关重新请求。 */
type NavPopupState = {
  frame: NavFrame;
  path: string;
  at: SymbolPosition;
  references: LspNavLocation[];
  symbolKind?: LspNavSymbolKind;
  includeTests: boolean;
  includeGenerated: boolean;
  excludedTestCount: number;
  excludedGeneratedCount: number;
  truncated: boolean;
  loading: boolean;
};

/** 导航提示（语义索引准备中 / 编辑未保存已取消等）自动收起时长。 */
const NAV_HINT_MS = 2500;

type CascadePlan = { name: string; scope: ReviewScope; targets: string[]; skipped: number };
type DiscardTarget = { path: string; committedAhead: boolean };

/** 折叠集合切换（返回新 Set，不修改入参）。 */
function toggledSet(prev: Set<string>, key: string): Set<string> {
  const next = new Set(prev);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** 路径的祖先目录 key 链（与 buildFileTree 的目录 key 一致）：a/b/c.ts → ['a', 'a/b']。 */
function ancestorDirKeys(path: string): string[] {
  const dirs = path.split('/').slice(0, -1);
  return dirs.map((_, i) => dirs.slice(0, i + 1).join('/'));
}

/** 待审列表中盖章文件的下一个目标：优先之后第一个，否则之前最近一个；无其他待审则 null。
 *  list 为待审视图（已过滤已审，outdated 计入）。 */
function nextPendingPath(list: GitFileEntry[], path: string): string | null {
  const i = list.findIndex((r) => r.path === path);
  if (i === -1) return null;
  if (i + 1 < list.length) return list[i + 1].path;
  return i > 0 ? list[i - 1].path : null;
}

/** 头部文件路径：点击复制完整仓库相对路径；反馈文案替换路径本身，PATH_COPY_FLASH_MS 后恢复。 */
function CopyablePath({ path }: { path: string }) {
  const [flash, setFlash] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (timer.current !== undefined) clearTimeout(timer.current);
    };
  }, []);
  const flashText = (msg: string) => {
    if (!aliveRef.current) return;
    setFlash(msg);
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = setTimeout(() => setFlash(''), PATH_COPY_FLASH_MS);
  };
  const copy = () => {
    void writeTextToClipboard(path).then(
      () => flashText('已复制'),
      () => flashText('复制失败'),
    );
  };
  return (
    <button type="button" className="git-diff-path" title={path} onClick={copy}>
      {flash || path}
    </button>
  );
}

function ReviewModal({
  title,
  onClose,
  actions,
  children,
}: {
  title: string;
  onClose: () => void;
  /** 缺省时由内容自带操作区（如共享屏蔽编辑器）。 */
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title">{title}</div>
        <div className="modal-body">{children}</div>
        {actions && <div className="modal-actions">{actions}</div>}
      </div>
    </div>
  );
}

/** 任务工作台 git 面板（契约 §6）：审阅工作台——二维正交分段（变更|浏览 × 任务变更|未提交）、
 *  单一 diff 状态机、批注/编辑沿用、阅读现场持久化、人类改动同步与撤销、文件屏蔽规则。
 *  任务代际栅栏（P1-5）：taskID/projectID 变化即递增 genRef，所有异步回包写状态前校验。 */
export function GitPanel({
  taskID,
  projectID = '',
  active,
  agentBusy = false,
}: {
  taskID: string;
  /** 任务所属项目（屏蔽规则按项目作用域存取）；空串时屏蔽入口隐藏。 */
  projectID?: string;
  active: boolean;
  /** agent 会话 busy/retry（design D6 编辑警告横幅）。 */
  agentBusy?: boolean;
}) {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [loadError, setLoadError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [opError, setOpError] = useState(''); // git stderr 原样透传，保留换行
  const [opResult, setOpResult] = useState('');
  // ---- 视图与阅读现场（契约 §2.1/§6）：viewRef 在赋值点与 state 同步（X5 单写源） ----
  const [view, setView] = useState<ReviewScope>(DEFAULT_REVIEW_UI.view);
  const viewRef = useRef<ReviewScope>(DEFAULT_REVIEW_UI.view);
  const [filter, setFilter] = useState<ReviewFilter>(DEFAULT_REVIEW_UI.filter);
  // master 基线可用性（契约 M1.2）：由 status 响应字段 masterAvailable 驱动；
  // 收到 view=master 的 invalid_state（基线在两次请求之间消失的竞态）时同样置为不可用
  const [masterAvailable, setMasterAvailable] = useState(true);
  const [listForm, setListForm] = useState<'flat' | 'tree'>('flat');
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());
  // 待应用的持久化现场：首次 status 成功后消费；未消费前不写回，避免默认值覆盖已存现场
  const pendingRestoreRef = useRef<ReviewUiState | null>(null);
  const [uiRestored, setUiRestored] = useState(false);
  // ---- 单一 diff 状态机（契约 §6）：selFile/diff/diffReqSeq/diffLoading ----
  const [selFile, setSelFile] = useState<string | null>(null);
  const selFileRef = useRef<string | null>(null);
  const [diff, setDiff] = useState<GitDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [pendingDiff, setPendingDiff] = useState<GitDiffResult | null>(null);
  // diff 请求序号：仅最新请求可写 diff/diffError/diffLoading（I2 乱序防护）
  const diffReqSeq = useRef(0);
  // 用户 diff 形态选择（DR1）：null = 未选择（按视口默认）；跨文件切换与 resize 保留，面板卸载丢弃。
  const [modeOverride, setModeOverride] = useState<DiffViewMode | null>(null);
  // 换行开关：默认关（代码行默认 MUST NOT 折行）；生命周期与 modeOverride 一致。
  const [wrapOverride, setWrapOverride] = useState(false);
  // 批注 3：编辑/查看模式偏好提升到文件 key 之外——切文件保持模式（新文件经完整资格预取/门禁）
  const [editModePreferred, setEditModePreferred] = useState(false);
  // 批注/提交能力/列表定位高亮
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [capability, setCapability] = useState<SubmitCapability>({ state: 'unknown', reason: '' });
  const [highlightIDs, setHighlightIDs] = useState<Set<string>>(new Set());
  // 编辑模式离开守卫（DiffViewer 注册）：切换文件/视图消失前 flush 并等待在途写；阻塞未解决 → 拒绝
  const leaveGuard = useRef<(() => Promise<boolean>) | null>(null);
  // 文件列表请求序号：仅最新 status 响应可写入（视图快速切换防乱序）
  const statusSeqRef = useRef(0);
  // 任务代际（P1-5）：taskID+projectID 变化即递增；异步回包仅在发起代际仍为当前代际时写状态
  const genRef = useRef(0);
  const isCurrent = (gen: number) => gen === genRef.current;
  // D6：文件面板宽度持久化（ocdeck:git-side-width，int px ∈ [240,600]，默认 340）+
  // 收起态（会话内 useState 不持久化；≤1024px 堆叠态收起偏好不生效，返回桌面恢复）
  const gitSide = usePersistedSize('ocdeck:git-side-width', 340, 240, 600, true);
  const [gitSideCollapsed, setGitSideCollapsed] = useState(false);
  const narrow = useMediaQuery('(max-width: 1024px)');
  const sideCollapsed = gitSideCollapsed && !narrow;
  // ---- 人类改动（契约 §5.4）与屏蔽规则（契约 §2.5） ----
  const [humanOps, setHumanOps] = useState<HumanOp[]>([]);
  const [humanOpsModal, setHumanOpsModal] = useState<'preview' | 'ignore' | null>(null);
  // 「同步给 AI」在途标记：创建 submission 响应前禁用按钮，防重复点击
  const [syncing, setSyncing] = useState(false);
  // 屏蔽规则（契约 §2.5 + M4 修订）：全局与项目级分别持有，展示层过滤取并集；列表过滤已由服务端完成
  const [globalIgnore, setGlobalIgnore] = useState<string[]>([]);
  const [projectIgnore, setProjectIgnore] = useState<string[]>([]);
  // 屏蔽规则弹窗（非 null = 打开；prefill 为行级「屏蔽此文件模式…」预填）
  const [ignoreOpen, setIgnoreOpen] = useState<{ prefill: string } | null>(null);
  // ---- 浏览模式（review-mode P0 §3.4）：全仓路径列表、会话级目录折叠、只读文件 ----
  const [sideMode, setSideMode] = useState<GitSideMode>('changes');
  const [browseFiles, setBrowseFiles] = useState<string[] | null>(null);
  const [browseListLoading, setBrowseListLoading] = useState(false);
  const [browseListError, setBrowseListError] = useState('');
  const [browseCollapsed, setBrowseCollapsed] = useState<Set<string>>(new Set());
  const [browseFile, setBrowseFile] = useState<BrowseFile | null>(null);
  const browseListSeqRef = useRef(0);
  const browseFileSeqRef = useRef(0);
  // 只读文件读取串行链：前一读取 settle 后才发下一个，减少 git/file 锁互斥冲突
  const browseFileChainRef = useRef<Promise<void>>(Promise.resolve());
  // 变更→浏览定位：切换时记下选中路径，列表 ready 后消费；reveal 为已定位、待滚动到可见的路径
  const browseLocateRef = useRef<string | null>(null);
  const [browseReveal, setBrowseReveal] = useState<string | null>(null);
  const browseActiveRef = useRef<HTMLDivElement | null>(null);
  // ---- 符号导航（Cmd+Click）：内存栈（栈顶=最近跳转来源，切任务清空）、浏览落点、用法弹窗、库外卡片 ----
  const navStackRef = useRef<NavFrame[]>([]);
  const navSeqRef = useRef(0);
  const navLocSeqRef = useRef(0);
  const [browseLocate, setBrowseLocate] = useState<(ReadOnlyLocate & { path: string }) | null>(null);
  const [navPopup, setNavPopup] = useState<NavPopupState | null>(null);
  const [navExternal, setNavExternal] = useState<{ path: string; line: number; hover?: string } | null>(null);
  const [navHint, setNavHint] = useState('');
  // navigate 请求每完成一次递增，驱动 LSP 状态灯立即补拉（不等 5s 轮询）
  const [lspRefreshSeq, setLspRefreshSeq] = useState(0);
  // 工具栏 / 文件行 / 目录的溢出菜单与弹窗
  const [toolMenu, setToolMenu] = useState(false);
  const [fileMenu, setFileMenu] = useState<string | null>(null);
  const [dirMenu, setDirMenu] = useState<string | null>(null);
  const [cascade, setCascade] = useState<CascadePlan | null>(null);
  const [discard, setDiscard] = useState<DiscardTarget | null>(null);
  const [closingConfirm, setClosingConfirm] = useState(false);

  const loadAnnotations = async () => {
    const gen = genRef.current;
    try {
      const r = await api.listAnnotations(taskID);
      if (!isCurrent(gen)) return;
      setAnnotations(r.annotations);
      setCapability(r.submitCapability);
    } catch {
      /* 批注列表失败不阻断 git 面板 */
    }
  };

  const loadHumanOps = async () => {
    const gen = genRef.current;
    try {
      const r = await api.gitHumanOps(taskID);
      if (!isCurrent(gen)) return;
      setHumanOps(r.ops);
    } catch {
      /* 人类改动明细失败不阻断 git 面板 */
    }
  };

  const loadIgnore = async () => {
    const gen = genRef.current;
    try {
      const g = await api.getGlobalReviewIgnore();
      const p = projectID ? await api.getReviewIgnore(projectID) : null;
      if (!isCurrent(gen)) return;
      setGlobalIgnore(g.patterns);
      setProjectIgnore(p?.patterns ?? []);
    } catch {
      /* 屏蔽规则失败不阻断 git 面板 */
    }
  };

  /** 单文件 diff 请求（不经离开守卫）：新请求使旧响应失效，loading 由最新请求清理。 */
  const requestDiff = async (path: string) => {
    const reqID = ++diffReqSeq.current;
    selFileRef.current = path;
    setSelFile(path);
    setDiff(null);
    setPendingDiff(null);
    setDiffError('');
    setDiffLoading(true);
    try {
      const result = await retryTaskBusy(
        () => api.gitDiff(taskID, path, viewRef.current),
        () => reqID === diffReqSeq.current,
      );
      if (reqID !== diffReqSeq.current) return;
      setDiff(result);
    } catch (err) {
      if (reqID !== diffReqSeq.current) return;
      setDiffError(err instanceof ApiError ? err.message : '加载 diff 失败');
    } finally {
      if (reqID === diffReqSeq.current) setDiffLoading(false);
    }
  };

  /** 清空选中与 diff：同时使在途 diff 请求失效（否则旧视图响应会写入隐藏块）。 */
  const clearSelection = () => {
    diffReqSeq.current++;
    selFileRef.current = null;
    setSelFile(null);
    setDiff(null);
    setPendingDiff(null);
    setDiffError('');
    setDiffLoading(false);
  };

  const openDiff = async (path: string) => {
    const gen = genRef.current;
    // 编辑模式离开守卫：flush 并等待在途写；冲突阻塞未解决时拒绝切换（D5 前端写协议）
    if (leaveGuard.current && !(await leaveGuard.current())) return;
    if (!isCurrent(gen)) return;
    await requestDiff(path);
  };

  const loadStatus = async (silent = false) => {
    if (!silent) setRefreshing(true);
    const seq = ++statusSeqRef.current;
    try {
      const s = await api.gitStatus(taskID, viewRef.current);
      if (seq !== statusSeqRef.current) return;
      setStatus(s);
      setMasterAvailable(s.masterAvailable);
      setLoadError('');
      void loadHumanOps();
      // 选中文件已消失时清掉 diff 视图。F11：清除前必须过同一离开事务（flush + 等待在途写），
      // 否则 debounce 内最新文本静默丢失；阻塞未解决时保留视图，由冲突横幅引导用户处理。
      const cur = selFileRef.current;
      if (cur && !s.files.some((f) => f.path === cur)) {
        const guardOk = leaveGuard.current ? await leaveGuard.current() : true;
        if (guardOk && seq === statusSeqRef.current) clearSelection();
      }
      // 阅读现场恢复（契约 §6）：首次成功加载后消费一次；选中文件仍在当前视图列表才恢复并打开
      const pending = pendingRestoreRef.current;
      if (pending) {
        pendingRestoreRef.current = null;
        setUiRestored(true);
        if (pending.selectedPath && s.files.some((f) => f.path === pending.selectedPath)) {
          void requestDiff(pending.selectedPath);
        }
      }
    } catch (err) {
      if (seq !== statusSeqRef.current) return;
      if (viewRef.current === 'master' && err instanceof ApiError && err.code === 'invalid_state') {
        // 基线不可解析：缓存为不可用并回落任务变更（选中与 diff 原样保留，由调用方按视图重取）
        setMasterAvailable(false);
        viewRef.current = 'task';
        setView('task');
        await loadStatus(silent);
        return;
      }
      setLoadError(err instanceof ApiError ? err.message : '加载 git 状态失败');
    } finally {
      if (!silent && seq === statusSeqRef.current) setRefreshing(false);
    }
  };

  // 任务/项目代际切换（P1-5）：递增代际并使所有在途序号失效，清空任务级状态；
  // 读取该任务的阅读现场作为待恢复态（恢复前不写回）。须先于激活加载声明。
  useEffect(() => {
    genRef.current += 1;
    statusSeqRef.current += 1;
    browseListSeqRef.current += 1;
    browseFileSeqRef.current += 1;
    diffReqSeq.current += 1;
    selFileRef.current = null;
    setSelFile(null);
    setDiff(null);
    setPendingDiff(null);
    setDiffError('');
    setDiffLoading(false);
    setStatus(null);
    setLoadError('');
    setRefreshing(false);
    setMasterAvailable(true);
    setOpError('');
    setOpResult('');
    setAnnotations([]);
    setCapability({ state: 'unknown', reason: '' });
    setHighlightIDs(new Set());
    setHumanOps([]);
    setHumanOpsModal(null);
    setSyncing(false);
    setGlobalIgnore([]);
    setProjectIgnore([]);
    setIgnoreOpen(null);
    setCascade(null);
    setDiscard(null);
    setClosingConfirm(false);
    setFileMenu(null);
    setDirMenu(null);
    setToolMenu(false);
    setBrowseFiles(null);
    setBrowseListLoading(false);
    setBrowseListError('');
    setBrowseFile(null);
    browseLocateRef.current = null;
    setBrowseReveal(null);
    navStackRef.current = [];
    navSeqRef.current += 1;
    setBrowseLocate(null);
    setNavPopup(null);
    setNavExternal(null);
    setNavHint('');
    setSideMode('changes');

    const saved = readReviewUi(taskID);
    pendingRestoreRef.current = saved;
    setUiRestored(false);
    viewRef.current = saved.view;
    setView(saved.view);
    setFilter(saved.filter);
    setCollapsedDirs(new Set(saved.collapsedDirs));
    setBrowseCollapsed(new Set(saved.browseCollapsedDirs));
  }, [taskID, projectID]);

  // 面板激活时加载一次；不做自动轮询，避免打断阅读
  useEffect(() => {
    if (active) {
      void loadStatus();
      void loadAnnotations();
      void loadIgnore();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, taskID, projectID]);

  // 阅读现场防抖写入（契约 §6）：恢复完成后（含恢复本身触发的一次写回，用于清除已消失的选中），
  // 任一值变化 300ms 内只写最后一次
  useEffect(() => {
    if (!uiRestored) return;
    const timer = setTimeout(() => {
      writeReviewUi(taskID, {
        view,
        filter,
        selectedPath: selFile,
        collapsedDirs: [...collapsedDirs],
        browseCollapsedDirs: [...browseCollapsed],
      });
    }, REVIEW_UI_WRITE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [uiRestored, taskID, view, filter, selFile, collapsedDirs, browseCollapsed]);

  // diff 头部钉顶后，工具栏 sticky 的 top 取头部实际高度（路径可能折行，不能写死）
  const diffHeadRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const head = diffHeadRef.current;
    if (!head?.parentElement) return;
    const wrap = head.parentElement;
    const sync = () => wrap.style.setProperty('--git-diff-head-h', `${head.offsetHeight}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(head);
    return () => observer.disconnect();
  }, [selFile]);

  // 用户主动操作上报（idle-reminder-user-activity D4）：在区域容器捕获阶段集中监听，
  // 嵌套组件（ReviewPanel/DiffViewer）手势天然复用同一入口；自动加载/刷新请求与
  // 程序滚动（scroll 事件）不产生这些事件、不计为主动操作。wheel/touchmove 用 passive
  // 监听，MUST NOT 阻止默认滚动。
  const panelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    // DR4（design D6）：六类手势共用 leading+trailing 节流，2s 窗口。
    const WINDOW_MS = 2000;
    let lastSentAt = -Infinity; // 单调时钟（performance.now()）；发送即计入窗口（含失败）
    let pending: string | null = null; // 冷却期内首个手势的 taskID
    let timer: ReturnType<typeof setTimeout> | null = null;

    const send = (id: string) => {
      lastSentAt = performance.now();
      api.reportActivity(id); // fire-and-forget：失败不排队、不重放（D6 规则 6）
    };

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    // 尽力补报冷却期积累的手势后清理定时器；无 pending 不发送（D6 规则 5）
    const flushPending = () => {
      clearTimer();
      if (pending === null) return;
      const id = pending;
      pending = null;
      send(id);
    };

    // 页面进入 hidden：定时器可能被浏览器暂停，立即尽力补报
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushPending();
    };

    const report = (event: Event) => {
      // 仅可信事件（isTrusted=true，真实用户输入）上报；程序派发的 click/input 等
      // isTrusted=false，MUST NOT 计为主动操作，也不改变节流状态（D6 规则 1）。
      if (!event.isTrusted) return;
      const now = performance.now();
      if (now - lastSentAt >= WINDOW_MS) {
        // leading：距上次发送已满 2s 的手势立即发送；滞留 pending 被本次发送覆盖
        clearTimer();
        pending = null;
        send(taskID);
        return;
      }
      // trailing：冷却期内仅首个手势置 pending，按原定时刻补报；后续手势不推迟（D6 规则 3）
      if (pending !== null) return;
      pending = taskID;
      timer = setTimeout(() => {
        timer = null;
        const id = pending;
        pending = null;
        if (id !== null) send(id);
      }, lastSentAt + WINDOW_MS - now);
    };

    const gestureTypes = ['click', 'keydown', 'input', 'touchstart'] as const;
    const passiveTypes = ['wheel', 'touchmove'] as const;
    for (const type of gestureTypes) el.addEventListener(type, report, { capture: true });
    for (const type of passiveTypes) {
      el.addEventListener(type, report, { capture: true, passive: true });
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      for (const type of gestureTypes) el.removeEventListener(type, report, { capture: true });
      for (const type of passiveTypes) {
        el.removeEventListener(type, report, { capture: true });
      }
      document.removeEventListener('visibilitychange', onVisibilityChange);
      flushPending(); // 任务切换/卸载：尽力补报 pending（归属手势发生时的 taskID，不串报）
    };
  }, [taskID]);

  /** 退出编辑模式前刷新当前视图的原始 diff（F3：查看模式与批注快照不得停留在编辑前内容）。
   *  走 gitDiff 端点拿原始侧内容，MUST NOT 用编辑 GET 的规范化文本替代。失败抛错由调用方决定。 */
  const refreshDiff = async () => {
    const gen = genRef.current;
    const cur = selFileRef.current;
    if (!cur) return;
    // 同 openDiff：本请求是最新序号时由它负责清理 loading（它可能接管了在途的 openDiff）
    const reqID = ++diffReqSeq.current;
    try {
      const result = await api.gitDiff(taskID, cur, viewRef.current);
      if (reqID !== diffReqSeq.current || !isCurrent(gen)) return;
      setDiff(result);
      setPendingDiff(null);
    } finally {
      if (reqID === diffReqSeq.current) setDiffLoading(false);
    }
  };

  /** 审阅标记后的状态刷新（契约 §3.1/§3.2）：文件列表 + 当前已打开 diff 的 reviewState/fingerprint。 */
  const refreshReview = async () => {
    const gen = genRef.current;
    await loadStatus();
    if (!isCurrent(gen)) return;
    if (selFileRef.current) {
      try {
        await refreshDiff();
      } catch (err) {
        if (isCurrent(gen)) setOpError(err instanceof ApiError ? err.message : '刷新 diff 失败');
      }
    }
  };

  /** diff 头部「标记已审」（契约 §3.2）：reviewed 态取消；其余态盖章并携带打开时的 fingerprint，409 刷新并提示。
   *  待审筛选下盖章成功后接续打开下一个待审文件；盖章只改变本文件审阅态，故沿用盖章前的待审列表 rows 计算目标。 */
  const toggleReviewed = async (scope: ReviewScope, path: string, d: GitDiffResult) => {
    const gen = genRef.current;
    setOpError('');
    try {
      if (d.reviewState === 'reviewed') await api.gitUnmarkReviewed(taskID, scope, path);
      else await api.gitMarkReviewed(taskID, scope, path, d.fingerprint);
    } catch (err) {
      if (!isCurrent(gen)) return;
      if (err instanceof ApiError && err.status === 409) {
        setOpError('文件已变更，请重审');
        await refreshReview();
      } else {
        setOpError(err instanceof ApiError ? err.message : '标记失败');
      }
      return;
    }
    if (!isCurrent(gen)) return;
    await refreshReview();
    // 取消标记、全部模式、或刷新期间用户已切走选中文件时不跳转
    if (d.reviewState === 'reviewed' || filter !== 'pending' || !isCurrent(gen) || selFileRef.current !== path) return;
    const next = nextPendingPath(rows, path);
    if (next) await openDiff(next);
  };

  /** 行首审阅圆圈（契约 §3.1）：未审态打开文件（不盖章）；已审/需重审态取消标记。 */
  const onReviewDot = async (path: string, reviewState: GitFileEntry['reviewState']) => {
    if (reviewState === 'unreviewed') {
      void openDiff(path);
      return;
    }
    const gen = genRef.current;
    setOpError('');
    try {
      await api.gitUnmarkReviewed(taskID, viewRef.current, path);
    } catch (err) {
      if (isCurrent(gen)) setOpError(err instanceof ApiError ? err.message : '取消标记失败');
      return;
    }
    if (!isCurrent(gen)) return;
    await refreshReview();
  };

  /** 目录级联确认后执行（契约 §3.3）：outdated 由服务端跳过。 */
  const confirmCascade = async () => {
    const plan = cascade;
    if (!plan) return;
    const gen = genRef.current;
    setCascade(null);
    setOpError('');
    try {
      if (plan.targets.length > 0) await api.gitBatchMarkReviewed(taskID, plan.scope, plan.targets);
    } catch (err) {
      if (isCurrent(gen)) setOpError(err instanceof ApiError ? err.message : '批量标记失败');
    }
    if (!isCurrent(gen)) return;
    await refreshReview();
  };

  /** agentBusy true→false 边沿的静默刷新（契约 §3.6）：status 静默刷新；当前 diff 内容或指纹变化时
   *  暂存为待应用（不替换编辑器，避免打断编辑态）。 */
  const silentRefresh = async () => {
    const gen = genRef.current;
    await loadStatus(true);
    const cur = selFileRef.current;
    if (!cur || !isCurrent(gen)) return;
    // 静默请求接管最新序号：原始 openDiff 的响应被丢弃，loading 由本请求在 finally 中清理（同 openDiff 规则）
    const reqID = ++diffReqSeq.current;
    try {
      const fresh = await api.gitDiff(taskID, cur, viewRef.current);
      if (reqID === diffReqSeq.current && isCurrent(gen)) {
        setDiffError('');
        if (diff && fresh.fingerprint !== diff.fingerprint) {
          setPendingDiff(fresh);
        } else {
          setDiff(fresh);
          setPendingDiff(null);
        }
      }
    } catch (err) {
      // 无 diff 可展示时必须给出错误，不能停在空白；已有 diff 时静默失败不打断当前视图
      if (reqID === diffReqSeq.current && isCurrent(gen) && !diff) {
        setDiffError(err instanceof ApiError ? err.message : '加载 diff 失败');
      }
    } finally {
      if (reqID === diffReqSeq.current) setDiffLoading(false);
    }
  };

  const prevBusyRef = useRef(agentBusy);
  useEffect(() => {
    const wasBusy = prevBusyRef.current;
    prevBusyRef.current = agentBusy;
    if (!wasBusy || agentBusy || !active) return;
    void silentRefresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentBusy]);

  /** 视图切换（契约 §2.1）：离开当前 diff 视图需通过编辑离开守卫（拒绝则停留）；
   *  列表按新视图重取，选中文件仍在则以新作用域重取 diff，否则清空。 */
  const switchView = async (next: ReviewScope) => {
    if (next === viewRef.current) return;
    const gen = genRef.current;
    if (leaveGuard.current && !(await leaveGuard.current())) return;
    if (!isCurrent(gen)) return;
    viewRef.current = next;
    setView(next);
    await loadStatus();
    if (isCurrent(gen) && selFileRef.current) await requestDiff(selFileRef.current);
  };

  const toggleDir = (key: string) => setCollapsedDirs((prev) => toggledSet(prev, key));

  /** 全仓路径列表（浏览模式）：只读，不触碰变更视图状态；序号防乱序，失败保留上次列表并提示。 */
  const loadBrowseFiles = async () => {
    const seq = ++browseListSeqRef.current;
    setBrowseListLoading(true);
    try {
      const r = await api.gitFiles(taskID);
      if (seq !== browseListSeqRef.current) return;
      setBrowseFiles(r.files.map((f) => f.path));
      setBrowseListError('');
    } catch (err) {
      if (seq !== browseListSeqRef.current) return;
      browseLocateRef.current = null;
      setBrowseListError(err instanceof ApiError ? err.message : '加载文件列表失败');
    } finally {
      if (seq === browseListSeqRef.current) setBrowseListLoading(false);
    }
  };

  /** 侧栏模式切换（§3.4）：可见性切换，变更视图的选中/diff/编辑会话原样保留，不经编辑离开守卫（浏览不写回）。
   *  变更→浏览：选中文件在列表 ready 后定位并只读打开（见下方 effect）。
   *  浏览→变更：变更侧已有可见选中则保持；否则浏览文件若仍在当前变更列表中，等价点击其行打开 diff。 */
  const switchSideMode = (next: GitSideMode) => {
    if (next === sideMode) return;
    setSideMode(next);
    if (next === 'browse') {
      browseLocateRef.current = selFile;
      void loadBrowseFiles();
      return;
    }
    browseLocateRef.current = null;
    const path = browseFile?.path;
    if (!path || rows.some((r) => r.path === selFile)) return;
    if (rows.some((r) => r.path === path)) void openDiff(path);
  };

  /** 浏览打开只读文件：读取串行发送（过期序号不发请求）；任务忙退避重试期间保持 loading。
   *  editable=false 的拒绝语义降级为占位，不报错、不阻断树浏览。 */
  const openBrowseFile = async (path: string) => {
    const seq = ++browseFileSeqRef.current;
    setBrowseLocate(null);
    setBrowseFile({ path, state: 'loading' });
    const job = browseFileChainRef.current.then(() => readBrowseFile(seq, path));
    browseFileChainRef.current = job;
    await job;
  };

  const readBrowseFile = async (seq: number, path: string) => {
    if (seq !== browseFileSeqRef.current) return;
    const isLatest = () => seq === browseFileSeqRef.current;
    try {
      const r = await retryTaskBusy(() => api.gitFileRead(taskID, path), isLatest);
      if (!isLatest()) return;
      setBrowseFile(
        r.editable
          ? { path, state: 'ready', content: r.content }
          : { path, state: 'unavailable', reason: r.reason },
      );
    } catch (err) {
      if (!isLatest()) return;
      setBrowseFile({
        path,
        state: 'unavailable',
        reason: err instanceof ApiError ? err.message : '读取文件失败',
      });
    }
  };

  // 变更→浏览定位：仅在列表新加载完成时消费一次；不在树中（如被屏蔽）则静默不定位、不打开
  useEffect(() => {
    const path = browseLocateRef.current;
    if (!path || browseFiles === null) return;
    browseLocateRef.current = null;
    if (sideMode !== 'browse' || !browseFiles.includes(path)) return;
    const dirs = ancestorDirKeys(path);
    setBrowseCollapsed((prev) => new Set([...prev].filter((k) => !dirs.includes(k))));
    void openBrowseFile(path);
    setBrowseReveal(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browseFiles]);

  // 定位行渲染并激活后滚动到可见（一次）
  useEffect(() => {
    if (browseReveal === null || browseFile?.path !== browseReveal) return;
    setBrowseReveal(null);
    browseActiveRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [browseReveal, browseFile, browseCollapsed]);

  // ---- 符号导航（Cmd+Click，spec：一律落点到 ReadOnlyFileView；库外目标给提示卡片） ----

  /** 浏览模式打开文件并定位（变更 DiffViewer 隐藏挂载，不受影响）；at 为空时仅打开。 */
  const showBrowseAt = (path: string, at: SymbolPosition | null) => {
    setSideMode('browse');
    browseLocateRef.current = null;
    if (browseFiles === null) void loadBrowseFiles();
    const dirs = ancestorDirKeys(path);
    setBrowseCollapsed((prev) => new Set([...prev].filter((k) => !dirs.includes(k))));
    void openBrowseFile(path);
    if (at) setBrowseLocate({ path, line: at.line, character: at.character, seq: ++navLocSeqRef.current });
    setBrowseReveal(path);
  };

  /** 跳转到目标：库内入栈来源帧后浏览定位；库外仅弹卡片（不入栈）。 */
  const navigateTo = (frame: NavFrame, target: LspNavLocation, hover?: string) => {
    if (target.external) {
      if (target.externalPath) setNavExternal({ path: target.externalPath, line: target.line, hover });
      return;
    }
    navStackRef.current = pushNavFrame(navStackRef.current, frame);
    showBrowseAt(target.path, { line: target.line, character: target.character });
  };

  /** 符号点击：变更模式先过编辑离开守卫（脏会话先确认）；浏览模式无编辑会话，直接请求。 */
  const requestSymbolNav = async (mode: 'changes' | 'browse', path: string, at: SymbolPosition) => {
    const seq = ++navSeqRef.current;
    const gen = genRef.current;
    const frame = originFrame(mode, path, at);
    if (mode === 'changes' && leaveGuard.current && !(await leaveGuard.current())) {
      setNavHint('编辑未保存，已取消跳转');
      return;
    }
    if (!isCurrent(gen) || seq !== navSeqRef.current) return;
    let r: LspNavigateResponse;
    try {
      r = await api.lspNavigate(taskID, path, at.line, at.character, false, false);
    } catch {
      // 请求失败静默：符号跳转是增强能力，不打断阅读
      return;
    } finally {
      setLspRefreshSeq((n) => n + 1);
    }
    if (!isCurrent(gen) || seq !== navSeqRef.current) return;
    // unavailable / unsupported / target=null：静默不动作（fail-open）
    if (r.status === 'warming') {
      setNavHint('LSP 启动中，稍后重试');
      return;
    }
    if (r.status !== 'ok') return;
    if (r.kind === 'definition' && r.target) {
      navigateTo(frame, r.target, r.hover?.contents);
      return;
    }
    if (r.kind === 'references') {
      const refs = r.references ?? [];
      const excludedTests = r.excludedTestCount ?? 0;
      const excludedGenerated = r.excludedGeneratedCount ?? 0;
      if (refs.length === 0 && excludedTests === 0 && excludedGenerated === 0) {
        setNavHint('未找到用法');
        return;
      }
      setNavPopup({
        frame,
        path,
        at,
        references: refs,
        symbolKind: r.symbolKind,
        includeTests: false,
        includeGenerated: false,
        excludedTestCount: excludedTests,
        excludedGeneratedCount: excludedGenerated,
        truncated: !!r.truncated,
        loading: false,
      });
    }
  };

  /** 用法弹窗过滤开关：保留另一开关状态重新请求（服务端过滤，前端不可重滤）。 */
  const toggleNavReferences = async (filter: 'tests' | 'generated') => {
    const cur = navPopup;
    if (!cur || cur.loading) return;
    const seq = ++navSeqRef.current;
    const gen = genRef.current;
    const includeTests = filter === 'tests' ? !cur.includeTests : cur.includeTests;
    const includeGenerated = filter === 'generated' ? !cur.includeGenerated : cur.includeGenerated;
    setNavPopup({ ...cur, loading: true });
    try {
      const r = await api.lspNavigate(
        taskID,
        cur.path,
        cur.at.line,
        cur.at.character,
        includeTests,
        includeGenerated,
      );
      if (!isCurrent(gen) || seq !== navSeqRef.current) return;
      if (r.status !== 'ok') {
        setNavPopup(null);
        if (r.status === 'warming') setNavHint('LSP 启动中，稍后重试');
        return;
      }
      const refs = r.references ?? [];
      setNavPopup((p) =>
        p
          ? {
              ...p,
              symbolKind: r.symbolKind ?? p.symbolKind,
              includeTests,
              includeGenerated,
              references: refs,
              excludedTestCount: r.excludedTestCount ?? 0,
              excludedGeneratedCount: r.excludedGeneratedCount ?? 0,
              truncated: !!r.truncated,
              loading: false,
            }
          : p,
      );
    } catch (err) {
      if (!isCurrent(gen) || seq !== navSeqRef.current) return;
      setNavPopup(null);
      setNavHint(err instanceof ApiError ? err.message : '用法加载失败');
    } finally {
      setLspRefreshSeq((n) => n + 1);
    }
  };

  const closeNavPopup = () => {
    navSeqRef.current++;
    setNavPopup(null);
  };

  /** 用法条目：库内跳转落点；库外直接用外部 IDE 带行号唤起（无可用工具时退回提示卡仅复制路径）。 */
  const pickNavReference = (loc: LspNavLocation) => {
    const cur = navPopup;
    if (!cur) return;
    closeNavPopup();
    if (!loc.external) {
      navigateTo(cur.frame, loc);
      return;
    }
    const path = loc.externalPath ?? '';
    if (!path) return;
    const uri = resolveExternalOpenUri(path, loc.line + 1);
    if (uri) openExternalUri(uri);
    else setNavExternal({ path, line: loc.line });
  };

  /** 恢复栈帧：变更帧切回变更视图（选中不同则重取 diff）；浏览帧重新定位到来源符号。 */
  const restoreNavFrame = (frame: NavFrame) => {
    if (frame.mode === 'browse') {
      showBrowseAt(frame.path, { line: frame.line, character: frame.character });
      return;
    }
    setSideMode('changes');
    if (frame.path !== selFileRef.current) void openDiff(frame.path);
  };

  /** 浏览 ← 返回：栈非空回到上一跳转来源（多级）；栈空回到变更视图（原一级行为）。 */
  const goBackFromBrowse = () => {
    const { frame, rest } = popNavFrame(navStackRef.current);
    if (!frame) {
      switchSideMode('changes');
      return;
    }
    navStackRef.current = rest;
    restoreNavFrame(frame);
  };

  /** 浏览头部「在 Diff 中查看」桥接：切回变更模式并选中该文件 diff（不入栈）。 */
  const openChangeDiffOf = (path: string) => {
    setSideMode('changes');
    void openDiff(path);
  };

  useEffect(() => {
    if (!navHint) return;
    const t = setTimeout(() => setNavHint(''), NAV_HINT_MS);
    return () => clearTimeout(t);
  }, [navHint]);

  /** 工具栏刷新：浏览模式重拉全仓列表；变更模式重拉列表、人类改动与当前 diff。 */
  const refreshAll = async () => {
    if (sideMode === 'browse') {
      await loadBrowseFiles();
      return;
    }
    await refreshReview();
  };

  const pushRemote = async () => {
    if (pushing) return;
    const gen = genRef.current;
    setPushing(true);
    setOpError('');
    setOpResult('');
    try {
      await api.gitPush(taskID);
      if (!isCurrent(gen)) return;
      setOpResult('推送完成');
      await loadStatus();
    } catch (err) {
      if (isCurrent(gen)) setOpError(err instanceof ApiError ? err.message : '推送失败');
    } finally {
      if (isCurrent(gen)) setPushing(false);
    }
  };

  const confirmDiscard = async () => {
    const target = discard;
    if (!target) return;
    const gen = genRef.current;
    setDiscard(null);
    setOpError('');
    try {
      await api.gitDiscard(taskID, target.path, viewRef.current);
    } catch (err) {
      if (isCurrent(gen)) setOpError(err instanceof ApiError ? err.message : '撤销失败');
      return;
    }
    if (!isCurrent(gen)) return;
    await loadAnnotations();
    await refreshReview();
  };

  /** 「同步给 AI」（契约 §5.4）：在途期间禁用；创建响应后按 submission 状态给出结果文案，
   *  失败可重试；成功后重新拉取人类改动（提示条以服务端列表为准）。 */
  const syncHumanOps = async () => {
    const gen = genRef.current;
    setSyncing(true);
    setOpError('');
    setOpResult('');
    try {
      const sub = await api.createSubmission(taskID, [], '', 'human_ops');
      if (!isCurrent(gen)) return;
      setOpResult(SYNC_SUBMIT_TEXT[sub.status]);
      await loadHumanOps();
    } catch (err) {
      if (!isCurrent(gen)) return;
      setOpError(`同步失败，可重试：${err instanceof ApiError ? err.message : '未知错误'}`);
    } finally {
      if (isCurrent(gen)) setSyncing(false);
    }
  };

  const ignoreHumanOps = async () => {
    const gen = genRef.current;
    setHumanOpsModal(null);
    setOpError('');
    try {
      await api.gitClearHumanOps(taskID);
      if (isCurrent(gen)) setHumanOps([]);
    } catch (err) {
      if (isCurrent(gen)) setOpError(err instanceof ApiError ? err.message : '忽略失败');
    }
  };

  const sendCommitNotice = async () => {
    const gen = genRef.current;
    setClosingConfirm(false);
    setOpError('');
    setOpResult('');
    try {
      await api.createSubmission(taskID, [], COMMIT_NOTICE, 'commit');
      if (isCurrent(gen)) setOpResult('已通知 AI 提交');
    } catch (err) {
      if (isCurrent(gen)) setOpError(err instanceof ApiError ? err.message : '通知失败');
    }
  };

  const openIgnore = (prefill?: string) => {
    setFileMenu(null);
    setToolMenu(false);
    setIgnoreOpen({ prefill: prefill ?? '' });
  };

  // 文件列表：每路径唯一一行（契约 §2.4.1），按 UTF-8 字节序排列；列表屏蔽由服务端完成
  const allRows = useMemo(
    () => [...(status?.files ?? [])].sort((a, b) => compareBytewise(a.path, b.path)),
    [status],
  );
  const reviewedCount = allRows.filter((r) => r.reviewState === 'reviewed').length;
  const rows = useMemo(
    () => (filter === 'pending' ? allRows.filter((r) => isPending(r.reviewState)) : allRows),
    [allRows, filter],
  );
  const treeItems = useMemo(() => buildFileTree(rows), [rows]);
  const browseTree = useMemo(
    () => buildFileTree((browseFiles ?? []).map((path) => ({ path }))),
    [browseFiles],
  );
  // 屏蔽的展示层过滤（契约 §2.5.1）：命中规则的文件批注不进入批注面板、角标与收尾统计；DB 记录不动。
  // DiffViewer 收全部批注（直接访问被屏蔽文件时仍可见其标记，diff 端点本身不过滤）。
  const ignoreRules = useMemo(
    () => [...new Set([...globalIgnore, ...projectIgnore])],
    [globalIgnore, projectIgnore],
  );
  const visibleAnnotations = useMemo(
    () => annotations.filter((a) => !isReviewIgnored(ignoreRules, a.path)),
    [annotations, ignoreRules],
  );
  const annCountByPath = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of visibleAnnotations) m.set(a.path, (m.get(a.path) ?? 0) + 1);
    return m;
  }, [visibleAnnotations]);
  // 收尾条（契约 §5.5）：当前视图全部已审、无 outdated、无未提交批注；空列表不触发
  const outdatedCount = allRows.filter((r) => r.reviewState === 'outdated').length;
  const closingReady =
    allRows.length > 0 &&
    reviewedCount === allRows.length &&
    outdatedCount === 0 &&
    visibleAnnotations.length === 0;

  const semanticFetcher = useMemo(
    () => (path: string, signal: AbortSignal) => api.lspSemanticTokens(taskID, path, signal),
    [taskID],
  );

  const editIO = useMemo(
    () =>
      selFile
        ? {
            read: () => api.gitFileRead(taskID, selFile),
            write: async (input: Parameters<typeof api.gitFileWrite>[1]) => {
              const gen = genRef.current;
              const r = await api.gitFileWrite(taskID, input);
              // 写回成功即刷新人类改动计数（契约 §5.4）：仅更新 ops 列表，不重取 diff、不改 editIO 引用；
              // 刷新失败不影响写回结果，且回包须仍属当前代际
              void api.gitHumanOps(taskID).then(
                (o) => {
                  if (isCurrent(gen)) setHumanOps(o.ops);
                },
                () => {},
              );
              return r;
            },
          }
        : undefined,
    [taskID, selFile],
  );

  const createAnnotation = async (input: AnnotationCreateInput) => {
    await api.createAnnotation(taskID, input);
    await loadAnnotations();
  };

  const locateAnnotations = (ids: string[]) => {
    setHighlightIDs(new Set(ids));
  };

  const applyPendingDiff = () => {
    if (!pendingDiff) return;
    setDiff(pendingDiff);
    setPendingDiff(null);
  };

  const refreshDisabled = refreshing || browseListLoading;
  const discardCount = discard ? annotations.filter((a) => a.path === discard.path).length : 0;

  /** diff 头部审阅按钮（契约 §3.2）：挂在 .git-diff-header 右端，不依赖 toolbar。 */
  const renderReviewAction = (path: string, d: GitDiffResult) => (
    <button
      type="button"
      className={`btn btn-small git-review-action git-review-action-${d.reviewState}`}
      onClick={() => void toggleReviewed(viewRef.current, path, d)}
    >
      {d.reviewState === 'reviewed' ? '已审 ✓' : d.reviewState === 'outdated' ? '需重审' : '标记已审'}
    </button>
  );

  const renderRow = (row: GitFileEntry, depth: number, showDir: boolean) => {
    const active = selFile === row.path;
    const slash = row.path.lastIndexOf('/');
    const name = slash === -1 ? row.path : row.path.slice(slash + 1);
    const dir = showDir && slash !== -1 ? row.path.slice(0, slash + 1) : '';
    const annCount = annCountByPath.get(row.path) ?? 0;
    return (
      <div
        key={row.path}
        className={active ? 'git-file git-file-active' : 'git-file'}
        style={{ paddingLeft: 12 + depth * 14 }}
      >
        <button
          type="button"
          className={`git-review-dot git-review-dot-${row.reviewState}`}
          title={REVIEW_TITLE[row.reviewState]}
          aria-label={`${REVIEW_TITLE[row.reviewState]}：${row.path}`}
          onClick={() => void onReviewDot(row.path, row.reviewState)}
        >
          {row.reviewState === 'reviewed' ? '✓' : row.reviewState === 'outdated' ? '●' : ''}
        </button>
        <span
          className="git-file-path mono"
          title={row.path}
          aria-label={row.path}
          onClick={() => void openDiff(row.path)}
        >
          <FileTypeIcon path={row.path} className="git-file-icon" />
          <span className="git-file-name">{name}</span>
          {dir !== '' && <span className="git-file-dir">{dir}</span>}
        </span>
        {annCount > 0 && (
          <span className="git-file-ann" title={`未提交批注 ${annCount} 条`}>
            💬{annCount}
          </span>
        )}
        {row.isBinary ? (
          <span className="git-stat">bin</span>
        ) : (
          <span className="git-stat">
            {row.additions > 0 && <span className="stat-add">+{row.additions}</span>}
            {row.deletions > 0 && <span className="stat-del">−{row.deletions}</span>}
          </span>
        )}
        <span className={fileMenu === row.path ? 'git-tree-more-wrap git-tree-more-open' : 'git-tree-more-wrap'}>
          <button
            type="button"
            className="git-tree-more"
            aria-label={`${name} 更多操作`}
            onClick={() => setFileMenu(fileMenu === row.path ? null : row.path)}
          >
            ⋯
          </button>
          {fileMenu === row.path && (
            <div className="git-tree-menu">
              {/* master 视图不渲染撤销（契约 M1.3：two-dot 基线 restore 会销毁任务在 merge-base 之上的改动） */}
              {view !== 'master' && (
                <button
                  type="button"
                  onClick={() => {
                    setFileMenu(null);
                    setDiscard({ path: row.path, committedAhead: row.committedAhead });
                  }}
                >
                  撤销此文件的变更
                </button>
              )}
              {projectID && (
                <button type="button" onClick={() => openIgnore(ignorePrefill(row.path))}>
                  屏蔽此文件模式…
                </button>
              )}
            </div>
          )}
        </span>
      </div>
    );
  };

  const renderTreeItems = (items: TreeItem<GitFileEntry>[], depth: number) => {
    const out: ReactNode[] = [];
    for (const item of items) {
      if (item.kind === 'dir') {
        const collapsed = collapsedDirs.has(item.key);
        // 只读聚合：叶子即当前视图可见的文件行（已按屏蔽与待审筛选过滤），计数与圆圈状态同源
        const leaves = collectRows(item.children);
        const reviewed = leaves.filter((r) => r.reviewState === 'reviewed').length;
        const outdated = leaves.some((r) => r.reviewState === 'outdated');
        const plan = planCascade(leaves);
        out.push(
          <div
            key={item.key}
            className="git-tree-dir"
            style={{ paddingLeft: 12 + depth * 14 }}
            onClick={() => toggleDir(item.key)}
            onMouseLeave={() => setDirMenu(null)}
            title={collapsed ? `展开 ${item.name}` : `折叠 ${item.name}`}
            aria-label={`${collapsed ? '展开' : '折叠'} 目录 ${item.name}`}
            aria-expanded={!collapsed}
          >
            <span className="git-tree-toggle" aria-hidden>
              {collapsed ? '▸' : '▾'}
            </span>
            <FolderTreeIcon className="git-file-icon" />
            {outdated && (
              <span className="git-tree-outdated" aria-hidden>
                ●
              </span>
            )}
            {item.name}
            <span className="git-tree-count">{leaves.length} 个变更</span>
            <span className="git-tree-reviewed">
              已审 {reviewed}/{leaves.length}
            </span>
            {plan.targets.length > 0 && (
              <span
                className={dirMenu === item.key ? 'git-tree-more-wrap git-tree-more-open' : 'git-tree-more-wrap'}
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  className="git-tree-more"
                  aria-label={`${item.name} 更多操作`}
                  onClick={() => setDirMenu(dirMenu === item.key ? null : item.key)}
                >
                  ⋯
                </button>
                {dirMenu === item.key && (
                  <div className="git-tree-menu">
                    <button
                      type="button"
                      onClick={() => {
                        setDirMenu(null);
                        setCascade({ name: item.name, scope: viewRef.current, ...plan });
                      }}
                    >
                      将该目录下 {plan.targets.length} 个未审文件标记为已审
                    </button>
                  </div>
                )}
              </span>
            )}
          </div>,
        );
        if (!collapsed) out.push(...renderTreeItems(item.children, depth + 1));
      } else {
        // tree 叶子仅展示文件名（目录层级由树节点表达）；完整路径经 renderRow 的 title/aria-label 保留
        out.push(renderRow(item.row, depth, false));
      }
    }
    return out;
  };

  /** 浏览模式全仓树（§3.4）：只读，无圆圈/计数；目录折叠会话级（browseCollapsed，独立于变更树）。 */
  const renderBrowseItems = (items: TreeItem<{ path: string }>[], depth: number): ReactNode[] => {
    const out: ReactNode[] = [];
    for (const item of items) {
      if (item.kind === 'dir') {
        const collapsed = browseCollapsed.has(item.key);
        out.push(
          <div
            key={item.key}
            className="git-tree-dir"
            style={{ paddingLeft: 12 + depth * 14 }}
            onClick={() => setBrowseCollapsed((prev) => toggledSet(prev, item.key))}
            title={collapsed ? `展开 ${item.name}` : `折叠 ${item.name}`}
            aria-label={`${collapsed ? '展开' : '折叠'} 目录 ${item.name}`}
            aria-expanded={!collapsed}
          >
            <span className="git-tree-toggle" aria-hidden>
              {collapsed ? '▸' : '▾'}
            </span>
            <FolderTreeIcon className="git-file-icon" />
            {item.name}
          </div>,
        );
        if (!collapsed) out.push(...renderBrowseItems(item.children, depth + 1));
      } else {
        const active = browseFile?.path === item.row.path;
        out.push(
          <div
            key={item.key}
            ref={active ? browseActiveRef : undefined}
            className={active ? 'git-file git-file-active' : 'git-file'}
            style={{ paddingLeft: 12 + depth * 14 }}
          >
            <span
              className="git-file-path mono"
              title={item.row.path}
              aria-label={item.row.path}
              onClick={() => void openBrowseFile(item.row.path)}
            >
              <FileTypeIcon path={item.row.path} className="git-file-icon" />
              <span className="git-file-name">{item.name}</span>
            </span>
          </div>,
        );
      }
    }
    return out;
  };

  /** 浏览模式主区只读文件（§3.4）：顶部 ← 返回（回到变更模式并保留其选中/编辑态）。 */
  const renderBrowseFile = () => {
    if (!browseFile) return <div className="empty">点击左侧文件以只读方式查看。</div>;
    return (
      <>
        <div className="git-diff-header mono">
          <button type="button" className="btn btn-small btn-ghost" onClick={goBackFromBrowse}>
            ← 返回
          </button>
          <CopyablePath path={browseFile.path} />
          <span className="header-meta">只读</span>
          {rows.some((r) => r.path === browseFile.path) && (
            <button
              type="button"
              className="btn btn-small btn-ghost"
              onClick={() => openChangeDiffOf(browseFile.path)}
            >
              在 Diff 中查看
            </button>
          )}
        </div>
        {browseFile.state === 'loading' && (
          <div className="empty">
            <span className="spinner spinner-inline" aria-hidden />
            加载文件…
          </div>
        )}
        {browseFile.state === 'unavailable' && (
          <div className="empty">
            <div>
              <p className="mono">{browseFile.path}</p>
              <p>{browseFile.reason}</p>
            </div>
          </div>
        )}
        {browseFile.state === 'ready' && (
          <Suspense fallback={<div className="empty">加载文件视图…</div>}>
            <ReadOnlyFileViewLazy
              key={browseFile.path}
              path={browseFile.path}
              content={browseFile.content}
              semanticTokens={semanticFetcher}
              locate={browseLocate?.path === browseFile.path ? browseLocate : undefined}
              onNavigateSymbol={(at) => void requestSymbolNav('browse', browseFile.path, at)}
            />
          </Suspense>
        )}
      </>
    );
  };

  return (
    <div className="git-panel" ref={panelRef}>
      <div
        className={sideCollapsed ? 'git-side git-side-collapsed' : 'git-side'}
        // D6：宽度经 CSS 变量传递（桌面规则 width: var(--git-side-w, 340px)），
        // 内联固定值 MUST NOT 直接写 width（窄屏 width:100% 规则保持优先）
        style={{ '--git-side-w': `${gitSide.value}px` } as CSSProperties}
      >
        {sideCollapsed ? (
          <button
            type="button"
            className="btn btn-ghost git-side-expand"
            onClick={() => setGitSideCollapsed(false)}
            aria-label="展开文件面板"
            title="展开文件面板"
          >
            <SidebarExpandIcon />
          </button>
        ) : (
          <>
            <div className="git-toolbar">
              <span className="mono git-branch" title="当前分支">
                <BranchIcon /> {status?.branch ?? '…'}
              </span>
              <span className="header-spacer" />
              <button
                className="btn btn-small btn-ghost"
                disabled={refreshDisabled}
                onClick={() => void refreshAll()}
              >
                {refreshDisabled ? '刷新中…' : '刷新'}
              </button>
              <span className="git-tree-more-wrap">
                <button
                  type="button"
                  className="btn btn-small btn-ghost"
                  aria-label="更多操作"
                  onClick={() => setToolMenu((v) => !v)}
                >
                  ⋯
                </button>
                {toolMenu && (
                  <div className="git-tree-menu git-tool-menu">
                    <button type="button" disabled={pushing} onClick={() => { setToolMenu(false); void pushRemote(); }}>
                      {pushing ? '推送中…' : '推送到远端'}
                    </button>
                    {projectID && (
                      <button type="button" onClick={() => openIgnore()}>
                        屏蔽规则…
                      </button>
                    )}
                  </div>
                )}
              </span>
              {/* D6：收起入口仅 >1024px 桌面显示（堆叠态强制完整显示） */}
              {!narrow && (
                <button
                  type="button"
                  className="btn btn-small btn-ghost git-side-collapse"
                  onClick={() => setGitSideCollapsed(true)}
                  aria-label="收起文件面板"
                  title="收起文件面板"
                >
                  <SidebarCollapseIcon />
                </button>
              )}
            </div>

            <div className="git-view-tabs git-mode-tabs">
              <button
                type="button"
                className={sideMode === 'changes' ? 'git-view-tab git-view-tab-active' : 'git-view-tab'}
                onClick={() => switchSideMode('changes')}
              >
                变更
              </button>
              <button
                type="button"
                className={sideMode === 'browse' ? 'git-view-tab git-view-tab-active' : 'git-view-tab'}
                onClick={() => switchSideMode('browse')}
              >
                浏览
              </button>
            </div>

            {sideMode === 'changes' && (
              <>
                <div className="git-view-tabs git-scope-tabs">
                  {(['task', 'working', 'master'] as const).map((v) => {
                    const unavailable = v === 'master' && !masterAvailable;
                    return (
                      <button
                        key={v}
                        type="button"
                        className={view === v ? 'git-view-tab git-view-tab-active' : 'git-view-tab'}
                        disabled={unavailable}
                        title={unavailable ? MASTER_UNAVAILABLE_TIP : VIEW_TITLE[v]}
                        onClick={() => void switchView(v)}
                      >
                        {VIEW_LABEL[v]}
                      </button>
                    );
                  })}
                  <span className="header-spacer" />
                  {/* D6：flat/tree 显式切换，默认 flat，会话内保留不持久化 */}
                  <button
                    type="button"
                    className="btn btn-small btn-ghost"
                    onClick={() => setListForm((f) => (f === 'flat' ? 'tree' : 'flat'))}
                  >
                    {listForm === 'flat' ? '目录树' : '列表'}
                  </button>
                </div>
                <div className="git-view-tabs">
                  {(['all', 'pending'] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      className={filter === f ? 'git-view-tab git-view-tab-active' : 'git-view-tab'}
                      onClick={() => setFilter(f)}
                    >
                      {f === 'all' ? '全部' : '待审'}
                    </button>
                  ))}
                  <span className="header-spacer" />
                  <span className="git-tree-reviewed">
                    已审 {reviewedCount}/{allRows.length}
                  </span>
                </div>
              </>
            )}

            {sideMode === 'changes' && view === 'master' && status?.masterAvailable && (
              <div className="git-master-base mono" title={status.masterRef}>
                基线 {baseRefShortName(status.masterRef)}@{status.masterShortOid}
              </div>
            )}
            {loadError && <div className="error-line">{loadError}</div>}
            {opResult && <div className="git-result">{opResult}</div>}
            {opError && <pre className="git-error mono">{opError}</pre>}

            {sideMode === 'changes' && humanOps.length > 0 && (
              <div className="git-human-ops">
                <button type="button" className="btn btn-small btn-ghost" onClick={() => setHumanOpsModal('preview')}>
                  {humanOps.length} 项手动改动未同步
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  disabled={syncing}
                  onClick={() => void syncHumanOps()}
                >
                  {syncing ? '同步中…' : '同步给 AI'}
                </button>
                <button type="button" className="btn btn-small btn-ghost" onClick={() => setHumanOpsModal('ignore')}>
                  忽略
                </button>
              </div>
            )}

            <div className="git-files">
              <div className="git-files-inner">
                {sideMode === 'browse' ? (
                  <>
                    {browseListLoading && browseFiles === null && (
                      <div className="git-clean">
                        <span className="spinner spinner-inline" aria-hidden />
                        加载文件列表…
                      </div>
                    )}
                    {browseListError && (
                      <div className="git-files-stale">
                        <span>{browseListError}</span>
                        <button type="button" className="btn btn-small" onClick={() => void loadBrowseFiles()}>
                          重载
                        </button>
                      </div>
                    )}
                    {browseFiles && browseFiles.length === 0 && <div className="git-clean">仓库没有文件。</div>}
                    {renderBrowseItems(browseTree, 0)}
                  </>
                ) : (
                  <>
                    {status && allRows.length === 0 && <div className="git-clean">工作区干净，没有改动。</div>}
                    {status && allRows.length > 0 && rows.length === 0 && (
                      <div className="git-clean">没有待审文件。</div>
                    )}
                    {listForm === 'tree'
                      ? renderTreeItems(treeItems, 0)
                      : rows.map((row) => renderRow(row, 0, true))}
                  </>
                )}
              </div>
            </div>

            {/* 批注管理面板两视图均可用：展示任务全部活动批注（屏蔽过滤后）；按 taskID 重挂载隔离任务状态 */}
            {sideMode === 'changes' && (
              <ReviewPanel
                key={taskID}
                taskID={taskID}
                annotations={visibleAnnotations}
                capability={capability}
                onChanged={loadAnnotations}
                highlightIDs={highlightIDs}
              />
            )}

            {sideMode === 'changes' && (
              <div className="git-review-footer">
                {closingReady && (
                  <button type="button" className="git-closing" onClick={() => setClosingConfirm(true)}>
                    本视图已全部审阅 · 通知 AI 提交
                  </button>
                )}
                {ignoreRules.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-small btn-ghost"
                    disabled={!projectID}
                    onClick={() => openIgnore()}
                  >
                    已屏蔽 {ignoreRules.length} 条规则
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* D6：文件面板拖宽把手（.git-side 右缘 6px 热区）；收起态与 ≤1024px 堆叠态不渲染 */}
      {!narrow && !sideCollapsed && (
        <ResizeHandle
          mode="px"
          value={gitSide.value}
          min={240}
          max={600}
          onDrag={gitSide.setSize}
          onCommit={gitSide.commitSize}
        />
      )}

      {cascade && (
        <ReviewModal
          title="批量标记已审"
          onClose={() => setCascade(null)}
          actions={
            <>
              <button type="button" className="btn btn-small btn-ghost" onClick={() => setCascade(null)}>
                取消
              </button>
              <button type="button" className="btn btn-small btn-primary" onClick={() => void confirmCascade()}>
                确认标记
              </button>
            </>
          }
        >
          <p>
            将目录 <strong>{cascade.name}</strong> 下 {cascade.targets.length} 个未审文件标记为已审。
          </p>
          {cascade.skipped > 0 && <p>其中 {cascade.skipped} 个已变更（需重审）的文件将被跳过，请逐个打开重审。</p>}
        </ReviewModal>
      )}

      {discard && (
        <ReviewModal
          title="撤销此文件的变更"
          onClose={() => setDiscard(null)}
          actions={
            <>
              <button type="button" className="btn btn-small btn-ghost" onClick={() => setDiscard(null)}>
                取消
              </button>
              <button type="button" className="btn btn-small btn-primary" onClick={() => void confirmDiscard()}>
                确认撤销
              </button>
            </>
          }
        >
          <p className="mono">{discard.path}</p>
          <p>
            将把工作区中该文件恢复到{view === 'task' ? '任务基线（merge-base）' : 'HEAD'}
            的版本，当前未提交的改动将丢失。未跟踪文件将被删除。
          </p>
          {discardCount > 0 && <p>将同时清除该文件的 {discardCount} 条批注。</p>}
          {discard.committedAhead && <p>该文件的改动包含已提交部分，撤销将同时回滚。</p>}
          {agentBusy && <p>agent 正在运行，撤销可能与其写入冲突。</p>}
        </ReviewModal>
      )}

      {ignoreOpen !== null && (
        <ReviewModal title="屏蔽规则（项目级）" onClose={() => setIgnoreOpen(null)}>
          <ReviewIgnoreEditor
            patterns={projectIgnore}
            prefill={ignoreOpen.prefill}
            scopeNote="项目级补充规则：与全局规则叠加生效，仅影响本项目的 review 列表。"
            onSave={async (list) => {
              const r = await api.putReviewIgnore(projectID, list);
              setProjectIgnore(r.patterns);
              setIgnoreOpen(null);
              await loadStatus(true);
              return r.patterns;
            }}
            onCancel={() => setIgnoreOpen(null)}
          />
        </ReviewModal>
      )}

      {humanOpsModal === 'preview' && (
        <ReviewModal
          title={`手动改动（${humanOps.length} 项）`}
          onClose={() => setHumanOpsModal(null)}
          actions={
            <button type="button" className="btn btn-small btn-primary" onClick={() => setHumanOpsModal(null)}>
              关闭
            </button>
          }
        >
          {humanOps.map((op) => (
            <div key={op.path} className="git-human-op">
              <span className="mono">{op.path}</span>
              <span className="git-stat">
                {op.opType === 'discard' ? '已撤销' : '编辑'}
                {op.diffstat && ` ${op.diffstat}`}
              </span>
            </div>
          ))}
        </ReviewModal>
      )}

      {humanOpsModal === 'ignore' && (
        <ReviewModal
          title="忽略手动改动"
          onClose={() => setHumanOpsModal(null)}
          actions={
            <>
              <button type="button" className="btn btn-small btn-ghost" onClick={() => setHumanOpsModal(null)}>
                取消
              </button>
              <button type="button" className="btn btn-small btn-primary" onClick={() => void ignoreHumanOps()}>
                确认忽略
              </button>
            </>
          }
        >
          <p>将清空 {humanOps.length} 项未同步的手动改动记录，不会通知 AI。</p>
        </ReviewModal>
      )}

      {closingConfirm && (
        <ReviewModal
          title="通知 AI 提交"
          onClose={() => setClosingConfirm(false)}
          actions={
            <>
              <button type="button" className="btn btn-small btn-ghost" onClick={() => setClosingConfirm(false)}>
                取消
              </button>
              <button type="button" className="btn btn-small btn-primary" onClick={() => void sendCommitNotice()}>
                发送
              </button>
            </>
          }
        >
          <p>{COMMIT_NOTICE}</p>
          {humanOps.length > 0 && <p>将附带 {humanOps.length} 项手动改动明细。</p>}
        </ReviewModal>
      )}

      {navPopup && (
        <NavUsagesPopup
          references={navPopup.references}
          symbolName={navPopup.at.symbol}
          symbolKind={navPopup.symbolKind}
          includeTests={navPopup.includeTests}
          includeGenerated={navPopup.includeGenerated}
          excludedTestCount={navPopup.excludedTestCount}
          excludedGeneratedCount={navPopup.excludedGeneratedCount}
          truncated={navPopup.truncated}
          loading={navPopup.loading}
          onToggleTests={() => void toggleNavReferences('tests')}
          onToggleGenerated={() => void toggleNavReferences('generated')}
          onPick={pickNavReference}
          onClose={closeNavPopup}
        />
      )}
      {navExternal && (
        <NavExternalCard
          externalPath={navExternal.path}
          canOpen={resolveExternalOpenUri(navExternal.path, navExternal.line + 1) !== null}
          hoverContents={navExternal.hover}
          onOpen={() => {
            const uri = resolveExternalOpenUri(navExternal.path, navExternal.line + 1);
            if (uri) openExternalUri(uri);
          }}
          onClose={() => setNavExternal(null)}
        />
      )}
      {navHint && <div className="header-meta nav-hint">{navHint}</div>}

      <div className="git-diff-wrap">
        <div className="git-diff">
          {/* 单一 diff 块恒挂载（hidden 切换可见性）——编辑会话/CM 实例跨浏览模式保活 */}
          {selFile && (
            <div hidden={sideMode === 'browse'}>
              <div className="git-diff-header mono" ref={diffHeadRef}>
                <CopyablePath path={selFile} />
                {!diffLoading && !diffError && diff && renderReviewAction(selFile, diff)}
              </div>
              {diffLoading && (
                <div className="empty">
                  <span className="spinner spinner-inline" aria-hidden />
                  加载 diff…
                </div>
              )}
              {diffError && <pre className="git-error mono">{diffError}</pre>}
              {pendingDiff && (
                <div className="alert-bar alert-notice">
                  <span>文件已变更</span>
                  <button type="button" className="btn btn-small" onClick={applyPendingDiff}>
                    点击刷新
                  </button>
                </div>
              )}
              {!diffLoading && !diffError && diff && (
                <Suspense fallback={<div className="empty">加载 diff 视图…</div>}>
                  <DiffViewerLazy
                    // 视图+路径作为 key：切换目标即重建（编辑会话/批注手势随目标隔离）
                    key={`${view}|${selFile}`}
                    diff={diff}
                    path={selFile}
                    annotations={annotations}
                    agentBusy={agentBusy}
                    onCreateAnnotation={createAnnotation}
                    onLocateAnnotations={locateAnnotations}
                    onRegisterLeaveGuard={(fn) => {
                      leaveGuard.current = fn;
                    }}
                    onRefreshDiff={refreshDiff}
                    editIO={editIO}
                    semanticTokens={semanticFetcher}
                    onNavigateSymbol={(at) => {
                      const p = selFileRef.current;
                      if (p) void requestSymbolNav('changes', p, at);
                    }}
                    editModePreferred={editModePreferred}
                    onEditModeChange={setEditModePreferred}
                    modeOverride={modeOverride}
                    onModeChange={setModeOverride}
                    wrapOverride={wrapOverride}
                    onWrapChange={setWrapOverride}
                  />
                </Suspense>
              )}
            </div>
          )}
          {/* §3.4：浏览模式只读文件与变更块互斥可见 */}
          {sideMode === 'browse' && renderBrowseFile()}
          {sideMode === 'changes' && !selFile && <div className="empty">点击左侧文件查看 diff。</div>}
        </div>
        {/* 状态灯锚定 diff 区右下角（.git-diff-wrap 定位），不随 .git-diff 内容滚动 */}
        <LspStatusBadge key={taskID} taskID={taskID} active={active} refreshSeq={lspRefreshSeq} />
      </div>
    </div>
  );
}
