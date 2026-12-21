package task

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"ocdeck/internal/application"
	appagent "ocdeck/internal/application/agentprovider"
	"ocdeck/internal/config"
	domain "ocdeck/internal/domain/agentprovider"
	ocdecksess "ocdeck/internal/domain/session"
	ocdecktask "ocdeck/internal/domain/task"
	"ocdeck/internal/infrastructure/hostenv"
	"ocdeck/internal/infrastructure/opencode"
	"ocdeck/internal/infrastructure/process"
	"ocdeck/internal/infrastructure/pty"
	"ocdeck/internal/infrastructure/store"
)

// TestMain 将 login shell 兜底捕获替换为空结果：宿主隔离类测试只依赖进程环境，
// 不受运行机 shell 配置干扰（hostenv 兜底行为由 hostenv 包内单测覆盖）。
// C2c（裁决 2）：包级注入固定测试 master secret——D3 派生序（env 优先）使全部
// 经 spawn 的测试确定性；单测需要不同值时用 t.Setenv 覆盖。
func TestMain(m *testing.M) {
	hostenv.Capture = func() map[string]string { return nil }
	if err := os.Setenv(appagent.MasterSecretEnv, "task-test-master-secret"); err != nil {
		panic("test main: set master secret env: " + err.Error())
	}
	os.Exit(m.Run())
}

// --- mock store ---

func (m *mockStore) ListReviewIgnorePatterns(_ context.Context, projectID string) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]string{}, m.ignore[projectID]...), nil
}

func (m *mockStore) ReplaceReviewIgnorePatterns(_ context.Context, projectID string, patterns []string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ignore == nil {
		m.ignore = map[string][]string{}
	}
	m.ignore[projectID] = append([]string{}, patterns...)
	return nil
}

func (m *mockStore) ApplyDiffDiscard(_ context.Context, _, _, _ string, _ []byte, _, _ string) (int64, error) {
	return 0, nil
}

type mockStore struct {
	mu       sync.Mutex
	projects map[string]ProjectRow
	tasks    map[string]TaskRow
	reviewed map[string]DiffReviewedRow // key: taskID \x00 scope \x00 path
	ignore   map[string][]string        // projectID → review-ignore 规则（有序）
	sessions map[string][]SessionRow    // taskID -> sessions
	// bindings 镜像 tasks.task_binding（taskID → 已编码 envelope JSON；nil/缺失 = NULL）。
	// bindingRawOf 提供原始列值断言（含未写场景）。
	bindings map[string]string
	// getTaskBindingErr 非空时 GetTaskBinding 返回该错误（C5 fixture：store 读取
	// 失败 vs envelope 解析失败分派）。
	getTaskBindingErr error
	// getTaskProviderIDErr 非空时 GetTaskProviderID 返回该错误（C7 fixture）。
	getTaskProviderIDErr error
	// commitActivationErr 非空时 CommitActivation 返回该错误（C3 情形④ failpoint：
	// 恢复提交失败旧 binding 保留）。
	commitActivationErr error
	taskSeq             int
	// 记录状态转移历史，供断言。
	statusCalls []statusCall
	// deleteTaskCount 记录 DeleteTask 调用次数（测试经 deleteTaskCount() accessor 读取，避免直接读字段）。
	deleteTaskCount int
	// deleteDebtCalls 记录 legacy DeleteRecoveryDebt 调用次数（G3-20 单一清债点断言）。
	deleteDebtCalls int
	// recoveryAttempts 按 taskID 记录 D3 permit 时间戳（Unix 秒）。
	recoveryAttempts map[string][]int64
	// recoveryDebts 镜像 store.recovery_debts（G3-3 durable tagged debt）。
	recoveryDebts map[string]RecoveryDebtRow
	// noticeCasErr 非空时 UpdateTaskNoticeCAS 返回该错误（notice 写失败 failpoint，G3-2/G3-8）。
	noticeCasErr error
	// completeRecoveryErr 非空时 CompleteRecoveryFailure 返回该错误（G3-11 intent-first failpoint）。
	completeRecoveryErr error
	// completeAndClearErr 非空时 CompleteRecoveryFailureAndClearDebts 返回该错误
	//（G3-18 单事务 failpoint）。
	completeAndClearErr error
	// recoveryDebtUpsertErr 非空时 UpsertRecoveryDebt 返回该错误（G3-11 落盘失败→内存队列 failpoint）。
	recoveryDebtUpsertErr error
	// onPermit 在 AcquireRecoveryPermit 成功写入后回调（permit 时序 trace，G3-8）。
	onPermit func(taskID string)
	// onLastPort 在 UpdateTaskLastPort 写入前回调（CAS 前/后 failpoint 屏障，G3-8）。
	onLastPort func(taskID string)
	// onGetTask 在 GetTask 读取后回调（G3-16 复核屏障：拦截 checkRecoveryContinuable）。
	onGetTask func(taskID string)
	// --- task-info-editable：rename_pending 镜像与 failpoint ---
	// renamePending 镜像 tasks.rename_pending（taskID → JSON）。setRenamePendingErr /
	// commitInfoErr / clearRenamePendingErr 非空时对应方法返回该错误（失败矩阵 failpoint）。
	renamePending       map[string]string
	setRenamePendingErr error
	// projEnvVars/taskEnvVars 可注入 env 配置层（C22 同代快照测试；nil = 空层，
	// 保持既有行为零变化）。
	projEnvVars           map[string][]EnvVarRow
	taskEnvVars           map[string][]EnvVarRow
	commitInfoErr         error
	clearRenamePendingErr error
	// --- task-permission-mode：启动事实镜像与 failpoint ---
	// permissionModeAtStart 镜像 tasks.permission_mode_at_start（taskID → mode）；
	// 缺 key 即 NULL。setPermModeAtStartErr / backfillPermModeErr 非空时对应方法返回
	// 该错误（写失败不建进程 / 回填失败 failpoint）。
	permissionModeAtStart map[string]string
	setPermModeAtStartErr error
	backfillPermModeErr   error
	// shellNext 镜像 task_shell_counters.next_seq（taskID → 下一待发放 shell 序号）；
	// 任务删除级联清除。
	shellNext map[string]int
}

type statusCall struct {
	id       string
	from, to string
	updated  bool
}

func newMockStore() *mockStore {
	return &mockStore{
		projects:              map[string]ProjectRow{},
		tasks:                 map[string]TaskRow{},
		sessions:              map[string][]SessionRow{},
		bindings:              map[string]string{},
		recoveryAttempts:      map[string][]int64{},
		recoveryDebts:         map[string]RecoveryDebtRow{},
		renamePending:         map[string]string{},
		permissionModeAtStart: map[string]string{},
	}
}

func (s *mockStore) seedProject(p ProjectRow) {
	// add-plain-dir-project D8/3.5：缺省回填 kind=repo，避免零值 unknown 触发 fail-closed。
	if p.Kind == "" {
		p.Kind = ProjectKindRepo
	}
	s.projects[p.ID] = p
}

// mutTask 取出任务、修改、放回（Go map 值不可直接赋字段）。
func (s *mockStore) mutTask(id string, fn func(*TaskRow)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.tasks[id]
	fn(&t)
	s.tasks[id] = t
}

// lastTaskID 返回最后创建的任务 ID（按创建顺序近似）。
func (s *mockStore) lastTaskID() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var last string
	for id := range s.tasks {
		last = id
	}
	return last
}

func (s *mockStore) GetProject(ctx context.Context, id string) (ProjectRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.projects[id]
	if !ok {
		return ProjectRow{}, fmt.Errorf("not found")
	}
	return p, nil
}

func (s *mockStore) CreateTask(ctx context.Context, t TaskRow) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.tasks[t.ID]; ok {
		return fmt.Errorf("UNIQUE constraint failed: tasks.id")
	}
	t.CreatedAt = 1
	t.UpdatedAt = 1
	// 与 store schema migration 0007 一致：新建任务 init_status 默认 none
	//（design.md §3：既有任务迁移为 none；新建任务由 Create 链 CommitCreated 按配置落 pending/none）。
	if t.InitStatus == "" {
		t.InitStatus = InitStatusNone
	}
	// 与 store schema migration 0013 一致：新建任务 mode 默认 worktree
	//（add-local-path-task-mode D1：Create 链显式写入，此处仅为直连 mock 的缺省兜底）。
	if t.Mode == "" {
		t.Mode = TaskModeWorktree
	}
	// 与 store schema migration 0015 一致：新建任务 permission_mode 默认 ask
	//（task-permission-mode D1：Create 链显式写入，此处仅为直连 mock 的缺省兜底）。
	if t.PermissionMode == "" {
		t.PermissionMode = PermissionModeAsk
	}
	s.tasks[t.ID] = t
	return nil
}

func (s *mockStore) GetTask(ctx context.Context, id string) (TaskRow, error) {
	s.mu.Lock()
	t, ok := s.tasks[id]
	if !ok {
		s.mu.Unlock()
		return TaskRow{}, fmt.Errorf("not found")
	}
	// 与 store schema migration 0007 一致：init_status 缺省为 none
	//（design.md §3：既有任务迁移为 none）。测试直接构造 TaskRow 时可能未设置，
	// 读回时归一化为 none，模拟 DB schema 默认值。
	if t.InitStatus == "" {
		t.InitStatus = InitStatusNone
	}
	// 与 store schema migration 0013 一致：mode 缺省为 worktree
	//（add-local-path-task-mode D1：列 NOT NULL DEFAULT 'worktree'，存量 dir 行由 migration
	// 回填 local-path）。测试直接构造 TaskRow 时可能未设置，读回时归一化，模拟 DB 不变量
	//「任何行读出必有非空 mode」。dir 项目任务的 fixture MUST 显式设 Mode: TaskModeLocalPath。
	if t.Mode == "" {
		t.Mode = TaskModeWorktree
	}
	// 与 store schema migration 0015 一致：permission_mode 缺省为 ask
	//（task-permission-mode D1：列 NOT NULL DEFAULT 'ask'）。测试直接构造 TaskRow 时
	// 可能未设置，读回时归一化，模拟 DB 不变量「任何行读出必有非空 permission_mode」。
	if t.PermissionMode == "" {
		t.PermissionMode = PermissionModeAsk
	}
	s.mu.Unlock()
	// onGetTask 读后回调（锁外，G3-16 屏障：复核取值后、返回前阻塞——期间测试
	// 可改状态/关通道，模拟「复核读取与判定之间」的交错窗口）。
	if s.onGetTask != nil {
		s.onGetTask(id)
	}
	return t, nil
}

func (s *mockStore) ListTasksByProject(ctx context.Context, projectID string) ([]TaskRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []TaskRow
	for _, t := range s.tasks {
		if t.ProjectID == projectID {
			if t.Mode == "" {
				// 读回归一化模拟 DB DEFAULT（migration 0013），与 GetTask 一致。
				t.Mode = TaskModeWorktree
			}
			if t.PermissionMode == "" {
				// 读回归一化模拟 DB DEFAULT（migration 0015），与 GetTask 一致。
				t.PermissionMode = PermissionModeAsk
			}
			out = append(out, t)
		}
	}
	return out, nil
}

