package task

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"

	"ocdeck/internal/application"
	appagent "ocdeck/internal/application/agentprovider"
	"ocdeck/internal/application/runtime"
	apptask "ocdeck/internal/application/task"
	"ocdeck/internal/config"
	domain "ocdeck/internal/domain/agentprovider"
	"ocdeck/internal/infrastructure/lifecycle"
	"ocdeck/internal/infrastructure/process"
)

// TaskStore 抽象 TaskManager 所需的 store 能力（design.md §8/§18）。
// 方法签名对齐 internal/infrastructure/store.Queries，便于 *store.DB 直接实现（adapter 在 api 层）。
type TaskStore interface {
	// 项目
	GetProject(ctx context.Context, id string) (ProjectRow, error)
	// 任务
	CreateTask(ctx context.Context, t TaskRow) error
	GetTask(ctx context.Context, id string) (TaskRow, error)
	ListTasksByProject(ctx context.Context, projectID string) ([]TaskRow, error)
	ListAllTasks(ctx context.Context) ([]TaskRow, error)
	UpdateTaskStatus(ctx context.Context, id, status string, lastError sql.NullString) (application.TransitionResult, error)
	UpdateTaskStatusConditional(ctx context.Context, id, fromStatus, toStatus string, lastError sql.NullString) (application.TransitionResult, error)
	UpdateTaskEnvSnapshot(ctx context.Context, id string, envSnapshot sql.NullString) (application.MutationResult, error)
	UpdateTaskLastPort(ctx context.Context, id string, port int) (application.MutationResult, error)
	UpdateTaskNotice(ctx context.Context, id string, notice sql.NullString) (application.MutationResult, error)
	UpdateTaskNoticeCAS(ctx context.Context, id string, expected, newNotice sql.NullString) (application.MutationResult, error)
	SetTaskDeleteMode(ctx context.Context, id, mode string) (application.MutationResult, error)
	BeginDeleteIntent(ctx context.Context, id, mode string, fromStatuses []string) (application.TransitionResult, error)
	// BeginRetryDeleteIntent deletion_failed 重入意图（Retry 专用）：原子写 delete_mode +
	// status=deleting + last_error=NULL（评审 C-F3）。
	BeginRetryDeleteIntent(ctx context.Context, id, mode string) (application.TransitionResult, error)
	ArchiveTask(ctx context.Context, id string) (application.TransitionResult, error)
	RestoreTask(ctx context.Context, id string) (application.TransitionResult, error)
	DeleteTask(ctx context.Context, id string) (application.DeleteResult, error)
	// ReserveShellNumber 原子预留任务 shell 序号（parallel-orchestration-console design D0）：
	// 返回 max(持久 next, minNext) 并持久化 n+1；不推进 tasks.updated_at、不发业务事件。
	ReserveShellNumber(ctx context.Context, taskID string, minNext int) (int, error)
	// diff reviewed 三态盖章记录（docs/review-mode-p0-contract.md §1.1）
	ListDiffReviewedFiles(ctx context.Context, taskID, scope string) ([]DiffReviewedRow, error)
	UpsertDiffReviewedFile(ctx context.Context, taskID, scope string, r DiffReviewedRow) error
	DeleteDiffReviewedFile(ctx context.Context, taskID, scope, path string) error
	// 项目级文件屏蔽规则（docs/review-centric-refactor-contract.md §2.5.3）
	ListReviewIgnorePatterns(ctx context.Context, projectID string) ([]string, error)
	ReplaceReviewIgnorePatterns(ctx context.Context, projectID string, patterns []string) error
	// ApplyDiffDiscard 撤销记账原子三连（契约 §4），返回清除的未提交批注数。
	ApplyDiffDiscard(ctx context.Context, taskID, path, mode string, baselineZlib []byte, beforeHash, diffstat string) (int64, error)
	// 生命周期配置（design.md §2.1）
	GetLifecycleConfig(ctx context.Context, projectID string) (LifecycleConfigRow, error)
	UpsertLifecycleConfig(ctx context.Context, projectID, inheritPatterns, initScript, preDeleteScript string) error
	// init_status CAS（design.md §2.1/§3）
	CommitCreated(ctx context.Context, taskID, expectedStatus, initStatus string) (application.TransitionResult, error)
	ClaimInitRun(ctx context.Context, taskID string) (application.MutationResult, error)
	ClaimInitRerun(ctx context.Context, taskID string) (application.MutationResult, error)
	FinishInitRun(ctx context.Context, taskID, status string, initError sql.NullString) (application.MutationResult, error)
	ConvergeInterruptedInitRuns(ctx context.Context) (int64, error)
	// env
	ListGlobalEnvVars(ctx context.Context) ([]GlobalEnvVarRow, error)
	ListProjectEnvVars(ctx context.Context, projectID string) ([]EnvVarRow, error)
	ListTaskEnvVars(ctx context.Context, taskID string) ([]EnvVarRow, error)
	// sessions
	UpsertTaskSession(ctx context.Context, s SessionRow) error
	ListTaskSessions(ctx context.Context, taskID string) ([]SessionRow, error)
	// ListTopLevelTaskSessions 列出顶层会话（parent_id 为空），供锚定候选取最近顶层 session
	//（design.md §4 锚定隔离 background subagent 子会话）。
	ListTopLevelTaskSessions(ctx context.Context, taskID string) ([]SessionRow, error)
	// DeleteTaskSession 删除会话归属行，返回受影响行数（0=行不存在，幂等成功，P1.4.5 结构化）。
	DeleteTaskSession(ctx context.Context, taskID, sessionID string) (int, error)
	// ClaimTaskSession 原子 claim 一个 session 至本任务（add-plain-dir-project D8）。
	// 单事务"仅当 sessionID 未被他任务拥有时插入/更新本任务行；已被他任务拥有则
	// Claimed=false + OwnerTaskID"。ClaimResult.Changed=新插入或 last_seen_at/parent_id
	// 实际推进（P1.4.5 结构化）。不加跨任务唯一索引；冲突语义由调用方按入口处理
	//（SSE/对齐忽略+诊断，锚定失败+last_error）。
	ClaimTaskSession(ctx context.Context, taskID, sessionID string, createdAt, firstSeen, lastSeen int64, parentID string) (application.ClaimResult, error)
	// ClaimTaskSessionKey 按完整 SessionKey（provider/instance/upstream 三列谓词）
	// 原子 claim（opencode-v2-provider 评审 I5：事件消费保留命名空间——v2 会话
	// 归属行落 v2 命名空间）。冲突语义同 ClaimTaskSession。
	ClaimTaskSessionKey(ctx context.Context, taskID string, key domain.SessionKey, createdAt, firstSeen, lastSeen int64, parentID string) (application.ClaimResult, error)
	// ClaimTaskSessionAndSetAnchor 单事务 claim + 写入 tasks.anchor_session_id（D5）。
	// 冲突时归属与 anchor 均不修改。
	ClaimTaskSessionAndSetAnchor(ctx context.Context, taskID, sessionID string, createdAt, firstSeen, lastSeen int64, parentID string) (application.ClaimResult, error)
	// ClearTaskAnchorConditional 条件清空锚定（D5 CAS）：Matched=命中并清空。
	ClearTaskAnchorConditional(ctx context.Context, taskID, oldAnchor string) (application.MutationResult, error)
	// AcquireRecoveryPermit 原子写入一条 attempt 记录并返回窗口内 ordinal（D3）。
	AcquireRecoveryPermit(ctx context.Context, taskID string, now int64) (AcquirePermitResult, error)
	// CompleteRecoveryFailure 条件事务：expected=activating 时原子完成
	// status=suspended + last_error + 清 env_snapshot；CAS 失配三字段均不改。
	CompleteRecoveryFailure(ctx context.Context, id string, lastError sql.NullString) (application.TransitionResult, error)
	// CasActivationIfNoRecoveryDebt 激活准入原子事务（G3-18）：存在未清 recovery
	// debt → store.ErrRecoveryDebtPresent（零修改），否则执行 from→to CAS。
	CasActivationIfNoRecoveryDebt(ctx context.Context, id, fromStatus, toStatus string) (application.TransitionResult, error)
	// CompleteRecoveryFailureAndClearDebts 单事务终态收敛 + debt 整组删除（G3-18）。
	CompleteRecoveryFailureAndClearDebts(ctx context.Context, id string, lastError sql.NullString) (application.TransitionResult, error)
	// recovery_debts tagged debt（D3 pending/replay）：按 task_id 原地替换。
	UpsertRecoveryDebt(ctx context.Context, row RecoveryDebtRow) error
	DeleteRecoveryDebt(ctx context.Context, taskID string) error
	ListRecoveryDebts(ctx context.Context) ([]RecoveryDebtRow, error)
	// TouchOwnedTaskSession 条件 UPDATE 仅本任务已归属行的 last_seen_at（D8）。
	// 绝不插入；MutationResult.Matched=命中归属行（同值为 Matched+!Changed），!Matched
	//（未归属行）为正常路径。供 session.updated 事件使用（MUST NOT 创建归属）。
	TouchOwnedTaskSession(ctx context.Context, taskID, sessionID string, lastSeenAt int64) (application.MutationResult, error)
	// AlignTaskSessions 单事务原子对齐（D8 + design.md D0:80/86）：读 owned → 按 mode
	//（repo claim/ownedOnly 刷新）→ complete 删 owned 缺席行 + notice CAS 同事务提交
	//（expected 失配整事务回滚返回 application.AlignConflict）。返回结构化 AlignResult
	//（计数/AffectedSessionIDs/OwnedSessionIDs/TaskMutation/Conflicts）。
	AlignTaskSessions(ctx context.Context, taskID string, mode AlignMode, listed []SessionObservation, complete bool, notice application.NoticeMutation) (application.AlignResult, error)
	// GetTaskBinding 读取任务绑定 envelope（D3；无绑定 → (zero,false,nil)；存在但
	// 版本未知/畸形 fail-closed 错误）。tasks 4.2 迁移导入 runner 消费。
	GetTaskBinding(ctx context.Context, taskID string) (domain.TaskBinding, bool, error)
	// GetTaskProviderID 读取任务声明的 provider 标识（C7 门禁修复：生命周期副作用
	// 前按任务行 provider_id 做 registry 准入；行缺失 → sql.ErrNoRows）。
	GetTaskProviderID(ctx context.Context, taskID string) (string, error)
	// SetTaskBinding 写入任务绑定 envelope（Encode 校验结构完整性；行不存在 →
	// sql.ErrNoRows）。
	SetTaskBinding(ctx context.Context, taskID string, b domain.TaskBinding) error
	// CommitActivation 激活/恢复成功提交事务（opencode-v1-spi-provider tasks 4.3 /
	// design D9 binding 提交协议）：binding 写入与任务状态 CAS 同事务；CAS 失配
	// 或事务失败零持久化副作用（单命名空间单实现，不强制 mock 实现——sqlite
	// adapter 与 mockStore 满足；直接组合接口断言见 TaskStoreBindingCommitter）。
	CommitActivation(ctx context.Context, taskID string, b domain.TaskBinding, fromStatus, toStatus string) (application.TransitionResult, error)
	// ListActiveTaskOverview 聚合全部 active 任务的跨项目概览
	//（cross-project-active-sessions D2：JOIN projects + LEFT JOIN task_sessions）。
	ListActiveTaskOverview(ctx context.Context) ([]ActiveTaskOverviewRow, error)
	// --- 任务信息修改 + 改名恢复意图（task-info-editable D6；签名与 application.TaskRepository 对齐） ---

	// CommitTaskInfoUpdate 单事务原子提交任务信息业务列（presence 语义 nil=不修改）并清除
	// rename_pending 意图；Changed 仅由业务列真实变化决定，意图清除不推进 updated_at。
	CommitTaskInfoUpdate(ctx context.Context, id string, update application.TaskInfoUpdate) (application.MutationResult, error)
	// SetTaskRenamePending / ClearTaskRenamePending 写入/清除改名恢复意图 JSON 元数据
	//（MUST NOT 推进 updated_at）。
	SetTaskRenamePending(ctx context.Context, id string, pendingJSON string) (application.MutationResult, error)
	ClearTaskRenamePending(ctx context.Context, id string) (application.MutationResult, error)
	// GetTaskRenamePending 读取未收敛改名意图 JSON（nil = 无意图）。仅供内部收敛编排消费。
	GetTaskRenamePending(ctx context.Context, id string) (*string, error)
	// --- 启动权限事实 + 权限模式（task-permission-mode D5/D8；签名与 store.Queries 对齐） ---

	// BackfillPermissionModeAtStart 对存量 active 且启动事实为 NULL 的行按持久化
	// permission_mode 一次性回填（幂等；不推进 updated_at、不发事件）。进程启动入口调用。
	BackfillPermissionModeAtStart(ctx context.Context) error
	// SetPermissionModeAtStart 写入启动事实列（不推进 updated_at、不发事件）；行不存在 → sql.ErrNoRows。
	SetPermissionModeAtStart(ctx context.Context, taskID, mode string) error
	// GetPermissionModeAtStart 读取启动事实列（NULL → nil；行不存在 → sql.ErrNoRows）。
	GetPermissionModeAtStart(ctx context.Context, taskID string) (*string, error)
	// UpdateTaskPermissionMode 单列条件更新持久化权限模式（updated_at 按 task-lifecycle
	// Unix 秒精度推进；同值 Matched+!Changed；未命中 Matched=false）。
	UpdateTaskPermissionMode(ctx context.Context, taskID, mode string) (application.MutationResult, error)
}

