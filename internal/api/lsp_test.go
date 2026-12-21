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
	nav    lsp.NavigateResult
	state  lsp.ServerStatusResult
	gotOpt lsp.NavigateOptions
}

func (f *lspFakeBackend) ServerStatus(string) lsp.ServerStatusResult {
	f.calls++
	return f.state
}

func (f *lspFakeBackend) Navigate(_ context.Context, _, _, _ string, _, _ int, opt lsp.NavigateOptions) lsp.NavigateResult {
	f.calls++
	f.gotOpt = opt
	return f.nav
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

func TestLSPNavigateEscapingPathUnsupportedWithoutProbing(t *testing.T) {
	backend := &lspFakeBackend{}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	rec := serveLSP(t, s, "/api/v1/tasks/t1/lsp/navigate?path=../secret.go&line=1&character=1")
	body := rec.Body.String()
	if backend.calls != 0 || !strings.Contains(body, `"status":"unsupported"`) || !strings.Contains(body, `"references":[]`) {
		t.Fatalf("calls=%d body=%s; escaping path must be unsupported with empty references", backend.calls, body)
	}
}

func TestLSPNavigateInvalidPositionUnsupported(t *testing.T) {
	backend := &lspFakeBackend{}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	rec := serveLSP(t, s, "/api/v1/tasks/t1/lsp/navigate?path=a.go&line=1&character=-1")
	if backend.calls != 0 || !strings.Contains(rec.Body.String(), `"status":"unsupported"`) {
		t.Fatalf("calls=%d body=%s; negative character must be unsupported", backend.calls, rec.Body.String())
	}
}

func TestLSPNavigateNilServiceUnavailable(t *testing.T) {
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}}
	rec := serveLSP(t, s, "/api/v1/tasks/t1/lsp/navigate?path=a.go&line=1&character=1")
	if !strings.Contains(rec.Body.String(), `"status":"unavailable"`) {
		t.Fatalf("body = %s, want unavailable", rec.Body.String())
	}
}

func TestLSPNavigatePassthroughReferencesWithIncludeTests(t *testing.T) {
	backend := &lspFakeBackend{nav: lsp.NavigateResult{
		Status:            lsp.StatusOK,
		Kind:              lsp.KindReferences,
		Target:            &lsp.Location{Path: "a.go", Line: 2, Character: 5, Preview: "func F() {}"},
		References:        []lsp.Location{{Path: "b.go", Line: 4, Character: 27, Preview: "x := F()"}, {External: true, ExternalPath: "/goroot/fmt/print.go"}},
		ExcludedTestCount: 3,
		Truncated:         true,
	}}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	rec := serveLSP(t, s, "/api/v1/tasks/t1/lsp/navigate?path=a.go&line=2&character=6&includeTests=1")
	if !backend.gotOpt.KeepTests || !backend.gotOpt.KeepGenerated {
		t.Fatalf("includeTests=1 not forwarded to backend: %+v", backend.gotOpt)
	}
	body := rec.Body.String()
	for _, want := range []string{
		`"status":"ok"`,
		`"kind":"references"`,
		`"target":{"path":"a.go","line":2,"character":5,"external":false,"externalPath":"","preview":"func F() {}"}`,
		`{"path":"b.go","line":4,"character":27,"external":false,"externalPath":"","preview":"x := F()"}`,
		`{"path":"","line":0,"character":0,"external":true,"externalPath":"/goroot/fmt/print.go","preview":""}`,
		`"excludedTestCount":3`,
		`"truncated":true`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("body = %s, missing %s", body, want)
		}
	}
}

func TestLSPNavigateDefaultFiltersTests(t *testing.T) {
	backend := &lspFakeBackend{nav: lsp.NavigateResult{Status: lsp.StatusOK, Kind: lsp.KindDefinition}}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	serveLSP(t, s, "/api/v1/tasks/t1/lsp/navigate?path=a.go&line=1&character=1")
	if backend.gotOpt.KeepTests || backend.gotOpt.KeepGenerated {
		t.Fatalf("defaults must filter tests and generated files: %+v", backend.gotOpt)
	}
}

// includeGenerated 缺省跟随 includeTests；"1"/"0" 显式覆盖。
func TestLSPNavigateIncludeGeneratedTriState(t *testing.T) {
	cases := []struct {
		query string
		want  lsp.NavigateOptions
	}{
		{"", lsp.NavigateOptions{}},
		{"&includeTests=1", lsp.NavigateOptions{KeepTests: true, KeepGenerated: true}},
		{"&includeTests=1&includeGenerated=0", lsp.NavigateOptions{KeepTests: true}},
		{"&includeGenerated=1", lsp.NavigateOptions{KeepGenerated: true}},
		{"&includeGenerated=bogus", lsp.NavigateOptions{}},
	}
	for _, c := range cases {
		backend := &lspFakeBackend{nav: lsp.NavigateResult{Status: lsp.StatusOK, Kind: lsp.KindDefinition}}
		s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
		serveLSP(t, s, "/api/v1/tasks/t1/lsp/navigate?path=a.go&line=1&character=1"+c.query)
		if backend.gotOpt != c.want {
			t.Fatalf("query %q: opt = %+v, want %+v", c.query, backend.gotOpt, c.want)
		}
	}
}

func TestLSPNavigateUsageAndGeneratedFieldsSerialized(t *testing.T) {
	backend := &lspFakeBackend{nav: lsp.NavigateResult{
		Status:                 lsp.StatusOK,
		Kind:                   lsp.KindReferences,
		SymbolKind:             "method",
		Target:                 &lsp.Location{Path: "a.go", Line: 2, Character: 5},
		References:             []lsp.Location{{Path: "b.go", Line: 4, Character: 3, UsageKind: "call", Generated: true}},
		ExcludedGeneratedCount: 2,
	}}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	body := serveLSP(t, s, "/api/v1/tasks/t1/lsp/navigate?path=a.go&line=2&character=6").Body.String()
	for _, want := range []string{
		`"symbolKind":"method"`,
		`"excludedGeneratedCount":2`,
		`{"path":"b.go","line":4,"character":3,"external":false,"externalPath":"","preview":"","usageKind":"call","generated":true}`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("body = %s, missing %s", body, want)
		}
	}
}

func TestLSPNavigateNoDefinitionNullTarget(t *testing.T) {
	backend := &lspFakeBackend{nav: lsp.NavigateResult{Status: lsp.StatusOK, Kind: lsp.KindDefinition}}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	body := serveLSP(t, s, "/api/v1/tasks/t1/lsp/navigate?path=a.go&line=1&character=1").Body.String()
	if !strings.Contains(body, `"target":null`) || !strings.Contains(body, `"references":[]`) {
		t.Fatalf("body = %s, want null target and empty references", body)
	}
}
