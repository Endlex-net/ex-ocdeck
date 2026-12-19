// Package api 实现 HTTP/WS 端点、token 中间件与统一错误结构（design.md §14/§21）。
package api

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"ocdeck/internal/application/diffreview"
	"ocdeck/internal/config"
	"ocdeck/internal/infrastructure/ai"
	"ocdeck/internal/infrastructure/branchprefix"
	"ocdeck/internal/infrastructure/notify"
	"ocdeck/internal/infrastructure/opencode2"
	"ocdeck/internal/infrastructure/palette"
	"ocdeck/internal/infrastructure/reviewignore"
	"strconv"
	"strings"
	"sync"
	"time"

	appagent "ocdeck/internal/application/agentprovider"
	appuploads "ocdeck/internal/application/uploads"
	storepkg "ocdeck/internal/infrastructure/store"
)

// Server 持有 HTTP 服务与依赖。本任务提供骨架与占位路由。
type Server struct {
	cfg             *config.Config
	mux             *http.ServeMux
	auth            *TokenAuthenticator
	store           StoreRO
	projs           ProjectStore
	tasks           TaskBackend
	diffreview      *diffreview.Service
	envs            EnvStore
	lifecycleCfgs   LifecycleConfigStore
	ocCfgs          OCConfigService
	aiConfig        *ai.Store
	paletteConfig   *palette.Store
	branchPrefix    *branchprefix.Store
	reviewIgnoreCfg *reviewignore.Store
	eventSubscriber EventSubscriber
	httpSrv         *http.Server

	// notifyStore/notificationTester 通知配置存储与测试通知窄端口
	// （design D11：SetNotificationStore / SetNotificationTester）。
	notifyStore        *notify.Store
	notificationTester NotificationTester
	webHubWriteTimeout time.Duration // 零值用生产默认；测试可注入短期限

	// webHub 通知 SSE 连接注册表（design D7：路由与 web 渠道共享同一实例）。
	webHub *WebHub

	// listener/lnMu Listen/Serve 拆分状态（design D8）：Listen bind 并记录地址；
	// Serve 消费 listener。重复 Listen 报错、未 Listen Serve 报错。
	lnMu     sync.Mutex
	listener net.Listener

	// sseCoalesce/sseHeartbeat SSE 流合并窗口与心跳间隔（sse-active-sessions P2.3）。
	// 零值用生产默认（500ms/25s）；仅供同包测试注入短间隔，不改变生产语义。
	sseCoalesce  time.Duration
	sseHeartbeat time.Duration

	// watchdogStateProvider 返回 watchdog 运行态字符串（off/running/degraded），
	// 供 /server/status 接线（design.md §21）。nil 时回退 "off"。
	watchdogStateProvider func() string
	// capabilitiesProvider 返回能力健康快照（tasks 3.8）；nil 时 /server/status
	// 省略 capabilities 字段（既有响应形状不变）。
	capabilitiesProvider func() []appagent.CapabilityHealth

	// agentRuntimeController 操作者发起 agent runtime 控制的窄端口
	// （SetAgentRuntimeController 注入；POST /api/v1/server/agent/restart 消费）。
	// nil 时该端点回 422 invalid_state（未装配）。*task.Manager 经
	// RestartV2Server 满足。
	agentRuntimeController agentRuntimeController

	// lsp 为 gopls 语义 token / hover 旁路服务（SetLSPService 注入；nil 时端点 200 unavailable）。
	lsp lspBackend

	// providerRuntime 读取 v2 共享 serve 已验证 pid，用于系统进程监控归属（New 中由 *store.DB 注入；
	// nil 时仅按命令行签名判定）。
	providerRuntime providerRuntimeReader

	// resourceSamples 进程资源时序采样读写（New 中由 *store.DB 注入；nil 时不采样、stats 端点 500）。
	resourceSamples resourceSampleStore

	// wsClients 单交互客户端注册表（design.md §21：同一终端新连接替换旧连接，4009）。
	wsClients *wsClientRegistry

	// deliverOrch 投递编排消费方窄接口（terminal-file-paste-drop 4.2：Lane A application
	// 编排，组合根经 SetDeliverOrchestrator 注入；deliver 帧的准入决策归编排层）。
	deliverOrch deliverOrchestrator
	// replaceCoord TUI 连接替换提交共用的 per-task 协调锁（terminal-file-paste-drop D5
	// 原子边界：注册表替换提交与投递准入/finalize 在同一把锁内线性化；组合根注入
	// *appuploads.Orchestrator 的 Coordination）。
	replaceCoord *appuploads.Coordination
	// deliverWriteDeadline/wsFinishBudget 投递写 deadline 与 bridge 收尾预算
	//（零值用生产默认 5s/1s；测试注入短值，不改变生产语义）。
	deliverWriteDeadline time.Duration
	wsFinishBudget       time.Duration

	// uploadOrch/uploadLimits 上传编排与限额（terminal-file-paste-drop 3.2/3.3：
	// 组合根经 SetUploadAdmission / SetUploadLimits 注入；handler 仅做 multipart
	// 协议解析、三段计量与错误映射，准入决策归 application 编排）。
	uploadOrch   uploadOrchestrator
	uploadLimits UploadLimits
}