// AcquirePermitResult 是 AcquireRecoveryPermit 的结构化结果（对齐 store.AcquirePermitResult）。
type AcquirePermitResult struct {
	Acquired bool
	Ordinal  int
}

// RecoveryDebtRow 对齐 store.RecoveryDebtRow（D3 tagged debt）。
type RecoveryDebtRow struct {
	TaskID      string
	Phase       string
	SessionName string
	Tickets     string
	Reason      string
	Retryable   bool
	Cause       string
	CreatedAt   int64
}

// CleanupDebtStore 持久化未收敛的 orphan cleanup tickets（design.md §10）。
// 可选依赖：未注入时 orphan 持久化降级为仅内存（进程退出即丢失），注入后跨重启恢复重试。
// 拆为独立接口而非并入 TaskStore，避免强制所有 mock 实现该方法（fb-05：不为单一场景
// 强加宽接口）。
type CleanupDebtStore interface {
	UpsertCleanupDebt(ctx context.Context, sessionName, ticketsJSON string, createdAt int64) error
	DeleteCleanupDebt(ctx context.Context, sessionName string) error
	ListCleanupDebts(ctx context.Context) ([]CleanupDebtRow, error)
}

// CleanupDebtRow cleanup_debts 表行映射（解耦 store 包结构）。
type CleanupDebtRow struct {
	SessionName string
	Tickets     string // JSON 编码 []string
	CreatedAt   int64
}

// ProjectRow / EnvVarRow 解耦 store 包结构（design.md §18）。
// ProjectRow.Kind ∈ repo | dir（add-plain-dir-project D1）。
type ProjectRow struct {
	ID            string
	Name          string
	Path          string
	DefaultBranch string
	Kind          string
	CreatedAt     int64
}

type EnvVarRow struct {
	Key   string
	Value string
}

// TaskRow / SessionRow / ActiveTaskOverviewRow 定义已迁至 internal/application
// （dto.go，sse-active-sessions P1.9a）；此处保留别名，本包及既有引用零改动。
type TaskRow = application.TaskRow

type SessionRow = application.SessionRow

type ActiveTaskOverviewRow = application.ActiveTaskOverviewRow

// CreateTaskOptions 创建任务请求选项（add-local-path-task-mode D3），
// 定义在 application（dto.go）锁定 api → application import 方向；此处保留别名。
type CreateTaskOptions = application.CreateTaskOptions

// LifecycleConfigRow 项目生命周期配置行（design.md §2.1，解耦 store 包结构）。
// 缺行读取时三脚本字段为空串（无配置 = 空配置语义）。
type LifecycleConfigRow struct {
	ProjectID       string
	InheritPatterns string
	InitScript      string
	PreDeleteScript string
	UpdatedAt       int64
}

// GlobalEnvVarRow 全局级 env 变量行（解耦 store 包，design.md §8/§2）。
// Mode ∈ follow_host | manual；follow_host 时 Value 忽略，激活时从服务端进程 env 解析。
type GlobalEnvVarRow struct {
	Key   string
	Mode  string
	Value string
}

// --- Manager ---

