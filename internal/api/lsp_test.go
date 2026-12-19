package api

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ocdeck/internal/application"
	"ocdeck/internal/infrastructure/lsp"
)

type lspFakeTasks struct {
	TaskBackend
	row application.TaskRow
	err error
}

func (f lspFakeTasks) Get(context.Context, string) (application.TaskRow, error) {
	return f.row, f.err
}

type lspFakeBackend struct {
	calls  int
	tokens lsp.TokensResult
	procs  []lsp.ProcessInfo
}

func (f *lspFakeBackend) SemanticTokens(context.Context, string, string, string) lsp.TokensResult {
	f.calls++
	return f.tokens
}

func (f *lspFakeBackend) Hover(context.Context, string, string, string, int, int) lsp.HoverResult {
	f.calls++
	return lsp.HoverResult{Status: lsp.StatusOK}
}

func (f *lspFakeBackend) ProcessSnapshot() []lsp.ProcessInfo {
	return f.procs
}

func serveLSP(t *testing.T, s *Server, url string) *httptest.ResponseRecorder {
	t.Helper()
	mux := http.NewServeMux()
	s.registerLSPRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, url, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET %s status = %d, want 200 (fail-open)", url, rec.Code)
	}
	return rec
}

func TestLSPSemanticTokensEscapingPathUnsupportedWithoutProbing(t *testing.T) {
	backend := &lspFakeBackend{}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	rec := serveLSP(t, s, "/api/v1/tasks/t1/lsp/semantic-tokens?path=../secret.go")
	if backend.calls != 0 {
		t.Fatalf("backend called %d times for escaping path", backend.calls)
	}
	body := rec.Body.String()
	if !strings.Contains(body, `"status":"unsupported"`) || !strings.Contains(body, `"legend":[]`) || !strings.Contains(body, `"data":[]`) {
		t.Fatalf("body = %s, want unsupported with empty legend/data arrays", body)
	}
}

func TestLSPSemanticTokensNilServiceUnavailable(t *testing.T) {
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}}
	rec := serveLSP(t, s, "/api/v1/tasks/t1/lsp/semantic-tokens?path=a.go")
	if !strings.Contains(rec.Body.String(), `"status":"unavailable"`) {
		t.Fatalf("body = %s, want unavailable", rec.Body.String())
	}
}

func TestLSPSemanticTokensTaskLookupFailureFailOpen(t *testing.T) {
	backend := &lspFakeBackend{}
	s := &Server{tasks: lspFakeTasks{err: errors.New("db down")}, lsp: backend}
	rec := serveLSP(t, s, "/api/v1/tasks/t1/lsp/semantic-tokens?path=a.go")
	if backend.calls != 0 || !strings.Contains(rec.Body.String(), `"status":"unavailable"`) {
		t.Fatalf("calls=%d body=%s; lookup failure must fail-open unavailable", backend.calls, rec.Body.String())
	}
}

func TestLSPSemanticTokensPassthrough(t *testing.T) {
	backend := &lspFakeBackend{tokens: lsp.TokensResult{
		Status:      lsp.StatusOK,
		ContentHash: strings.Repeat("a", 64),
		Legend:      []string{"funcDecl"},
		Data:        []uint32{0, 0, 4, 0},
	}}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	rec := serveLSP(t, s, "/api/v1/tasks/t1/lsp/semantic-tokens?path=a.go")
	body := rec.Body.String()
	if !strings.Contains(body, `"status":"ok"`) || !strings.Contains(body, `"data":[0,0,4,0]`) {
		t.Fatalf("body = %s, want ok passthrough", body)
	}
}

func TestLSPHoverInvalidPositionUnsupported(t *testing.T) {
	backend := &lspFakeBackend{}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	rec := serveLSP(t, s, "/api/v1/tasks/t1/lsp/hover?path=a.go&line=1&character=-1")
	if backend.calls != 0 || !strings.Contains(rec.Body.String(), `"status":"unsupported"`) {
		t.Fatalf("calls=%d body=%s; negative character must be unsupported", backend.calls, rec.Body.String())
	}
}