func (s *mockStore) ListAllTasks(ctx context.Context) ([]TaskRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []TaskRow
	for _, t := range s.tasks {
		if t.Mode == "" {
			// 读回归一化模拟 DB DEFAULT（migration 0013），与 GetTask 一致。
			t.Mode = TaskModeWorktree
		}
		if t.PermissionMode == "" {
			// 读回归一化模拟 DB DEFAULT（migration 0015），与 GetTask 一致。
			t.PermissionMode = PermissionModeAsk
		}
		out = append(out, t)
	}
	return out, nil
}

// ListActiveTaskOverview 镜像 store.ListActiveTaskOverview SQL 语义：
// 仅 active；last_active_at = COALESCE(MAX(归一化后 sessions.last_seen_at), t.updated_at)
// —— 有 session 行时只用 sessions 的 MAX（不含 updated_at），无 session 回退 updated_at；
// last_seen_at ≥1e11 视为毫秒 ÷1000 归一化为秒；按 last_active_at DESC、id ASC。
func (s *mockStore) ListActiveTaskOverview(ctx context.Context) ([]ActiveTaskOverviewRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	const msThreshold int64 = 100000000000
	normalize := func(v int64) int64 {
		if v >= msThreshold {
			return v / 1000
		}
		return v
	}
	var out []ActiveTaskOverviewRow
	for _, t := range s.tasks {
		if t.Status != StatusActive {
			continue
		}
		project, ok := s.projects[t.ProjectID]
		if !ok {
			// store 用 INNER JOIN：无项目行不返回。
			continue
		}
		var last int64
		sessions := s.sessions[t.ID]
		if len(sessions) > 0 {
			// COALESCE：有 session 行时取归一化后 sessions 的 MAX，不混入 updated_at。
			last = normalize(sessions[0].LastSeenAt)
			for _, sess := range sessions[1:] {
				if n := normalize(sess.LastSeenAt); n > last {
					last = n
				}
			}
		} else {
			// 无 session → 回退 updated_at（已是秒，无需归一化）。
			last = t.UpdatedAt
		}
		out = append(out, ActiveTaskOverviewRow{
			ID: t.ID, ProjectID: t.ProjectID, ProjectName: project.Name,
			Name: t.Name, Branch: t.Branch, WorktreePath: t.WorktreePath,
			PermissionMode: t.PermissionMode, LastActiveAt: last,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].LastActiveAt != out[j].LastActiveAt {
			return out[i].LastActiveAt > out[j].LastActiveAt
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

func (s *mockStore) UpdateTaskStatus(ctx context.Context, id, status string, lastError sql.NullString) (application.TransitionResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[id]
	if !ok {
		return application.TransitionResult{}, fmt.Errorf("not found")
	}
	t.Status = status
	t.LastError = lastError
	t.UpdatedAt = 2
	s.tasks[id] = t
	return application.TransitionResult{MutationResult: application.MutationResult{Matched: true, Changed: true}}, nil
}

func (s *mockStore) UpdateTaskStatusConditional(ctx context.Context, id, fromStatus, toStatus string, lastError sql.NullString) (application.TransitionResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[id]
	if !ok {
		return application.TransitionResult{}, fmt.Errorf("not found")
	}
	if t.Status != fromStatus {
		s.statusCalls = append(s.statusCalls, statusCall{id, fromStatus, toStatus, false})
		return application.TransitionResult{}, nil
	}
	t.Status = toStatus
	t.LastError = lastError
	t.UpdatedAt = 3
	s.tasks[id] = t
	s.statusCalls = append(s.statusCalls, statusCall{id, fromStatus, toStatus, true})
	return application.TransitionResult{MutationResult: application.MutationResult{Matched: true, Changed: true}}, nil
}

func (s *mockStore) UpdateTaskEnvSnapshot(ctx context.Context, id string, envSnapshot sql.NullString) (application.MutationResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[id]
	if !ok {
		return application.MutationResult{}, fmt.Errorf("not found")
	}
	t.EnvSnapshot = envSnapshot
	s.tasks[id] = t
	return application.MutationResult{Matched: true, Changed: true}, nil
}

func (s *mockStore) UpdateTaskLastPort(ctx context.Context, id string, port int) (application.MutationResult, error) {
	if s.onLastPort != nil {
		s.onLastPort(id)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[id]
	if !ok {
		return application.MutationResult{}, fmt.Errorf("not found")
	}
	t.LastPort = sql.NullInt64{Int64: int64(port), Valid: true}
	s.tasks[id] = t
	return application.MutationResult{Matched: true, Changed: true}, nil
}

func (s *mockStore) UpdateTaskNotice(ctx context.Context, id string, notice sql.NullString) (application.MutationResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[id]
	if !ok {
		return application.MutationResult{}, fmt.Errorf("not found")
	}
	t.Notice = notice
	s.tasks[id] = t
	return application.MutationResult{Matched: true, Changed: true}, nil
}

func (s *mockStore) UpdateTaskNoticeCAS(ctx context.Context, id string, expected, newNotice sql.NullString) (application.MutationResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.noticeCasErr != nil {
		return application.MutationResult{}, s.noticeCasErr
	}
	t, ok := s.tasks[id]
	if !ok {
		return application.MutationResult{}, fmt.Errorf("not found")
	}
	if t.Notice != expected {
		return application.MutationResult{}, nil
	}
	t.Notice = newNotice
	s.tasks[id] = t
	return application.MutationResult{Matched: true, Changed: true}, nil
}

// --- task-info-editable：任务信息提交 + rename_pending 镜像 ---

// GetTaskRenamePending 返回任务行上的意图 JSON（nil = 无意图；行不存在返回错误）。
func (s *mockStore) GetTaskRenamePending(ctx context.Context, id string) (*string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.tasks[id]; !ok {
		return nil, fmt.Errorf("not found")
	}
	if p, ok := s.renamePending[id]; ok {
		v := p
		return &v, nil
	}
	return nil, nil
}

// SetTaskRenamePending 写入意图 JSON。镜像 store 契约：意图元数据写入 MUST NOT 推进
// updated_at，恒 Matched+!Changed。
func (s *mockStore) SetTaskRenamePending(ctx context.Context, id, pendingJSON string) (application.MutationResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.setRenamePendingErr != nil {
		return application.MutationResult{}, s.setRenamePendingErr
	}
	if _, ok := s.tasks[id]; !ok {
		return application.MutationResult{}, fmt.Errorf("not found")
	}
	s.renamePending[id] = pendingJSON
	return application.MutationResult{Matched: true}, nil
}

// ClearTaskRenamePending 清除意图（幂等；MUST NOT 推进 updated_at）。
func (s *mockStore) ClearTaskRenamePending(ctx context.Context, id string) (application.MutationResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.clearRenamePendingErr != nil {
		return application.MutationResult{}, s.clearRenamePendingErr
	}
	if _, ok := s.tasks[id]; !ok {
		return application.MutationResult{}, fmt.Errorf("not found")
	}
	delete(s.renamePending, id)
	return application.MutationResult{Matched: true}, nil
}

// --- task-permission-mode：启动事实 + 权限模式镜像 ---

// seedPermissionModeAtStart 直接写入启动事实镜像（缺 key 即 NULL 的行不能经此表达）。
func (s *mockStore) seedPermissionModeAtStart(taskID, mode string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.permissionModeAtStart[taskID] = mode
}

// BackfillPermissionModeAtStart 镜像 store 语义：仅 active 且 NULL 行按持久化
// permission_mode 回填，幂等，不推进 updated_at。
func (s *mockStore) BackfillPermissionModeAtStart(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.backfillPermModeErr != nil {
		return s.backfillPermModeErr
	}
	for id, t := range s.tasks {
		if t.Status != StatusActive {
			continue
		}
		if _, ok := s.permissionModeAtStart[id]; ok {
			continue
		}
		s.permissionModeAtStart[id] = t.PermissionMode
	}
	return nil
}

// SetPermissionModeAtStart 写入启动事实（不推进 updated_at；行不存在报错）。
func (s *mockStore) SetPermissionModeAtStart(ctx context.Context, taskID, mode string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.setPermModeAtStartErr != nil {
		return s.setPermModeAtStartErr
	}
	if _, ok := s.tasks[taskID]; !ok {
		return fmt.Errorf("not found")
	}
	s.permissionModeAtStart[taskID] = mode
	return nil
}

// GetPermissionModeAtStart 读取启动事实（缺 key = NULL → nil；行不存在报错）。
func (s *mockStore) GetPermissionModeAtStart(ctx context.Context, taskID string) (*string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.tasks[taskID]; !ok {
		return nil, fmt.Errorf("not found")
	}
	if v, ok := s.permissionModeAtStart[taskID]; ok {
		return &v, nil
	}
	return nil, nil
}

// UpdateTaskPermissionMode 镜像 store 单列条件更新：未命中 Matched=false；同值
// Matched+!Changed；变更推进 updated_at（秒精度）。
func (s *mockStore) UpdateTaskPermissionMode(ctx context.Context, taskID, mode string) (application.MutationResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[taskID]
	if !ok {
		return application.MutationResult{}, nil
	}
	if t.PermissionMode == mode {
		return application.MutationResult{Matched: true}, nil
	}
	t.PermissionMode = mode
	t.UpdatedAt = time.Now().Unix()
	s.tasks[taskID] = t
	return application.MutationResult{Matched: true, Changed: true, UpdatedAtAdvanced: true}, nil
}

// CommitTaskInfoUpdate 镜像 store 单事务语义：presence 字段（nil=不修改）同值跳过、
// 真实变化才写业务列并推进 updated_at；同事务清除意图（意图清除不参与 Changed 计算）。
func (s *mockStore) CommitTaskInfoUpdate(ctx context.Context, id string, update application.TaskInfoUpdate) (application.MutationResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.commitInfoErr != nil {
		return application.MutationResult{}, s.commitInfoErr
	}
	t, ok := s.tasks[id]
	if !ok {
		return application.MutationResult{}, nil
	}
	changed := false
	if update.Name != nil && *update.Name != t.Name {
		t.Name = *update.Name
		changed = true
	}
	if update.Branch != nil && *update.Branch != t.Branch {
		t.Branch = *update.Branch
		changed = true
	}
	if update.EnvSnapshot != nil && (!t.EnvSnapshot.Valid || t.EnvSnapshot.String != *update.EnvSnapshot) {
		t.EnvSnapshot = sql.NullString{String: *update.EnvSnapshot, Valid: true}
		changed = true
	}
	if changed {
		t.UpdatedAt++
	}
	delete(s.renamePending, id)
	s.tasks[id] = t
	return application.MutationResult{Matched: true, Changed: changed}, nil
}

// pendingOf 返回任务当前意图 JSON 拷贝（测试断言用）。
func (s *mockStore) pendingOf(id string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	p, ok := s.renamePending[id]
	return p, ok
}

// seedRenamePending 直接预置任务意图 JSON（R1/仲裁测试入口）。
func (s *mockStore) seedRenamePending(id, pendingJSON string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.renamePending[id] = pendingJSON
}

// --- task-info-editable 3.2：notice 断言 helper ---

// noticeEntries 解析任务当前 notice（测试断言用；解析失败返回 nil）。
func (s *mockStore) noticeEntries(id string) []noticeEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	entries, err := parseNotices(s.tasks[id].Notice)
	if err != nil {
		return nil
	}
	return entries
}

// pendingOfNotice 返回任务 notice 中首个指定 code 项（测试断言用）。
func (s *mockStore) pendingOfNotice(code string) (noticeEntry, bool) {
	return s.pendingOfNoticeFor("t1", code)
}

// pendingOfNoticeFor 同 pendingOfNotice，显式指定任务。
func (s *mockStore) pendingOfNoticeFor(taskID, code string) (noticeEntry, bool) {
	for _, e := range s.noticeEntries(taskID) {
		if e.Code == code {
			return e, true
		}
	}
	return noticeEntry{}, false
}

// countNotices 返回任务 notice 中指定 code 的条数（去重断言用）。
func (s *mockStore) countNotices(code string) int {
	n := 0
	for _, e := range s.noticeEntries("t1") {
		if e.Code == code {
			n++
		}
	}
	return n
}

// seedNotice 预置一条指定 code 的 notice（清除路径测试用）。
func (s *mockStore) seedNotice(taskID, code string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	tk := s.tasks[taskID]
	entries, _ := parseNotices(tk.Notice)
	entries = append(entries, noticeEntry{Code: code, Message: "seed", TS: 1})
	tk.Notice = encodeNotices(entries)
	s.tasks[taskID] = tk
}

// --- recovery tagged debt mock（G3-3/G3-10：镜像 store.recovery_debts 按
// task_id+session_name 复合键 upsert，同一任务可多条 cleanup_notice 行） ---

func (s *mockStore) UpsertRecoveryDebt(ctx context.Context, row RecoveryDebtRow) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.recoveryDebtUpsertErr != nil {
		return s.recoveryDebtUpsertErr
	}
	if s.recoveryDebts == nil {
		s.recoveryDebts = map[string]RecoveryDebtRow{}
	}
	s.recoveryDebts[row.TaskID+"\x00"+row.SessionName] = row
	return nil
}

func (s *mockStore) DeleteRecoveryDebt(ctx context.Context, taskID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.deleteDebtCalls++
	for k := range s.recoveryDebts {
		if taskID == strings.SplitN(k, "\x00", 2)[0] {
			delete(s.recoveryDebts, k)
		}
	}
	return nil
}

// deleteDebtCallsCount 返回 legacy DeleteRecoveryDebt 调用计数（G3-20 断言：
// 清债唯一入口为 CompleteRecoveryFailureAndClearDebts 事务，此计数应为 0）。
func (s *mockStore) deleteDebtCallsCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.deleteDebtCalls
}

func (s *mockStore) ListRecoveryDebts(ctx context.Context) ([]RecoveryDebtRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []RecoveryDebtRow
	for _, r := range s.recoveryDebts {
		out = append(out, r)
	}
	return out, nil
}

func (s *mockStore) SetTaskDeleteMode(ctx context.Context, id, mode string) (application.MutationResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[id]
	if !ok {
		return application.MutationResult{}, fmt.Errorf("not found")
	}
	t.DeleteMode = sql.NullString{String: mode, Valid: true}
	s.tasks[id] = t
	return application.MutationResult{Matched: true, Changed: true}, nil
}

func (s *mockStore) BeginDeleteIntent(ctx context.Context, id, mode string, fromStatuses []string) (application.TransitionResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[id]
	if !ok {
		return application.TransitionResult{}, fmt.Errorf("not found")
	}
	for _, st := range fromStatuses {
		if t.Status == st {
			t.Status = StatusDeleting
			t.DeleteMode = sql.NullString{String: mode, Valid: true}
			s.tasks[id] = t
			return application.TransitionResult{MutationResult: application.MutationResult{Matched: true, Changed: true}}, nil
		}
	}
	return application.TransitionResult{}, nil
}

// BeginRetryDeleteIntent 镜像 store SQL 语义（评审 C-F3）：仅 deletion_failed 命中，
// 原子写 delete_mode + status=deleting + last_error=NULL。
func (s *mockStore) BeginRetryDeleteIntent(ctx context.Context, id, mode string) (application.TransitionResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[id]
	if !ok {
		return application.TransitionResult{}, fmt.Errorf("not found")
	}
	if t.Status != StatusDeletionFailed {
		return application.TransitionResult{}, nil
	}
	t.Status = StatusDeleting
	t.DeleteMode = sql.NullString{String: mode, Valid: true}
	t.LastError = sql.NullString{}
	s.tasks[id] = t
	return application.TransitionResult{MutationResult: application.MutationResult{Matched: true, Changed: true}}, nil
}

func (s *mockStore) ArchiveTask(ctx context.Context, id string) (application.TransitionResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[id]
	if !ok {
		return application.TransitionResult{}, fmt.Errorf("not found")
	}
	t.Status = StatusArchived
	s.tasks[id] = t
	return application.TransitionResult{MutationResult: application.MutationResult{Matched: true, Changed: true}}, nil
}

func (s *mockStore) RestoreTask(ctx context.Context, id string) (application.TransitionResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[id]
	if !ok {
		return application.TransitionResult{}, fmt.Errorf("not found")
	}
	t.Status = StatusSuspended
	s.tasks[id] = t
	return application.TransitionResult{MutationResult: application.MutationResult{Matched: true, Changed: true}}, nil
}

func (s *mockStore) DeleteTask(ctx context.Context, id string) (application.DeleteResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.deleteTaskCount++
	from := s.tasks[id].Status
	delete(s.tasks, id)
	delete(s.sessions, id)
	delete(s.shellNext, id)
	return application.DeleteResult{Affected: 1, From: ocdecktask.Status(from)}, nil
}

// ListDiffReviewedFiles 镜像 store 列表语义（按 task+scope 过滤）。
func (s *mockStore) ListDiffReviewedFiles(_ context.Context, taskID, scope string) ([]DiffReviewedRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []DiffReviewedRow
	for k, r := range s.reviewed {
		if strings.HasPrefix(k, taskID+"\x00"+scope+"\x00") {
			out = append(out, r)
		}
	}
	return out, nil
}

// UpsertDiffReviewedFile 镜像 store upsert 语义（一键一指纹，覆盖写）。
func (s *mockStore) UpsertDiffReviewedFile(_ context.Context, taskID, scope string, r DiffReviewedRow) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.reviewed == nil {
		s.reviewed = map[string]DiffReviewedRow{}
	}
	s.reviewed[taskID+"\x00"+scope+"\x00"+r.Path] = r
	return nil
}

// DeleteDiffReviewedFile 镜像 store 删除语义（不存在静默成功）。
func (s *mockStore) DeleteDiffReviewedFile(_ context.Context, taskID, scope, path string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.reviewed, taskID+"\x00"+scope+"\x00"+path)
	return nil
}