// Manager 是任务状态转换/进程/worktree 操作的唯一入口（design.md §1/§18）。
//
// legacy facade 角色（OpenSpec change sse-active-sessions P1.4.1）：
// 本类型当前是单体编排器，层间无端口与领域模型——状态机决策、外部副作用编排与
// 持久化写入全部内联于此。在 sse-active-sessions 的 strangler 迁移中它作为
// legacy facade，按 design D0 八步顺序逐步把职责迁移到 application 层单一
// LifecycleService + domain guard + consumer-owned Repository ports
// （ServeRuntimeRegistry 独立承接 generation/instanceID/groups/tombstone/clear）。
// 迁移期间 MUST 保持单一写路径（不与新 application/service 双写）、锁定 D0 不变量清单，
// 直至 P1.4.8 调用方收缩至零后删除或仅留别名转发层。P1.4.1 仅冻结现状 trace 与
// 「决策先于副作用」约定，不改动本类型的任何行为。
type Manager struct {
	cfg       *config.Config
	store     TaskStore
	proc      ProcessBackend
	wt        WorktreeBackend
	ocFactory OCClientFactory
	// providerRegistry 是 provider SPI registry（opencode-v1-spi-provider tasks 4.3
	// 事实来源切换）：runtime 连接一律按任务持久化 binding 的 provider 标识经本表
	// 分派（未注册 fail-closed，零网络副作用）。经 Options.ProviderRegistry 注入。
	providerRegistry *appagent.Registry
	// ephemeralSupervisor 是删除清理临时绑定入口（tasks 4.3 AcquireEphemeral 分支；
	// design D9a 分支②）：仅消费 AcquireEphemeral（临时 runtime——不落库、不锚定、
	// 不建 SSE、不提交 active）。经 Options.EphemeralSupervisor 注入。
	// machine 是 resolver 机器事实（tasks 6.3；setMachineFacts/Options 注入）。
	machine             machineFacts
	ephemeralSupervisor appagent.RuntimeSupervisor
	// runtimeSupervisor 是激活/恢复建程入口（C2 门禁修复）：非 nil 时 activateRun
	// 经 Acquire、runRecoveryAttempt 经 Resume 建程（supervisor 返回最终 binding，
	// D9 提交协议）；nil（未注入）时回退 task 层内联 bootstrapRuntime（测试接缝
	// 与渐进迁移保留）。经 Options.RuntimeSupervisor 注入。
	runtimeSupervisor appagent.RuntimeSupervisor
	// namer 将任务名提炼为分支 slug（ai-worktree-naming）。nil 时 Create 回退到 Slugify
	//（构造期或测试未注入时的防御）。生产 wiring 在 main.go 注入 ai.SlugNamer（tasks 3.3）。
	namer BranchNamer
	// judge 判定 ai-auto 任务的权限请求（task-permission-mode D5）。nil 时 ai-auto
	// 行为 = 全部转人工（防御回退，同 namer nil 防御）。生产 wiring 在 main.go 注入
	// ai.PermJudge 的端口适配（tasks 3.3）。
	judge PermissionJudge
	// permAudit ai-auto 判定审计日志（task-permission-mode D11）。nil 时零写入、
	// 行为与无审计完全一致（旁路）；装配侧 MUST 保持 nil 接口，MUST NOT 注入持有
	// nil 指针的非 nil interface。生产 wiring 在 main.go 注入 auditlog 适配（tasks 7.1）。
	permAudit PermAuditLogger
	// rand4Fn 生成 4 位 [a-z0-9] 随机串，供 newWorktreePath 碰撞重试。可测试注入以确定性
	// 构造碰撞/rand 失败场景。默认用 crypto/rand（Go 1.24 起 Read 永不返回 error，失败 fatal；
	// 故 rand4 的 error 分支为防御性保留，生产路径不可达）。
	rand4Fn func() (string, error)
	// probeColdStartBackoffFn 返回 capability probe 冷启动重试退避序列（design.md D8）。
	// 默认 defaultProbeColdStartBackoff（2s、4s）；测试可注入更短序列避免拖慢。
	// nil 防御回退默认值（直接 &Manager{} 构造的测试）。
	probeColdStartBackoffFn func() []time.Duration

	// nowUnixFn / recoveryBackoffFn 供 D3 恢复预算确定性测试注入。
	// nil 时 nowUnixFn 回退 time.Now().Unix()；recoveryBackoffFn 回退 5s/15s/45s。
	nowUnixFn         func() int64
	recoveryBackoffFn func(ordinal int) time.Duration

	// allocateServePortFn 测试注入：覆盖 allocatePort 分配（fixture 上游监听端口
	// 确定性——ora-4 attempt 2 约束 charx 经生产装配路径时 fake server 端口锚定）。
	// nil 回退既有扫描实现。
	allocateServePortFn func(lastPort sql.NullInt64, exclude int) (int, error)

	// serveReadyTimeout / serveReadyPollInterval 控制 waitServeReady* 健康轮询墙钟预算。
	// 生产默认 10s / 500ms（零值回退）；测试可注入更短值，不得改变生产默认。
	serveReadyTimeout      time.Duration
	serveReadyPollInterval time.Duration

	// keyedMu 提供每任务互斥锁（design.md §1：每任务 keyed mutex，冲突返回 409）。
	keyedMu sync.Map // taskID -> *keyedLock

	// runtime 维护活跃任务的运行时索引（RuntimeGroup），供回调隔离与退出监视取消。
	rtMu     sync.Mutex
	runtimes map[string]*taskRuntime // taskID -> runtime

	// runtimeRegistry 是 ServeRuntime instVersion/tombstone 管理权威（design.md D0 step 3，
	// P1.4.3 一次性迁移；P1.4.9 单字符串令牌收敛）。承载 instVersion 分配与 tombstone 语义，
	// 单一锁域（Registry.genMu），MUST NOT 与 Manager 旧字段双写——切换后 Manager 侧
	// genMu/lastGen 已删除，全部经 Registry.NewInstVersion 分配。
	// B4：即便 runtime 被 clearRuntime 移除，tombstone 保留最近令牌，回调 fencing 按等值
	// 判定（P1.4.9：唯一性取代原 generation 单调不回卷语义）。
	runtimeRegistry *runtime.Registry

	// lifeCtx 是 Manager 生命周期 context（design.md §4：SSE/退出监视挂 Manager 生命周期，
	// 非 HTTP request context）。由 SetLifecycleCtx 注入；nil 时回退 context.Background()。
	lifeCtx context.Context

	// portCursor 端口轮转游标（design.md §3：避免每次从头扫，降低并行 Activate 选同端口）。
	portCursorMu sync.Mutex
	portCursor   int

	// bgCancel 控制后台周期重试 goroutine（design.md §5）。
	bgCancel context.CancelFunc
	// bgDone 在后台周期 goroutine 退出时关闭，供 Shutdown join（H：关停等待后台收尾）。
	bgDone chan struct{}

	// orphanFailures 记录 reconcile 中 kill 失败的孤儿会话，供后台周期重试（B9，F3）。
	// 不仅记 session name，还聚合 kill 失败产生的 cleanupTickets，供 RetryReap 重入
	// （design.md §5：orphan 清理失败/收割时聚合 cleanup tickets 写入供后台 RetryReap）。
	orphanMu       sync.Mutex
	orphanFailures []orphanFailure

	// debtStore 持久化未收敛 orphan tickets 跨重启恢复（design.md §10）。nil 时降级为仅内存。
	debtStore CleanupDebtStore

	// shutdownGate 控制自动激活触发准入（B2）：Shutdown 开始后拒绝新自动激活触发。
	// shutdownGateMu 保护 shutdownStarted/shutdownCh 与 autoActivateWG；autoActivateWG
	// 登记所有 triggerActivate goroutine，供 Shutdown 等待自动激活收尾后再清理。
	// shutdownCh 在 gate 关闭时 close（G3-9：恢复路径的锁等待据此即时退出，
	// 不占满 convergeLockDeadline）。
	shutdownGateMu  sync.Mutex
	shutdownStarted bool
	shutdownCh      chan struct{}
	autoActivateWG  sync.WaitGroup

	// lifecycleRunner 提供 init/pre-delete 脚本执行与 inherit 文件复制（design.md §7.1）。
	// 为 nil 时跳过脚本执行与 inherit（无生命周期配置的旧路径行为）。
	lifecycleRunner lifecycle.LifecycleRunner
	// logDir 为生命周期脚本日志根目录（design.md §7.4：<dataDir>/logs）。
	logDir string

	// taskRepo 为 application.TaskRepository port 注入位（design D0 P1.4.2 接线）。
	// strangler 第二步：guard 委托经 domain Rehydrate 完成（不经 port），本字段为后续步骤
	// （P1.4.4+ 迁移 Get/List/Archive/Restore）预置的能力通道。当前 nil 不影响调用路径。
	taskRepo application.TaskRepository

	// lifecycle 为 application/task LifecycleService（design D0 P1.4.4 迁移第 4 步）。
	// P1.4.4 起 Get/List/Archive/Restore 委托本 service；nil 时回退 legacy 直连 store 路径
	// （保持测试不注入 service 时行为不变）。后续步骤（P1.4.5+）追加更多用例委托。
	lifecycle *apptask.LifecycleService

	// publish 为用户活动上报的事件端口（idle-reminder-user-activity D5）。
	// RecordUserActivity/RecordShellUserActivity 经它发布 task.user_activity；
	// nil 时（测试构造未注入）两方法 no-op。
	publish application.Publisher

	// titleSync 为任务名称提交后的会话标题同步 seam（task-info-editable D3）。
	// New 时未注入则接线生产实现 syncSessionTitle（best-effort：无 runtime/锚定时 no-op，
	// 404/网络降级 notice）；测试可显式覆盖以观察 seam 调用。
	titleSync func(ctx context.Context, taskID, title string)

	// branchPrefixFn 读取全局 worktree 分支前缀配置快照（task-info-editable D4/D5）。
	// 创建流程在分支命名前读取一次，以该快照值驱动分支命名与 worktree 路径段生成。
	// nil 时（测试构造未装配）回退缺省 defaultBranchPrefix。
	branchPrefixFn func() string
	// reviewIgnoreGlobalFn 读取全局文件屏蔽规则快照（与项目级规则取并集）；nil 时仅项目级生效。
	reviewIgnoreGlobalFn func() []string

	// titleCaps 为标题能力缓存 + inflight 合并注册表（task-info-editable D3：capRegistry
	// 同构；挂 Manager 实例内，随 Manager 回收，无全局清理需求）。经 getTitleCapRegistry
	// 懒初始化（防御未走 New 的直构路径）。
	titleCapMu sync.Mutex
	titleCaps  *titleCapRegistry

	// uploadCoordination 为 terminal-file-paste-drop 2.5 的 per-task 协调锁端口
	//（design D5）：任务离开 active 的提交经 inUploadCoordination 在协调锁临界区内
	// 执行，与上传提交/投递/清理串行化。nil 时（测试构造未注入）直接执行提交。
	uploadCoordination UploadCoordination

	// runnerCtx 是 InitRunner/pre-delete 脚本执行所用的独立 context（design.md §6.1）：
	// 不复用 SetLifecycleCtx 的 signal ctx，仅 Shutdown 关 gate 后取消。
	// runnerWG 登记全部 InitRunner 与 pre-delete 执行 goroutine，Shutdown 在关 gate 后
	// cancel runnerCtx 并 wait runnerWG，确保脚本执行在 store.Close 前收敛（§6.1）。
	runnerCtx    context.Context
	runnerCancel context.CancelFunc
	runnerWG     sync.WaitGroup

	// recoveryIncidents 登记进行中的恢复 incident（fatal latch + cancel + WaitGroup，
	// G3-1/G3-7）；tagged debt 的权威载荷在 store.recovery_debts（G3-3），无内存镜像。
	recoveryIncidentsMu sync.Mutex
	recoveryIncidents   map[string]*recoveryIncident
	recoveryWG          sync.WaitGroup

	// reapLedger 是挂起收尾义务的进程内受管重试登记（Round7 I17；Round8 I20
	// 按任务分组——义务携带权威 taskID，drain 只取当前任务条目并在该任务锁内
	// 执行，杜绝跨任务污染）。所有持久化出口（残留 notice/pending 标注/外层写回）
	// 失败时，义务（含本次 kill 返回的完整 tickets——单元可能已删、无法重新派生）
	// 交此登记；每轮重放优先落账，不依赖再次 kill。进程内生命周期；跨进程恢复
	// 依赖意图 pending 标注先于状态收敛落库（Round6 I17 排序——进程退出后内存
	// 登记不保证存活，保障范围仅限进程内重试）。
	reapLedgerMu sync.Mutex
	reapLedger   map[string][]suspendFinishObligation

	// recoveryWakes 是恢复退避的状态/token invalidation 唤醒通道（G3-7）：
	// setRuntime/clearRuntime/状态写入路径 close 当前通道，退避中的 incident 即时
	// 复核 continuation（状态已离 activating / token 失效 → 立即取消，不等满 timer）。
	recoveryWakeMu sync.Mutex
	recoveryWakes  map[string]chan struct{}

	// recoveryDebtFallbacks 是 debt 落盘失败（store 不可写）时的内存重试队列
	//（G3-11）：后台周期/Shutdown 重试 upsert，未刷空错误由 Shutdown 传播。
	recoveryDebtFallbackMu sync.Mutex
	recoveryDebtFallbacks  []RecoveryDebtRow
}

// orphanFailure 记录孤儿会话清理失败项（F3）：会话名 + kill 失败产生的 cleanup tickets。
type orphanFailure struct {
	sessionName string
	tickets     []string
}

// keyedLock 是每任务的互斥锁，支持 TryLock（普通操作冲突即 409）与 lockWait
// （仅 ReopenAttach 可等待并复查资源后幂等复用，design.md §1/§21）。
type keyedLock struct {
	mu sync.Mutex
}

