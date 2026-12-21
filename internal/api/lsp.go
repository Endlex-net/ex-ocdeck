package api

import (
	"context"
	"encoding/json"
	"net/http"
	"ocdeck/internal/infrastructure/git"
	"ocdeck/internal/infrastructure/lsp"
	"strconv"
)

// lspBackend 是 LSP 语义 token / hover 的窄端口。旁路增强层：端点全部 fail-open 为 200 + status。
type lspBackend interface {
	SemanticTokens(ctx context.Context, taskID, root, rel string) lsp.TokensResult
	Hover(ctx context.Context, taskID, root, rel string, line, character int) lsp.HoverResult
	Navigate(ctx context.Context, taskID, root, rel string, line, character int, opt lsp.NavigateOptions) lsp.NavigateResult
	// ServerStatus 只读查询 worktree 的 gopls 状态（GET /api/v1/tasks/{id}/lsp/status），不启动进程。
	ServerStatus(root string) lsp.ServerStatusResult
	// ProcessSnapshot 供系统进程监控只读采集 gopls 进程（GET /api/v1/system/processes）。
	ProcessSnapshot() []lsp.ProcessInfo
}

// lspSemanticTokensDTO 的 data 为固定类别 4 元组扁平数组，legend 为类别名（下标即 categoryIndex）。
type lspSemanticTokensDTO struct {
	Status      string   `json:"status"`
	ContentHash string   `json:"contentHash"`
	Legend      []string `json:"legend"`
	Data        []uint32 `json:"data"`
	InstallHint string   `json:"installHint,omitempty"`
}

type lspHoverDTO struct {
	Status      string          `json:"status"`
	Contents    json.RawMessage `json:"contents"`
	InstallHint string          `json:"installHint,omitempty"`
}

// lspNavigateDTO 的 target 无定义时为 null；references 始终为数组；hover 无内容时缺省；symbolKind 仅 references 时给出。
type lspNavigateDTO struct {
	Status                 string               `json:"status"`
	Kind                   string               `json:"kind,omitempty"`
	SymbolKind             string               `json:"symbolKind,omitempty"`
	Target                 *lspLocationDTO      `json:"target"`
	References             []lspLocationDTO     `json:"references"`
	ExcludedTestCount      int                  `json:"excludedTestCount"`
	ExcludedGeneratedCount int                  `json:"excludedGeneratedCount"`
	Truncated              bool                 `json:"truncated"`
	InstallHint            string               `json:"installHint,omitempty"`
	Hover                  *lspNavigateHoverDTO `json:"hover,omitempty"`
}

// lspNavigateHoverDTO 的 contents 为点击位置的 hover 正文原文（markdown 或 plaintext）。
type lspNavigateHoverDTO struct {
	Contents string `json:"contents"`
}

// lspServerStatusDTO 的 status 取 idle|warming|ready|unavailable；installHint 仅 gopls 未安装时给出。
type lspServerStatusDTO struct {
	Status      string `json:"status"`
	Detail      string `json:"detail,omitempty"`
	InstallHint string `json:"installHint,omitempty"`
}

// lspLocationDTO 的 preview 为该行文本（后端已 trim 并截断至 120 字符），库外或读取失败为空串。
// usageKind 仅 references 的库内元素给出；generated 仅库内命中生成文件头时为 true（前端无法从路径判断）。
type lspLocationDTO struct {
	Path         string `json:"path"`
	Line         int    `json:"line"`
	Character    int    `json:"character"`
	External     bool   `json:"external"`
	ExternalPath string `json:"externalPath"`
	Preview      string `json:"preview"`
	UsageKind    string `json:"usageKind,omitempty"`
	Generated    bool   `json:"generated,omitempty"`
}

// SetLSPService 注入 LSP 旁路服务。未注入时端点返回 200 unavailable。
func (s *Server) SetLSPService(svc lspBackend) {
	s.lsp = svc
}

// registerLSPRoutes 注册 LSP 旁路端点。MUST NOT 挂在 /git/* 下，MUST NOT 调用 tryLockTask。
func (s *Server) registerLSPRoutes(mux *http.ServeMux) {
	if s.tasks == nil {
		return
	}
	mux.HandleFunc("GET /api/v1/tasks/{id}/lsp/semantic-tokens", s.handleLSPSemanticTokens)
	mux.HandleFunc("GET /api/v1/tasks/{id}/lsp/hover", s.handleLSPHover)
	mux.HandleFunc("GET /api/v1/tasks/{id}/lsp/navigate", s.handleLSPNavigate)
	mux.HandleFunc("GET /api/v1/tasks/{id}/lsp/status", s.handleLSPStatus)
}

// handleLSPStatus 查询任务 worktree 的 gopls 状态。纯只读：不加任务锁、不启动进程，失败一律 200 unavailable。
func (s *Server) handleLSPStatus(w http.ResponseWriter, r *http.Request) {
	if s.lsp == nil {
		writeJSONBody(w, http.StatusOK, lspServerStatusDTO{Status: string(lsp.ServerUnavailable), Detail: "LSP 服务未启用"})
		return
	}
	task, err := s.tasks.Get(r.Context(), r.PathValue("id"))
	if err != nil {
		writeJSONBody(w, http.StatusOK, lspServerStatusDTO{Status: string(lsp.ServerUnavailable), Detail: "任务不可用"})
		return
	}
	res := s.lsp.ServerStatus(task.WorktreePath)
	writeJSONBody(w, http.StatusOK, lspServerStatusDTO{
		Status:      string(res.State),
		Detail:      res.Detail,
		InstallHint: res.InstallHint,
	})
}

