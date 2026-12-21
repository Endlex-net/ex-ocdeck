// 与 internal/api DTO 对齐的前端类型（design.md §21）。

/** 项目类型（add-plain-dir-project D1/D6）：repo=git 仓库，dir=纯目录（无 git 功能）。 */
export type ProjectKind = 'repo' | 'dir';

/** 任务运行模式（add-local-path-task-mode D7）：worktree=隔离 worktree（repo 缺省）；
 *  local-path=就地运行（dir 项目恒为）。DTO/摘要/活跃快照均为必有字段。
 *  UI 显隐二分（6.2/D8）：Git 能力（Git tab/面板入口）仅按 project_kind==='dir' 隐藏；
 *  任务行分支展示按 isGitlessTask（dir 或 local-path）隐藏。 */
export type TaskMode = 'worktree' | 'local-path';

/** 任务权限模式（task-permission-mode D1/D7）：ask=人工逐条批准（缺省）；
 *  all-approve=全部批准（显式 deny 仍生效）；ai-auto=全局 LLM 自动判定、不确定转人工。
 *  DTO/摘要/活跃快照均为必有字段；创建后可经专用端点三档互转
 *  （fix-ai-auto-permission-and-tab-focus D4，与任务名称/分支修改互不相干）。 */
export type TaskPermissionMode = 'ask' | 'all-approve' | 'ai-auto';

/** 权限模式三档展示文案（task-permission-mode D8 定稿措辞），新建表单与任务详情共用。 */
export const PERMISSION_MODE_LABELS: Record<TaskPermissionMode, string> = {
  ask: '人工批准',
  'all-approve': '全部批准',
  'ai-auto': 'AI 自动识别',
};

export interface Project {
  id: string;
  name: string;
  path: string;
  /** 项目类型：repo（缺省）| dir。UI 降级判断的唯一依据，MUST NOT 前端自行推断。 */
  kind: ProjectKind;
  default_branch: string;
  created_at: number;
  /** 任务总数与状态分布（列表与详情均返回，字段一致）。 */
  task_count: number;
  tasks_by_status: Record<string, number>;
  /** 项目任务摘要数组（design.md D4，GET /projects 与 /projects/:id 透出）。
   *  11 字段 = 10 存储字段 + attention_count；agentStatus 水合失败省略。无任务为 []。 */
  tasks: TaskSummary[];
}

export interface ProjectDetail extends Project {}

/** 项目任务摘要（GET /projects 与 /projects/:id 的 tasks[] 元素）。
 *  字段名与 internal/api projectTaskSummaryDTO 对齐。 */
export interface TaskSummary {
  id: string;
  name: string;
  status: string;
  init_status: string;
  branch: string;
  worktree_path: string;
  /** 任务运行模式（必有）：worktree | local-path。 */
  mode: TaskMode;
  /** 任务权限模式（必有，task-permission-mode D7）：ask | all-approve | ai-auto。 */
  permission_mode: TaskPermissionMode;
  last_error?: string;
  /** json.RawMessage 原样透传：客户端收到的是数组而非字符串。 */
  notice?: NoticeItem[];
  updated_at: number;
  /** agent 运行态（idle/busy/retry）；非 active 或水合失败省略。 */
  agentStatus?: string;
  attention_count: number;
  /** 当前存活 runtime 实例令牌（无 runtime 省略）；仅做同 task 内等值比较，不解析。 */
  runtime_instance_id?: string;
}

/** 权限请求信号（attentionDTO.permissions[] 元素）。 */
export interface PermissionSignal {
  id: string;
  permission: string;
  patterns: string[];
  since: number;
}

/** 提问信号单个条目。 */
export interface QuestionItem {
  header: string;
  question: string;
}

/** 提问请求信号（attentionDTO.questions[] 元素）。 */
export interface QuestionSignal {
  id: string;
  questions: QuestionItem[];
  since: number;
}

/** 注意力信号快照（design.md D6 GET /tasks/:id 与 /tasks/active 透出）。
 *  空集合为非 nil 空数组（后端保证）；unsupported 透出空数组。 */
export interface Attention {
  permissions: PermissionSignal[];
  questions: QuestionSignal[];
}