// taskRuntime 维护单个活跃任务的运行时状态（design.md §2 RuntimeGroup）。
type taskRuntime struct {
	taskID string
	// instVersion 为本实例令牌（design.md:70，P1.4.9 单字符串收敛原
	// generation+instanceID 双字段），回调校验用（B4 fencing 等值判定）。
	instVersion  runtime.InstVersion
	groups       map[string]*runtimeGroup   // sessionName -> group
	sseCancel    context.CancelFunc         // SSE 订阅取消（阻塞式：cancel 并 join SSE goroutine）
	sseDone      chan struct{}              // SSE goroutine 退出信号（stopAll 时 join）
	watchCancels map[string]func()          // sessionName -> watch cancel
	watchDones   map[string]<-chan struct{} // sessionName -> watch goroutine 退出信号（join 用）
	// attention 任务注意力状态（design.md D6）。懒初始化（激活对账时构造）。
	attention *attentionState
	// agentStatus agent 运行态内存快照（design.md D4，P1.8）。懒初始化（激活对账时构造）。
	agentStatus *agentStatusState
	// --- ai-auto 权限自动判定状态（task-permission-mode D4，permit_auto.go）---
	// permJudgeReady 实例就绪状态：newRuntime 未就绪；仅三条就绪提交路径成功且确认
	// 当前实例后置位（与 StartDiffReviewSchedulerForTask 同接缝）。未就绪期准入拒绝属暂缓。
	permJudgeReady bool
	// judgeStopping 停止标记：stopAll/stopAllJoin 置位后准入拒绝、发送前复核失败。
	// 也作为 judgeWG.Add 与 Wait 的互斥条件（Add 仅在未置位时发生，均在 rt.mu 内）。
	judgeStopping bool
	// replyUnsupported 回复能力不可用（仅路由 404 标记，D6 分类 ③）：标记后停止
	// 本 runtime 的全部后续判定。
	replyUnsupported bool
	// judgedPerms per-runtime judged-set（D4 计数契约）：requestID → 已发起判定尝试。
	// 失败不清除；runtime 销毁即释放。
	judgedPerms map[string]struct{}
	// --- 权限判定 epoch 与状态记录（task-permission-mode D5/D1）---
	// permEpoch 权限纪元：runtime 创建起 0 计数，模式切换（stopAll→再激活）即换新
	// runtime，同 runtime 内不推进；judgeScan 入口捕获，迟到判定按 epoch 失配丢弃。
	permEpoch uint64
	// permState 权限判定状态（可空：三条注册路径 initPermState 前为 nil）。AI 自动判定
	// 启用的唯一事实源是 AIAutoEnabled（MUST NOT 另设独立布尔）。
	permState *RuntimePermissionState
	// permVerdicts 判定状态记录（D1）：requestID → {捕获 epoch, 终态}。登记 inflight
	// 时写入当前 epoch；终态提交比较捕获 epoch，失配不写。
	permVerdicts map[string]permVerdictRecord
	// judgeCancel/judgeWG 判定/回复 goroutine 生命周期（与 sseCancel 同族接入停止路径）：
	// 首次准入通过时从 Manager 生命周期 ctx 派生；stopAll/stopAllJoin cancel + join。
	judgeCtx    context.Context // 判定/回复 goroutine 共用的 runtime 生命周期 ctx
	judgeCancel context.CancelFunc
	judgeWG     sync.WaitGroup
	mu          sync.Mutex
}

// runtimeRole 是 RuntimeGroup.Role 的强类型（design D2）。
type runtimeRole string

const (
	roleRuntime runtimeRole = "runtime"
	roleShell   runtimeRole = "shell"
)

// runtimeGroup 对应 design.md §2 RuntimeGroup。
type runtimeGroup struct {
	Role        runtimeRole
	SessionName string
	InstVersion runtime.InstVersion
}

// registerGroup 写入注册表（B4：groups 真实写入，回调校验依据）。
func (rt *taskRuntime) registerGroup(role runtimeRole, sessionName string) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	rt.groups[sessionName] = &runtimeGroup{
		Role: role, SessionName: sessionName, InstVersion: rt.instVersion,
	}
}

// removeGroup 从注册表移除（会话退出时）。
func (rt *taskRuntime) removeGroup(sessionName string) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	delete(rt.groups, sessionName)
}

// Options 构造 Manager 的依赖注入。
type Options struct {
	Cfg       *config.Config
	Store     TaskStore
	Proc      ProcessBackend
	Worktree  WorktreeBackend
	OCFactory OCClientFactory
	// ProviderRegistry 注入 provider SPI registry（opencode-v1-spi-provider tasks
	// 4.3 事实来源切换）：全部 runtime 连接按任务持久化 binding 的 provider 标识
	// 经 registry 分派（未注册 fail-closed）。nil 时分派降级为 provider-not-found
	// fail-closed（仅测试直构可达；生产装配与契约测试 MUST 注入）。
	ProviderRegistry *appagent.Registry
	// MachineFacts 注入 resolver 的机器事实（opencode-v2-provider tasks 6.3：
	// config.OpenCodeMajor/V2Adoption；零值 = unknown + 开关关）。
	MachineFacts machineFacts
	// EphemeralSupervisor 注入删除清理临时绑定入口（tasks 4.3 AcquireEphemeral 分支；
	// 生产装配 = registry 内 v1 provider 的 Supervisor()；nil 时临时绑定请求
	// fail-closed 报 supervisor 未注入）。
	EphemeralSupervisor appagent.RuntimeSupervisor
	// RuntimeSupervisor 注入激活/恢复建程入口（opencode-v1-spi-provider C2 门禁
	// 修复：激活/恢复经 Provider.Supervisor() Acquire/Resume 建程——design D9
	// 结构化主流程；task 层内联 bootstrapRuntime 保留为未注入时的回退形态，
	// 供测试接缝与渐进迁移）。生产装配 = 同一 v1Provider.Supervisor()。
	RuntimeSupervisor appagent.RuntimeSupervisor
	// Namer 可选：注入后 Create 用其提炼分支 slug（ai-worktree-naming）。
	// 为 nil 时回退到本包 Slugify（构造期或测试未注入时防御）。
	Namer BranchNamer
	// PermissionJudge 可选：注入后 ai-auto 任务的权限请求经其自动判定
	//（task-permission-mode D5）。为 nil 时 ai-auto 全部转人工（防御回退）。
	PermissionJudge PermissionJudge
	// PermAuditLogger 可选：注入后 ai-auto 判定尝试终结时追加审计记录
	//（task-permission-mode D11）。为 nil 时零写入、行为与无审计完全一致（旁路）。
	PermAuditLogger PermAuditLogger
	// DebtStore 可选：注入后未收敛 orphan tickets 持久化跨重启恢复（design.md §10）。
	DebtStore CleanupDebtStore
	// LifecycleRunner 可选：注入后启用 init/pre-delete 脚本与 inherit 文件继承
	//（design.md §7.1）。为 nil 时跳过脚本与 inherit（旧路径行为）。
	LifecycleRunner lifecycle.LifecycleRunner
	// LogDir 生命周期脚本日志根目录（design.md §7.4）。为空时回退 <cfg.DataDir>/logs。
	LogDir string
	// TaskRepo 可选：application.TaskRepository port 注入（design D0 P1.4.2 接线）。
	// strangler 第二步：guard 委托经 domain Rehydrate 完成（纯领域，不经 port），
	// 本字段为后续步骤（P1.4.4+ 迁移 Get/List/Archive/Restore）预置的 application ports
	// 能力通道。当前未使用，保留 nil 不影响任何调用路径（调用路径与行为逐字不变）。
	TaskRepo application.TaskRepository
	// Lifecycle 可选：application/task LifecycleService 注入（design D0 P1.4.4 迁移第 4 步）。
	// 注入后 Get/List/Archive/Restore 委托本 service；nil 时回退 legacy 直连 store 路径，
	// 保持测试不注入 service 时行为不变。
	Lifecycle *apptask.LifecycleService
	// Publish 可选：用户活动上报事件端口（idle-reminder-user-activity D5）。
	// 注入后 RecordUserActivity/RecordShellUserActivity 发布 task.user_activity
	//（生产 wiring 注入与 lifecycleSvc 同一个 bus）；nil 时 no-op。
	Publish application.Publisher
	// UploadCoordination 可选：per-task 协调锁端口（terminal-file-paste-drop 2.5，
	// design D5）。注入后任务离开 active 的提交在协调锁临界区内执行，与上传提交/
	// 投递/清理串行化；生产 wiring 注入 *appuploads.Coordination。nil 时提交直接
	// 执行（测试未注入时行为不变）。
	UploadCoordination UploadCoordination
	// TitleSync 可选：任务名称提交后的会话标题同步 seam（task-info-editable D3）。
	// 仅在名称实际变更的本地提交成功后被调用（参数为重读后的最新名称）。
	// nil 时 New 接线生产实现 syncSessionTitle；测试可注入以观察 seam 调用。
	TitleSync func(ctx context.Context, taskID, title string)
	// BranchPrefix 可选：全局 worktree 分支前缀配置快照读取器（task-info-editable D4/D5）。
	// 生产 wiring 注入 branchprefix.Store.Prefix；nil 时创建路径回退缺省前缀。
	BranchPrefix func() string
	// ReviewIgnoreGlobal 可选：全局文件屏蔽规则快照读取器（与项目级规则取并集，契约 §2.5）。
	// 生产 wiring 注入 reviewignore.Store.Patterns；nil 时仅项目级规则生效。
	ReviewIgnoreGlobal func() []string
}

// New 构造 Manager。OCFactory 为必注入依赖（生产经 provider registry 工厂装配，
// 测试注入 mock/fake 工厂）——缺失即 panic，构造期暴露装配错误
// （opencode-v1-spi-provider tasks 3.6：defaultOCFactory 随编译期断言一并移除）。
func New(opts Options) *Manager {
	if opts.OCFactory == nil {
		panic("task: New requires Options.OCFactory (provider registry wiring; see cmd/ocdeck-server)")
	}
	m := &Manager{
		cfg:                     opts.Cfg,
		store:                   opts.Store,
		proc:                    opts.Proc,
		wt:                      opts.Worktree,
		ocFactory:               opts.OCFactory,
		providerRegistry:        opts.ProviderRegistry,
		machine:                 opts.MachineFacts,
		ephemeralSupervisor:     opts.EphemeralSupervisor,
		runtimeSupervisor:       opts.RuntimeSupervisor,
		namer:                   opts.Namer,
		judge:                   opts.PermissionJudge,
		permAudit:               opts.PermAuditLogger,
		debtStore:               opts.DebtStore,
		lifecycleRunner:         opts.LifecycleRunner,
		logDir:                  opts.LogDir,
		taskRepo:                opts.TaskRepo,
		lifecycle:               opts.Lifecycle,
		publish:                 opts.Publish,
		titleSync:               opts.TitleSync,
		branchPrefixFn:          opts.BranchPrefix,
		reviewIgnoreGlobalFn:    opts.ReviewIgnoreGlobal,
		uploadCoordination:      opts.UploadCoordination,
		runtimes:                make(map[string]*taskRuntime),
		reapLedger:              make(map[string][]suspendFinishObligation),
		runtimeRegistry:         runtime.New(),
		rand4Fn:                 rand4,
		probeColdStartBackoffFn: defaultProbeColdStartBackoff,
		recoveryIncidents:       make(map[string]*recoveryIncident),
		recoveryWakes:           make(map[string]chan struct{}),
		shutdownCh:              make(chan struct{}),
	}
	// task-info-editable D3：titleSync seam 未注入时接线生产实现（best-effort，
	// 无 runtime/锚定时 no-op——测试构造未激活任务的路径行为与 Phase 2 一致）。
	if m.titleSync == nil {
		m.titleSync = m.syncSessionTitle
	}
	if m.logDir == "" && m.cfg != nil {
		m.logDir = m.cfg.DataDir + "/logs"
	}
	// runnerCtx 独立于 SetLifecycleCtx 的 signal ctx（design.md §6.1）：
	// 仅 Shutdown 关 gate 后取消，脚本执行不受 HTTP 请求 ctx 或信号 ctx 提前取消影响。
	m.runnerCtx, m.runnerCancel = context.WithCancel(context.Background())
	return m
}