// UploadLimits 上传限额（组合根从 cfg 裁剪注入）。MaxBytes 为单文件上限 M
// （三段计量的请求总量兜底 = M+1MiB）；UploadsDir 为受管存储根目录——落盘归
// infrastructure，api 层不消费，随配置整体注入以保持组合根单点装配。
type UploadLimits struct {
	MaxBytes   int64
	UploadsDir string
}

// StoreRO store 包的只读接口占位；本任务只挂 server/status，
// 完整 store 注入由后续 TaskManager 阶段接入。
type StoreRO interface {
	// Ping 验证 DB 可达，供 /server/status 健康检查。
	PingContext(ctx context.Context) error
}

// ProjectStore 项目注册所需的 store 能力（design.md §21 projects 路由）。
// 复用 internal/infrastructure/store 既有 Queries 方法签名。
type ProjectStore interface {
	CreateProject(ctx context.Context, id, name, path, defaultBranch, kind string) error
	GetProject(ctx context.Context, id string) (storeProjectRow, error)
	ListProjects(ctx context.Context) ([]storeProjectRow, error)
	// DeleteProjectIfEmpty 原子删除项目（B9）：仅当无任务时删除，返回是否删除。
	DeleteProjectIfEmpty(ctx context.Context, id string) (bool, error)
	CountProjectTasks(ctx context.Context, projectID string) (storeTaskCounts, error)
	HasProjectTasks(ctx context.Context, projectID string) (bool, error)
}

// storeProjectRow 解耦 store.ProjectRow，避免 api 直接依赖 store 包结构。
// Kind ∈ repo | dir（migration 0008，add-plain-dir-project D1）。
type storeProjectRow struct {
	ID            string
	Name          string
	Path          string
	DefaultBranch string
	Kind          string
	CreatedAt     int64
}

// storeTaskCounts 解耦 store.ProjectTaskCountsRow。
type storeTaskCounts struct {
	Total    int
	ByStatus map[string]int
}

// WithProjectStore 构造注入 ProjectStore 的 Server。
func WithProjectStore(cfg *config.Config, store StoreRO, projs ProjectStore) *Server {
	s := &Server{
		cfg:       cfg,
		mux:       http.NewServeMux(),
		auth:      NewTokenAuthenticator(cfg.Token),
		store:     store,
		projs:     projs,
		wsClients: newWSClientRegistry(),
		webHub:    newWebHub(),
	}
	s.registerRoutes()
	return s
}

// SetTaskBackend 注入 TaskBackend（design.md §18 task→api 接线）。
// 注意：task 路由在 registerRoutes 时按 s.tasks != nil 注册；延迟注入需调用 RebuildRoutes。
func (s *Server) SetTaskBackend(tb TaskBackend) {
	s.tasks = tb
}

// SetDeliverOrchestrator 注入投递编排（terminal-file-paste-drop 4.2：Lane A application
// 编排；组合根显式构造注入）。
func (s *Server) SetDeliverOrchestrator(o deliverOrchestrator) {
	s.deliverOrch = o
}

// SetDeliverReplaceCoordination 注入 TUI 连接替换提交共用的 per-task 协调锁
// （组合根注入 uploadOrch.Coordination()，使替换提交与投递准入/finalize 临界区互斥）。
func (s *Server) SetDeliverReplaceCoordination(c *appuploads.Coordination) {
	s.replaceCoord = c
}