export interface TaskSession {
  session_id: string;
  last_seen_at: number;
}

export interface NoticeItem {
  code: string;
  message: string;
  ts: number;
}

export interface Task {
  id: string;
  project_id: string;
  /** 所属项目类型（add-plain-dir-project D6）：Git 能力判定唯一依据（仅 dir 隐藏 Git tab，D8）。 */
  project_kind: ProjectKind;
  name: string;
  branch: string;
  /** 来源分支全限定 ref（必有，workbench-base-ref-and-overflow D1）：worktree 任务为落库
   *  全限定 ref（refs/heads/... | refs/remotes/...），非 worktree 与历史空值为空串；
   *  展示短名转换在前端（baseRefShortName）。旧服务端缺字段时按空串降级（`?? ''`）。 */
  base_ref: string;
  status: string;
  worktree_path: string;
  /** 任务运行模式（必有）：worktree | local-path；任务行分支展示（isGitlessTask）与
   *  删除文案/序列按 mode 判定，Git 能力不再按 mode 判定（仅 dir 隐藏，D8）。 */
  mode: TaskMode;
  /** 任务权限模式（必有）：已保存值；修改走专用模式端点（updateTaskPermissionMode），
   *  通用 PATCH 不涉及该字段。运行中进程的实际生效值见 TaskDetail.effective_permission_mode。 */
  permission_mode: TaskPermissionMode;
  last_port?: number;
  last_error?: string;
  /** 服务端以 json.RawMessage 原样输出，客户端收到的是数组而非字符串。 */
  notice?: NoticeItem[];
  delete_mode?: string;
  /** init 脚本状态（project-lifecycle-config）：none|pending|running|succeeded|failed。后端 DTO 始终返回。 */
  init_status: string;
  /** init 失败原因（权威信息，日志仅辅助）。 */
  init_error?: string;
  created_at: number;
  updated_at: number;
  sessions?: TaskSession[];
  /** agent 运行态（design.md 2.8）：idle/busy/retry；非 active 或查询失败为空串。 */
  agentStatus?: string;
  /** 注意力信号快照（design.md D6 GET /tasks/:id 透出）。空数组非 null；unsupported 为空数组。 */
  attention?: Attention;
}

/** 任务详情（详情 GET /tasks/:id 与详情 SSE 帧，fix-ai-auto-permission-and-tab-focus D4/D8）：
 *  通用 Task 全字段 + effective_permission_mode。effective 仅存在于详情读模型与模式端点
 *  响应；通用 Task（列表/摘要/通用 PATCH 响应）MUST NOT 含该字段。 */
export interface TaskDetail extends Task {
  /** 当前实际生效的权限模式（必有，按运行进程推导）：无运行进程时与 permission_mode 一致；
   *  差异仅出现在涉及 all-approve 的转换（新模式下次激活生效）。 */
  effective_permission_mode: TaskPermissionMode;
}

/** PATCH /tasks/:id/permission-mode 响应（fix-ai-auto-permission-and-tab-focus D4 外部契约）：
 *  固定两模式字段（同值保存同样 200）。 */
export interface TaskPermissionModeView {
  permission_mode: TaskPermissionMode;
  effective_permission_mode: TaskPermissionMode;
}

/** 通用任务信息 PATCH 响应回写页面任务（D8 合并保留）：响应不含 effective_permission_mode，
 *  整体替换会丢失「下次激活生效」提示——MUST 保留回写前页面上的当前 effective 值。 */
export function mergeTaskInfoPatch(prev: TaskDetail, updated: Task): TaskDetail {
  return { ...updated, effective_permission_mode: prev.effective_permission_mode };
}

/** 权限模式端点响应回写页面任务：仅合并两个模式字段，其余字段保持不变（D8）。 */
export function mergePermissionModeView(
  prev: TaskDetail,
  view: TaskPermissionModeView,
): TaskDetail {
  return {
    ...prev,
    permission_mode: view.permission_mode,
    effective_permission_mode: view.effective_permission_mode,
  };
}

/** PATCH /tasks/:id 请求体（task-info-editable）：presence 语义——仅提供的字段参与更新；
 *  空对象 `{}` 幂等返回当前任务 DTO。 */