// ReserveShellNumber 镜像 store.Queries.ReserveShellNumber：任务行不存在 → 错误（FK 语义）；
// minNext<1 → 错误；无计数行从 minNext 起始；返回 max(持久 next, minNext) 并持久化 n+1。
func (s *mockStore) ReserveShellNumber(ctx context.Context, taskID string, minNext int) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if minNext < 1 {
		return 0, fmt.Errorf("reserve shell number: minNext %d < 1", minNext)
	}
	if _, ok := s.tasks[taskID]; !ok {
		return 0, fmt.Errorf("reserve shell number: task %s not found", taskID)
	}
	if s.shellNext == nil {
		s.shellNext = map[string]int{}
	}
	n := minNext
	if next, ok := s.shellNext[taskID]; ok && next > n {
		n = next
	}
	s.shellNext[taskID] = n + 1
	return n, nil
}

// deleteTaskCountVal 返回 DeleteTask 调用次数（测试经 accessor 读取，避免直接读字段与并发写竞态）。
func (s *mockStore) deleteTaskCountVal() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.deleteTaskCount
}

// projEnvVars/taskEnvVars 可注入的项目级/任务级 env 配置行（key=projectID/taskID；
// C22 同代快照测试用：快照持久化后再新增配置，验证 supervisor seam 不混入）。
// 为 nil 时保持既有空返回行为。
func (s *mockStore) ListProjectEnvVars(ctx context.Context, projectID string) ([]EnvVarRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.projEnvVars == nil {
		return nil, nil
	}
	return s.projEnvVars[projectID], nil
}
func (s *mockStore) ListGlobalEnvVars(ctx context.Context) ([]GlobalEnvVarRow, error) {
	return nil, nil
}
func (s *mockStore) ListTaskEnvVars(ctx context.Context, taskID string) ([]EnvVarRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.taskEnvVars == nil {
		return nil, nil
	}
	return s.taskEnvVars[taskID], nil
}

func (s *mockStore) UpsertTaskSession(ctx context.Context, sess SessionRow) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.sessions[sess.TaskID]
	for i, e := range list {
		if e.SessionID == sess.SessionID {
			if sess.LastSeenAt > e.LastSeenAt {
				list[i].LastSeenAt = sess.LastSeenAt
			}
			s.sessions[sess.TaskID] = list
			return nil
		}
	}
	s.sessions[sess.TaskID] = append(list, sess)
	return nil
}

func (s *mockStore) ListTaskSessions(ctx context.Context, taskID string) ([]SessionRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// 返回拷贝，避免调用方在锁外迭代期间被 UpsertTaskSession/AlignTaskSessions 原地改写
	// 底层数组造成 data race（-race 下会报错）。
	list := s.sessions[taskID]
	out := make([]SessionRow, len(list))
	copy(out, list)
	return out, nil
}

// ListTopLevelTaskSessions 仅返回顶层会话（parent_id 为空），与 store.Queries 语义一致
// （design.md §4 锚定隔离：锚定候选仅取顶层会话）。排序同 store.Queries 的 ORDER BY。
func (s *mockStore) ListTopLevelTaskSessions(ctx context.Context, taskID string) ([]SessionRow, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.sessions[taskID]
	out := make([]SessionRow, 0, len(list))
	for _, e := range list {
		if e.ParentID == "" {
			out = append(out, e)
		}
	}
	sortSessionRows(out)
	return out, nil
}

// sortSessionRows 按 last_seen_at DESC → session_created_at DESC → session_id DESC 排序，
// 与 store.Queries.ListTopLevelTaskSessions 的 ORDER BY 一致。
func sortSessionRows(rows []SessionRow) {
	for i := 1; i < len(rows); i++ {
		for j := i; j > 0; j-- {
			a, b := rows[j-1], rows[j]
			if a.LastSeenAt < b.LastSeenAt ||
				(a.LastSeenAt == b.LastSeenAt && a.SessionCreatedAt < b.SessionCreatedAt) ||
				(a.LastSeenAt == b.LastSeenAt && a.SessionCreatedAt == b.SessionCreatedAt && a.SessionID < b.SessionID) {
				rows[j-1], rows[j] = rows[j], rows[j-1]
			} else {
				break
			}
		}
	}
}

// DeleteTaskSession 镜像 store.DeleteTaskSession：删除归属行并返回受影响行数。
func (s *mockStore) DeleteTaskSession(ctx context.Context, taskID, sessionID string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.sessions[taskID]
	kept := list[:0]
	removed := 0
	for _, e := range list {
		if e.SessionID == sessionID {
			removed++
			continue
		}
		kept = append(kept, e)
	}
	s.sessions[taskID] = kept
	return removed, nil
}

// --- session 归属隔离 mock（add-plain-dir-project D8，P1.4.5 结构化签名） ---

