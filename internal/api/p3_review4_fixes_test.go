package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"ocdeck/internal/application"
	"ocdeck/internal/infrastructure/pty"
)

// fakeTaskBackend 内存实现 TaskBackend，用于 API 层测试。
type fakeTaskBackend struct {
	reopenErr      error
	validateErr    error
	validateCalls  []string
	listShellsRes  []application.TerminalID
	attachPtyFn    func(sessionName string, cols, rows int) (*pty.Pty, error)
	attachPtyCalls []string
	// 用户活动上报记录（idle-reminder-user-activity WS bridge 测试断言用）。
	// pump goroutine 并发写入，读写经 activityMu 保护。
	activityMu         sync.Mutex
	activityCalls      []string
	shellActivityCalls []string
	// --- task-info-editable 3.4：UpdateTaskInfo 桩（槽位 + 调用记录，PATCH handler 测试用） ---
	updateInfoRes    application.TaskRow
	updateInfoErr    error
	updateInfoTaskID string
	updateInfoMu     sync.Mutex
	updateInfoCalls  []application.UpdateTaskInfoOptions
	// --- task-permission-mode 4.1/4.6：权限模式端点桩（槽位 + 调用记录） ---
	permModeView    application.PermissionModeView
	permModeErr     error
	permModeTaskID  string
	permModeSaved   string
	permModeMu      sync.Mutex
	permModeDefault bool // true：未显式注入 view 时返回默认两字段视图（ask/ask）
	// getGetRow 非空时 Get 透返回该行（审查测试注入合法/对抗存储行）。
	getGetRow *application.TaskRow
	// listRows 非空时 List 透返回这些行（审查测试注入非空列表投影）。
	listRows []application.TaskRow
}

// UpdateTaskPermissionMode 桩：记录 (taskID, mode)，返回注入视图或错误。
func (f *fakeTaskBackend) UpdateTaskPermissionMode(ctx context.Context, taskID, mode string) (application.PermissionModeView, error) {
	f.permModeMu.Lock()
	f.permModeTaskID = taskID
	f.permModeSaved = mode
	view := f.permModeView
	def := f.permModeDefault
	err := f.permModeErr
	f.permModeMu.Unlock()
	if err != nil {
		return application.PermissionModeView{}, err
	}
	if !def && view == (application.PermissionModeView{}) {
		view = application.PermissionModeView{PermissionMode: mode, EffectivePermissionMode: mode}
	}
	return view, nil
}

// PermissionModeView 桩：返回注入视图或错误。
func (f *fakeTaskBackend) PermissionModeView(ctx context.Context, taskID string) (application.PermissionModeView, error) {
	f.permModeMu.Lock()
	view := f.permModeView
	def := f.permModeDefault
	err := f.permModeErr
	f.permModeMu.Unlock()
	if err != nil {
		return application.PermissionModeView{}, err
	}
	if !def && view == (application.PermissionModeView{}) {
		view = application.PermissionModeView{PermissionMode: "ask", EffectivePermissionMode: "ask"}
	}
	return view, nil
}

// SetPermissionModeView 注入权限模式视图与错误（默认 ask/ask，可注入错误模拟 fail）。
func (f *fakeTaskBackend) SetPermissionModeView(view application.PermissionModeView, err error) {
	f.permModeMu.Lock()
	defer f.permModeMu.Unlock()
	f.permModeView, f.permModeErr, f.permModeDefault = view, err, true
}

// permissionModeCallsSnapshot 返回已发生的权限模式保存调用（并发安全读）。
func (f *fakeTaskBackend) permissionModeCallsSnapshot() (taskID, mode string) {
	f.permModeMu.Lock()
	defer f.permModeMu.Unlock()
	return f.permModeTaskID, f.permModeSaved
}

