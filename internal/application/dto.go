// dto.go 定义 API 契约侧的任务/会话/注意力/Git DTO 与状态常量（design.md D5/§21）。
//
// sse-active-sessions P1.9a：定义自 internal/task 迁移至此，锁定 import 方向
// api → application（design.md D0:55）；internal/task 保留同名类型/常量别名，
// 既有引用零改动。字段、JSON tag、常量值与迁移前逐字一致（零 wire/DTO/行为变更）。
package application

import (
	"database/sql"

	appagent "ocdeck/internal/application/agentprovider"
)

// DeleteMode 删除模式（design.md §19）。
type DeleteMode string

const (
	DeleteNormal DeleteMode = "normal"
	DeleteForce  DeleteMode = "force"
)

// TerminalID 标识一个 shell 终端（design.md §18 CreateShell/CloseShell）。
type TerminalID string

// Status 用户态 + 内部过渡态（design.md §5）。
const (
	StatusSuspended      = "suspended"
	StatusActive         = "active"
	StatusArchived       = "archived"
	StatusCreating       = "creating"
	StatusCreationFailed = "creation_failed"
	StatusActivating     = "activating"
	StatusSuspending     = "suspending"
	StatusDeleting       = "deleting"
	StatusDeletionFailed = "deletion_failed"
)

// InitStatus init_status 域（design.md §3：none | pending | running | succeeded | failed）。
// Create 链按是否配置 init 脚本落 pending（待 InitRunner 执行）或 none（无脚本直接激活）。
// 既有任务迁移为 none。Activate 门禁按 §5 五分支放行/拒绝。
const (
	InitStatusNone      = "none"
	InitStatusPending   = "pending"
	InitStatusRunning   = "running"
	InitStatusSucceeded = "succeeded"
	InitStatusFailed    = "failed"
)

// TaskRow tasks 表行映射（解耦 store 包结构，design.md §18）。
// BaseRef 为 repo 任务的基线分支全引用，dir 项目任务为空串（add-plain-dir-project D10）。
// Mode 为任务级运行模式（add-local-path-task-mode D1）：worktree | local-path，
// 取值常量定义于 internal/task（与 ProjectKind 同处）。
// PermissionMode 为任务级权限模式（task-permission-mode D1）：ask | all-approve | ai-auto，
// 取值常量定义于 internal/task。
type TaskRow struct {
	ID              string
	ProjectID       string
	Name            string
	Branch          string
	Status          string
	WorktreePath    string
	LastPort        sql.NullInt64
	LastError       sql.NullString
	Notice          sql.NullString
	DeleteMode      sql.NullString
	EnvSnapshot     sql.NullString
	CreatedAt       int64
	UpdatedAt       int64
	ArchivedAt      sql.NullInt64
	InitStatus      string
	InitError       sql.NullString
	BaseRef         string
	AnchorSessionID sql.NullString
	Mode            string
	PermissionMode  string
	ProviderID      string
}

// CreateTaskOptions 创建任务的请求选项（add-local-path-task-mode D3）：
// 避免位置参数膨胀；Mode 为空串表示缺省（repo → worktree；dir → local-path），
// 非空时 MUST 为任务包定义的合法模式值（非法值由 task 层 invalid_input 拒绝）。
// PermissionMode 为任务级权限模式（task-permission-mode D2）：空串=缺省（→ ask），
// 非空时 MUST 为任务包定义的合法取值（非法值由 task 层 invalid_input 拒绝）。
// BranchSlug 为可选显式分支 slug（task-info-editable D5）：nil/trim 后空 = 未提供
// （走 LLM/slugify 命名）；非空 trim 后直接使用（跳过 LLM 与机械 slugify）。
type CreateTaskOptions struct {
	Name           string
	BaseRef        string
	Mode           string
	PermissionMode string
	BranchSlug     *string
}

// UpdateTaskInfoOptions 任务信息修改的请求选项（task-info-editable D1）。
// 字段 presence 语义：nil = 不修改该项（JSON 缺失或 null）；Name 原值存储（保留首尾空白）；
// BranchSlug trim 后为空视为未提供。定义在 application 锁定 api → application import 方向
// （与 CreateTaskOptions 同型）。
type UpdateTaskInfoOptions struct {
	Name       *string
	BranchSlug *string
}

// PermissionModeView 任务权限模式视图（task-permission-mode D6/D8，tasks 1.4）：
// PermissionMode 为已保存的持久化值；EffectivePermissionMode 为按运行事实推导的
// 有效模式（--auto 进程恒 all-approve，DR1）。由 task 层单一推导函数产出，
// 供详情 GET/详情 SSE/PATCH 响应/通知快照复用。
type PermissionModeView struct {
	PermissionMode          string
	EffectivePermissionMode string
}

// SessionRow 会话归属行（解耦 store 包结构，design.md §18）。
type SessionRow struct {
	TaskID           string
	SessionID        string
	SessionCreatedAt int64
	FirstSeenAt      int64
	LastSeenAt       int64
	// ParentID 非空表示 background subagent 子会话；空为顶层会话（design.md §4 锚定隔离）。
	ParentID string
}