export interface TaskInfoPatch {
  name?: string;
  branch_slug?: string;
}

/** GET/PUT /config/branch-prefix DTO（worktree-branch-prefix）：仅前缀字符串，不含 `/`。 */
export interface BranchPrefixConfig {
  prefix: string;
}

export interface TerminalInfo {
  terminal_id: string;
}

/** GET /tasks/active 响应元素（历史路径 sessions/active，见 cross-project-active-sessions design.md D3）。
 *  agentStatus 水合失败/超时时省略，渲染按未知降级处理。 */
export interface ActiveSessionItem {
  task_id: string;
  project_id: string;
  project_name: string;
  name: string;
  branch: string;
  worktree_path: string;
  /** 任务运行模式（必有）：worktree | local-path；与 projects 摘要同源。 */
  mode: TaskMode;
  /** 任务权限模式（必有，task-permission-mode D7）：与 projects 摘要同源。 */
  permission_mode: TaskPermissionMode;
  /** 最近活跃时间（Unix 秒）：task_sessions.last_seen_at 的 MAX，无会话行回退 tasks.updated_at。 */
  last_active_at: number;
  agentStatus?: string;
  /** 注意力信号快照（design.md D6 GET /tasks/active 透出）。空数组非 null；unsupported 为空数组。 */
  attention?: Attention;
}

/** diff 审阅三态（review-mode P0 契约 §2.1）。 */
export type ReviewState = 'unreviewed' | 'reviewed' | 'outdated';

/** 审阅视图/作用域（契约 §2.2）：task=任务变更（merge-base→工作区），working=未提交（HEAD→工作区）；
 *  master=与 master 对比（master 类分支当前 tip→工作区，master-view 契约 M1）。 */
export type ReviewScope = 'task' | 'working' | 'master';

/** GET /tasks/:id/git/status 文件条目（契约 §2.4.1）：每路径唯一一行。
 *  committedAhead 仅 view=task 有意义：HEAD blob 与 merge-base blob 不同。 */
export interface GitFileEntry {
  path: string;
  additions: number;
  deletions: number;
  isBinary: boolean;
  reviewState: ReviewState;
  committedAhead: boolean;
}

/** GET /tasks/:id/git/status 响应：三字段每个视图均返回（master-view M1）。
 *  masterAvailable=false（仓库无 master/main 基线）时 masterRef/masterShortOid 为空串；
 *  masterRef 为实际解析到的全限定 ref（如 refs/remotes/origin/master），展示时取短名。 */
export interface GitStatus {
  branch: string;
  files: GitFileEntry[];
  masterAvailable: boolean;
  masterRef: string;
  masterShortOid: string;
}

/** POST /tasks/:id/git/discard 响应（契约 §2.4.1）。 */
export interface GitDiscardResult {
  mode: 'restore' | 'delete';
  clearedAnnotations: number;
}

/** GET /tasks/:id/git/human-ops 条目（契约 §2.4.1）：diffstat 无法计算时为空串。 */
export interface HumanOp {
  path: string;
  opType: 'edit' | 'discard';
  discardMode: '' | 'restore' | 'delete';
  diffstat: string;
  updatedAt: number;
}

export interface HumanOpsResult {
  ops: HumanOp[];
}

/** 项目级文件屏蔽规则（契约 §2.5.3）：逐行 gitignore 子集 glob。 */
export interface ReviewIgnoreResult {
  patterns: string[];
}

/** GET /tasks/:id/git/diff 响应（codemirror-git-diff spec「文件 diff 查看」）。
 *  八字段始终全部返回：两侧版本内容 + 存在性 + git mode + 二进制/截断标记。
 *  mode 为 git 八进制 mode 文本（100644/100755/120000 symlink/160000 gitlink），
 *  不存在侧的 content 与 mode 均为空串。
 *  isBinary=true 时两侧内容为空串；truncated 仅表示大小截断（单侧 512KB 上限），不兼任二进制含义。 */
export interface GitDiffResult {
  oldContent: string;
  newContent: string;
  oldExists: boolean;
  newExists: boolean;
  oldMode: string;
  newMode: string;
  isBinary: boolean;
  truncated: boolean;
  /** 当前条目视图指纹（review-mode P0 契约 §1.2），作为 PUT reviewed 的 expectedFingerprint。 */
  fingerprint: string;
  reviewState: ReviewState;
}