// SetLifecycleCtx 注入 Manager 生命周期 context（design.md §4）。
// SSE 订阅与退出监视挂此 context，而非 HTTP request context，保证请求结束后 SSE 仍存活。
// 应在构造后、首次 Activate/Reconcile 前调用；幂等（覆盖旧值并取消旧 ctx 不影响已建 SSE）。
func (m *Manager) SetLifecycleCtx(ctx context.Context) {
	m.lifeCtx = ctx
}

// lifecycleCtx 返回 Manager 生命周期 context（未注入回退 context.Background()）。
func (m *Manager) lifecycleCtx() context.Context {
	if m.lifeCtx != nil {
		return m.lifeCtx
	}
	return context.Background()
}

// SetEphemeralSupervisor 注入删除清理的临时绑定入口（opencode-v1-spi-provider
// tasks 4.3：生产装配在 provider 注册后调用——Manager 构造早于 provider 实例；
// design D9a 分支②）。幂等覆盖（re-register 场景以最新实例为准）。
func (m *Manager) SetEphemeralSupervisor(sup appagent.RuntimeSupervisor) {
	m.ephemeralSupervisor = sup
}

// SetRuntimeSupervisor 注入激活/恢复建程入口（C2 门禁修复；生产装配 = 同一
// v1Provider.Supervisor()——与 EphemeralSupervisor 同一实现，消费不同入口）。
func (m *Manager) SetRuntimeSupervisor(sup appagent.RuntimeSupervisor) {
	m.runtimeSupervisor = sup
}

// tryLockTask 尝试获取任务级互斥锁，不阻塞。成功返回 unlock，失败返回 nil + 409 错误。
// 用于普通状态操作（Create/Activate/Suspend/Delete/Retry/Archive/Restore/CreateShell/CloseShell）。
func (m *Manager) tryLockTask(taskID string) (func(), error) {
	v, _ := m.keyedMu.LoadOrStore(taskID, &keyedLock{})
	kl := v.(*keyedLock)
	if !kl.mu.TryLock() {
		return nil, newOpErr(codeConflict, fmt.Errorf("task %s is busy (another operation in progress)", taskID))
	}
	return func() { kl.mu.Unlock() }, nil
}

// lockTaskWait 等待获取任务级互斥锁，感知 ctx 取消与内部 deadline。仅 ReopenAttach 使用。
// G4-3（attempt 2）：等待器只负责拿锁与 not-found 复查，不再做 active 状态复查——
// 等锁期间 active→activating（并发恢复启动）是合法迁移，若此处判 invalid_state 会
// 让 ReopenAttach 到不了 activating 分支 → WS 4010（前端停止重连）。拿锁后的完整
// D8 状态分派（activating→recovering / active→继续 / 其他→invalid_state）统一由
// 调用方执行，等锁期间被挂起/删除同样由调用方按 D8 表落 invalid_state。
// taskBusy 机制：
//   - 内部 deadline（30s）：超时返回 409 conflict "任务忙，请稍后重试"，不得无限等待；
//   - 拿锁后仅复查任务存在（not found → 释放锁返回 not_found，不执行副作用）；
//   - ctx 取消感知保留。
//
// waiter 泄漏修复（R7 TOCTOU）：goroutine 拿锁后通过 select 把锁所有权交给调用方或
// 在 waitCtx 取消时释放锁——发送与接收同步（unbuffered channel），不存在"检查 abandoned
// 后写入无人接收的缓冲 → 锁永不释放"窗口。调用方放弃（waitCtx.Done）时 goroutine 的
// select 必走 waitCtx.Done 分支释放锁，锁最终必然可被后续操作获取。
//
// 返回 unlock；ctx 取消返回 ctx.Err()（包装为 conflict）；deadline 超时返回 conflict；
// 任务不存在返回 not_found（已释放锁）。
func (m *Manager) lockTaskWait(ctx context.Context, taskID string) (func(), error) {
	v, _ := m.keyedMu.LoadOrStore(taskID, &keyedLock{})
	kl := v.(*keyedLock)
	// TryLock 快路径：无冲突直接返回。
	if kl.mu.TryLock() {
		return m.recheckExistsOrUnlock(ctx, taskID, kl)
	}
	// 等待路径：unbuffered channel + waitCtx 驱动的锁所有权移交。
	waitCtx, waitCancel := context.WithTimeout(ctx, lockWaitDeadline)
	defer waitCancel()
	lockedCh := make(chan struct{}) // unbuffered：发送与接收同步，无 TOCTOU 窗口。
	go func() {
		kl.mu.Lock()
		select {
		case lockedCh <- struct{}{}:
			// 锁所有权已移交调用方（调用方已从 lockedCh 收到信号）。
		case <-waitCtx.Done():
			// 调用方已放弃（ctx 取消或 deadline 超时）：释放锁，避免锁永久占用。
			kl.mu.Unlock()
		}
	}()
	select {
	case <-lockedCh:
		return m.recheckExistsOrUnlock(ctx, taskID, kl)
	case <-waitCtx.Done():
		// ctx 取消或 deadline 超时：goroutine 会经 waitCtx.Done 释放锁。
		// 区分：ctx 自身取消 → 包装 ctx.Err()；deadline 超时 → errTaskBusy。
		if ctx.Err() != nil {
			return nil, newOpErr(codeConflict, ctx.Err())
		}
		return nil, errTaskBusy
	}
}

// recheckExistsOrUnlock 拿锁后复查任务存在：不存在释放锁并返回 not_found（不执行
// 副作用）。状态分派（active/activating/其他）由调用方统一执行（G4-3 attempt 2）。
func (m *Manager) recheckExistsOrUnlock(ctx context.Context, taskID string, kl *keyedLock) (func(), error) {
	if _, err := m.store.GetTask(ctx, taskID); err != nil {
		kl.mu.Unlock()
		return nil, newOpErr(codeNotFound, fmt.Errorf("task not found: %w", err))
	}
	return func() { kl.mu.Unlock() }, nil
}

// errTaskBusy 表示 lockTaskWait 内部 deadline 超时（任务忙，请稍后重试）。
var errTaskBusy = newOpErr(codeConflict, fmt.Errorf("task busy, please retry later"))

// lockWaitDeadline 是 lockTaskWait 的内部等待上限（design.md taskBusy 机制）。
const lockWaitDeadline = 30 * time.Second

// convergeLockDeadline 是 convergeToSuspended 阻塞等锁上限（B4a：fatal runtime event MUST 必达，
// 串行收敛不得因锁忙丢事件，但不得无限阻塞 watcher goroutine）。
const convergeLockDeadline = 30 * time.Second

// lockTaskForConverge 为收敛路径阻塞等待任务锁（B4a：fatal runtime event MUST 必达，
// 不得因锁忙丢事件→留 active 无 SSE）。与 lockTaskWait 区别：不复查 active 状态
// （收敛语义是“无论当前状态都清理残留 + 落 suspended”，状态已由调用方/事件判定）。
// 内部 deadline（30s）防止锁持有者卡死时无限等待；超时回退为 tryLock（仍尽力收敛）。
// R7 TOCTOU 修复同 lockTaskWait：unbuffered channel + waitCtx 驱动的锁所有权移交，
// 调用方放弃时 goroutine 经 waitCtx.Done 释放锁，不存在锁永久占用窗口。
// 返回 unlock；超时且 tryLock 也失败返回 errTaskBusy（调用方尽力记录但不静默）。
func (m *Manager) lockTaskForConverge(taskID string) (func(), error) {
	v, _ := m.keyedMu.LoadOrStore(taskID, &keyedLock{})
	kl := v.(*keyedLock)
	if kl.mu.TryLock() {
		return func() { kl.mu.Unlock() }, nil
	}
	waitCtx, waitCancel := context.WithTimeout(context.Background(), lockWaitDeadline)
	defer waitCancel()
	lockedCh := make(chan struct{}) // unbuffered：发送与接收同步，无 TOCTOU 窗口。
	go func() {
		kl.mu.Lock()
		select {
		case lockedCh <- struct{}{}:
			// 锁所有权已移交调用方。
		case <-waitCtx.Done():
			// 调用方已放弃：释放锁。
			kl.mu.Unlock()
		}
	}()
	select {
	case <-lockedCh:
		return func() { kl.mu.Unlock() }, nil
	case <-waitCtx.Done():
		// 超时回退：再试一次 tryLock（锁可能刚好释放），仍失败则放弃但不静默。
		if kl.mu.TryLock() {
			return func() { kl.mu.Unlock() }, nil
		}
		return nil, errTaskBusy
	}
}

// getRuntime 返回任务的运行时（不存在返回 nil）。
func (m *Manager) getRuntime(taskID string) *taskRuntime {
	m.rtMu.Lock()
	defer m.rtMu.Unlock()
	return m.runtimes[taskID]
}