// ClaimTaskSession 镜像 store.ClaimTaskSession：仅当 sessionID 未被他任务拥有时插入/更新
// 本任务行；ClaimResult.Changed=新插入或 last_seen_at/parent_id 实际推进。
func (s *mockStore) ClaimTaskSession(ctx context.Context, taskID, sessionID string, createdAt, firstSeen, lastSeen int64, parentID string) (application.ClaimResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// 查是否被他任务拥有。
	for other, list := range s.sessions {
		if other == taskID {
			continue
		}
		for _, e := range list {
			if e.SessionID == sessionID {
				return application.ClaimResult{Claimed: false, OwnerTaskID: other}, nil
			}
		}
	}
	// 无冲突：upsert 本任务行（Changed=新插入或 last_seen/parent 实际推进）。
	list := s.sessions[taskID]
	for i, e := range list {
		if e.SessionID == sessionID {
			changed := lastSeen > e.LastSeenAt || parentID != e.ParentID
			if lastSeen > e.LastSeenAt {
				list[i].LastSeenAt = lastSeen
			}
			list[i].ParentID = parentID
			s.sessions[taskID] = list
			return application.ClaimResult{Claimed: true, Changed: changed}, nil
		}
	}
	s.sessions[taskID] = append(list, SessionRow{
		TaskID: taskID, SessionID: sessionID, SessionCreatedAt: createdAt,
		FirstSeenAt: firstSeen, LastSeenAt: lastSeen, ParentID: parentID,
	})
	return application.ClaimResult{Claimed: true, Changed: true}, nil
}

// ClaimTaskSessionKey 按完整 SessionKey 原子 claim（评审 I5）。mock 为单命名
// 空间内存实现：冲突/归属判定按 upstream id（与 ClaimTaskSession 同域）。
func (s *mockStore) ClaimTaskSessionKey(ctx context.Context, taskID string, key domain.SessionKey, createdAt, firstSeen, lastSeen int64, parentID string) (application.ClaimResult, error) {
	return s.ClaimTaskSession(ctx, taskID, key.UpstreamID, createdAt, firstSeen, lastSeen, parentID)
}

func (s *mockStore) ClaimTaskSessionAndSetAnchor(ctx context.Context, taskID, sessionID string, createdAt, firstSeen, lastSeen int64, parentID string) (application.ClaimResult, error) {
	res, err := s.ClaimTaskSession(ctx, taskID, sessionID, createdAt, firstSeen, lastSeen, parentID)
	if err != nil || !res.Claimed {
		return res, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.tasks[taskID]
	t.AnchorSessionID = sql.NullString{String: sessionID, Valid: true}
	s.tasks[taskID] = t
	return res, nil
}

func (s *mockStore) ClearTaskAnchorConditional(ctx context.Context, taskID, oldAnchor string) (application.MutationResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[taskID]
	if !ok || !t.AnchorSessionID.Valid || t.AnchorSessionID.String != oldAnchor {
		return application.MutationResult{}, nil
	}
	t.AnchorSessionID = sql.NullString{}
	s.tasks[taskID] = t
	return application.MutationResult{Matched: true, Changed: true}, nil
}

const mockRecoveryPermitWindowSec int64 = 5 * 60
const mockRecoveryPermitMax = 3

func (s *mockStore) AcquireRecoveryPermit(ctx context.Context, taskID string, now int64) (AcquirePermitResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.recoveryAttempts == nil {
		s.recoveryAttempts = map[string][]int64{}
	}
	windowStart := now - mockRecoveryPermitWindowSec
	kept := s.recoveryAttempts[taskID][:0]
	for _, ts := range s.recoveryAttempts[taskID] {
		if ts >= windowStart {
			kept = append(kept, ts)
		}
	}
	s.recoveryAttempts[taskID] = kept
	if len(kept) >= mockRecoveryPermitMax {
		return AcquirePermitResult{}, nil
	}
	s.recoveryAttempts[taskID] = append(s.recoveryAttempts[taskID], now)
	if s.onPermit != nil {
		s.onPermit(taskID)
	}
	return AcquirePermitResult{Acquired: true, Ordinal: len(s.recoveryAttempts[taskID])}, nil
}

// recoveryPermitCount 持锁返回该任务当前窗口内的 permit 记录数：测试断言（含与
// 进行中恢复 goroutine 并发的轮询断言）MUST 经此读取，不得无锁直读字段。
func (s *mockStore) recoveryPermitCount(taskID string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.recoveryAttempts[taskID])
}

func (s *mockStore) CompleteRecoveryFailure(ctx context.Context, id string, lastError sql.NullString) (application.TransitionResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.completeRecoveryErr != nil {
		return application.TransitionResult{}, s.completeRecoveryErr
	}
	t, ok := s.tasks[id]
	if !ok {
		return application.TransitionResult{}, fmt.Errorf("not found")
	}
	if t.Status != StatusActivating {
		return application.TransitionResult{}, nil
	}
	t.Status = StatusSuspended
	t.LastError = lastError
	t.EnvSnapshot = sql.NullString{}
	t.UpdatedAt = 4
	s.tasks[id] = t
	return application.TransitionResult{
		MutationResult: application.MutationResult{Matched: true, Changed: true},
		StatusChanged:  true,
	}, nil
}

// --- G3-18 mock：activating 准入拒绝未清 recovery debt + Complete/清 debt 单事务 ---

// CasActivationIfNoRecoveryDebt 镜像 store.CasActivationIfNoRecoveryDebt：存在任一
// recovery debt 行 → ErrRecoveryDebtPresent 零修改；否则按 CAS 迁移状态。
func (s *mockStore) CasActivationIfNoRecoveryDebt(ctx context.Context, id, fromStatus, toStatus string) (application.TransitionResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.recoveryDebts) > 0 {
		for k := range s.recoveryDebts {
			if id == strings.SplitN(k, "\x00", 2)[0] {
				return application.TransitionResult{}, store.ErrRecoveryDebtPresent
			}
		}
	}
	t, ok := s.tasks[id]
	if !ok {
		return application.TransitionResult{}, fmt.Errorf("not found")
	}
	if t.Status != fromStatus {
		return application.TransitionResult{}, nil
	}
	t.Status = toStatus
	s.tasks[id] = t
	return application.TransitionResult{
		MutationResult: application.MutationResult{Matched: true, Changed: true},
		StatusChanged:  true,
	}, nil
}

// CompleteRecoveryFailureAndClearDebts 镜像单事务：completeRecoveryFailure 语义 +
// 删除该任务全部 debt 行（含 CAS 失配分支）；completeAndClearErr 注入失败。
func (s *mockStore) CompleteRecoveryFailureAndClearDebts(ctx context.Context, id string, lastError sql.NullString) (application.TransitionResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.completeAndClearErr != nil {
		return application.TransitionResult{}, s.completeAndClearErr
	}
	if s.completeRecoveryErr != nil {
		return application.TransitionResult{}, s.completeRecoveryErr
	}
	t, ok := s.tasks[id]
	if !ok {
		return application.TransitionResult{}, fmt.Errorf("not found")
	}
	var res application.TransitionResult
	if t.Status == StatusActivating {
		t.Status = StatusSuspended
		t.LastError = lastError
		t.EnvSnapshot = sql.NullString{}
		t.UpdatedAt = 4
		s.tasks[id] = t
		res = application.TransitionResult{
			MutationResult: application.MutationResult{Matched: true, Changed: true},
			StatusChanged:  true,
		}
	}
	// CAS 失配也删 debt（服从 DB 最新状态）。
	for k := range s.recoveryDebts {
		if id == strings.SplitN(k, "\x00", 2)[0] {
			delete(s.recoveryDebts, k)
		}
	}
	return res, nil
}

// TouchOwnedTaskSession 镜像 store.TouchOwnedTaskSession：Matched=命中本任务归属行，
// Changed=last_seen_at 真实推进（值变化条件），绝不插入。
func (s *mockStore) TouchOwnedTaskSession(ctx context.Context, taskID, sessionID string, lastSeenAt int64) (application.MutationResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.sessions[taskID]
	for i, e := range list {
		if e.SessionID == sessionID {
			if lastSeenAt > e.LastSeenAt {
				list[i].LastSeenAt = lastSeenAt
				s.sessions[taskID] = list
				return application.MutationResult{Matched: true, Changed: true}, nil
			}
			return application.MutationResult{Matched: true}, nil
		}
	}
	return application.MutationResult{}, nil
}

// AlignTaskSessions 镜像 store.AlignTaskSessions：按 mode 对齐（repo 逐个 claim、冲突上报、
// ownedOnly 仅刷新 listed∩owned），complete 删 owned 缺席行并对 tasks.notice 做 CAS 镜像
// （expected 失配返回 application.AlignConflict；同值 no-op），返回结构化 AlignResult。
// --- 任务绑定 envelope（tasks 4.2 迁移导入 runner mock；镜像 store 列语义） ---

// GetTaskBinding 镜像 store.GetTaskBinding：无绑定 → (zero,false,nil)；存在但
// 解码失败 fail-closed。
func (s *mockStore) GetTaskBinding(ctx context.Context, taskID string) (domain.TaskBinding, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.getTaskBindingErr != nil {
		return domain.TaskBinding{}, false, s.getTaskBindingErr
	}
	raw, ok := s.bindings[taskID]
	if !ok || raw == "" {
		return domain.TaskBinding{}, false, nil
	}
	b, err := domain.DecodeTaskBinding(raw)
	if err != nil {
		return domain.TaskBinding{}, false, err
	}
	return b, true, nil
}

// GetTaskProviderID 镜像 tasks.provider_id 读取（C7 门禁修复）。行不存在 →
// sql.ErrNoRows；getTaskProviderIDErr 非 nil 时前置返回（fixture 注入）。
func (s *mockStore) GetTaskProviderID(ctx context.Context, taskID string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.getTaskProviderIDErr != nil {
		return "", s.getTaskProviderIDErr
	}
	t, ok := s.tasks[taskID]
	if !ok {
		return "", sql.ErrNoRows
	}
	if t.ProviderID == "" {
		return store.ProviderIDV1, nil // 0018 DEFAULT 语义
	}
	return t.ProviderID, nil
}

// SetTaskBinding 镜像 store.SetTaskBinding：Encode 校验失败报错；行不存在 →
// sql.ErrNoRows；成功后 bindings[taskID] = envelope JSON（列值原文）。
func (s *mockStore) SetTaskBinding(ctx context.Context, taskID string, b domain.TaskBinding) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.tasks[taskID]; !ok {
		return sql.ErrNoRows
	}
	raw, err := b.Encode()
	if err != nil {
		return err
	}
	s.bindings[taskID] = raw
	return nil
}

// CommitActivation 镜像 store.CommitActivation（tasks 4.3 binding 提交协议）：
// binding 写入 + 状态 CAS 顺序执行（mock 持单锁，两写对测试观测原子）；
// CAS 失配 → 零修改返回（与 store 一致：binding 先写后随事务语义不可回滚的
// 例外仅状态失配——mock 按真实路径镜像为状态失配时不落 binding）。
func (s *mockStore) CommitActivation(ctx context.Context, taskID string, b domain.TaskBinding, fromStatus, toStatus string) (application.TransitionResult, error) {
	s.mu.Lock()
	if s.commitActivationErr != nil {
		e := s.commitActivationErr
		s.mu.Unlock()
		return application.TransitionResult{}, e
	}
	if _, ok := s.tasks[taskID]; !ok {
		s.mu.Unlock()
		return application.TransitionResult{}, sql.ErrNoRows
	}
	s.mu.Unlock()
	// 状态 CAS（镜像 updateTaskStatus 条件语义）。
	cas, err := s.UpdateTaskStatusConditional(ctx, taskID, fromStatus, toStatus, sql.NullString{})
	if err != nil {
		return application.TransitionResult{}, err
	}
	if !cas.Matched {
		return application.TransitionResult{}, nil
	}
	if werr := s.SetTaskBinding(ctx, taskID, b); werr != nil {
		return application.TransitionResult{}, werr
	}
	return cas, nil
}

