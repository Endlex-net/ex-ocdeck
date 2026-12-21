// Package api review_ignore_config.go 实现 GET/PUT /api/v1/config/review-ignore（全局文件屏蔽规则，契约 §2.5 扩展：
// 与项目级规则 GET/PUT /api/v1/projects/{id}/review-ignore 取并集生效；镜像 branch_prefix_config.go）。
package api

import (
	"net/http"
	"ocdeck/internal/infrastructure/reviewignore"
)

func (s *Server) SetReviewIgnoreStore(store *reviewignore.Store) {
	s.reviewIgnoreCfg = store
}

func (s *Server) registerReviewIgnoreRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/config/review-ignore", s.handleGetReviewIgnoreConfig)
	mux.HandleFunc("PUT /api/v1/config/review-ignore", s.handlePutReviewIgnoreConfig)
}

// handleGetReviewIgnoreConfig GET /api/v1/config/review-ignore → {"patterns":[...]}。
func (s *Server) handleGetReviewIgnoreConfig(w http.ResponseWriter, r *http.Request) {
	writeJSONBody(w, http.StatusOK, reviewIgnoreDTO{Patterns: s.reviewIgnoreCfg.Patterns()})
}

// handlePutReviewIgnoreConfig PUT /api/v1/config/review-ignore：整体替换，逐行校验（非法 → 422）。
func (s *Server) handlePutReviewIgnoreConfig(w http.ResponseWriter, r *http.Request) {
	var req reviewIgnoreDTO
	if err := decodeJSON(r, &req); err != nil {
		writeApiError(w, err)
		return
	}
	// 先行校验以区分 422（输入非法）与 500（写盘失败）；Put 内部同参数复验。
	if _, err := reviewignore.Normalize(req.Patterns); err != nil {
		writeApiError(w, NewError(CodeInvalidInput, err.Error()))
		return
	}
	patterns, err := s.reviewIgnoreCfg.Put(req.Patterns)
	if err != nil {
		writeApiError(w, NewError(CodeInternal, "save review ignore config failed"))
		return
	}
	writeJSONBody(w, http.StatusOK, reviewIgnoreDTO{Patterns: patterns})
}