/** GET /tasks/:id/git/files 条目（review-mode P0 契约 §2.3）：浏览模式全仓路径，无审阅语义。 */
export interface GitRepoFileEntry {
  path: string;
}

/** GET /tasks/:id/git/files 响应：已跟踪 + 未跟踪非忽略文件，合并排序。 */
export interface GitRepoFilesResult {
  files: GitRepoFileEntry[];
}

export interface EnvVar {
  key: string;
  value: string;
}

/** GET/PUT /projects/:id/lifecycle-config（project-lifecycle-config design.md §8）。 */
export interface LifecycleConfig {
  inherit_patterns: string;
  init_script: string;
  pre_delete_script: string;
}

/** GET env 响应；PUT/DELETE 响应仅含 restartRequired + warning。 */
export interface EnvResponse {
  vars?: EnvVar[];
  restartRequired: boolean;
  warning?: string;
}

/** 全局环境变量模式（design.md 2.9）：follow_host 激活时从服务端进程 env 解析。 */
export type GlobalEnvMode = 'follow_host' | 'manual';

export interface GlobalEnvVar {
  key: string;
  mode: GlobalEnvMode;
  /** manual 模式的显式值；follow_host 为空。 */
  value: string;
  /** follow_host 模式下服务端进程的当前解析值；宿主未设置为空串。 */
  resolvedValue: string;
}

/** GET /env 响应；PUT/DELETE 响应仅含 restartRequired + warning。 */
export interface GlobalEnvResponse {
  vars?: GlobalEnvVar[];
  restartRequired: boolean;
  warning?: string;
}

/** 系统环境变量来源（host-env-sync-and-display D4）：进程环境 / login shell 捕获 / 两者皆有。 */
export type HostEnvSource = 'process' | 'shell' | 'both';

/** GET /env/host 合并视图条目；value 为明文（UI 默认掩码展示）。 */
export interface HostEnvVar {
  key: string;
  value: string;
  source: HostEnvSource;
}

/** GET /env/host 与 POST /env/host/refresh 成功响应（同构）。 */
export interface HostEnvResponse {
  vars?: HostEnvVar[];
}

export interface OcConfigInfo {
  name: string;
}

export interface OcConfigContent {
  name: string;
  content: string;
  mtime: number;
  hash: string;
}

export interface OcConfigSaveResult {
  mtime: number;
  hash: string;
  affectedActiveTasks: string[];
  restartRequired: boolean;
}

/** GET /server/status 响应（internal/api handleServerStatus，map key 即字段名）。 */
export interface ServerStatus {
  opencodeVersion: string;
  tmuxVersion: string;
  shutdownPolicy: string;
  watchdogState: 'off' | 'running' | 'degraded';
  contractMinVersion: string;
  contractBaseline: string;
  versionVerified: boolean;
  /**
   * 机器实装 opencode 主版本（后端 ExtractOpenCodeMajor）：1=v1、2=v2、0=unknown。
   * 后端始终下发；0 表示探测/解析失败。前端版本标识优先读取该字段。
   */
  opencodeMajor?: number;
  /**
   * 能力健康快照（opencode-v1-spi-provider tasks 3.8；internal/api
   * capabilityHealthDTO）。后端未装配 provider 时整个字段省略。
   */
  capabilities?: ServerStatusCapability[];
}

/** GET /server/status capabilities 数组元素（internal/api/server.go capabilityHealthDTO）。 */
export interface ServerStatusCapability {
  primitive: string;
  scope: string;
  epoch: number;
  state: string;
  reason: string;
  taskId: string;
  session: {
    providerId: string;
    providerInstanceId: string;
    upstreamId: string;
  } | null;
}

/** 全局 AI provider 配置（ai-worktree-naming design.md D6）：GET/PUT /ai/config 同形响应。 */
export interface AIConfig {
  configured: boolean;
  provider: string;
  base_url: string;
  model: string;
  api_key_masked: string;
  /** 思考强度："" = 未设置/默认（不下发参数），否则 off | low | medium | high。 */
  thinking: string;
  load_error?: string;
}