// SetUploadAdmission 注入上传编排（terminal-file-paste-drop 3.2：application 编排，
// 组合根显式构造注入；*appuploads.Orchestrator 结构性满足）。
func (s *Server) SetUploadAdmission(o uploadOrchestrator) {
	s.uploadOrch = o
}

// SetUploadLimits 注入上传限额（terminal-file-paste-drop 3.2：请求总量兜底
// M+1MiB 的 M 与受管存储根；须在组合根 RebuildRoutes 前调用）。
func (s *Server) SetUploadLimits(maxBytes int64, uploadsDir string) {
	s.uploadLimits = UploadLimits{MaxBytes: maxBytes, UploadsDir: uploadsDir}
}

// CurrentTUIConnID 返回 task 当前 TUI 连接的服务端 connID（换代即失效，shell
// 连接不参与；未注册返回 ("", false)）。terminal-file-paste-drop：组合根将其
// 适配为 application/uploads 的 ConnPort（Deliver 步骤①连接当前性判定）。
func (s *Server) CurrentTUIConnID(taskID string) (string, bool) {
	return s.wsClients.currentTUIConnID(taskID)
}

// SetEnvStore 注入 EnvStore（design.md §21 env 路由）。延迟注入需调用 RebuildRoutes。
func (s *Server) SetEnvStore(envs EnvStore) {
	s.envs = envs
}

// SetLifecycleConfigStore 注入 LifecycleConfigStore（design.md §8 lifecycle-config 路由）。
// 延迟注入需调用 RebuildRoutes。
func (s *Server) SetLifecycleConfigStore(store LifecycleConfigStore) {
	s.lifecycleCfgs = store
}

// SetOCConfigService 注入全局配置管理服务（design.md §13/§21 oc-configs 路由）。
// 延迟注入需调用 RebuildRoutes。
func (s *Server) SetOCConfigService(svc OCConfigService) {
	s.ocCfgs = svc
}

// SetDiffReviewService 注入 diffreview.Service（diff-review-workbench design.md D8
// 批注/提交/git/file 路由）。延迟注入需调用 RebuildRoutes。
func (s *Server) SetDiffReviewService(svc *diffreview.Service) {
	s.diffreview = svc
}

// RebuildRoutes 重建路由（供延迟注入 ProjectStore/TaskBackend 后调用）。
// 重置 mux 并重新注册全部路由。
func (s *Server) RebuildRoutes() {
	s.mux = http.NewServeMux()
	s.registerRoutes()
}

// New 构造 Server。store 可为 nil（本阶段未接入完整存储编排）。
// 若 store 为 *store.DB，则自动包装为 ProjectStore 注入项目路由。
func New(cfg *config.Config, store StoreRO) *Server {
	s := &Server{
		cfg:       cfg,
		mux:       http.NewServeMux(),
		auth:      NewTokenAuthenticator(cfg.Token),
		store:     store,
		wsClients: newWSClientRegistry(),
		webHub:    newWebHub(),
	}
	if db, ok := store.(*storepkg.DB); ok && db != nil {
		s.projs = NewProjectStoreAdapter(db)
		s.envs = NewEnvStoreAdapter(db)
		s.lifecycleCfgs = NewLifecycleConfigStoreAdapter(db)
		s.providerRuntime = db
		s.resourceSamples = db
	}
	s.registerRoutes()
	return s
}

// staticExemptPaths 静态资源豁免认证的路径前缀（design.md §14/§15 内嵌前端）。
// 根资源与 /assets/* 由浏览器直接加载，豁免认证；API 前缀 /api/v1 必须认证。
func staticExemptPaths(path string) bool {
	if path == "/" || path == "/favicon.ico" {
		return true
	}
	// 内嵌前端构建产物（JS/CSS bundle）由浏览器直接加载，不携带 bearer token。
	return strings.HasPrefix(path, "/assets/")
}