func (f *fakeTaskBackend) UpdateTaskInfo(ctx context.Context, taskID string, opts application.UpdateTaskInfoOptions) (application.TaskRow, error) {
	f.updateInfoMu.Lock()
	f.updateInfoTaskID = taskID
	f.updateInfoCalls = append(f.updateInfoCalls, opts)
	f.updateInfoMu.Unlock()
	if f.updateInfoErr != nil {
		return application.TaskRow{}, f.updateInfoErr
	}
	if f.updateInfoRes.ID == "" {
		return application.TaskRow{ID: taskID, ProjectID: "p1", Name: "n", Status: "suspended", Mode: "worktree", PermissionMode: "ask"}, nil
	}
	return f.updateInfoRes, nil
}

// updateInfoCallsSnapshot 返回已发生的 UpdateTaskInfo 调用选项拷贝（并发安全读）。
func (f *fakeTaskBackend) updateInfoCallsSnapshot() []application.UpdateTaskInfoOptions {
	f.updateInfoMu.Lock()
	defer f.updateInfoMu.Unlock()
	return append([]application.UpdateTaskInfoOptions(nil), f.updateInfoCalls...)
}

func (f *fakeTaskBackend) Create(ctx context.Context, projectID string, opts application.CreateTaskOptions) (application.TaskRow, error) {
	return application.TaskRow{}, nil
}
func (f *fakeTaskBackend) Activate(ctx context.Context, taskID string) error { return nil }
func (f *fakeTaskBackend) Suspend(ctx context.Context, taskID string) error  { return nil }
func (f *fakeTaskBackend) Archive(ctx context.Context, taskID string) error  { return nil }
func (f *fakeTaskBackend) Restore(ctx context.Context, taskID string) error  { return nil }
func (f *fakeTaskBackend) Delete(ctx context.Context, taskID string, mode application.DeleteMode, confirmDirty bool) error {
	return nil
}
func (f *fakeTaskBackend) Retry(ctx context.Context, taskID string, confirmDirty bool) error {
	return nil
}
func (f *fakeTaskBackend) ReopenAttach(ctx context.Context, taskID string) (application.TerminalID, error) {
	return "", f.reopenErr
}
func (f *fakeTaskBackend) CreateShell(ctx context.Context, taskID string) (application.TerminalID, error) {
	return "", nil
}
func (f *fakeTaskBackend) CloseShell(ctx context.Context, terminalID application.TerminalID) error {
	return nil
}
func (f *fakeTaskBackend) Get(ctx context.Context, taskID string) (application.TaskRow, error) {
	// getGetRow 非 nil 时透注入行（sensordata_audit_test 对抗存储行用）。
	if f.getGetRow != nil {
		return *f.getGetRow, nil
	}
	return application.TaskRow{}, nil
}
func (f *fakeTaskBackend) List(ctx context.Context, projectID string) ([]application.TaskRow, error) {
	// listRows 非空时透注入行（sensordata_audit_test 列表投影用）。
	if len(f.listRows) > 0 {
		return f.listRows, nil
	}
	return nil, nil
}
func (f *fakeTaskBackend) ListTaskSessions(ctx context.Context, taskID string) ([]application.SessionRow, error) {
	return nil, nil
}
func (f *fakeTaskBackend) ListShells(taskID string) ([]application.TerminalID, error) {
	return f.listShellsRes, nil
}
func (f *fakeTaskBackend) ValidateShellTerminal(tid string) error {
	f.validateCalls = append(f.validateCalls, tid)
	return f.validateErr
}
func (f *fakeTaskBackend) AttachPty(sessionName string, cols, rows int) (*pty.Pty, error) {
	f.attachPtyCalls = append(f.attachPtyCalls, sessionName)
	if f.attachPtyFn != nil {
		return f.attachPtyFn(sessionName, cols, rows)
	}
	return nil, errors.New("attach not implemented")
}

// AgentStatus 返回空串（2.8 默认降级，具体行为在 task 包测试覆盖）。
func (f *fakeTaskBackend) AgentStatus(ctx context.Context, taskID string) string { return "" }

// AgentStatusSnapshot 内存快照读取（sse-active-sessions D4）；fake 默认不可用。
func (f *fakeTaskBackend) AgentStatusSnapshot(taskID string) string { return "" }