// setRuntime 设置任务的运行时。
// G3-19：不在此处挂钩 incident attempt token——通用挂钩会把新代 runtime token
// 绑到「注册表当前 incident」（Complete 已改状态但旧 incident 未注销时，新
// Activate 的 runtime 会被旧 incident 误认领）。token 绑定由 recovery attempt
// 经 commitRuntimeReady 的 onRegister 回调显式完成。
func (m *Manager) setRuntime(taskID string, rt *taskRuntime) {
	m.rtMu.Lock()
	m.runtimes[taskID] = rt
	m.rtMu.Unlock()
	// G3-7：token 代际变化即时唤醒恢复退避复核（新 runtime 注册 → 旧 incident
	// trigger 失效，不得等满退避 timer 才发现）。
	m.wakeRecoveryIncident(taskID)
	// 注意（F3）：diff review 调度器 MUST NOT 在此启动——setRuntime 发生在 active
	// 提交之前（commitRuntimeReady/reconcile/suspend-repair），提前启动会让首探抢跑
	//（taskOcClient 拒绝非 active task）。启动点由三处 active 提交后的调用方负责：
	// commitRuntimeReady CAS 后、reconcile 提交 active 后、suspend 修复回 active CAS 后。
}

// clearRuntime 移除任务的运行时并停止其 SSE/退出监视。
// D6：先 clearAttention 推进 attentionEpoch 并清空 pending，使在途后台对账写回被拒，
// 再 stopAll 停 SSE/watch（挂起/删除竞态防护，design.md D6）。
func (m *Manager) clearRuntime(taskID string) {
	m.rtMu.Lock()
	rt := m.runtimes[taskID]
	delete(m.runtimes, taskID)
	m.rtMu.Unlock()
	if rt != nil {
		// P1.8：attention 与 agentStatus 一并清空；组合原子清理（Lane B B5：
		// 与组合快照同锁序互斥，在途对账写回被 connected 守卫拒绝）。
		rt.clearNotifyState()
		rt.stopAll()
	}
	// D2/3.8：runtime 移除后停止本任务 diff review 调度器（随 runtime 生命周期）。
	m.StopDiffReviewSchedulerForTask(taskID)
	m.wakeRecoveryIncident(taskID)
}

// stopAll 停止该运行时的 SSE 订阅与退出监视（design.md §4 lifecycle 收敛）。
// 两阶段：先在 rt.mu 下捕获 cancel/done，释放锁后 cancel。
// SSE：cancel 并 join goroutine（sseCancel 阻塞式包装；SSE goroutine 不调用 stopAll，无自死锁）。
// watch：仅 cancel（非阻塞），不 join——因 stopAll 可能在某 watch 回调内被调用
// （handleServeExit → cleanupActivationRuntime → stopAll），join 自身 goroutine 会死锁。
// watch goroutine 的 join 由 stopAllJoin（Shutdown 路径）负责。
// judge（task-permission-mode D4）：置停止标记 + cancel + join 判定/回复 goroutine。
// 判定/回复 goroutine 不调用 stopAll（仅 Judge/Reply，均有界），join 无自死锁；
// 单次判定 10s + 回复 5s 有界，ctx cancel 后快速收敛。
func (rt *taskRuntime) stopAll() {
	rt.mu.Lock()
	sseCancel := rt.sseCancel
	rt.sseCancel = nil
	judgeCancel := rt.judgeCancel
	rt.judgeCancel = nil
	rt.judgeStopping = true
	cancels := make([]func(), 0, len(rt.watchCancels))
	for name, c := range rt.watchCancels {
		cancels = append(cancels, c)
		delete(rt.watchCancels, name)
		delete(rt.watchDones, name)
	}
	rt.mu.Unlock()

	// judge（task-permission-mode F1/F3）：先 cancel 判定 ctx（消除「SSE join 期间
	// judge 未取消」窗口），再 join SSE。judgeWG.Wait 无条件执行：Add 与 judgeStopping
	// 同锁互斥，Wait 前所有 Add 已完成计数——join 语义与谁取得 cancel 无关
	//（并发停止时未取得 cancel 的调用方同样等待判定 goroutine 退出）。
	if judgeCancel != nil {
		judgeCancel()
	}
	if sseCancel != nil {
		sseCancel() // 阻塞式：cancel + join SSE goroutine
	}
	rt.judgeWG.Wait() // 无条件（F3）：join 语义与谁取得 cancel 无关。
	// 有界性说明：goroutine 内 Judge/HTTP 有界（10s/5s）且随 ctx 取消收敛；DB 读随
	// judgeCtx 取消；审计文件 IO 无独立取消/deadline（Record 同步持 logger mutex
	// Write），极端缓慢 Write 会拖住本 join（见 permit_auto.go recordPermAudit）。
	for _, c := range cancels {
		c() // 非阻塞
	}
}

// stopAllJoin 停止并 join 该运行时的全部 SSE/watch goroutine（design.md §4 lifecycle 收敛，G）。
// 仅在非 watch 回调上下文调用（Shutdown 路径）：join watch goroutine 不会自死锁。
func (rt *taskRuntime) stopAllJoin() {
	rt.mu.Lock()
	sseCancel := rt.sseCancel
	rt.sseCancel = nil
	sseDone := rt.sseDone
	rt.sseDone = nil
	judgeCancel := rt.judgeCancel
	rt.judgeCancel = nil
	rt.judgeStopping = true
	type wd struct {
		cancel func()
		done   <-chan struct{}
	}
	watches := make([]wd, 0, len(rt.watchCancels))
	for name, c := range rt.watchCancels {
		watches = append(watches, wd{cancel: c, done: rt.watchDones[name]})
		delete(rt.watchCancels, name)
		delete(rt.watchDones, name)
	}
	rt.mu.Unlock()

	// judge：先 cancel（消除与 SSE join 的取消窗口），judgeWG.Wait 无条件执行
	//（同 stopAll，F1/F3：join 语义与谁取得 cancel 无关）。
	if judgeCancel != nil {
		judgeCancel()
	}
	// SSE：cancel + join。
	if sseCancel != nil {
		sseCancel()
	} else if sseDone != nil {
		<-sseDone
	}
	rt.judgeWG.Wait()
	// watch：cancel（非阻塞）+ join done 通道。
	for _, w := range watches {
		if w.cancel != nil {
			w.cancel()
		}
		if w.done != nil {
			<-w.done
		}
	}
}

// StartBackground 启动后台周期重试 goroutine（design.md §5：30s 周期消化 retryable notice）。
// 返回 stop 函数。幂等：重复调用返回新 stop，旧 goroutine 由其自身 ctx 控制。
// stop 仅 cancel context；goroutine 退出由 bgDone 通道表示，Shutdown 负责真正 join（H）。
func (m *Manager) StartBackground(ctx context.Context) func() {
	ctx, cancel := context.WithCancel(ctx)
	m.bgCancel = cancel
	m.bgDone = make(chan struct{})
	done := m.bgDone
	go func() {
		defer close(done)
		m.backgroundLoop(ctx)
	}()
	return cancel
}

// backgroundLoop 周期处理 retryable notice 与孤儿会话重试（design.md §5）。
// 处理错误聚合记录（不静默吞错），后台周期循环自身不退出（除非 ctx 取消）。
func (m *Manager) backgroundLoop(ctx context.Context) {
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if err := m.processRetryableNotices(ctx); err != nil {
				log.Printf("background: retryable notices: %v", err)
			}
			// G3-11：重试落盘失败的 debt 内存队列（成功后才可被重放）。
			if err := m.flushRecoveryDebtFallbacks(ctx); err != nil {
				log.Printf("background: flush recovery debt fallbacks: %v", err)
			}
			if err := m.replayRecoveryDebts(ctx); err != nil {
				log.Printf("background: replay recovery debts: %v", err)
			}
			if err := m.retryOrphanSessions(ctx); err != nil {
				// B2：后台周期不阻塞，但 cleanup_debt 持久化错误 MUST 记录（不静默吞没）。
				log.Printf("background: retry orphan sessions: %v", err)
			}
			// D6：degraded 注意力能力状态周期重试（复用 backgroundLoop，不新增 goroutine/定时器）。
			m.retryAttentionDegraded(ctx)
			// P1.4.7：收敛债务 tick 分支（design.md D2 债务两阶段：锁超时登记的
			// preCleanup/postCleanup 由 worker 持锁消化；锁忙任务跳过本轮不阻塞周期）。
			m.processConvergeDebts(ctx)
			// P1.8：agentStatus 对账重试（仅 reconcilePending 阶段连接代；模式 B 另含
			// valid 周期探测，design D4）。
			m.retryAgentStatusReconcile(ctx, agentStatusModeA)
		}
	}
}

