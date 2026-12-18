package api

import (
	"errors"
	"net/http"
	"ocdeck/internal/application"
)

// gitReviewedPutReq PUT /git/reviewed 请求体（契约 §2.2）。scope ∈ task|working。
type gitReviewedPutReq struct {
	Scope               string `json:"scope"`
	Path                string `json:"path"`
	ExpectedFingerprint string `json:"expectedFingerprint"`
}

// gitReviewedBatchReq POST /git/reviewed/batch 请求体（契约 §2.2）。SkipOutdated 缺省为 true。
type gitReviewedBatchReq struct {
	Scope        string   `json:"scope"`
	Paths        []string `json:"paths"`
	SkipOutdated *bool    `json:"skipOutdated"`
}

// gitReviewedConflictBody PUT 409 响应：标准 error 信封外附带当前派生状态与指纹（契约 §2.2）。
type gitReviewedConflictBody struct {
	Error       errorBodyDetail `json:"error"`
	ReviewState string          `json:"reviewState"`
	Fingerprint string          `json:"fingerprint"`
}

// handleGitReviewedPut PUT /api/v1/tasks/:id/git/reviewed（diff reviewed 三态，契约 §2.2）。
// 指纹不一致 → 409 并携带当前 reviewState/fingerprint；其余错误沿用 operror 映射。
func (s *Server) handleGitReviewedPut(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	var req gitReviewedPutReq
	if err := decodeJSON(r, &req); err != nil {
		writeApiError(w, err)
		return
	}
	res, err := s.tasks.MarkGitReviewed(r.Context(), taskID, req.Scope, req.Path, req.ExpectedFingerprint)
	if err != nil {
		var conflict *application.GitReviewedConflictError
		if errors.As(err, &conflict) {
			writeJSONBody(w, http.StatusConflict, gitReviewedConflictBody{
				Error:       errorBodyDetail{Code: CodeConflict, Message: err.Error()},
				ReviewState: conflict.ReviewState,
				Fingerprint: conflict.Fingerprint,
			})
			return
		}
		writeApiError(w, mapTaskErr(err))
		return
	}
	writeJSONBody(w, http.StatusOK, res)
}

// handleGitReviewedDelete DELETE /api/v1/tasks/:id/git/reviewed?scope=&path=（取消盖章，无指纹）。
func (s *Server) handleGitReviewedDelete(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	scope := r.URL.Query().Get("scope")
	path := r.URL.Query().Get("path")
	if err := s.tasks.UnmarkGitReviewed(r.Context(), taskID, scope, path); err != nil {
		writeApiError(w, mapTaskErr(err))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleGitReviewedBatch POST /api/v1/tasks/:id/git/reviewed/batch（级联批量盖章，契约 §2.2）。
func (s *Server) handleGitReviewedBatch(w http.ResponseWriter, r *http.Request) {
	taskID := r.PathValue("id")
	var req gitReviewedBatchReq
	if err := decodeJSON(r, &req); err != nil {
		writeApiError(w, err)
		return
	}
	skipOutdated := true
	if req.SkipOutdated != nil {
		skipOutdated = *req.SkipOutdated
	}
	res, err := s.tasks.BatchMarkGitReviewed(r.Context(), taskID, req.Scope, req.Paths, skipOutdated)
	if err != nil {
		writeApiError(w, mapTaskErr(err))
		return
	}
	writeJSONBody(w, http.StatusOK, res)
}