// ListAllActiveTaskIDs 返回空切片（全局配置受影响任务提示的默认空响应）。
func (f *fakeTaskBackend) ListAllActiveTaskIDs(ctx context.Context) ([]string, error) {
	return []string{}, nil
}

// ListActiveTaskOverview 默认返回空切片（cross-project-active-sessions API 测试默认空响应）；
// 具体 store 聚合行为由 internal/infrastructure/store 测试覆盖，hydration 行为由 active_sessions_api_test 覆盖。
func (f *fakeTaskBackend) ListActiveTaskOverview(ctx context.Context) ([]application.ActiveTaskOverviewRow, error) {
	return []application.ActiveTaskOverviewRow{}, nil
}

// Attention 默认返回空快照（design.md D6 API 透出测试默认空响应）。
func (f *fakeTaskBackend) Attention(taskID string) (application.Attention, bool) {
	return application.Attention{Permissions: []application.PendingPermission{}, Questions: []application.PendingQuestion{}}, false
}

// ListProjectTaskSummaries 默认返回空切片（projects tasks 摘要测试默认空响应）。
func (f *fakeTaskBackend) ListProjectTaskSummaries(ctx context.Context) ([]application.ProjectTaskSummary, error) {
	return []application.ProjectTaskSummary{}, nil
}

// Git 默认实现（noop / 零值）：git API 测试在 gitTaskBackend / mockGitBackend 中覆盖。
func (f *fakeTaskBackend) GitStatus(ctx context.Context, taskID, scope string) (application.GitStatusDTO, error) {
	return application.GitStatusDTO{}, nil
}
func (f *fakeTaskBackend) GitDiff(ctx context.Context, taskID, scope, path string) (application.GitDiffDTO, error) {
	return application.GitDiffDTO{}, nil
}
func (f *fakeTaskBackend) GitDiscard(ctx context.Context, taskID, scope, path string) (application.GitDiscardDTO, error) {
	return application.GitDiscardDTO{}, nil
}
func (f *fakeTaskBackend) GetReviewIgnorePatterns(ctx context.Context, projectID string) ([]string, error) {
	return []string{}, nil
}
func (f *fakeTaskBackend) SetReviewIgnorePatterns(ctx context.Context, projectID string, lines []string) ([]string, error) {
	return lines, nil
}
func (f *fakeTaskBackend) GitCommit(ctx context.Context, taskID, message string, paths []string) error {
	return nil
}
func (f *fakeTaskBackend) GitPush(ctx context.Context, taskID string) error { return nil }

// 文件列表默认实现（noop / 零值）。
func (f *fakeTaskBackend) GitFiles(_ context.Context, _ string) (application.GitFilesDTO, error) {
	return application.GitFilesDTO{}, nil
}

func (f *fakeTaskBackend) MarkGitReviewed(_ context.Context, _, _, _, _ string) (application.GitReviewedDTO, error) {
	return application.GitReviewedDTO{}, nil
}

func (f *fakeTaskBackend) UnmarkGitReviewed(_ context.Context, _, _, _ string) error { return nil }

func (f *fakeTaskBackend) BatchMarkGitReviewed(_ context.Context, _, _ string, _ []string, _ bool) (application.GitReviewedBatchDTO, error) {
	return application.GitReviewedBatchDTO{}, nil
}

// Lifecycle config / init rerun / logs 默认实现（noop / 空值）：
// 实际行为由 lifecycle_config_api_test.go 与具体场景注入 mock 覆盖。
func (f *fakeTaskBackend) RerunInit(ctx context.Context, taskID string) (application.TaskRow, error) {
	return application.TaskRow{}, nil
}
func (f *fakeTaskBackend) ReadInitLog(ctx context.Context, taskID string) (string, error) {
	return "", nil
}
func (f *fakeTaskBackend) ReadPreDeleteLog(ctx context.Context, taskID string) (string, error) {
	return "", nil
}