// bindingRawOf 返回列值原文（未写 → 空 + false）。
func (s *mockStore) bindingRawOf(taskID string) (string, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, ok := s.bindings[taskID]
	return raw, ok
}

// rawBindingOf 解码已写 binding（断言 helper；未写/解码失败 → zero,false）。
func (s *mockStore) rawBindingOf(taskID string) (domain.TaskBinding, bool) {
	raw, ok := s.bindingRawOf(taskID)
	if !ok {
		return domain.TaskBinding{}, false
	}
	b, err := domain.DecodeTaskBinding(raw)
	if err != nil {
		return domain.TaskBinding{}, false
	}
	return b, true
}

// seedDerivedBinding 按真实 buildBinding 形状预置任务的持久化 binding（tasks 4.3
// 事实来源切换后 taskOcClient/AgentStatus/resumeActive 等消费点全部经 binding 解析；
// derived 凭据不落库，消费点现场派生——auth.Password 例外仅迁移导入 fixture 用）。
// port/directory 为 fixture 上游映射值。
func seedDerivedBinding(s *mockStore, taskID string, port int, directory string) {
	rawTaskID := taskID
	data, _ := json.Marshal(map[string]interface{}{
		"port":      port,
		"directory": directory,
		"taskId":    rawTaskID,
		"auth":      map[string]string{"kind": appagent.DerivedCredKind},
	})
	_ = s.SetTaskBinding(context.Background(), taskID, domain.TaskBinding{
		Version:            domain.TaskBindingVersion,
		ProviderID:         "opencode-v1",
		ProviderInstanceID: "default",
		UpstreamSessionID:  "ses-anchor-" + taskID,
		TerminalRef:        runtimeSessionName(taskID),
		Data:               data,
	})
}

// seedLegacyBinding 预置 legacy 形态 binding（迁移导入 runner fixture 专用：
// auth.kind=legacy + 存量随机密码落库）。
func seedLegacyBinding(s *mockStore, taskID, directory, password string, port int) {
	data, _ := json.Marshal(map[string]interface{}{
		"port":      port,
		"directory": directory,
		"auth":      map[string]string{"kind": appagent.LegacyCredKind, "password": password},
	})
	_ = s.SetTaskBinding(context.Background(), taskID, domain.TaskBinding{
		Version:            domain.TaskBindingVersion,
		ProviderID:         "opencode-v1",
		ProviderInstanceID: "default",
		UpstreamSessionID:  "ses-anchor-" + taskID,
		TerminalRef:        runtimeSessionName(taskID),
		Data:               data,
	})
}

// DeleteTaskBindingForTest 删除任务 binding（failpoint：client 构造失败注入）。
func (s *mockStore) DeleteTaskBindingForTest(taskID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.bindings, taskID)
}

// injectEphemeralSupervisorForTest 为测试 Manager 注入删除清理临时绑定入口
// （tasks 4.3 AcquireEphemeral；fixture 用真实 supervisor deps：进程 seam 复用
// 传入 proc、store seam 复用 TaskStore、SideFx 委托 Manager 现状实现——与生产
// NewSPIProviderWithDeps 装配同形）。portOverride 非 0 时端口分配固定返回该值
// （fixture 上游监听端口：supervisor 内部的健康检查经真实 opencode.NewClient
// 直连该端口，与 Manager 侧 ocFactory 的端口映射解耦）。proc 可为 nil。
func injectEphemeralSupervisorForTestWithPort(t *testing.T, m *Manager, ms *mockStore, proc ProcessBackend, portOverride int) {
	t.Helper()
	p := proc
	if p == nil {
		p = m.proc
	}
	var seam *mockSupStoreSeam
	if ms != nil {
		seam = &mockSupStoreSeam{store: ms}
	}
	alloc := func(lastPort int, lastValid bool, exclude int) (int, error) {
		return m.AllocateServePort(lastPort, lastValid, exclude)
	}
	if portOverride != 0 {
		alloc = func(lastPort int, lastValid bool, exclude int) (int, error) {
			if portOverride != exclude {
				return portOverride, nil
			}
			return portOverride + 1, nil
		}
	}
	deps := opencode.SupervisorDeps{
		Proc:         p,
		Store:        seam,
		SideFx:       &mockSupSideFx{m: m},
		AllocatePort: alloc,
		ReadyTimeout: 50 * time.Millisecond, PollInterval: 5 * time.Millisecond,
	}
	m.ephemeralSupervisor = opencode.NewSPIProviderWithDeps(deps).Supervisor()
	// 注入完整 supervisor 而非仅 Ephemeral：Acquire/Resume 建程（C2 生产接线）
	// 与 AcquireEphemeral 消费同一实现；fixture 按 ora-4 约束经
	// m.SetRuntimeSupervisor 显式选择生产路径（charx 行为保持矩阵默认走内联
	// golden 锚定路径——fake server 单端口拓扑与 factory 映射耦合，见 harness）。
}

func injectEphemeralSupervisorForTest(t *testing.T, m *Manager, ms *mockStore, proc ProcessBackend) {
	t.Helper()
	injectEphemeralSupervisorForTestWithPort(t, m, ms, proc, 0)
}

// mockSupStoreSeam 是 supervisor store seam 的 mock 适配（get anchor / claim /
// clear / last port；镜像 *store.DB 语义的最小子集）。
type mockSupStoreSeam struct {
	store *mockStore
	// claimConflict 置位时下次 ClaimSessionKeyAndSetAnchor 返回他任务持有
	//（C12 注入 fixture：claim 冲突经真实 supervisor 触发）。
	claimConflict bool
}

func (s *mockSupStoreSeam) GetTaskAnchor(_ context.Context, taskID string) (string, error) {
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	row, ok := s.store.tasks[taskID]
	if !ok {
		return "", fmt.Errorf("not found")
	}
	if !row.AnchorSessionID.Valid {
		return "", nil
	}
	return row.AnchorSessionID.String, nil
}

func (s *mockSupStoreSeam) ClaimSessionKeyAndSetAnchor(_ context.Context, taskID, sessionID string, createdAt, firstSeen, lastSeen int64, parentID string) (application.ClaimResult, error) {
	if s.claimConflict {
		return application.ClaimResult{Claimed: false, OwnerTaskID: "t-other"}, nil
	}
	return s.store.ClaimTaskSessionAndSetAnchor(context.Background(), taskID, sessionID, createdAt, firstSeen, lastSeen, parentID)
}

func (s *mockSupStoreSeam) ClearTaskAnchorConditional(_ context.Context, taskID, oldAnchor string) (application.MutationResult, error) {
	return s.store.ClearTaskAnchorConditional(context.Background(), taskID, oldAnchor)
}

func (s *mockSupStoreSeam) GetTaskLastPort(_ context.Context, taskID string) (int, bool, error) {
	s.store.mu.Lock()
	defer s.store.mu.Unlock()
	row, ok := s.store.tasks[taskID]
	if !ok {
		return 0, false, fmt.Errorf("not found")
	}
	return int(row.LastPort.Int64), row.LastPort.Valid, nil
}

// mockSupSideFx 是 supervisor SideFx seam 的 mock 适配（委托 Manager 现状实现）。
type mockSupSideFx struct {
	m *Manager
}

func (s *mockSupSideFx) ResolvePermissionMode(ctx context.Context, taskID string) (string, error) {
	a := NewSupervisorSideEffects(s.m)
	return a.ResolvePermissionMode(ctx, taskID)
}

func (s *mockSupSideFx) PersistServePort(ctx context.Context, taskID string, env map[string]string) error {
	a := NewSupervisorSideEffects(s.m)
	return a.PersistServePort(ctx, taskID, env)
}

func (s *mockSupSideFx) BuildServeEnv(ctx context.Context, taskID string) (map[string]string, error) {
	a := NewSupervisorSideEffects(s.m)
	return a.BuildServeEnv(ctx, taskID)
}

func (s *mockStore) AlignTaskSessions(ctx context.Context, taskID string, mode AlignMode, listed []SessionObservation, complete bool, notice application.NoticeMutation) (application.AlignResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var res application.AlignResult
	if mode != AlignModeRepo && mode != AlignModeOwnedOnly {
		return res, fmt.Errorf("mock: unknown AlignMode %d", mode)
	}
	// owned 集合 O。
	ownedSet := map[string]bool{}
	for _, e := range s.sessions[taskID] {
		ownedSet[e.SessionID] = true
	}
	var affected []ocdecksess.ID
	switch mode {
	case AlignModeRepo:
		var conflicts []ocdecksess.ID
		for _, ob := range listed {
			// 查是否被他任务拥有。
			var owner string
			for other, list := range s.sessions {
				if other == taskID {
					continue
				}
				for _, e := range list {
					if e.SessionID == ob.SessionID {
						owner = other
						break
					}
				}
				if owner != "" {
					break
				}
			}
			if owner != "" {
				conflicts = append(conflicts, ocdecksess.ID(ob.SessionID))
				continue
			}
			// upsert 本任务行（Changed 判定镜像生产 claim）。
			list := s.sessions[taskID]
			found := false
			changed := false
			for i, e := range list {
				if e.SessionID == ob.SessionID {
					changed = ob.UpdatedAt > e.LastSeenAt || ob.ParentID != e.ParentID
					if ob.UpdatedAt > e.LastSeenAt {
						list[i].LastSeenAt = ob.UpdatedAt
					}
					list[i].ParentID = ob.ParentID
					found = true
					break
				}
			}
			if !found {
				s.sessions[taskID] = append(list, SessionRow{
					TaskID: taskID, SessionID: ob.SessionID, SessionCreatedAt: ob.CreatedAt,
					FirstSeenAt: nowUnixI(), LastSeenAt: ob.UpdatedAt, ParentID: ob.ParentID,
				})
				changed = true
			}
			if changed {
				if ownedSet[ob.SessionID] {
					res.Touched++
				} else {
					res.Inserted++
				}
				affected = append(affected, ocdecksess.ID(ob.SessionID))
			}
		}
		res.Conflicts = conflicts
	case AlignModeOwnedOnly:
		for _, ob := range listed {
			if !ownedSet[ob.SessionID] {
				continue
			}
			list := s.sessions[taskID]
			for i, e := range list {
				if e.SessionID == ob.SessionID {
					if ob.UpdatedAt > e.LastSeenAt {
						list[i].LastSeenAt = ob.UpdatedAt
						s.sessions[taskID] = list
						res.Touched++
						affected = append(affected, ocdecksess.ID(ob.SessionID))
					}
					break
				}
			}
		}
	}
	if complete {
		keep := map[string]bool{}
		for _, ob := range listed {
			keep[ob.SessionID] = true
		}
		list := s.sessions[taskID]
		out := list[:0]
		for _, e := range list {
			if keep[e.SessionID] {
				out = append(out, e)
			} else {
				res.Deleted++
				affected = append(affected, ocdecksess.ID(e.SessionID))
			}
		}
		s.sessions[taskID] = out
		tm, nerr := s.alignNoticeLocked(taskID, notice)
		if nerr != nil {
			return res, nerr
		}
		res.TaskMutation = tm
	}
	for _, e := range s.sessions[taskID] {
		res.OwnedSessionIDs = append(res.OwnedSessionIDs, ocdecksess.ID(e.SessionID))
	}
	res.AffectedSessionIDs = affected
	return res, nil
}