// registerRoutes 注册路由（design.md §21 路由表）。
// /api/v1/* 走 api 子 mux + Bearer 认证中间件；
// /ws/* 单独挂载，不走 api 子 mux，但仍过 token（首帧 auth）+ Origin 校验（design.md §21）。
func (s *Server) registerRoutes() {
	apiMux := http.NewServeMux()
	apiMux.HandleFunc("GET /api/v1/server/status", s.handleServerStatus)
	apiMux.HandleFunc("POST /api/v1/server/agent/restart", s.handleAgentRestart)
	s.registerProjectRoutes(apiMux)
	s.registerTaskRoutes(apiMux)            // task 路由接入主 api 子 mux
	s.registerGitRoutes(apiMux)             // git 状态/diff/commit/push（design.md §21）
	s.registerLSPRoutes(apiMux)             // gopls 语义 token / hover 旁路（不走 /git/*，不加任务锁）
	s.registerSystemRoutes(apiMux)          // 系统进程资源监控（只读，不加任务锁）
	s.registerAnnotationRoutes(apiMux)      // 批注/提交（diff-review-workbench design.md D8）
	s.registerEnvRoutes(apiMux)             // project/task env CRUD（design.md §21）
	s.registerLifecycleConfigRoutes(apiMux) // project lifecycle config（design.md §8）
	s.registerOCConfigRoutes(apiMux)        // 全局 oc 配置管理（design.md §13/§21）
	s.registerAIConfigRoutes(apiMux)        // 全局 AI provider 配置（design.md D6）
	s.registerNotificationRoutes(apiMux)    // 通知配置/测试通知/SSE 流（task-notifications D7）
	s.registerPaletteConfigRoutes(apiMux)   // 命令面板配置（quick-create-shortcut-support D6）
	s.registerBranchPrefixRoutes(apiMux)    // 分支前缀配置（task-info-editable D4）
	s.registerReviewIgnoreRoutes(apiMux)    // 全局文件屏蔽规则（契约 §2.5 扩展）
	s.registerUploadRoutes(apiMux)          // 上传接口（terminal-file-paste-drop 3.3）

	// /api/v1 前缀统一挂认证中间件（design.md §14/§21）。
	// 已认证请求的未知路由/方法返回统一 JSON 404/405（design.md §21 错误结构）。
	s.mux.Handle("/api/v1/", s.auth.AuthMiddleware(staticExemptPaths, jsonNotFoundHandler(apiMux)))
	s.mux.Handle("/api/v1", s.auth.AuthMiddleware(staticExemptPaths, jsonNotFoundHandler(apiMux)))

	// /ws/* 端点单独挂载：不走 api 子 mux，token 由首帧认证（wsAuthHandshake）完成，
	// Origin 由 checkWSOrigin 在升级前校验（design.md §21）。
	s.registerWSRoutes(s.mux)

	// 根路由与静态资源（design.md §14：embed.FS 内嵌前端，SPA fallback）。
	s.registerStaticRoutes()
}

// registerWSRoutes 注册 WS 终端端点（design.md §21）。
// WS 不走 api 子 mux 的 Bearer 中间件；token 经首帧 auth 帧（wsAuthHandshake）校验，
// Origin 经 checkWSOrigin 在升级前校验。s.tasks 为 nil 时跳过（延迟注入后 RebuildRoutes）。
func (s *Server) registerWSRoutes(mux *http.ServeMux) {
	if s.tasks == nil {
		return
	}
	mux.HandleFunc("GET /ws/terminal/{taskID}", s.handleWSTUI)
	mux.HandleFunc("GET /ws/terminal/shell/{tid}", s.handleWSShell)
}

// jsonNotFoundHandler 包装 next，对 next 未命中（404）或方法不允许（405）的请求
// 统一返回 design.md §21 错误结构（保留 next 写入的 HTTP 状态码 404/405）。
// ServeMux 对未注册路径写 404 纯文本、对已注册路径但方法不匹配写 405 纯文本——
// 这里改写为 JSON 错误体，避免裸文本泄露内部 mux 行为。
// 下游已写 Content-Type: application/json 的标准错误信封原样转发（task-detail-stream D3）。
func jsonNotFoundHandler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)
		if rec.status != http.StatusNotFound && rec.status != http.StatusMethodNotAllowed {
			// header-only 隐式 200：下游只写 Header() 未调 WriteHeader/Write。
			rec.commitPassthroughHeaders()
			return
		}
		if rec.jsonEnvelope() {
			rec.flushBuffered()
			return
		}
		rec.prepareRewriteHeaders()
		switch rec.status {
		case http.StatusNotFound:
			writeJSONError(w, http.StatusNotFound, CodeNotFound, "no route for "+r.Method+" "+r.URL.Path)
		case http.StatusMethodNotAllowed:
			writeJSONError(w, http.StatusMethodNotAllowed, CodeNotFound, "method not allowed for "+r.URL.Path)
		}
	})
}