/** 通知配置五类别开关（snake_case 与后端 DTO 对齐）。 */
export interface NotificationCategories {
  question: boolean;
  permission: boolean;
  idle: boolean;
  retry: boolean;
  error: boolean;
}

/** 通知配置 bark 渠道（GET 为 token_masked，PUT 提交 token）。 */
export interface NotificationBarkChannel {
  enabled: boolean;
  endpoint: string;
  token_masked?: string;
}

/** 通知配置 wecom 渠道（GET 为 url_masked 必填，PUT 提交 url）。
 *  完整 webhook URL 整体按密钥保护，url_masked 仅为 `***` 或空串，MUST NOT 回显原文。 */
export interface NotificationWecomChannel {
  enabled: boolean;
  url_masked: string;
}

/** 通知配置 channels 结构。 */
export interface NotificationChannels {
  web: { enabled: boolean };
  bark: NotificationBarkChannel;
  macos: { enabled: boolean };
  wecom: NotificationWecomChannel;
}

/** GET /api/v1/notification/config 响应（token_masked 形态）。
 *  load_error 只读、仅配置损坏时出现。 */
export interface NotificationConfig {
  enabled: boolean;
  categories: NotificationCategories;
  idle_timeout_seconds: number;
  channels: NotificationChannels;
  llm_summary: boolean;
  base_url: string;
  load_error?: string;
}

/** PUT /api/v1/notification/config 请求体：bark 令牌字段名为 token（非 token_masked），
 *  wecom webhook 字段名为 url（非 url_masked）。 */
export interface NotificationConfigPut {
  enabled: boolean;
  categories: NotificationCategories;
  idle_timeout_seconds: number;
  channels: {
    web: { enabled: boolean };
    bark: { enabled: boolean; endpoint: string; token: string };
    macos: { enabled: boolean };
    wecom: { enabled: boolean; url: string };
  };
  llm_summary: boolean;
  base_url: string;
}

/** 测试通知响应元素：status ∈ success | failed | skipped。 */
export interface NotificationTestResult {
  name: string;
  status: 'success' | 'failed' | 'skipped';
  error: string;
}

/** 通知 SSE 帧意图（event: notification 的 data，snake_case 七字段）。 */
export interface NotificationIntent {
  task_id: string;
  task_name: string;
  category: string;
  level: string;
  title: string;
  body: string;
  url: string;
}

// ---------- diff review 批注/提交/文件编辑（diff-review-workbench design.md D8，
// 与 internal/api/annotations.go、git.go 的 DTO 逐字对齐，字段一律 camelCase） ----------

/** 批注锚定侧（annotationDTO.side）。 */
/** 语义高亮归一化类别（后端 legend 归一化唯一契约；CSS 侧 `.sem-tok.sem-<category>` 与 `--sem-<category>` 同名）。 */
export const SEMANTIC_TOKEN_CATEGORIES = [
  'funcDecl',
  'methodDecl',
  'funcCall',
  'methodCall',
  'type',
  'interfaceType',
  'builtinType',
  'field',
  'param',
  'paramDecl',
  'const',
  'constDecl',
  'namespace',
  'variable',
] as const;
export type SemanticTokenCategory = (typeof SEMANTIC_TOKEN_CATEGORIES)[number];

export type LspNavUsageKind = 'call' | 'write' | 'read' | 'impl' | 'decl';
export type LspNavSymbolKind = 'func' | 'method' | 'field' | 'var' | 'const' | 'type' | 'interface';

/** 符号跳转落点（后端冻结形状）：line/character 为 0-based UTF-16；external=true 时 path 为空、externalPath 为绝对路径；
 *  库内条目 externalPath 为空串；usageKind 缺省表示库外或无法分类。 */
export interface LspNavLocation {
  path: string;
  line: number;
  character: number;
  external: boolean;
  externalPath?: string;
  usageKind?: LspNavUsageKind;
  generated?: boolean;
  /** 该行文本（trim 后截断约 120 字符；库外条目为空串）：仅用法列表展示，空串不渲染。 */
  preview?: string;
}