// Shutdown 正常关停（design.md §10）：quiesce → 停后台周期并 join → 同步收尾残留 retryable debt
// → 清理任务会话（kill 模式）→ 停全部 runtime goroutine（join，防可写已关资源）。
// 关停顺序保持 §10：tm.Shutdown → bgStop → wd.Stop（调用方控制）。
//
// H：Shutdown MUST 等待后台 notice resolver 收尾。30s ticker 下残留 retryable debt
// 不得静默丢失：停后台周期后同步执行一次 processRetryableNotices（用传入 ctx），
// 错误聚合记录；仍残留的 debt 留 DB，下次启动 reconcile 处理。
//
// G：清停全部活跃 runtime 的 SSE/watch goroutine（stopAndJoinAllRuntimes），
// 避免 cancel 后 goroutine 仍写已关资源（store）。
func (m *Manager) Shutdown(ctx context.Context) error {
	// B2：准入 gate——禁止新自动激活触发，等待已登记自动激活 goroutine 收尾（有界超时），
	// 再执行既有清理。消灭窗口：kill 模式 shutdown 枚举后再建 tmux 会话；
	// persist 模式 Shutdown 返回后继续注册 runtime/访问 store。
	m.shutdownGateMu.Lock()
	if !m.shutdownStarted {
		m.shutdownStarted = true
		// shutdownCh 在 New 构造（非 nil），此处仅 close：锁等待者捕获的是同一通道
		//（G3-9），close 即时唤醒；重复 Shutdown 不二次 close。
		close(m.shutdownCh)
	}
	m.shutdownGateMu.Unlock()
	m.cancelAllRecoveryIncidents()

	// §6.1 固定顺序：关 gate → cancel runnerCtx → wait runnerWG → 关 store。
	// runnerCtx cancel 紧随 gate 关闭，立即终止在跑脚本进程组，避免被持锁 pre-delete 拉长 Shutdown。
	// runnerWG wait 在 store.Close 前完成：脚本执行被终止后 InitRunner 用独立非取消 ctx 落账
	//（仍在 WG 内，Done 在最终状态写库之后）。
	if m.runnerCancel != nil {
		m.runnerCancel()
	}
	m.runnerWG.Wait()
	// 置空 runnerCtx/runnerCancel：Shutdown 后 Manager 若被复用（New 重建），
	// 旧 cancel 不与新 ctx 共存误杀复用后 runner 工作。复用时由 New 重建 runnerCtx。
	m.shutdownGateMu.Lock()
	m.runnerCtx = nil
	m.runnerCancel = nil
	m.shutdownGateMu.Unlock()

	// B2：等待在途自动激活结束（autoActivateWG 语义保持：triggerActivate goroutine 收尾）。
	// 有界超时：避免 Shutdown 无限阻塞；超时后仍继续清理（残留自动激活 goroutine 走 lifecycle ctx，
	// 由调用方在 Shutdown 后取消 lifecycle ctx 收尾）。
	waitDone := make(chan struct{})
	go func() {
		m.autoActivateWG.Wait()
		close(waitDone)
	}()
	select {
	case <-waitDone:
	case <-ctx.Done():
		log.Printf("shutdown: timed out waiting for in-flight auto-activate goroutines: %v", ctx.Err())
	}

	// quiesce：停后台周期重试，避免关停期间与清理竞态。
	if m.bgCancel != nil {
		m.bgCancel()
	}
	// join 后台周期 goroutine（H：等待后台收尾，不发起新周期）。
	if m.bgDone != nil {
		<-m.bgDone
		m.bgDone = nil
	}
	// 同步收尾残留 retryable debt（H：30s ticker 下可能未到周期点，关停时 MUST 主动跑一次，
	// 不静默丢失）。用传入 ctx（含关停超时）。
	if err := m.processRetryableNotices(ctx); err != nil {
		log.Printf("shutdown: final retryable notice sweep: %v", err)
	}
	// G3-7：等待进行中恢复 incident 收尾（cancelAllRecoveryIncidents 已即时取消退避）。
	waitRecovery := make(chan struct{})
	go func() {
		m.recoveryWG.Wait()
		close(waitRecovery)
	}()
	select {
	case <-waitRecovery:
	case <-ctx.Done():
		log.Printf("shutdown: timed out waiting for recovery incidents: %v", ctx.Err())
	}
	var killErr error
	// G3-11：先刷内存 debt 重试队列（落盘成功才可被重放），未刷空的错误 MUST 传播。
	if err := m.flushRecoveryDebtFallbacks(ctx); err != nil {
		log.Printf("shutdown: flush recovery debt fallbacks: %v", err)
		killErr = fmt.Errorf("shutdown: flush recovery debt fallbacks: %w", err)
	}
	// G3-3：Shutdown 重放 durable tagged debt（被取消 incident 留下的 activating 由
	// Complete 收敛；写库失败 MUST 记录并传播）。
	if err := m.replayRecoveryDebts(ctx); err != nil {
		log.Printf("shutdown: replay recovery debts: %v", err)
		killErr = errors.Join(killErr, fmt.Errorf("shutdown: replay recovery debts: %w", err))
	}
	// 评审 I9（监控生命周期）：v2 共享 server 的监控 owner 必须在两种关停策略下
	// 都停止（persist 不关 server 但同样不得在关停后继续访问 store/重拉）——
	// 取消在途监控重试并等待退出，先于任何 store 收敛/落库收尾。
	m.stopV2ServerMonitoring()
	// Round8 I17：关停 flush 受管义务登记（best-effort 逐任务落账；仍失败者
	// 留在登记并报告——Round9 I13：所有持久化出口失败时完整载荷可能仅在内存
	// 登记中，日志须如实说明仍有未落账的内存义务，不得声称已由意图 pending
	// 标注兜底）。
	if failed := m.flushReapLedger(context.WithoutCancel(ctx)); len(failed) > 0 {
		log.Printf("shutdown: reap ledger flush incomplete for tasks %v (unpersisted in-memory obligations remain; cross-process recovery depends on intent pending markers persisted before status convergence)", failed)
		killErr = errors.Join(killErr, fmt.Errorf("shutdown: reap ledger flush incomplete for tasks %v", failed))
	}
	// R7：收割内存 orphanFailures（kill 失败的孤儿会话 tickets，非仅 DB notice）。
	// 后台周期已停（bgCancel），关停时 MUST 主动调用一次 retryOrphanSessions，避免逃逸进程
	// tickets 仅存内存随进程退出丢失（design.md §10：runtime 已空 = 无会话且无可重试 cleanup debt，
	// 含 orphanFailures）。仍残留的 orphanFailure 计入 clean 判定。
	if err := m.retryOrphanSessions(ctx); err != nil {
		// B2：cleanup_debt 持久化错误 MUST 记录（不静默）；关停不因持久化错误中断停 goroutine。
		log.Printf("shutdown: retry orphan sessions: %v", err)
	}
	// kill 模式：按 shutdownPolicy 清理全部任务会话，确认 runtime 已空。
	policy := m.cfg.ShutdownPolicy
	if policy == config.ShutdownKillOnStart || policy == config.ShutdownKillImmediate {
		// task-info-editable D2 仲裁表：kill 模式关停清理将状态/快照写入与进程终止分离——
		// 先执行 R1；不可收敛 → 保留意图、任务状态与快照不变，但既有进程终止与 goroutine
		// join 照常执行；R1 错误与清理错误聚合后以非 nil 返回 Shutdown（watchdog 按既有
		// 契约保留兜底，本次退出不报告为干净成功）。
		tasks, terr := m.store.ListAllTasks(ctx)
		if terr != nil {
			killErr = errors.Join(killErr, fmt.Errorf("shutdown: list tasks for rename pending converge: %w", terr))
		} else if rerr := m.convergeAllRenamePendings(ctx, tasks); rerr != nil {
			killErr = errors.Join(killErr, fmt.Errorf("shutdown: converge rename pendings: %w", rerr))
		}
		killErr = errors.Join(killErr, m.shutdownKillAllSessions(ctx))
		killErr = errors.Join(killErr, m.shutdownV2Server(ctx))
		if killErr != nil {
			// 记录但继续停 runtime goroutine，避免 goroutine 泄漏；错误向上传播。
			log.Printf("shutdown: kill all sessions: %v", killErr)
		}
	} else {
		// persist 模式：会话保留（tmux 持有），但 orphanFailures 非空意味着仍有未收割的逃逸进程
		// tickets，不得视为干净退出（design.md §10）。返回错误让调用方感知。
		// G3-17：join 而非赋值——fallback flush/replay 等先行错误不得被覆盖。
		m.orphanMu.Lock()
		orphanRemaining := len(m.orphanFailures)
		m.orphanMu.Unlock()
		if orphanRemaining > 0 {
			killErr = errors.Join(killErr, fmt.Errorf("shutdown: %d orphan cleanup tickets remain (persist mode)", orphanRemaining))
		}
	}
	// P4 复评阻塞 3c：shutdownKillAllSessions 新产生的 orphan tickets MUST 再次持久化
	//（顺序：先收割既有 → kill 全部会话 → 新产生的 orphan 再持久化，design.md §10）。
	// 不得先持久化再 kill——kill 产生的新 orphan 会落在仅内存随进程退出丢失。
	if err := m.persistOrphanDebts(ctx); err != nil {
		// B2：cleanup_debt 持久化错误 MUST 传播给 Shutdown 返回值（main 据此感知）。
		log.Printf("shutdown: persist orphan debts: %v", err)
		if killErr == nil {
			killErr = fmt.Errorf("shutdown: persist orphan debts: %w", err)
		} else {
			killErr = fmt.Errorf("%w; persist orphan debts: %v", killErr, err)
		}
	}
	// D2/3.8：停全部 diff review 调度器 goroutine 并 join（随 Manager Shutdown）。
	// 在 stopAndJoinAllRuntimes 前执行，避免调度器在 runtime 清理后仍访问已关资源。
	m.JoinAllDiffReviewSchedulers()
	// 停全部活跃 runtime 的 SSE/watch goroutine 并 join（G：防可写已关资源）。
	// persist 模式会话保留（tmux 持有），但 in-process 监视 goroutine 必须停。
	m.stopAndJoinAllRuntimes()
	return killErr
}

// stopAndJoinAllRuntimes 清停全部活跃 runtime 的 SSE/watch goroutine 并 join（G）。
// 不杀会话（kill 模式已由 shutdownKillAllSessions 处理；persist 模式保留会话）。
func (m *Manager) stopAndJoinAllRuntimes() {
	m.rtMu.Lock()
	rts := make([]*taskRuntime, 0, len(m.runtimes))
	for _, rt := range m.runtimes {
		rts = append(rts, rt)
	}
	m.runtimes = map[string]*taskRuntime{}
	m.rtMu.Unlock()
	// 逐 runtime stopAllJoin（cancel + join SSE/watch），避免持有 rtMu 时 join 与回调取 rtMu 死锁。
	for _, rt := range rts {
		rt.stopAllJoin()
	}
}

// v2ServeSessionName 是 v2 共享 serve 托管单元名（跨层契约镜像；
// opencode-v2-provider design D3：opencode2.ServeSessionName）。
const v2ServeSessionName = "ocdeck-v2-serve"

