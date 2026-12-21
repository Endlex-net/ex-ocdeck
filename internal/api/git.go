package api

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"ocdeck/internal/application"
	"ocdeck/internal/application/diffreview"
)

// registerGitRoutes 注册任务 worktree 的 git 状态/diff/discard/human-ops/commit/push 路由
// （docs/review-centric-refactor-contract.md §2.4.1）。status/diff 为只读，MUST NOT 进 repo 写锁。
// commit/push 为低频兜底保留（前端不暴露 commit）。经 TaskManager 持任务锁，避免 api 绕过生命周期锁。
func (s *Server) registerGitRoutes(mux *http.ServeMux) {
	if s.tasks == nil {
		return
	}
	mux.HandleFunc("GET /api/v1/tasks/{id}/git/status", s.handleGitStatus)
	mux.HandleFunc("GET /api/v1/tasks/{id}/git/files", s.handleGitFiles)
	mux.HandleFunc("GET /api/v1/tasks/{id}/git/diff", s.handleGitDiff)
	mux.HandleFunc("POST /api/v1/tasks/{id}/git/commit", s.handleGitCommit)
	mux.HandleFunc("POST /api/v1/tasks/{id}/git/push", s.handleGitPush)
	mux.HandleFunc("POST /api/v1/tasks/{id}/git/discard", s.handleGitDiscard)
	// diff reviewed 三态（契约 §2.2）：盖章/取消/批量。
	mux.HandleFunc("PUT /api/v1/tasks/{id}/git/reviewed", s.handleGitReviewedPut)
	mux.HandleFunc("DELETE /api/v1/tasks/{id}/git/reviewed", s.handleGitReviewedDelete)
	mux.HandleFunc("POST /api/v1/tasks/{id}/git/reviewed/batch", s.handleGitReviewedBatch)
	mux.HandleFunc("GET /api/v1/projects/{id}/review-ignore", s.handleReviewIgnoreGet)
	mux.HandleFunc("PUT /api/v1/projects/{id}/review-ignore", s.handleReviewIgnorePut)
	// diff-review-workbench D8：文件编辑读取/写回 + 人类改动明细（§5）。依赖 diffreview.Service 注入。
	if s.diffreview != nil {
		mux.HandleFunc("GET /api/v1/tasks/{id}/git/file", s.handleGitFileRead)
		mux.HandleFunc("POST /api/v1/tasks/{id}/git/file", s.handleGitFileWrite)
		mux.HandleFunc("GET /api/v1/tasks/{id}/git/human-ops", s.handleHumanOpsList)
		mux.HandleFunc("DELETE /api/v1/tasks/{id}/git/human-ops", s.handleHumanOpsClear)
	}
}

// gitStatusResponse status 响应（含当前分支）。复用 application.GitStatusDTO。
type gitStatusResponse = application.GitStatusDTO

// gitDiffResponse diff 响应（单文件两侧版本内容八字段 + fingerprint/reviewState）。
type gitDiffResponse = application.GitDiffDTO

// gitCommitReq commit 请求体。paths 为空表示提交全部改动。
type gitCommitReq struct {
	Message string   `json:"message"`
	Paths   []string `json:"paths"`
}