func (s *Server) handleLSPSemanticTokens(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	rel := r.URL.Query().Get("path")
	root, status := s.lspRoot(r.Context(), taskID, rel)
	if status != "" {
		writeJSONBody(w, http.StatusOK, lspSemanticTokensDTO{Status: string(status), Legend: []string{}, Data: []uint32{}})
		return
	}
	res := s.lsp.SemanticTokens(r.Context(), taskID, root, rel)
	writeJSONBody(w, http.StatusOK, lspSemanticTokensDTO{
		Status:      string(res.Status),
		ContentHash: res.ContentHash,
		Legend:      res.Legend,
		Data:        res.Data,
		InstallHint: res.InstallHint,
	})
}

func (s *Server) handleLSPHover(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	q := r.URL.Query()
	rel := q.Get("path")
	line, errLine := strconv.Atoi(q.Get("line"))
	character, errChar := strconv.Atoi(q.Get("character"))
	root, status := s.lspRoot(r.Context(), taskID, rel)
	if status == "" && (errLine != nil || errChar != nil || line < 0 || character < 0) {
		status = lsp.StatusUnsupported
	}
	if status != "" {
		writeJSONBody(w, http.StatusOK, lspHoverDTO{Status: string(status)})
		return
	}
	res := s.lsp.Hover(r.Context(), taskID, root, rel, line, character)
	writeJSONBody(w, http.StatusOK, lspHoverDTO{
		Status:      string(res.Status),
		Contents:    res.Contents,
		InstallHint: res.InstallHint,
	})
}

// handleLSPNavigate 为 Cmd+Click 跳转：点击位置落在声明上返回用法，否则返回定义目标。
// includeTests 仅 "1" 时保留测试引用；includeGenerated 为 "1"/"0" 时显式包含/排除生成文件，缺省跟随 includeTests。
func (s *Server) handleLSPNavigate(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	q := r.URL.Query()
	rel := q.Get("path")
	line, errLine := strconv.Atoi(q.Get("line"))
	character, errChar := strconv.Atoi(q.Get("character"))
	root, status := s.lspRoot(r.Context(), taskID, rel)
	if status == "" && (errLine != nil || errChar != nil || line < 0 || character < 0) {
		status = lsp.StatusUnsupported
	}
	if status != "" {
		writeJSONBody(w, http.StatusOK, lspNavigateDTO{Status: string(status), References: []lspLocationDTO{}})
		return
	}
	opt := lsp.NavigateOptions{KeepTests: q.Get("includeTests") == "1"}
	opt.KeepGenerated = opt.KeepTests
	switch q.Get("includeGenerated") {
	case "1":
		opt.KeepGenerated = true
	case "0":
		opt.KeepGenerated = false
	}
	res := s.lsp.Navigate(r.Context(), taskID, root, rel, line, character, opt)
	writeJSONBody(w, http.StatusOK, lspNavigateToDTO(res))
}

func lspNavigateToDTO(res lsp.NavigateResult) lspNavigateDTO {
	out := lspNavigateDTO{
		Status:                 string(res.Status),
		Kind:                   res.Kind,
		SymbolKind:             res.SymbolKind,
		References:             make([]lspLocationDTO, 0, len(res.References)),
		ExcludedTestCount:      res.ExcludedTestCount,
		ExcludedGeneratedCount: res.ExcludedGeneratedCount,
		Truncated:              res.Truncated,
		InstallHint:            res.InstallHint,
	}
	if res.HoverText != "" {
		out.Hover = &lspNavigateHoverDTO{Contents: res.HoverText}
	}
	if res.Target != nil {
		t := toLSPLocationDTO(*res.Target)
		out.Target = &t
	}
	for _, loc := range res.References {
		out.References = append(out.References, toLSPLocationDTO(loc))
	}
	return out
}

func toLSPLocationDTO(loc lsp.Location) lspLocationDTO {
	return lspLocationDTO{
		Path: loc.Path, Line: loc.Line, Character: loc.Character, External: loc.External, ExternalPath: loc.ExternalPath,
		Preview: loc.Preview, UsageKind: loc.UsageKind, Generated: loc.Generated,
	}
}

// lspRoot 为 LSP 端点解析任务 worktree：只读 DB 一次，不加任务锁。返回非空 status 时调用方直接 200 返回。
func (s *Server) lspRoot(ctx context.Context, taskID, rel string) (root string, status lsp.Status) {
	if s.lsp == nil {
		return "", lsp.StatusUnavailable
	}
	if git.ValidateDiffPath(rel) != nil {
		return "", lsp.StatusUnsupported
	}
	task, err := s.tasks.Get(ctx, taskID)
	if err != nil {
		return "", lsp.StatusUnavailable
	}
	return task.WorktreePath, ""
}