// shutdownKillAllSessions kill 全部 ocdeck 会话并确认 runtime 已空（design.md §10 kill 模式）。
// 确认空 = 无 tmux 会话且无可重试 cleanup debt。
// KillResult 的 disposition/tickets/error MUST 检查：残留（非 clean）MUST 持久化 tickets
// 为 notice（逃逸进程下次启动可定位，design.md §8/§10）并返回错误（runtime 未净）。
// 已知 task（sessionName 可解析 taskID 且有 DB 行）tickets 落该 task 的 DB notice；
// 无 DB 行的孤儿会话 tickets 退回内存 orphanFailures，供后台周期重试（F3）。
// kill 模式下有残留或 DB retryable debt 未清时返回非 nil，调用方 Shutdown 据此决定是否停 watchdog。
func (m *Manager) shutdownKillAllSessions(ctx context.Context) error {
	sessions, err := m.proc.ListSessions()
	if err != nil && !errors.Is(err, process.ErrNoTmuxServer) {
		return fmt.Errorf("shutdown: list sessions: %w", err)
	}
	killFailed := false
	for _, name := range sessions {
		if name == v2ServeSessionName {
			// v2 共享 serve 单元：supervisor 单 owner 关闭（shutdownV2Server），
			// 不参与逐任务 kill/orphan 语义（opencode-v2-provider design D4）。
			// 常量镜像（单元名为跨层契约；禁止 task→provider 传输包 import）。
			continue
		}
		res, kerr := m.proc.KillSession(name)
		if kerr != nil {
			// kill 基础设施错误（tmux 不可达）：视为未净，返回错误让调用方保留 watchdog 兜底（design.md §10）。
			killFailed = true
			continue
		}
		// KillResult 经 classifyKillResult 完整表：仅一致 clean 视为已收割；
		// 未知/矛盾与非 clean MUST 持久化 tickets 为 notice（逃逸进程下次启动可定位），
		// 不得随会话删除丢弃（design.md §10/§8）。
		if classifyKillResult(res).action != "none" {
			// 已知 task：tickets 落该 task 的 DB notice（下次启动 reconcile 经 retryTaskNotices 处理）。
			// 无 DB 行的孤儿会话：退回内存 orphanFailures，供后台周期 retryOrphanSessions 重试（F3）。
			if tid := taskIDFromSessionName(name); tid != "" {
				if _, gerr := m.store.GetTask(ctx, tid); gerr == nil {
					if nerr := m.recordResidualNoticeFromDisposition(ctx, tid, name, res); nerr != nil {
						log.Printf("shutdown: record residual notice for %s: %v", name, nerr)
					}
				} else {
					m.orphanMu.Lock()
					m.orphanFailures = append(m.orphanFailures, orphanFailure{
						sessionName: name,
						tickets:     res.CleanupTickets,
					})
					m.orphanMu.Unlock()
				}
			}
			killFailed = true
		}
	}
	// 确认空：再次枚举，残留记录日志。
	remaining, err := m.proc.ListSessions()
	if err != nil && !errors.Is(err, process.ErrNoTmuxServer) {
		return fmt.Errorf("shutdown: verify empty: %w", err)
	}
	residualSessions := len(remaining) > 0
	if residualSessions {
		log.Printf("shutdown: %d sessions remain after kill (will retry on next start)", len(remaining))
	}
	// 检查 DB retryable debt 未清：任一任务仍有 retryable residual notice → runtime 未净（design.md §10）。
	// kill 模式下确认 runtime 已空 = 无 tmux 会话 且 无可重试 cleanup debt（debt 仍存意味着逃逸进程未收割）。
	// 任一不满足 → 返回非 nil，调用方（cmd）据此保留 watchdog 兜底不停。
	debtRemaining := m.hasRetryableDebtAny(ctx)
	// R7：orphanFailures 非空（retryOrphanSessions 后仍有未收割的逃逸进程 tickets）也视为 runtime 未净，
	// 不得返回成功退出（design.md §10）。
	m.orphanMu.Lock()
	orphanRemaining := len(m.orphanFailures)
	m.orphanMu.Unlock()
	if killFailed || residualSessions || debtRemaining || orphanRemaining > 0 {
		return fmt.Errorf("shutdown: runtime not clean (killFailed=%v residualSessions=%v debtRemaining=%v orphanFailures=%d)",
			killFailed, residualSessions, debtRemaining, orphanRemaining)
	}
	return nil
}

// hasRetryableDebtAny 检查是否存在任何任务仍有 retryable residual notice（供 Shutdown kill 模式确认 runtime 已空）。
func (m *Manager) hasRetryableDebtAny(ctx context.Context) bool {
	tasks, err := m.store.ListAllTasks(ctx)
	if err != nil {
		// 读不回视为有 debt（fail-closed：不确定就不放行）。
		return true
	}
	for _, t := range tasks {
		has, _ := m.hasRetryableNotice(ctx, t)
		if has {
			return true
		}
	}
	return false
}

// retryOrphanSessions 重试 kill 失败的孤儿会话（B9：非仅日志，进后台重试）。
// RetryReap 返回的 error 与 remaining tickets MUST 保留：remaining>0 视为未收敛，
// 保留 orphanFailure 进下轮重试；会话已消失时不得直接丢弃未收割 tickets，
// 仍需对既有 tickets 执行 RetryReap，未收割者继续保留。
// 后续 kill 产生的新 tickets 与既有聚合（append，不覆盖丢失）。
// R7 fail-closed：HasSession infra 错误保守视为存活（未收敛），不得当 absent 跳过 kill
// 致逃逸进程误判干净（design.md §5/§10）。
// R7 持久化：未收敛的 orphan tickets 经 debtStore 持久化（跨重启恢复），收敛的从表删除。
// B2：返回 persistOrphanDebts 的错误（cleanup_debt List/Upsert/Delete 失败），
// 供 Reconcile 传播给 main 据此拒开 HTTP。后台周期与 Shutdown 调用方仅记日志。
func (m *Manager) retryOrphanSessions(ctx context.Context) error {
	m.orphanMu.Lock()
	failures := m.orphanFailures
	m.orphanFailures = nil
	m.orphanMu.Unlock()
	var stillFailing []orphanFailure
	for _, f := range failures {
		// 既有 tickets 先 RetryReap（不论会话是否仍存在）：会话已消失但 tickets 未收割时，
		// 不得丢弃，仍需 reap；remaining>0 视为未收敛保留。
		var reapRemaining []string
		if len(f.tickets) > 0 {
			left, rerr := m.proc.RetryReap(f.tickets)
			if rerr != nil {
				// reap 基础设施错误：保留全部既有 tickets 进下轮重试。
				reapRemaining = f.tickets
			} else {
				reapRemaining = left
			}
		}
		// 再尝试 kill 仍存活的会话；kill 成功可能产生新 tickets。
		// R7 fail-closed：HasSession infra 错误保守视为存活（alive=true），
		// 不得当 absent 跳过 kill——Has 错误时 tickets 可能仍需 kill 收割，
		// 误判干净会让逃逸进程脱离重试（design.md §5/§10）。
		var newTickets []string
		alive, herr := m.proc.HasSession(f.sessionName)
		if herr != nil && !errors.Is(herr, process.ErrNoTmuxServer) {
			// infra 错误：保守视为存活（alive=true）。
			alive = true
		}
		if alive {
			res, kerr := m.proc.KillSession(f.sessionName)
			if kerr != nil || classifyKillResult(res).action != "none" {
				// kill 失败：聚合新 tickets 与既有 remaining（不覆盖丢失）。
				// R7 fail-closed：kill infra 错误时保留既有 f.tickets（reap 可能已清但 kill 失败
				// 意味会话仍可能存活，保守保留原始 tickets 进下轮重试，design.md §5/§10）。
				newTickets = append(newTickets, reapRemaining...)
				newTickets = append(newTickets, f.tickets...)
				newTickets = append(newTickets, res.CleanupTickets...)
				stillFailing = append(stillFailing, orphanFailure{sessionName: f.sessionName, tickets: newTickets})
				continue
			}
			// kill 成功但可能产生 reap_failed tickets，聚合进 remaining。
			reapRemaining = append(reapRemaining, res.CleanupTickets...)
		}
		// 会话已消失或 kill 成功后，仍按 remaining 判定是否收敛。
		if len(reapRemaining) > 0 {
			// 未收割 tickets 保留进下轮（会话已消失也不丢弃）。
			stillFailing = append(stillFailing, orphanFailure{sessionName: f.sessionName, tickets: reapRemaining})
		}
	}
	if len(stillFailing) > 0 {
		m.orphanMu.Lock()
		m.orphanFailures = append(m.orphanFailures, stillFailing...)
		m.orphanMu.Unlock()
	}
	// R7 持久化：未收敛 orphan tickets 写入 cleanup_debts（跨重启恢复），收敛的从表删除（design.md §10）。
	return m.persistOrphanDebts(ctx)
}

// persistOrphanDebts 将当前内存 orphanFailures 同步到 cleanup_debts 表（design.md §10）。
// 未收敛的 upsert（P4 复评阻塞 3e：既有 tickets union，不 latest-wins 覆盖），已无内存条目的
// 旧 debt 从表删除（已收敛）。debtStore 为 nil 时降级为仅内存（不跨重启恢复）。
// B2：cleanup_debt 的 List/Upsert/Delete 失败 MUST 聚合返回（不再仅记日志），供 Reconcile 传播。
func (m *Manager) persistOrphanDebts(ctx context.Context) error {
	if m.debtStore == nil {
		return nil
	}
	m.orphanMu.Lock()
	current := make(map[string][]string, len(m.orphanFailures))
	for _, f := range m.orphanFailures {
		current[f.sessionName] = f.tickets
	}
	m.orphanMu.Unlock()
	var errs []error
	// upsert 未收敛的（逐项走 persistOrphanDebt 做 union，与 killOrphanSession 路径一致）。
	for sessionName, tickets := range current {
		if err := m.persistOrphanDebt(ctx, sessionName, tickets); err != nil {
			errs = append(errs, err)
		}
	}
	// 删除已收敛的：表中存在但内存已无的 session。
	existing, err := m.debtStore.ListCleanupDebts(ctx)
	if err != nil {
		errs = append(errs, fmt.Errorf("persist orphan debts: list existing: %w", err))
		return errors.Join(errs...)
	}
	for _, row := range existing {
		if _, ok := current[row.SessionName]; !ok {
			if err := m.debtStore.DeleteCleanupDebt(ctx, row.SessionName); err != nil {
				errs = append(errs, fmt.Errorf("persist orphan debts: delete converged %s: %w", row.SessionName, err))
			}
		}
	}
	return errors.Join(errs...)
}

// restoreCleanupDebts 从 cleanup_debts 表恢复未收敛 orphan tickets 到内存 orphanFailures
// （design.md §10：进程退出再启动后 Reconcile 从该表恢复重试）。
// debtStore 为 nil 时无操作（降级为仅内存）。
// P4 复评阻塞 3：错误 MUST 传播（Reconcile restore 失败 → fail-closed 拒绝开放 HTTP，
// 与既有 Reconcile fail-closed 一致）。
func (m *Manager) restoreCleanupDebts(ctx context.Context) error {
	if m.debtStore == nil {
		return nil
	}
	rows, err := m.debtStore.ListCleanupDebts(ctx)
	if err != nil {
		return fmt.Errorf("restore orphan debts: list: %w", err)
	}
	var restored []orphanFailure
	for _, r := range rows {
		var tickets []string
		if err := json.Unmarshal([]byte(r.Tickets), &tickets); err != nil {
			// 损坏 JSON：保守保留 sessionName + 原始 JSON 作为单 ticket（不丢弃会话身份）。
			tickets = []string{r.Tickets}
		}
		restored = append(restored, orphanFailure{sessionName: r.SessionName, tickets: tickets})
	}
	if len(restored) > 0 {
		m.orphanMu.Lock()
		m.orphanFailures = append(m.orphanFailures, restored...)
		m.orphanMu.Unlock()
	}
	return nil
}