// alignNoticeLocked 镜像 store.alignNoticeInTx 的 CAS 语义（调用方持 s.mu）。
func (s *mockStore) alignNoticeLocked(taskID string, mut application.NoticeMutation) (application.MutationResult, error) {
	t, ok := s.tasks[taskID]
	if !ok {
		return application.MutationResult{}, fmt.Errorf("not found")
	}
	if t.Notice != ptrToNullString(mut.Expected) {
		cur := t.Notice
		return application.MutationResult{}, &application.AlignConflict{TaskID: taskID, Expected: mut.Expected, Actual: nullStringToPtr(cur)}
	}
	next := ptrToNullString(mut.New)
	if t.Notice == next {
		return application.MutationResult{Matched: true}, nil
	}
	t.Notice = next
	s.tasks[taskID] = t
	return application.MutationResult{Matched: true, Changed: true}, nil
}

// --- mock process backend ---

type mockProc struct {
	mu            sync.Mutex
	sessions      map[string]bool
	killResults   map[string]process.KillResult
	newSessionErr error
	// hasSessionErr 非空时 HasSession 返回该错误（模拟基础设施错误，非 ErrNoTmuxServer）。
	hasSessionErr error
	// killSessionErr 非空时 KillSession 返回该错误（基础设施错误 failpoint，G3-8 表驱动）。
	killSessionErr error
	watchCb        map[string]func(process.WatchEvent)
	envValues      map[string]map[string]string // sessionName -> env
	// showEnvErr 非空时 ShowSessionEnv 对所有会话返回该错误（模拟 tmux 故障，
	// C5 来源标记读取失败 failpoint）。
	showEnvErr error
	// cmdArgvValues 记录 NewSession 的 CmdArgv（§4 锚定测试断言 --session <id>）。
	cmdArgvValues map[string][]string
	// killOrder 记录 KillSession 调用顺序（D1 测试断言 kill 顺序 tui→shells→serve）。
	killOrder []string
	// newSessionNames 记录 NewSession 调用顺序（D2 测试断言 serve 死亡不新建 tui）。
	newSessionNames []string
	// onNewSession 在 NewSession 成功后回调（permit 时序 trace，G3-8）。测试注入。
	onNewSession func(name string)
}

func newMockProc() *mockProc {
	return &mockProc{
		sessions:      map[string]bool{},
		killResults:   map[string]process.KillResult{},
		watchCb:       map[string]func(process.WatchEvent){},
		envValues:     map[string]map[string]string{},
		cmdArgvValues: map[string][]string{},
	}
}

func (p *mockProc) NewSession(spec process.SessionSpec) error {
	if err := process.ValidateNewSessionName(spec.Name); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.newSessionErr != nil {
		return p.newSessionErr
	}
	p.newSessionNames = append(p.newSessionNames, spec.Name)
	p.sessions[spec.Name] = true
	p.envValues[spec.Name] = spec.Env
	p.cmdArgvValues[spec.Name] = spec.CmdArgv
	if p.onNewSession != nil {
		p.onNewSession(spec.Name)
	}
	return nil
}

func (p *mockProc) KillSession(name string) (process.KillResult, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.killOrder = append(p.killOrder, name)
	if p.killSessionErr != nil {
		return process.KillResult{}, p.killSessionErr
	}
	if res, ok := p.killResults[name]; ok {
		// 仅当 SessionKilled=true 时才从 sessions 移除（模拟真实 kill-session 语义）。
		if res.SessionKilled {
			delete(p.sessions, name)
		}
		return res, nil
	}
	delete(p.sessions, name)
	return process.KillResult{SessionKilled: true, Disposition: process.DispositionClean}, nil
}

func (p *mockProc) RetryReap(tickets []string) ([]string, error) { return nil, nil }

func (p *mockProc) HasSession(name string) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.hasSessionErr != nil {
		return false, p.hasSessionErr
	}
	return p.sessions[name], nil
}

func (p *mockProc) ListSessions() ([]string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []string
	for n := range p.sessions {
		out = append(out, n)
	}
	return out, nil
}

func (p *mockProc) EnsureServerOptions() error { return nil }

func (p *mockProc) ShowSessionEnv(name, key string) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.showEnvErr != nil {
		return "", p.showEnvErr
	}
	if env, ok := p.envValues[name]; ok {
		return env[key], nil
	}
	return "", nil
}

func (p *mockProc) ShowSessionEnvContext(ctx context.Context, name, key string) (string, error) {
	return p.ShowSessionEnv(name, key)
}

func (p *mockProc) WatchExit(name string, callback func(process.WatchEvent)) (func(), <-chan struct{}) {
	p.mu.Lock()
	p.watchCb[name] = callback
	p.mu.Unlock()
	done := make(chan struct{})
	return func() {
		p.mu.Lock()
		delete(p.watchCb, name)
		p.mu.Unlock()
		// mock 无后台 goroutine，cancel 即等价于 goroutine 退出：关闭 done 供 join。
		close(done)
	}, done
}

// triggerExit 触发会话退出事件（测试用）。
func (p *mockProc) triggerExit(name string, ev process.WatchEvent) {
	p.mu.Lock()
	cb := p.watchCb[name]
	if ev.Type == process.WatchEventSessionExit {
		delete(p.sessions, name)
	}
	p.mu.Unlock()
	if cb != nil {
		cb(ev)
	}
}

func (p *mockProc) AttachPty(name string, cols, rows int) (*pty.Pty, error) {
	return nil, fmt.Errorf("attach not supported in mock")
}

// killOrderSnapshot 返回 KillSession 调用顺序的拷贝（D1 测试用）。
func (p *mockProc) killOrderSnapshot() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]string, len(p.killOrder))
	copy(out, p.killOrder)
	return out
}

// newSessionNamesSnapshot 返回 NewSession 调用顺序的拷贝（D2 测试用）。
func (p *mockProc) newSessionNamesSnapshot() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := make([]string, len(p.newSessionNames))
	copy(out, p.newSessionNames)
	return out
}

// --- mock worktree backend ---

// mockWorktree 的 map 字段在并发 Create（TestKeyedMutex_ConcurrentCreate 等）下被多 goroutine
// 同时读写，MUST 以 mu 串行化所有访问，否则 -race 报 data race。
type mockWorktree struct {
	mu              sync.Mutex
	addErr          error
	removeErr       error
	addedPaths      map[string]bool
	branches        map[string]bool // branch -> exists
	products        map[string]bool // wtPath -> valid product
	preflightErr    error
	dirtyFiles      map[string]map[string]struct{} // wtPath -> dirty file set (B7c 二次门禁)
	dirtyErr        error
	removeCallCount int // Remove 调用计数（pre-delete admission 失败测试断言未调用 wt.Remove）
	// --- task-info-editable：分支改名 / HEAD 身份桩 ---
	// headBranch: wtPath -> symbolic HEAD 短分支名；无条目 = worktree 缺失（错误）。
	headBranch map[string]string
	// renameErr 非空时 RenameBranch 返回该错误（failpoint，git 明确失败）；nil 时模拟成功改名
	//（HEAD 跟随 + branches map 同步）。renameCalls 记录 "old->new" 调用序列。
	// renameErrFor 按调用键注入「明确失败、零副作用」错误（如仅补偿改回报错），优先于 renameErr；
	// renameAppliedErrFor 按调用键注入「报错但效果已应用」错误（模拟结果未知：进程被杀/部分生效），
	// 优先于 renameErrFor。
	renameErr           error
	renameErrFor        map[string]error
	renameAppliedErrFor map[string]error
	renameCalls         []string
	// validateErr 非空时 ValidateBranchName 返回该错误（模拟 check-ref-format 拒绝）。
	validateErr error
}

func newMockWorktree() *mockWorktree {
	return &mockWorktree{
		addedPaths: map[string]bool{},
		branches:   map[string]bool{},
		products:   map[string]bool{},
		dirtyFiles: map[string]map[string]struct{}{},
		headBranch: map[string]string{},
	}
}

func (w *mockWorktree) Add(ctx context.Context, repoPath, dest, branch, baseRef string) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.addErr != nil {
		return w.addErr
	}
	w.addedPaths[dest] = true
	w.branches[branch] = true
	w.products[dest] = true
	return nil
}

func (w *mockWorktree) Remove(ctx context.Context, wtPath string, opts worktreeRemoveOpts) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.removeCallCount++
	return w.removeErr
}

func (w *mockWorktree) removeCalls() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.removeCallCount
}

func (w *mockWorktree) BranchExists(ctx context.Context, repoPath, branch string) (bool, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.branches[branch], nil
}

func (w *mockWorktree) ValidateBranchName(ctx context.Context, repoPath, branch string) error {
	return w.validateErr
}

// ResolveBaseRef 满足 WorktreeBackend 新增端口（add-plain-dir-project D10）。
// 默认返回 `refs/heads/<shortName>`，供 repo 创建路径默认/存在分支测试使用；
// 具体分支解析行为在 crud 测试的独立 mock 中覆盖。
func (w *mockWorktree) ResolveBaseRef(ctx context.Context, repoPath, shortName string) (string, error) {
	if shortName == "" {
		return "", fmt.Errorf("empty base_ref short name")
	}
	return "refs/heads/" + shortName, nil
}

func (w *mockWorktree) VerifyWorktreeProduct(ctx context.Context, repoPath, wtPath, branch string) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.products[wtPath] {
		return fmt.Errorf("worktree product: path missing: %s", wtPath)
	}
	return nil
}

func (w *mockWorktree) PreflightDelete(ctx context.Context, wtPath string, opts PreflightDeleteOpts) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.preflightErr
}

func (w *mockWorktree) DirtyFiles(ctx context.Context, wtPath string) (map[string]struct{}, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.dirtyErr != nil {
		return nil, w.dirtyErr
	}
	// 返回拷贝避免外部改 mock 内部状态。
	src := w.dirtyFiles[wtPath]
	out := make(map[string]struct{}, len(src))
	for k := range src {
		out[k] = struct{}{}
	}
	return out, nil
}

// WorktreeHeadBranch 返回预置的 symbolic HEAD 短分支名（task-info-editable）；
// 无条目 = worktree 缺失/无法判定（错误）。
func (w *mockWorktree) WorktreeHeadBranch(ctx context.Context, repoPath, wtPath string) (string, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	b, ok := w.headBranch[wtPath]
	if !ok {
		return "", fmt.Errorf("worktree missing: %s", wtPath)
	}
	return b, nil
}

// RenameBranch 模拟 git branch -m：renameAppliedErrFor（报错但效果已应用，结果未知）优先于
// renameErrFor（明确失败零副作用），再次全局 renameErr；无 failpoint 时模拟成功（HEAD 跟随 +
// branches map 同步）。调用序列记录 "old->new"。
func (w *mockWorktree) RenameBranch(ctx context.Context, wtPath, oldName, newName string) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	call := oldName + "->" + newName
	w.renameCalls = append(w.renameCalls, call)
	applied, hasApplied := w.renameAppliedErrFor[call]
	if hasApplied {
		w.applyRename(wtPath, oldName, newName)
		return applied
	}
	if err, ok := w.renameErrFor[call]; ok {
		return err
	}
	if w.renameErr != nil {
		return w.renameErr
	}
	w.applyRename(wtPath, oldName, newName)
	return nil
}