// handleGitStatus GET /api/v1/tasks/:id/git/status?view=task|working|master（缺省 working，§2.4.1）。
// view=master 基线不可解析时返回 invalid_state。
func (s *Server) handleGitStatus(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	view := r.URL.Query().Get("view")
	if view == "" {
		view = application.ReviewScopeWorking
	}
	st, err := s.tasks.GitStatus(r.Context(), taskID, view)
	if err != nil {
		writeApiError(w, mapTaskErr(err))
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(st)
}

// handleGitFiles GET /api/v1/tasks/:id/git/files：浏览模式路径列表（服务端已过滤屏蔽规则）。
func (s *Server) handleGitFiles(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	res, err := s.tasks.GitFiles(r.Context(), taskID)
	if err != nil {
		writeApiError(w, mapTaskErr(err))
		return
	}
	writeJSONBody(w, http.StatusOK, res)
}

// handleGitDiff GET /api/v1/tasks/:id/git/diff?path=&scope=task|working|master（§2.4.1）。
// ref/untracked 参数已废除：未跟踪文件旧侧天然不存在。scope 缺失/非法 → invalid_input。
func (s *Server) handleGitDiff(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	d, err := s.tasks.GitDiff(r.Context(), taskID, r.URL.Query().Get("scope"), r.URL.Query().Get("path"))
	if err != nil {
		writeApiError(w, mapTaskErr(err))
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(d)
}

// gitDiscardReq POST /git/discard 请求体（§2.4.1）。
type gitDiscardReq struct {
	Path  string `json:"path"`
	Scope string `json:"scope"`
}

// handleGitDiscard POST /api/v1/tasks/:id/git/discard（§4）。成功 200 {mode, clearedAnnotations}。
func (s *Server) handleGitDiscard(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	var req gitDiscardReq
	if err := decodeJSON(r, &req); err != nil {
		writeApiError(w, err)
		return
	}
	res, err := s.tasks.GitDiscard(r.Context(), taskID, req.Scope, req.Path)
	if err != nil {
		writeApiError(w, mapTaskErr(err))
		return
	}
	writeJSONBody(w, http.StatusOK, res)
}

// reviewIgnoreDTO 项目屏蔽规则请求/响应体（契约 §2.5.3）。
type reviewIgnoreDTO struct {
	Patterns []string `json:"patterns"`
}

// handleReviewIgnoreGet GET /api/v1/projects/{id}/review-ignore。
func (s *Server) handleReviewIgnoreGet(w http.ResponseWriter, r *http.Request) {
	patterns, err := s.tasks.GetReviewIgnorePatterns(r.Context(), r.PathValue("id"))
	if err != nil {
		writeApiError(w, mapTaskErr(err))
		return
	}
	writeJSONBody(w, http.StatusOK, reviewIgnoreDTO{Patterns: patterns})
}

// handleReviewIgnorePut PUT /api/v1/projects/{id}/review-ignore：整体替换，逐行校验。
func (s *Server) handleReviewIgnorePut(w http.ResponseWriter, r *http.Request) {
	var req reviewIgnoreDTO
	if err := decodeJSON(r, &req); err != nil {
		writeApiError(w, err)
		return
	}
	patterns, err := s.tasks.SetReviewIgnorePatterns(r.Context(), r.PathValue("id"), req.Patterns)
	if err != nil {
		writeApiError(w, mapTaskErr(err))
		return
	}
	writeJSONBody(w, http.StatusOK, reviewIgnoreDTO{Patterns: patterns})
}

// humanOpDTO 人类改动待同步项（契约 §2.4.1）。diffstat 无法计算时为空串。
type humanOpDTO struct {
	Path        string `json:"path"`
	OpType      string `json:"opType"`
	DiscardMode string `json:"discardMode"`
	Diffstat    string `json:"diffstat"`
	UpdatedAt   int64  `json:"updatedAt"`
}

// handleHumanOpsList GET /api/v1/tasks/{id}/git/human-ops（§5.4，独立端点）。
func (s *Server) handleHumanOpsList(w http.ResponseWriter, r *http.Request) {
	ops, err := s.diffreview.ListHumanOps(r.Context(), r.PathValue("id"))
	if err != nil {
		writeApiError(w, mapDiffReviewErr(err))
		return
	}
	out := make([]humanOpDTO, 0, len(ops))
	for _, op := range ops {
		out = append(out, humanOpDTO{
			Path:        op.Path,
			OpType:      op.OpType,
			DiscardMode: op.DiscardMode,
			Diffstat:    op.Diffstat,
			UpdatedAt:   op.UpdatedAt,
		})
	}
	writeJSONBody(w, http.StatusOK, map[string]any{"ops": out})
}

// humanOpsClearReq DELETE /git/human-ops 可选请求体；缺失或 paths 为空 = 清空全部。
type humanOpsClearReq struct {
	Paths []string `json:"paths"`
}

// handleHumanOpsClear DELETE /api/v1/tasks/{id}/git/human-ops（忽略，不推送 AI）。204。
func (s *Server) handleHumanOpsClear(w http.ResponseWriter, r *http.Request) {
	var req humanOpsClearReq
	if r.Body != nil {
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil && !errors.Is(err, io.EOF) {
			writeApiError(w, NewError(CodeInvalidInput, "invalid JSON body"))
			return
		}
	}
	if err := s.diffreview.ClearHumanOps(r.Context(), r.PathValue("id"), req.Paths); err != nil {
		writeApiError(w, mapDiffReviewErr(err))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleGitCommit POST /api/v1/tasks/:id/git/commit（低频兜底保留）。
// body: {"message","paths"}；空 paths=全部。git 错误原样透传 stderr。
func (s *Server) handleGitCommit(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	var req gitCommitReq
	if err := decodeJSON(r, &req); err != nil {
		writeApiError(w, err)
		return
	}
	if err := s.tasks.GitCommit(r.Context(), taskID, req.Message, req.Paths); err != nil {
		writeApiError(w, mapTaskErr(err))
		return
	}
	w.WriteHeader(http.StatusOK)
}

// handleGitPush POST /api/v1/tasks/:id/git/push。执行 git push -u origin <branch>，MUST NOT force-push。
func (s *Server) handleGitPush(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	if err := s.tasks.GitPush(r.Context(), taskID); err != nil {
		writeApiError(w, mapTaskErr(err))
		return
	}
	w.WriteHeader(http.StatusOK)
}

// handleGitFileRead GET /api/v1/tasks/{id}/git/file?path=（diff-review-workbench D8/D5）。
// 返回文件编辑读取判别联合：editable=true（content/baseHash/lineEnding/hasBom/mode）或
// editable=false（reasonCode/reason，reasonCode 七值枚举）。domain 校验与判定链在 service。
func (s *Server) handleGitFileRead(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	path := r.URL.Query().Get("path")
	res, err := s.diffreview.ReadFile(r.Context(), taskID, path)
	if err != nil {
		writeApiError(w, mapDiffReviewErr(err))
		return
	}
	if res.Editable {
		writeJSONBody(w, http.StatusOK, fileEditEditableDTO{
			Editable:   true,
			Content:    res.Content,
			BaseHash:   res.BaseHash,
			LineEnding: string(res.LineEnding),
			HasBom:     res.HasBOM,
			Mode:       res.Mode,
		})
		return
	}
	writeJSONBody(w, http.StatusOK, fileEditNotEditableDTO{
		Editable:   false,
		ReasonCode: string(res.ReasonCode),
		Reason:     res.Reason,
	})
}

// handleGitFileWrite POST /api/v1/tasks/{id}/git/file（独占 wire 上限 4MiB，D8）。
// 解码成功后调用 service.WriteFile（领域格式校验 + 冲突检查 + 写盘 + 人类改动记账）。
func (s *Server) handleGitFileWrite(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	var req fileEditWriteReq
	if ae := decodeBoundedJSON(r, &req, gitFileWriteMaxBytes); ae != nil {
		writeApiError(w, ae)
		return
	}
	res, err := s.diffreview.WriteFile(r.Context(), taskID, diffreview.FileEditWriteRequest{
		Path:       req.Path,
		Content:    req.Content,
		BaseHash:   req.BaseHash,
		LineEnding: diffreview.LineEnding(req.LineEnding),
		BaseMode:   req.BaseMode,
	})
	if err != nil {
		writeApiError(w, mapDiffReviewErr(err))
		return
	}
	writeJSONBody(w, http.StatusOK, fileEditWriteResp{BaseHash: res.BaseHash})
}