// statusRecorder 记录下游写入的状态码。非 404/405 照常转发；404/405 缓冲 header/body，
// 由 jsonNotFoundHandler 决定原样转发 JSON 信封或重写 mux 裸文本。
// Unwrap/FlushError 仍委托底层，writeSSEFrame 的 Flush 链路不变。
type statusRecorder struct {
	http.ResponseWriter
	status      int
	wrote       bool
	bufHeader   http.Header
	bufBody     []byte
	bufHdrWrote bool
}

func (r *statusRecorder) buffering() bool {
	return r.status == http.StatusNotFound || r.status == http.StatusMethodNotAllowed
}

func (r *statusRecorder) Header() http.Header {
	if r.buffering() {
		if r.bufHeader == nil {
			r.bufHeader = make(http.Header)
		}
		return r.bufHeader
	}
	if r.wrote {
		return r.ResponseWriter.Header()
	}
	if r.bufHeader == nil {
		r.bufHeader = make(http.Header)
	}
	return r.bufHeader
}

func (r *statusRecorder) WriteHeader(code int) {
	if r.wrote {
		return
	}
	r.wrote = true
	r.status = code
	if code == http.StatusNotFound || code == http.StatusMethodNotAllowed {
		return
	}
	r.copyHeaders()
	r.ResponseWriter.WriteHeader(code)
}

func (r *statusRecorder) Write(b []byte) (int, error) {
	if r.buffering() {
		r.bufBody = append(r.bufBody, b...)
		return len(b), nil
	}
	if !r.wrote {
		r.WriteHeader(http.StatusOK)
	}
	return r.ResponseWriter.Write(b)
}

func (r *statusRecorder) jsonEnvelope() bool {
	ct := r.Header().Get("Content-Type")
	return strings.HasPrefix(strings.ToLower(ct), "application/json")
}

func (r *statusRecorder) copyHeaders() {
	if r.bufHdrWrote || r.bufHeader == nil {
		return
	}
	dst := r.ResponseWriter.Header()
	for k, vs := range r.bufHeader {
		dst[k] = append([]string(nil), vs...)
	}
	r.bufHdrWrote = true
}

func (r *statusRecorder) flushBuffered() {
	r.copyHeaders()
	r.ResponseWriter.WriteHeader(r.status)
	if len(r.bufBody) > 0 {
		_, _ = r.ResponseWriter.Write(r.bufBody)
	}
}

// commitPassthroughHeaders 把尚未写出的缓冲 header 提交到底层（header-only 隐式 200）。
func (r *statusRecorder) commitPassthroughHeaders() {
	if r.wrote {
		return
	}
	r.copyHeaders()
}

// prepareRewriteHeaders 重写 mux 裸文本 404/405 前：仅保留下游 Allow，
// 清除旧 Content-Type/Content-Length，避免与 JSON 信封冲突。
func (r *statusRecorder) prepareRewriteHeaders() {
	dst := r.ResponseWriter.Header()
	if allow := r.Header().Values("Allow"); len(allow) > 0 {
		dst["Allow"] = append([]string(nil), allow...)
	}
	dst.Del("Content-Type")
	dst.Del("Content-Length")
}