// ActiveTaskOverviewRow 跨项目 active 任务概览投影行（cross-project-active-sessions D1/D2）。
// 仅供 GET /api/v1/tasks/active 读模型：字段与 store.ActiveTaskOverviewRow 一一对应，
// 不携带 agentStatus（由 API 层组装读内存快照填充到 DTO，sse-active-sessions P2.2）。
// Mode 为任务级运行模式、Kind 为项目类型（add-local-path-task-mode D7）：API 组装按
// kind+mode 组合 fail-closed 校验（合法组合仅 (repo,worktree)/(repo,local-path)/(dir,local-path)）。
// PermissionMode 为任务级权限模式（task-permission-mode D7）：API 组装 fail-closed 校验三值域。
type ActiveTaskOverviewRow struct {
	ID             string
	ProjectID      string
	ProjectName    string
	Name           string
	Branch         string
	WorktreePath   string
	Mode           string
	PermissionMode string
	Kind           string
	LastActiveAt   int64
}

// --- 注意力信号三层类型模型（含 Since，本地首次观察时间） ---

// PendingPermission task 层 pending 权限请求。Since 为本地首次观察 Unix 秒
// （SSE asked 到达时刻；REST 对账同 ID 保留原 since，新 ID 取对账时刻，design.md D6）。
// 嵌入 provider-neutral PermissionPayload（opencode-v1-spi-provider tasks 3.6：
// DTO 去除 opencode.* 类型依赖；嵌入字段名保持 PermissionRequest，JSON 序列化
// 字段形状不变）。
type PendingPermission struct {
	appagent.PermissionRequest
	Since int64
}

// PendingQuestion task 层 pending 问题请求。Since 同 PendingPermission。
type PendingQuestion struct {
	appagent.QuestionRequest
	Since int64
}

// Attention 是任务注意力信号的只读快照（design.md D6 API 透出）。
// 拷贝语义：attentionSnapshot 返回深拷贝，调用方可安全持有。
// 无 pending 时为非 nil 空切片（空数组非 null，spec）。
type Attention struct {
	Permissions []PendingPermission
	Questions   []PendingQuestion
}

// ProjectTaskSummary 项目任务摘要（design.md D4：10 存储字段 + attention_count，
// GET /projects tasks 摘要）。Mode 为任务级运行模式（add-local-path-task-mode D7：
// worktree | local-path），API 组装按 kind 校验组合，非法 fail-closed。
// PermissionMode 为任务级权限模式（task-permission-mode D7），API 组装校验三值域，非法 fail-closed。
// RuntimeInstanceID 为当前存活 runtime 的实例令牌（空串 = 无 runtime），仅做同任务等值比较。
type ProjectTaskSummary struct {
	TaskID            string
	Name              string
	ProjectID         string
	Status            string
	InitStatus        string
	Branch            string
	Mode              string
	PermissionMode    string
	WorktreePath      string
	LastError         string
	Notice            string
	UpdatedAt         int64
	AttentionCount    int
	RuntimeInstanceID string
}

// GitFileDTO 单文件状态（design.md §21 git/status，与 internal/api/git.go gitFileDTO 字段一致）。
type GitFileDTO struct {
	Path      string `json:"path"`
	X         string `json:"x"`
	Y         string `json:"y"`
	Staged    bool   `json:"staged"`
	Unstaged  bool   `json:"unstaged"`
	Untracked bool   `json:"untracked"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	IsBinary  bool   `json:"isBinary"`
}

// GitStatusDTO status 响应（含当前分支，design.md §21 git/status）。
type GitStatusDTO struct {
	Branch string       `json:"branch"`
	Files  []GitFileDTO `json:"files"`
}

// GitDiffDTO diff 响应（单文件两侧版本内容，design.md §21 git/diff、codemirror-git-diff design D1）。
// 八字段 MUST 始终全部返回：oldContent/newContent 为两侧内容（UTF-8 文本契约，不承诺字节级
// round-trip），任一侧不存在（oldExists/newExists=false）时该侧内容与 mode 为空串；
// oldMode/newMode 为该侧 git 八进制 mode 文本（100644/100755/120000/160000，取自 ref/index
// 探测记录或工作区类型/权限位）；isBinary=任一侧二进制（前 8000 字节含 NUL，mode 为
// 120000/160000 的侧不参与嗅探），置位时两侧内容为空；truncated=任一侧内容大小超 512KB 的
// 截断标记，MUST NOT 兼任二进制含义。派生规则以 git-operations spec「文件 diff 查看」为唯一来源。
type GitDiffDTO struct {
	OldContent string `json:"oldContent"`
	NewContent string `json:"newContent"`
	OldExists  bool   `json:"oldExists"`
	NewExists  bool   `json:"newExists"`
	OldMode    string `json:"oldMode"`
	NewMode    string `json:"newMode"`
	IsBinary   bool   `json:"isBinary"`
	Truncated  bool   `json:"truncated"`
	// OldTruncated/NewTruncated 为单侧截断标志（F9 stale 逐侧判定用，内部字段，不参与 JSON 输出）。
	OldTruncated bool `json:"-"`
	NewTruncated bool `json:"-"`
}

// GitBranchDiffFileEntry 分支对比（three-dot）文件列表单条目（git-page-enhancements D2/D3），
// json tag 风格与 GitFileDTO 一致。字段为 numstat 统计：二进制条目增删行数恒 0 且 IsBinary=true。
type GitBranchDiffFileEntry struct {
	Path      string `json:"path"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	IsBinary  bool   `json:"isBinary"`
}

// GitBranchDiffFilesDTO 分支对比文件列表响应（git-page-enhancements D2）。
// BaseRef 写入用户输入的原始 base 值（不规范化改写）；MUST NOT 含任何 OID 字段
//（OID 仅为服务端内部值，不暴露给前端）。
type GitBranchDiffFilesDTO struct {
	BaseRef string                   `json:"baseRef"`
	Files   []GitBranchDiffFileEntry `json:"files"`
}