// applyRename 模拟改名生效：HEAD 跟随 + branches map 同步（调用方已持 w.mu）。
func (w *mockWorktree) applyRename(wtPath, oldName, newName string) {
	if cur, ok := w.headBranch[wtPath]; ok && cur == oldName {
		w.headBranch[wtPath] = newName
	}
	if w.branches[oldName] {
		delete(w.branches, oldName)
		w.branches[newName] = true
	}
}

// renameCallsSnapshot 返回 RenameBranch 调用记录拷贝（并发安全读）。
func (w *mockWorktree) renameCallsSnapshot() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]string(nil), w.renameCalls...)
}

// --- mock OCClient ---

type mockOC struct {
	// mu 串行化 sessions 的并发读写（附带项：SSE 对齐 goroutine 读 ListSessions 与
	// 恢复/激活路径 CreateSession append 并发，-race 下报 data race）。测试在并发
	// 开始前的直接字段赋值经 goroutine 创建构成 happens-before，不受影响。
	mu       sync.Mutex
	probeErr error
	healthOK bool
	// healthyField=false 时 Health 返回 err==nil + Healthy=false（C5 fixture：
	// 协议应答违约形态；默认 true 维持既有行为）。
	healthyField  bool
	sessions      []opencode.Session
	getSessionErr error
	deleteErr     error
	// deleteErrByID 按 sessionID 返回特定错误（D3 测试：逐项错误聚合，非短路）。
	deleteErrByID map[string]error
	subscribeErr  error
	onReadyCh     chan struct{}
	// sessionStatuses 预置 /session/status 返回（2.8 agentStatus 测试）。
	sessionStatuses map[string]opencode.SessionStatus
	// sessionStatusErr 非空时 SessionStatus 返回该错误（降级测试）。
	sessionStatusErr error
	// createSessionResult / createSessionErr 控制 CreateSession 返回（§4 锚定测试）。
	// createSessionCount 用 atomic 计数（测试桩线程安全：TestKeyedMutex_ConcurrentCreate 等并发测试
	// 两个 auto-activate 同时调用 CreateSession，非 atomic 会触发 -race）。
	createSessionResult opencode.Session
	createSessionErr    error
	createSessionCount  int64
	// 注意力信号（D6）：ListPermissions/ListQuestions 返回。
	listPermissionsResult []opencode.PermissionRequest
	listPermissionsErr    error
	listQuestionsResult   []opencode.QuestionRequest
	listQuestionsErr      error
	// promptAsyncResult 控制 PromptAsync 返回（D1 diff-review-workbench）。
	promptAsyncResult opencode.PromptResult
	// probePromptAsyncResult 控制 ProbePromptAsyncCapability 返回（D1 能力探测）。
	// 默认 CapabilityUnknown（newMockOC 不预置，零值即 unknown），测试按需覆写。
	probePromptAsyncResult opencode.CapabilityState
	// replyPermission 相关（task-permission-mode D6 测试桩）：replyPermissionErr 按
	// requestID 覆写（ErrByID 优先），调用记录 (dir, requestID, reply) 追加到
	// replyPermissionCalls；计数 atomic（判定/回复 goroutine 并发）。
	replyPermissionErr     error
	replyPermissionErrByID map[string]error
	replyPermissionCount   int64
	replyMu                sync.Mutex
	replyPermissionCalls   []replyPermissionCall
	// --- task-info-editable：会话标题更新桩 ---
	// updateTitleErrByID 按 sessionID 返回特定错误；updateTitleErr 全局兜底；nil 成功。
	// updateTitleCalls 记录 (dir, id, title) 调用序列；updateTitleCount 原子计数
	//（并发合并测试的确定性断言：首测 gate 内计数先于结果处理）。
	// updateTitleBlock 非空时 UpdateSessionTitle 阻塞直至该 channel 关闭（放大并发窗口）。
	updateTitleErrByID map[string]error
	updateTitleErr     error
	updateTitleCalls   []updateTitleCall
	updateTitleCount   int64
	updateTitleBlock   chan struct{}
}

// updateTitleCall 记录一次 UpdateSessionTitle 调用参数。
type updateTitleCall struct {
	Dir   string
	ID    string
	Title string
}

// replyPermissionCall 记录一次 ReplyPermission 调用参数。
type replyPermissionCall struct {
	Dir       string
	RequestID string
	Reply     string
}

func newMockOC(healthOK bool) *mockOC {
	return &mockOC{
		healthOK:           healthOK,
		healthyField:       true,
		onReadyCh:          make(chan struct{}, 1),
		deleteErrByID:      map[string]error{},
		updateTitleErrByID: map[string]error{},
		promptAsyncResult:  opencode.PromptResult{Kind: opencode.ResultPreSendFailure, Detail: "mockOC: prompt_async not configured"},
	}
}

func (c *mockOC) Health(ctx context.Context) (opencode.HealthResponse, error) {
	if !c.healthOK {
		return opencode.HealthResponse{}, opencode.ErrServeNotReady
	}
	if !c.healthyField {
		// 协议应答 200 + healthy=false（C5 fixture：字段级违约）。
		return opencode.HealthResponse{Healthy: false, Version: opencode.ContractBaseline}, nil
	}
	return opencode.HealthResponse{Healthy: true, Version: opencode.ContractBaseline}, nil
}

func (c *mockOC) Probe(ctx context.Context) (string, error) {
	if c.probeErr != nil {
		return "", c.probeErr
	}
	return opencode.ContractBaseline, nil
}

func (c *mockOC) ListSessions(ctx context.Context, dir string, limit int) ([]opencode.Session, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]opencode.Session, len(c.sessions))
	copy(out, c.sessions)
	return out, nil
}

func (c *mockOC) GetSession(ctx context.Context, dir, id string) (opencode.Session, error) {
	if c.getSessionErr != nil {
		return opencode.Session{}, c.getSessionErr
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, s := range c.sessions {
		if s.ID == id {
			return s, nil
		}
	}
	return opencode.Session{}, opencode.ErrSessionNotFound
}

// CreateSession 模拟 POST /session 创建会话（§4 锚定测试）。
// 默认返回新 session "sess-new"；createSessionResult/createSessionErr 可覆盖。
func (c *mockOC) CreateSession(ctx context.Context, dir, title string) (opencode.Session, error) {
	atomic.AddInt64(&c.createSessionCount, 1)
	if c.createSessionErr != nil {
		return opencode.Session{}, c.createSessionErr
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.createSessionResult.ID != "" {
		c.sessions = append(c.sessions, c.createSessionResult)
		return c.createSessionResult, nil
	}
	s := opencode.Session{ID: "sess-new", Time: opencode.SessionTime{Created: 100, Updated: 100}}
	c.sessions = append(c.sessions, s)
	return s, nil
}

// createSessionCountLoad 返回 createSessionCount 的原子读（测试桩线程安全：
// atomic 写与直接读混用在 -race 下报 data race，所有测试读经此 accessor）。
func (c *mockOC) createSessionCountLoad() int64 {
	return atomic.LoadInt64(&c.createSessionCount)
}

func (c *mockOC) DeleteSession(ctx context.Context, dir, id string) error {
	if err, ok := c.deleteErrByID[id]; ok {
		return err
	}
	return c.deleteErr
}

func (c *mockOC) SessionStatus(ctx context.Context, dir string) (map[string]opencode.SessionStatus, error) {
	if c.sessionStatusErr != nil {
		return nil, c.sessionStatusErr
	}
	out := make(map[string]opencode.SessionStatus, len(c.sessionStatuses))
	for k, v := range c.sessionStatuses {
		out[k] = v
	}
	return out, nil
}

func (c *mockOC) SubscribeEvents(ctx context.Context, dir string, onEvent func(opencode.Event), onReconnect func()) error {
	// 立即触发 onReady（测试中由 onReadyCh 协调）。
	select {
	case c.onReadyCh <- struct{}{}:
	default:
	}
	<-ctx.Done()
	return ctx.Err()
}

func (c *mockOC) ListPermissions(ctx context.Context, dir string) ([]opencode.PermissionRequest, error) {
	if c.listPermissionsErr != nil {
		return nil, c.listPermissionsErr
	}
	out := make([]opencode.PermissionRequest, len(c.listPermissionsResult))
	copy(out, c.listPermissionsResult)
	return out, nil
}

func (c *mockOC) ListQuestions(ctx context.Context, dir string) ([]opencode.QuestionRequest, error) {
	if c.listQuestionsErr != nil {
		return nil, c.listQuestionsErr
	}
	out := make([]opencode.QuestionRequest, len(c.listQuestionsResult))
	copy(out, c.listQuestionsResult)
	return out, nil
}

// PromptAsync 返回预置的 PromptResult（newMockOC 默认 pre_send_failure，design.md D1）。
func (c *mockOC) PromptAsync(ctx context.Context, dir, sessionID, messageID, text string, files []opencode.PromptFilePart) opencode.PromptResult {
	return c.promptAsyncResult
}

// ProbePromptAsyncCapability 返回预置的能力状态（默认 CapabilityUnknown，design.md D1）。
func (c *mockOC) ProbePromptAsyncCapability(ctx context.Context) opencode.CapabilityState {
	return c.probePromptAsyncResult
}

// ReplyPermission 记录调用并按 replyPermissionErr / replyPermissionErrByID 返回
// （task-permission-mode D6 测试桩）。
func (c *mockOC) ReplyPermission(ctx context.Context, dir, requestID, reply string) error {
	atomic.AddInt64(&c.replyPermissionCount, 1)
	c.replyMu.Lock()
	c.replyPermissionCalls = append(c.replyPermissionCalls, replyPermissionCall{Dir: dir, RequestID: requestID, Reply: reply})
	c.replyMu.Unlock()
	if err, ok := c.replyPermissionErrByID[requestID]; ok {
		return err
	}
	return c.replyPermissionErr
}

// replyPermissionCallsSnapshot 返回已发生的 ReplyPermission 调用记录拷贝（并发安全读）。
func (c *mockOC) replyPermissionCallsSnapshot() []replyPermissionCall {
	c.replyMu.Lock()
	defer c.replyMu.Unlock()
	return append([]replyPermissionCall(nil), c.replyPermissionCalls...)
}

// UpdateSessionTitle 记录调用并按 updateTitleErrByID / updateTitleErr 返回
// （task-info-editable 3.2 测试桩）；opencode.ErrSessionTitleUnsupported 由测试直接预置。
// updateTitleBlock 非空时先阻塞（并发合并测试：leader 停在 PATCH 内放大窗口）。
func (c *mockOC) UpdateSessionTitle(ctx context.Context, dir, id, title string) error {
	c.mu.Lock()
	c.updateTitleCalls = append(c.updateTitleCalls, updateTitleCall{Dir: dir, ID: id, Title: title})
	c.mu.Unlock()
	atomic.AddInt64(&c.updateTitleCount, 1)
	if c.updateTitleBlock != nil {
		<-c.updateTitleBlock
	}
	if err, ok := c.updateTitleErrByID[id]; ok {
		return err
	}
	return c.updateTitleErr
}

// updateTitleCountLoad 返回 PATCH 调用的原子计数（并发安全读）。
func (c *mockOC) updateTitleCountLoad() int64 {
	return atomic.LoadInt64(&c.updateTitleCount)
}

// updateTitleCallsSnapshot 返回已发生的 UpdateSessionTitle 调用记录拷贝（并发安全读）。
func (c *mockOC) updateTitleCallsSnapshot() []updateTitleCall {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]updateTitleCall(nil), c.updateTitleCalls...)
}