// Unwrap 暴露底层 ResponseWriter（sse-active-sessions P2.5）。http.ResponseController
// 经 Unwrap 链获取底层扩展能力；缺失 Unwrap 时控制器无法到达真实连接。
func (r *statusRecorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

// FlushError 刷新底层连接并传播错误（sse-active-sessions P2.5）。SSE handler 经
// http.NewResponseController(w).Flush() 写帧：控制器优先匹配 FlushError，仅实现
// 无返回值 Flush() 会吞底层 flush 错误；此处委托控制底层 ResponseWriter 完成刷新。
// 尚未 WriteHeader 时先走 recorder 自身 WriteHeader(200)，提交缓冲 header，避免
// 底层 Flush 隐式 200 丢掉下游 header。
func (r *statusRecorder) FlushError() error {
	if !r.wrote {
		r.WriteHeader(http.StatusOK)
	}
	return http.NewResponseController(r.ResponseWriter).Flush()
}

// SetWatchdogStateProvider 注入 watchdog 运行态查询函数（design.md §21）。
// 由 cmd/ocdeck-server 在 kill_immediate 模式下注入 WatchdogManager.StateString；
// 其他模式 nil，/server/status 回退 "off"。
func (s *Server) SetWatchdogStateProvider(fn func() string) {
	s.watchdogStateProvider = fn
}

// SetCapabilitiesProvider 注入能力健康快照函数（opencode-v1-spi-provider
// tasks 3.8）：GET /api/v1/server/status 透出只读 `capabilities` 数组字段——
// 唯一增量，既有字段与响应形状不变。nil（未装配）时省略该字段，保持既有
// 响应字节形状（行为保持约束 F-23/F-31）。
func (s *Server) SetCapabilitiesProvider(fn func() []appagent.CapabilityHealth) {
	s.capabilitiesProvider = fn
}

// agentRuntimeController 是操作者发起 agent runtime 控制的窄端口
// （POST /api/v1/server/agent/restart 消费）。*task.Manager 经 RestartV2Server
// 满足；未注入时端点回 422 invalid_state。
type agentRuntimeController interface {
	RestartV2Server(ctx context.Context) error
}

// SetAgentRuntimeController 注入 agent runtime 控制端口（形态同
// SetCapabilitiesProvider；组合根在 SetTaskBackend 后注入 *task.Manager）。
func (s *Server) SetAgentRuntimeController(ctrl agentRuntimeController) {
	s.agentRuntimeController = ctrl
}

// capabilityHealthDTO 是 capabilities 数组元素的 HTTP JSON 形状（tasks 3.7 T9
// 决议，逐字段断言）：小驼峰键；session 可空对象（null | {providerId,
// providerInstanceId, upstreamId}）。
type capabilityHealthDTO struct {
	Primitive string                `json:"primitive"`
	Scope     string                `json:"scope"`
	Epoch     int64                 `json:"epoch"`
	State     string                `json:"state"`
	Reason    string                `json:"reason"`
	TaskID    string                `json:"taskId"`
	Session   *capabilitySessionDTO `json:"session"`
}

type capabilitySessionDTO struct {
	ProviderID         string `json:"providerId"`
	ProviderInstanceID string `json:"providerInstanceId"`
	UpstreamID         string `json:"upstreamId"`
}

// toCapabilityDTOs 把内存快照映射为透出形状。
func toCapabilityDTOs(snapshot []appagent.CapabilityHealth) []capabilityHealthDTO {
	out := make([]capabilityHealthDTO, 0, len(snapshot))
	for _, h := range snapshot {
		dto := capabilityHealthDTO{
			Primitive: string(h.Primitive),
			Scope:     string(h.Scope),
			Epoch:     h.Epoch,
			State:     string(h.State),
			Reason:    h.Reason,
			TaskID:    h.TaskID,
		}
		if h.Session != nil {
			dto.Session = &capabilitySessionDTO{
				ProviderID:         h.Session.ProviderID,
				ProviderInstanceID: h.Session.ProviderInstanceID,
				UpstreamID:         h.Session.UpstreamID,
			}
		}
		out = append(out, dto)
	}
	return out
}

// handleServerStatus 返回服务端状态（design.md §21）。
// watchdogState 反映 watchdog 真实运行态（off/running/degraded）；
// 非 kill_immediate 模式恒为 "off"。
func (s *Server) handleServerStatus(w http.ResponseWriter, r *http.Request) {
	watchdogState := "off"
	if s.watchdogStateProvider != nil {
		watchdogState = s.watchdogStateProvider()
	}
	// v2 机器走独立族核验：契约字段使用 v2 基线（opencode2.ContractVersion），
	// 下限放宽到 2.0.0 表达「2.x 同族已验证」；v1 机器沿用 [ContractMinVersion, ContractBaseline]。
	contractBaseline := config.ContractBaseline
	contractMinVersion := config.ContractMinVersion
	if s.cfg.OpenCodeMajor >= 2 {
		contractBaseline = opencode2.ContractVersion
		contractMinVersion = "2.0.0"
	}
	status := map[string]any{
		"opencodeVersion":    s.cfg.OpenCodeVersion,
		"opencodeMajor":      s.cfg.OpenCodeMajor,
		"tmuxVersion":        s.cfg.TmuxVersion,
		"shutdownPolicy":     string(s.cfg.ShutdownPolicy),
		"watchdogState":      watchdogState,
		"contractBaseline":   contractBaseline,
		"contractMinVersion": contractMinVersion,
		"versionVerified":    s.cfg.VersionVerified,
	}
	// capabilities 为条件增量字段（tasks 3.8；比较例外——旧基线无对应，单独按
	// 新契约验证）；未装配 provider 时省略。opencodeMajor 与 v2 契约字段选择
	// （contractBaseline/contractMinVersion 按 OpenCodeMajor 分流）为常驻增量，
	// 不受 provider 装配影响。
	if s.capabilitiesProvider != nil {
		status["capabilities"] = toCapabilityDTOs(s.capabilitiesProvider())
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(status)
}

// Start 启动 HTTP 服务（兼容封装）：Listen + Serve 的组合。阻塞直到 ctx 取消或
// 监听出错。新装配（design D11）应直接使用 Listen/Serve 拆分形式。
func (s *Server) Start(ctx context.Context) error {
	if err := s.Listen(); err != nil {
		return err
	}
	return s.Serve(ctx)
}

// Listen bind 监听地址并记录 listener 与实际地址（含系统分配端口，design D8）。
// 只 bind 不启动 Serve；重复调用返回错误。监听地址来自 cfg（ListenAddr/ListenPort，
// 负端口按 0 处理）。
func (s *Server) Listen() error {
	s.lnMu.Lock()
	defer s.lnMu.Unlock()
	if s.listener != nil {
		return fmt.Errorf("listen: already listening on %s", s.listener.Addr().String())
	}
	port := s.cfg.ListenPort
	if port < 0 {
		port = 0
	}
	addr := net.JoinHostPort(s.cfg.ListenAddr, strconv.Itoa(port))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", addr, err)
	}
	s.listener = ln
	// 成功 bind 后记录实际监听地址（含系统分配端口，design.md §14）。
	log.Printf("ocdeck-server HTTP listening on %s", ln.Addr().String())
	return nil
}

// BoundAddr 返回实际监听地址；Listen 成功前返回 nil（design D8：BaseURL 推导
// 窄端口只读此方法，Listen 后即可解析）。
func (s *Server) BoundAddr() net.Addr {
	s.lnMu.Lock()
	defer s.lnMu.Unlock()
	if s.listener == nil {
		return nil
	}
	return s.listener.Addr()
}

// Serve 以最终 mux 构造 http.Server 并开始服务（design D8）。未 Listen 返回错误。
// 阻塞直到 ctx 取消或监听出错；ctx 取消时 5s 预算内 Shutdown。
func (s *Server) Serve(ctx context.Context) error {
	s.lnMu.Lock()
	ln := s.listener
	s.lnMu.Unlock()
	if ln == nil {
		return fmt.Errorf("serve: not listening")
	}
	port := s.cfg.ListenPort
	if port < 0 {
		port = 0
	}
	addr := net.JoinHostPort(s.cfg.ListenAddr, strconv.Itoa(port))
	s.httpSrv = &http.Server{
		Addr:    addr,
		Handler: s.mux,
		// BaseContext：请求 ctx 派生自服务进程 ctx（sse-active-sessions P2.4）——
		// 进程取消先传导到 in-flight 请求（含 SSE stream：handler 经 r.Context()
		// 观测取消退出），再进入下方 5s Shutdown 预算，关停顺序为「先取消 stream
		// 再 Shutdown」。读超时防慢速攻击；无写超时（WS/长任务需要）。
		BaseContext:       func(net.Listener) context.Context { return ctx },
		ReadHeaderTimeout: 10 * time.Second,
	}
	errCh := make(chan error, 1)
	go func() {
		if err := s.httpSrv.Serve(ln); err != nil && err != http.ErrServerClosed {
			errCh <- err
			return
		}
		errCh <- nil
	}()
	select {
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return s.httpSrv.Shutdown(shutdownCtx)
	case err := <-errCh:
		return err
	}
}