// 用户活动上报记录调用（WS bridge 测试断言上报时序与归属）。bridge pump 在独立
// goroutine 回调，读写均经 activityMu 保护（WS 测试并发读快照）。
func (f *fakeTaskBackend) RecordUserActivity(_ context.Context, taskID string) {
	f.activityMu.Lock()
	defer f.activityMu.Unlock()
	f.activityCalls = append(f.activityCalls, taskID)
}
func (f *fakeTaskBackend) RecordShellUserActivity(_ context.Context, tid string) {
	f.activityMu.Lock()
	defer f.activityMu.Unlock()
	f.shellActivityCalls = append(f.shellActivityCalls, tid)
}

// recordedActivityCalls 返回用户活动上报记录快照（并发安全）。
func (f *fakeTaskBackend) recordedActivityCalls() []string {
	f.activityMu.Lock()
	defer f.activityMu.Unlock()
	return append([]string(nil), f.activityCalls...)
}

// newAPITestServer 构造带 TaskBackend 的 Server。
func newAPITestServer(t *testing.T, tb TaskBackend) *Server {
	t.Helper()
	cfg := testConfig()
	s := &Server{
		cfg:       cfg,
		mux:       http.NewServeMux(),
		auth:      NewTokenAuthenticator(cfg.Token),
		wsClients: newWSClientRegistry(),
		tasks:     tb,
	}
	s.registerRoutes()
	return s
}

// --- Fix 3: task busy ReopenAttach 返回 409（非 500） ---

func TestAPI_ReopenAttach_BusyReturns409(t *testing.T) {
	tb := &fakeTaskBackend{
		// application.OpError codeConflict → api 映射 409。
		reopenErr: &application.OpError{Code: "conflict", Err: errors.New("task busy")},
	}
	s := newAPITestServer(t, tb)
	srv := httptest.NewServer(s.mux)
	defer srv.Close()

	req := httptest.NewRequest("POST", "/api/v1/tasks/t1/attach/reopen", nil)
	req.SetPathValue("id", "t1")
	// api 子 mux 经 auth 中间件；这里直接调 handler 验证映射。
	rec := httptest.NewRecorder()
	s.handleReopenAttach(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("busy ReopenAttach status=%d want 409 (not 500)", rec.Code)
	}
	var body errorBody
	if err := json.NewDecoder(rec.Body).Decode(&body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if body.Error.Code != CodeConflict {
		t.Errorf("code=%v want conflict", body.Error.Code)
	}
}

// --- Fix 5: shell WS 身份校验拒绝（4004） ---

func TestAPI_WSShell_RejectsInvalidTerminal_4004(t *testing.T) {
	cases := []struct {
		name        string
		tid         string
		validateErr error
	}{
		{"garbage tid", "not-a-session", &application.OpError{Code: "invalid_input", Err: errors.New("invalid")}},
		{"serve session tid", "ocdeck-t1-serve", &application.OpError{Code: "invalid_input", Err: errors.New("not shell")}},
		{"not found", "ocdeck-t1-shell-99", &application.OpError{Code: "not_found", Err: errors.New("not alive")}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			tb := &fakeTaskBackend{validateErr: c.validateErr}
			s := newAPITestServer(t, tb)
			srv := httptest.NewServer(s.mux)
			defer srv.Close()

			url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/terminal/shell/" + c.tid
			conn, _, err := websocket.Dial(context.Background(), url, nil)
			if err != nil {
				t.Fatalf("dial: %v", err)
			}
			defer conn.CloseNow()
			// 发送 auth 帧。
			authBody, _ := json.Marshal(wsAuthReq{Type: "auth", Token: "testtoken", Cols: 80, Rows: 24})
			if err := conn.Write(context.Background(), websocket.MessageText, authBody); err != nil {
				t.Fatalf("write auth: %v", err)
			}
			// 校验失败 → 4004 关闭。
			_, _, err = conn.Read(context.Background())
			if websocket.CloseStatus(err) != websocket.StatusCode(wsCloseTerminalNotFound) {
				t.Errorf("ValidateShellTerminal(%q) close=%v want %d (terminal not found)", c.tid, websocket.CloseStatus(err), wsCloseTerminalNotFound)
			}
			if len(tb.validateCalls) != 1 || tb.validateCalls[0] != c.tid {
				t.Errorf("ValidateShellTerminal must be called with %q, got %v", c.tid, tb.validateCalls)
			}
		})
	}
}