// --- test manager builder ---

func newTestManager(t *testing.T, store TaskStore, proc ProcessBackend, wt WorktreeBackend, oc OCClient) *Manager {
	t.Helper()
	ms, _ := store.(*mockStore)
	return newTestManagerFull(t, store, ms, proc, wt, oc)
}

// newTestManagerFull 是 newTestManager 的显式形态：ms 为底座 mockStore
// （binding seed / supervisor store seam 读取；store 为包装类型时非 nil 传入）。
func newTestManagerFull(t *testing.T, store TaskStore, ms *mockStore, proc ProcessBackend, wt WorktreeBackend, oc OCClient) *Manager {
	t.Helper()
	cfg := &config.Config{
		DataDir:        t.TempDir(),
		ServePortRange: config.PortRange{Min: 50000, Max: 50999},
		ShutdownPolicy: config.ShutdownPersist,
	}
	// wrapOC 包装 mock，使 Options.OnReady 在 SubscribeEvents 首次调用时同步触发。
	wrap := func(_ string, port int, password string, opts appagent.Options) OCClient {
		return &readyOC{inner: oc, onReady: opts.OnReady}
	}
	// tasks 4.3：测试 Manager 统一注入注册了 opencode-v1 的 registry（runtime
	// 连接分派在生产与契约 fixture 中 fail-closed 语义一致）。需要未注册形态
	// 的 fixture 自行以空 registry 构造。
	reg := appagent.NewRegistry()
	if err := reg.Register(newTestRegistryProvider()); err != nil {
		t.Fatalf("register test provider: %v", err)
	}
	m := New(Options{
		Cfg: cfg, Store: store, Proc: proc, Worktree: wt,
		OCFactory:        wrap,
		ProviderRegistry: reg,
	})
	// tasks 4.3：删除清理的临时绑定入口同步注入（与生产 registry.Supervisor()
	// 装配同形——真实 supervisor deps；端口 seam 复用 Manager 分配器）。
	injectEphemeralSupervisorForTest(t, m, ms, proc)
	// 测试默认跳过 D3 退避，避免 watcher/SSE 恢复把套件拖进 5s/15s/45s。
	m.recoveryBackoffFn = func(int) time.Duration { return 0 }
	return m
}

// newTestRegistryProvider 构造 registry 注册用的最小 Provider（仅 Meta 可用；
// 本注册只服务 runtime 连接分派的 provider 存在性校验）。
func newTestRegistryProvider() appagent.Provider { return minimalProvider{} }

// newTestRegistry 构造注册了 opencode-v1 的 registry（C7：Activate/Reconcile
// 准入按任务 provider 查表——直构 Manager 的测试统一经此注入）。
func newTestRegistry() *appagent.Registry {
	reg := appagent.NewRegistry()
	if err := reg.Register(newTestRegistryProvider()); err != nil {
		panic(err) // dup/empty 均为测试基建 bug
	}
	return reg
}

// minimalProvider 是 registry 注册的最小 Provider 形态。窄接口 nil 允许：
// registry 仅被 task 层分派存在性校验消费，能力端口经 opencode.SPIProvider
// 走生产装配（契约 harness 的 supervisor 流程不经 registry.Supervisor）。
type minimalProvider struct{}

func (minimalProvider) Meta() appagent.ProviderMeta {
	return appagent.ProviderMeta{ProviderID: "opencode-v1", DisplayName: "test v1"}
}

// failClosedSupervisor 是 minimalProvider 的 RuntimeSupervisor（显式 fail-closed，
// 不猜测行为；nil interface 会在运行时 panic——违反「不为单一场景保留半成品」约束）。
type failClosedSupervisor struct{}

func (failClosedSupervisor) Acquire(ctx context.Context, task appagent.TaskRef) (domain.TaskBinding, error) {
	return domain.TaskBinding{}, appagent.NewError("test.acquire", appagent.ErrKindCapabilityUnavailable, errors.New("test stub"))
}
func (failClosedSupervisor) Resume(ctx context.Context, task appagent.TaskRef, old domain.TaskBinding, policy appagent.ResumePolicy) (domain.TaskBinding, error) {
	return domain.TaskBinding{}, appagent.NewError("test.resume", appagent.ErrKindCapabilityUnavailable, errors.New("test stub"))
}
func (failClosedSupervisor) AcquireEphemeral(ctx context.Context, task appagent.TaskRef) (domain.TaskBinding, error) {
	return domain.TaskBinding{}, appagent.NewError("test.acquire_ephemeral", appagent.ErrKindCapabilityUnavailable, errors.New("test stub"))
}
func (failClosedSupervisor) Release(ctx context.Context, b domain.TaskBinding) error {
	return appagent.NewError("test.release", appagent.ErrKindCapabilityUnavailable, errors.New("test stub"))
}

func (minimalProvider) Supervisor() appagent.RuntimeSupervisor { return failClosedSupervisor{} }
func (minimalProvider) Sessions() appagent.SessionControl      { return nil }
func (minimalProvider) Events() appagent.EventSource           { return nil }
func (minimalProvider) Attention() appagent.AttentionIO        { return nil }
func (minimalProvider) Prompts() appagent.AsyncPrompt          { return nil }
func (minimalProvider) Status() appagent.StatusReader          { return nil }
func (minimalProvider) Terminal() appagent.TerminalIO          { return nil }
func (minimalProvider) Titles() appagent.TitleUpdater          { return nil }

// BindingRuntimeEndpoint fail-closed：测试 provider 不承载端点解码（C2 窄接口；
// task 层 startSSE 对 Events()==nil 的 provider 回退原始通道，本方法不参与）。
func (minimalProvider) BindingRuntimeEndpoint(domain.TaskBinding) (int, string, string, error) {
	return 0, "", "", appagent.NewError("test.endpoint", appagent.ErrKindCapabilityUnavailable, errors.New("test stub"))
}

// ocRegistryProviderForCharx 构造契约 harness 的 registry 注册 Provider
// （charx harness 用；同 minimalProvider）。
func ocRegistryProviderForCharx() appagent.Provider { return minimalProvider{} }

// readyOC 在 SubscribeEvents 时同步触发 onReady（测试用，避免 startSSE 超时）。
type readyOC struct {
	inner   OCClient
	onReady func()
}

func (c *readyOC) Health(ctx context.Context) (opencode.HealthResponse, error) {
	return c.inner.Health(ctx)
}
func (c *readyOC) Probe(ctx context.Context) (string, error) { return c.inner.Probe(ctx) }
func (c *readyOC) ListSessions(ctx context.Context, dir string, limit int) ([]opencode.Session, error) {
	return c.inner.ListSessions(ctx, dir, limit)
}
func (c *readyOC) GetSession(ctx context.Context, dir, id string) (opencode.Session, error) {
	return c.inner.GetSession(ctx, dir, id)
}
func (c *readyOC) CreateSession(ctx context.Context, dir, title string) (opencode.Session, error) {
	return c.inner.CreateSession(ctx, dir, title)
}
func (c *readyOC) DeleteSession(ctx context.Context, dir, id string) error {
	return c.inner.DeleteSession(ctx, dir, id)
}
func (c *readyOC) SessionStatus(ctx context.Context, dir string) (map[string]opencode.SessionStatus, error) {
	return c.inner.SessionStatus(ctx, dir)
}
func (c *readyOC) SubscribeEvents(ctx context.Context, dir string, onEvent func(opencode.Event), onReconnect func()) error {
	if c.onReady != nil {
		c.onReady()
	}
	return c.inner.SubscribeEvents(ctx, dir, onEvent, onReconnect)
}
func (c *readyOC) ListPermissions(ctx context.Context, dir string) ([]opencode.PermissionRequest, error) {
	return c.inner.ListPermissions(ctx, dir)
}
func (c *readyOC) ListQuestions(ctx context.Context, dir string) ([]opencode.QuestionRequest, error) {
	return c.inner.ListQuestions(ctx, dir)
}
func (c *readyOC) ReplyPermission(ctx context.Context, dir, requestID, reply string) error {
	return c.inner.ReplyPermission(ctx, dir, requestID, reply)
}
func (c *readyOC) PromptAsync(ctx context.Context, dir, sessionID, messageID, text string, files []opencode.PromptFilePart) opencode.PromptResult {
	return c.inner.PromptAsync(ctx, dir, sessionID, messageID, text, files)
}
func (c *readyOC) ProbePromptAsyncCapability(ctx context.Context) opencode.CapabilityState {
	return c.inner.ProbePromptAsyncCapability(ctx)
}

// UpdateSessionTitle 透传标题更新（task-info-editable 3.2；inner 未实现时 fail-closed 错误）。
func (c *readyOC) UpdateSessionTitle(ctx context.Context, dir, id, title string) error {
	return c.inner.UpdateSessionTitle(ctx, dir, id, title)
}

// ListMessages 透传可选消息拉取能力（agentMessageLister；inner 未实现时
// fail-closed 错误——包装层不吞掉 LastAgentOutput 的能力探测）。
func (c *readyOC) ListMessages(ctx context.Context, dir, sessionID string, limit int) ([]opencode.Message, error) {
	lm, ok := c.inner.(agentMessageLister)
	if !ok {
		return nil, fmt.Errorf("readyOC: inner OCClient does not implement ListMessages")
	}
	return lm.ListMessages(ctx, dir, sessionID, limit)
}

// CommitV2Resume 镜像 store.CommitV2Resume（gate3 G3-F2/F8 测试支撑）：binding
// 写入 + 旧 binding 代际守卫（raw 精确匹配）+ fromStatus→active 状态收敛。
func (s *mockStore) CommitV2Resume(ctx context.Context, taskID string, oldBinding, b domain.TaskBinding, fromStatus string) (application.TransitionResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.tasks[taskID]
	if !ok {
		return application.TransitionResult{}, ocdeckstore_errAdoptionConflict()
	}
	if t.Status != fromStatus {
		return application.TransitionResult{}, ocdeckstore_errAdoptionConflict()
	}
	// G3-F8 代际守卫：当前存储 raw 必须与本次读取的旧 binding 编码精确一致。
	if oldBinding.ProviderID != "" || oldBinding.UpstreamSessionID != "" {
		oldRaw, oerr := oldBinding.Encode()
		if oerr != nil {
			return application.TransitionResult{}, oerr
		}
		if s.bindings[taskID] != oldRaw {
			return application.TransitionResult{}, ocdeckstore_errAdoptionConflict()
		}
	}
	raw, err := b.Encode()
	if err != nil {
		return application.TransitionResult{}, err
	}
	s.bindings[taskID] = raw
	t.Status = StatusActive
	s.tasks[taskID] = t
	return application.TransitionResult{MutationResult: application.MutationResult{Matched: true}, StatusChanged: fromStatus != StatusActive, From: ocdecktask.Status(fromStatus), To: ocdecktask.StatusActive}, nil
}

// ocdeckstore_errAdoptionConflict 是 store 承接冲突哨兵的镜像（测试断言用；
// 错误文本对齐 store.ErrAdoptionConflict）。
func ocdeckstore_errAdoptionConflict() error {
	return errors.New("store: adoption commit rejected")
}

// ocdecktask_status 是 domain status 的窄转换（mock 镜像用）。
func ocdecktask_status(s string) string { return s }