/** GET /api/v1/tasks/{id}/lsp/navigate：非 ok 时其余字段可省略。
 *  status=ok 且 kind=definition 时 target 可能为 null（点击非标识符），前端静默不动作；
 *  installHint 为后端可选增量，当前前端不展示（unavailable/unsupported 保持静默）。 */
export interface LspNavigateResponse {
  status: 'ok' | 'warming' | 'unavailable' | 'unsupported';
  kind?: 'definition' | 'references';
  target?: LspNavLocation | null;
  references?: LspNavLocation[];
  symbolKind?: LspNavSymbolKind;
  excludedTestCount?: number;
  excludedGeneratedCount?: number;
  truncated?: boolean;
  installHint?: string;
  /** 点击位置的 gopls hover（签名 + 文档注释，markdown 或纯文本）；后端 omitempty，可缺省。 */
  hover?: { contents: string };
}

/** GET /api/v1/tasks/{id}/lsp/status：idle=未启动过（非错误）；warming=冷启动在途；
 *  ready=可用；unavailable=未安装/熔断/崩溃（detail/installHint 可缺省）。 */
export interface LspStatusResponse {
  status: 'idle' | 'warming' | 'ready' | 'unavailable';
  detail?: string;
  installHint?: string;
}

/** GET /api/v1/tasks/{id}/lsp/semantic-tokens?path=<p>（后端冻结形状，非 ok 时其余字段可省略）。 */
export interface LspSemanticTokensResponse {
  status: 'ok' | 'warming' | 'unavailable' | 'unsupported';
  /** SHA-256 小写 hex：UTF-8 字节，输入为 fileedit 规范化后的文档文本（CRLF/CR→\n、去 BOM）。 */
  contentHash: string;
  /** legend 为归一化类别名数组（类别名即 SEMANTIC_TOKEN_CATEGORIES 之一）。 */
  legend: string[];
  /** 扁平 4 元组：每 token 4 个整数 [deltaLine, deltaStartChar, length, categoryIndex]（UTF-16 坐标，无 modifiers）。
   *  categoryIndex 为 legend 下标。 */
  data: number[];
}

export type DiffSide = 'old' | 'new';

/** 换行风格（diffreview.LineEnding）。 */
export type LineEnding = 'lf' | 'crlf';

/** 文件编辑不可编辑原因七值枚举（diffreview.ReadReasonCode，design.md D5）。 */
export type FileEditReasonCode =
  | 'binary'
  | 'non_utf8'
  | 'mixed_line_endings'
  | 'too_large'
  | 'not_regular'
  | 'missing'
  | 'read_only';