// --- 第三轮：shell WS infra 故障误发 4004 修复 ---

// TestAPI_WSShell_ValidateInfraError_1011 验证第三轮 B5：
// ValidateShellTerminal 返回 process_error（tmux 基础设施故障）MUST 以 1011（internal error）关闭，
// 不得误发 4004 致前端永久停止重连（terminal-streaming spec 契约：1011 走默认重连路径，临时可恢复）。
func TestAPI_WSShell_ValidateInfraError_1011(t *testing.T) {
	tb := &fakeTaskBackend{
		validateErr: &application.OpError{Code: "process_error", Err: errors.New("tmux protocol error")},
	}
	s := newAPITestServer(t, tb)
	srv := httptest.NewServer(s.mux)
	defer srv.Close()

	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/terminal/shell/ocdeck-t1-shell-1"
	conn, _, err := websocket.Dial(context.Background(), url, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.CloseNow()
	authBody, _ := json.Marshal(wsAuthReq{Type: "auth", Token: "testtoken", Cols: 80, Rows: 24})
	if err := conn.Write(context.Background(), websocket.MessageText, authBody); err != nil {
		t.Fatalf("write auth: %v", err)
	}
	// infra 错误 → 1011 internal error（非 4004）。
	_, _, rerr := conn.Read(context.Background())
	if got := websocket.CloseStatus(rerr); got != websocket.StatusCode(wsCloseInternalError) {
		t.Errorf("process_error close=%v want %d (1011 internal error, not 4004)", got, wsCloseInternalError)
	}
}

// TestAPI_WSShell_ValidateNotFound_4004 验证第三轮：ValidateShellTerminal 返回 not_found → 4004。
func TestAPI_WSShell_ValidateNotFound_4004(t *testing.T) {
	tb := &fakeTaskBackend{
		validateErr: &application.OpError{Code: "not_found", Err: errors.New("shell not alive")},
	}
	s := newAPITestServer(t, tb)
	srv := httptest.NewServer(s.mux)
	defer srv.Close()

	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/terminal/shell/ocdeck-t1-shell-99"
	conn, _, err := websocket.Dial(context.Background(), url, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.CloseNow()
	authBody, _ := json.Marshal(wsAuthReq{Type: "auth", Token: "testtoken", Cols: 80, Rows: 24})
	if err := conn.Write(context.Background(), websocket.MessageText, authBody); err != nil {
		t.Fatalf("write auth: %v", err)
	}
	_, _, rerr := conn.Read(context.Background())
	if got := websocket.CloseStatus(rerr); got != websocket.StatusCode(wsCloseTerminalNotFound) {
		t.Errorf("not_found close=%v want %d (4004 terminal not found)", got, wsCloseTerminalNotFound)
	}
}

// --- 测试升级：WS 4009 断言旧连接实际收到 4009 关闭码 ---
// 用直接 register + wsClose 模式（不启动 bridge，避免 bridge 关闭码竞争），
// 断言旧连接实际收到 4009 关闭码（而非 -1/normal）。

func TestWS_Replace4009_OldConnReceives4009(t *testing.T) {
	reg := newWSClientRegistry()
	key := terminalKey("t1", false)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, _, err := acceptWS(w, r)
		if err != nil {
			return
		}
		// 不启动 bridge，仅注册 + 在新连接注册时对旧连接发 4009 再 cancel。
		oldConn, oldGuard, oldCancel, bridgeCtx := reg.register(key, c, &wsCloseGuard{}, "")
		if oldConn != nil {
			if oldGuard.commitReplace() {
				wsCloseReplacedWait(oldConn)
			}
			oldCancel()
		}
		defer reg.unregister(key, c)
		// 保持新连接存活（阻塞读，等待测试结束）。
		<-bridgeCtx.Done()
		c.CloseNow()
	}))
	defer srv.Close()

	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	c1, _, err := websocket.Dial(context.Background(), url, nil)
	if err != nil {
		t.Fatalf("dial c1: %v", err)
	}
	defer c1.CloseNow()
	c1.SetReadLimit(wsMaxFrame)

	// 第二个连接替换同一终端。
	c2, _, err := websocket.Dial(context.Background(), url, nil)
	if err != nil {
		t.Fatalf("dial c2: %v", err)
	}
	defer c2.CloseNow()

	// c1 应实际收到 4009 关闭码。
	done := make(chan error, 1)
	go func() {
		for {
			_, _, rerr := c1.Read(context.Background())
			if rerr != nil {
				done <- rerr
				return
			}
		}
	}()
	select {
	case rerr := <-done:
		if got := websocket.CloseStatus(rerr); got != websocket.StatusCode(wsCloseReplaced) {
			t.Errorf("old conn close=%v want %d (4009 replaced)", got, wsCloseReplaced)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("old conn did not receive 4009 close")
	}
}

// --- 测试升级：WS 取消 PTY 读阻塞时 ctx 取消能退出 ---

func TestWSBridge_CtxCancel_PtyReadBlockingExits(t *testing.T) {
	// 用一个会阻塞 Read 的 PTY：起 sleep 命令（不产生输出，Read 阻塞）。
	// pty.Open 启动 /bin/sleep 100，Read 会阻塞直到 ctx 取消或 PTY 关闭。
	// 改用 /bin/cat 但不写入数据，Read 仍会阻塞（等待输入）——但 cat 在无输入时 Read 可能返回 EOF（非阻塞）。
	// 用 /bin/sleep 确保无输出，Read 阻塞。
	tb := &fakeTaskBackend{
		attachPtyFn: func(sessionName string, cols, rows int) (*pty.Pty, error) {
			return openSleepPty(t), nil
		},
	}
	_ = tb // 用 newBridgeHandler 更直接测试 bridge ctx 取消。

	// 直接复用 ws_bridge_test 的模式：bridge ctx 取消 → bridge 退出。
	p := openSleepPty(t)
	defer p.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, transport, err := acceptWS(w, r)
		if err != nil {
			return
		}
		defer c.CloseNow()
		ctx, cancel := context.WithCancel(r.Context())
		go func() {
			time.Sleep(100 * time.Millisecond)
			cancel()
		}()
		s := &Server{}
		s.bridgeTerminal(ctx, c, p, wsBridgeDeps{transport: transport, guard: &wsCloseGuard{}})
	}))
	defer srv.Close()

	c := dialWS(t, "ws"+strings.TrimPrefix(srv.URL, "http")+"/ws")
	defer c.CloseNow()
	c.SetReadLimit(wsMaxFrame)

	// bridge ctx 取消后 bridge MUST 退出（PTY Read 阻塞也被取消），WS 关闭。
	done := make(chan struct{})
	go func() {
		_, _, _ = c.Read(context.Background())
		close(done)
	}()
	select {
	case <-done:
		// bridge 退出，无挂起。
	case <-time.After(5 * time.Second):
		t.Fatal("bridge did not exit after ctx cancel while PTY read blocking (possible hang)")
	}
}

// openSleepPty 起一个 /bin/sleep 的 PTY（无输出，Read 阻塞），返回 *pty.Pty。
func openSleepPty(t *testing.T) *pty.Pty {
	t.Helper()
	// 使用 exec.Command 构造；与 openCatPty 同模式但用 sleep。
	cmd := exec.Command("/bin/sleep", "100")
	p, err := pty.Open(cmd, "", nil, 80, 24)
	if err != nil {
		t.Fatalf("pty.Open sleep: %v", err)
	}
	return p
}