/** 批注（annotationDTO）。stale 由服务端 D4 惰性计算；revision 随每次实变严格 +1。 */
export interface Annotation {
  id: string;
  path: string;
  side: DiffSide;
  startLine: number;
  endLine: number;
  snapshotStartLine: number;
  snapshotLineCount: number;
  snapshot: string;
  comment: string;
  revision: number;
  stale: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 提交快照条目（submissionItemDTO）：不含 snapshotLineCount（由 snapshot 行数推导，
 *  不属于提交快照契约）。 */
export interface SubmissionItem {
  annotationId: string;
  path: string;
  side: DiffSide;
  startLine: number;
  endLine: number;
  snapshotStartLine: number;
  snapshot: string;
  comment: string;
}

/** 提交状态（submissionDTO.status）。 */
export type SubmissionStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'delivery_unknown';

/** 提交记录（submissionDTO）。sentAt 仅 status=sent 时非 null；items 始终存在（可为空数组）。 */
export interface Submission {
  id: string;
  status: SubmissionStatus;
  note: string;
  payload: string;
  truncated: boolean;
  error: string;
  createdAt: number;
  sentAt: number | null;
  items: SubmissionItem[];
}

/** 提交能力（submitCapabilityDTO）：state 不暴露 absent，前端按 unknown 降级处理。 */
export interface SubmitCapability {
  state: 'supported' | 'unsupported' | 'unknown';
  reason: string;
}

/** GET /tasks/:id/annotations 响应。 */
export interface AnnotationsListResponse {
  annotations: Annotation[];
  submitCapability: SubmitCapability;
}

/** POST /tasks/:id/annotations 请求体（createAnnotationReq）。 */
export interface AnnotationCreateInput {
  path: string;
  side: DiffSide;
  startLine: number;
  endLine: number;
  snapshotStartLine: number;
  snapshotLineCount: number;
  snapshot: string;
  comment: string;
}

/** 提交类型（契约 §2.4.1）：review 缺省；commit/human_ops 允许零批注。 */
export type SubmissionType = 'review' | 'commit' | 'human_ops';

/** 提交批次条目（submissionItemReq）：id + revision（1..MaxInt64 JSON 整数）。 */
export interface SubmissionAnnotationRef {
  id: string;
  revision: number;
}

/** GET /tasks/:id/annotation-submissions 分区响应：queue=queued/sending（seq ASC）、
 *  history=sent（sent_at DESC, seq DESC）、failures=failed/delivery_unknown（created_at DESC, seq DESC）。 */
export interface SubmissionsListResponse {
  queue: Submission[];
  history: Submission[];
  failures: Submission[];
}

/** GET /tasks/:id/git/file 判别联合 editable=true 分支（fileEditEditableDTO）。 */
export interface FileEditReadEditable {
  editable: true;
  content: string;
  baseHash: string;
  lineEnding: LineEnding;
  hasBom: boolean;
  mode: string;
}

/** GET /tasks/:id/git/file 判别联合 editable=false 分支（fileEditNotEditableDTO）。 */
export interface FileEditReadNotEditable {
  editable: false;
  reasonCode: FileEditReasonCode;
  reason: string;
}

/** 文件编辑读取判别联合（design.md D5/D8）：两组分支字段互斥。 */
export type FileEditRead = FileEditReadEditable | FileEditReadNotEditable;

/** POST /tasks/:id/git/file 请求体（fileEditWriteReq）。 */
export interface FileEditWriteInput {
  path: string;
  content: string;
  baseHash: string;
  lineEnding: LineEnding;
  baseMode: string;
}

/** POST /tasks/:id/git/file 响应（fileEditWriteResp）：写回成功后的新基线 hash。 */
export interface FileEditWriteResult {
  baseHash: string;
}

/** 过渡态：操作进行中，UI 禁用操作并显示 spinner。 */
export const TRANSITIONAL_STATUS = new Set([
  'creating',
  'activating',
  'suspending',
  'deleting',
]);

export const FAILED_STATUS = new Set(['creation_failed', 'deletion_failed']);

export function isTransitional(status: string): boolean {
  return TRANSITIONAL_STATUS.has(status);
}

/**
 * init 门禁（tasks.md 5.3 / design.md §5）：仅 none|succeeded 可激活（空串原因）；
 * 缺失/空串/未知值一律 fail-closed 阻断（同后端 Activate 门禁，防御契约漂移）。
 * init_error 为权威失败信息。
 */
export function initActivateBlockReason(task: Task): string {
  switch (task.init_status) {
    case 'none':
    case 'succeeded':
      return '';
    case 'pending':
    case 'running':
      return 'init 进行中，完成后方可激活';
    case 'failed':
      return task.init_error ? `init 失败：${task.init_error}` : 'init 失败，请查看日志';
    default:
      return `init 状态未知（${task.init_status ?? ''}），暂不可激活`;
  }
}

export function parseNotice(raw: Task['notice']): NoticeItem[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.filter(
      (n): n is NoticeItem =>
        !!n && typeof n === 'object' && typeof (n as NoticeItem).message === 'string',
    );
  }
  return [];
}

/**
 * 任务行分支展示判定（add-plain-dir-project D7 / add-local-path-task-mode 6.2）：dir 任务与
 * repo local-path 任务无分支概念（task.branch 恒空），任务行分支名/分支图标显隐统一按
 * kind+mode 判定，MUST NOT 判空（branch）推断；projectKind 缺席（sessions-only 无 projects
 * 快照）时按 mode 判定。
 * 注意：Git 能力显隐（Git tab/面板入口）不经过本函数——仅按 project_kind==='dir' 判定
 * （add-local-path-task-mode D8），repo local-path 任务开放 Git 面板。
 */
export function isGitlessTask(projectKind: ProjectKind | undefined, mode: TaskMode): boolean {
  return projectKind === 'dir' || mode === 'local-path';
}
