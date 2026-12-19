package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ocdeck/internal/infrastructure/lsp"
	"ocdeck/internal/infrastructure/procmon"
)

func findSystemProcess(t *testing.T, procs []systemProcessDTO, name string) systemProcessDTO {
	t.Helper()
	for _, p := range procs {
		if p.Name == name {
			return p
		}
	}
	t.Fatalf("process %q not found in %+v", name, procs)
	return systemProcessDTO{}
}

func TestBuildSystemProcessesThreeCategories(t *testing.T) {
	const self, goplsPID, exitedPID = 100, 200, 300
	lspProcs := []lsp.ProcessInfo{
		{PID: goplsPID, Root: "/wt/ocdeck"},
		{PID: exitedPID, Root: "/wt/gone"}, // ps 成功但已不在输出中：视为已退出，跳过
	}
	rows := []procmon.Row{
		{PID: self, RSSBytes: 1 << 20, CPUPercent: 0.5, Args: "/bin/ocdeck-server"},
		{PID: goplsPID, RSSBytes: 2 << 20, CPUPercent: 1.0, Args: "gopls serve"},
		{PID: 400, RSSBytes: 3 << 20, CPUPercent: 2.0, Args: "opencode serve --port 4096"},
		{PID: 401, RSSBytes: 4 << 20, CPUPercent: 0.1, Args: "opencode"},
		{PID: 402, RSSBytes: 5 << 20, CPUPercent: 0.0, Args: "vim opencode.go"},
	}

	got := buildSystemProcesses(self, lspProcs, rows, true)
	if len(got) != 4 {
		t.Fatalf("processes = %+v, want 4 (self, gopls, opencode service, opencode cli)", got)
	}
	if got[0].Category != procCategorySelf || got[0].PID != self || got[0].Status != procStatusRunning || got[0].RSSBytes != 1<<20 {
		t.Fatalf("self = %+v", got[0])
	}
	gopls := findSystemProcess(t, got, "gopls (ocdeck)")
	if gopls.Category != procCategoryLSP || gopls.PID != goplsPID || gopls.RSSBytes != 2<<20 || gopls.CPUPercent != 1.0 || gopls.Status != procStatusRunning {
		t.Fatalf("gopls = %+v", gopls)
	}
	svc := findSystemProcess(t, got, "opencode service")
	if svc.Category != procCategoryOpencode || svc.PID != 400 || svc.RSSBytes != 3<<20 {
		t.Fatalf("opencode service = %+v", svc)
	}
	cli := findSystemProcess(t, got, "opencode cli")
	if cli.Category != procCategoryOpencode || cli.PID != 401 {
		t.Fatalf("opencode cli = %+v", cli)
	}
}

func TestBuildSystemProcessesPSFailureKeepsSelfAndLSPUnavailable(t *testing.T) {
	lspProcs := []lsp.ProcessInfo{{PID: 200, Root: "/wt/a"}}
	got := buildSystemProcesses(100, lspProcs, nil, false)
	if len(got) != 2 {
		t.Fatalf("processes = %+v, want self + gopls only", got)
	}
	for _, p := range got {
		if p.Status != procStatusUnavailable || p.RSSBytes != 0 || p.CPUPercent != 0 {
			t.Fatalf("process %+v, want unavailable with zero metrics", p)
		}
	}
	if got[1].Name != "gopls (a)" || got[1].Category != procCategoryLSP {
		t.Fatalf("gopls = %+v", got[1])
	}
}

func TestSystemProcessesJSONShape(t *testing.T) {
	body, err := json.Marshal(systemProcessesDTO{
		Processes:   []systemProcessDTO{{Name: "ocdeck-server", Category: procCategorySelf, PID: 1, RSSBytes: 2, CPUPercent: 0.5, Status: procStatusRunning}},
		CollectedAt: 1700000000,
	})
	if err != nil {
		t.Fatal(err)
	}
	var raw struct {
		Processes []map[string]any `json:"processes"`
		Collected any              `json:"collectedAt"`
	}
	if err := json.Unmarshal(body, &raw); err != nil {
		t.Fatal(err)
	}
	if len(raw.Processes) != 1 {
		t.Fatalf("processes = %s", body)
	}
	for _, key := range []string{"name", "category", "pid", "rssBytes", "cpuPercent", "status"} {
		if _, ok := raw.Processes[0][key]; !ok {
			t.Fatalf("process missing key %q: %s", key, body)
		}
	}
	if raw.Collected != float64(1700000000) {
		t.Fatalf("collectedAt = %v, want unix seconds", raw.Collected)
	}
}

func TestHandleSystemProcessesEndpoint(t *testing.T) {
	// gopls pid 取不存在的大值：真实 ps 中必然缺席，应视为已退出而跳过。
	s := &Server{lsp: &lspFakeBackend{procs: []lsp.ProcessInfo{{PID: 2147483646, Root: "/wt/x"}}}}
	mux := http.NewServeMux()
	s.registerSystemRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/system/processes", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	body := rec.Body.String()
	if !strings.Contains(body, `"category":"self"`) || !strings.Contains(body, `"name":"ocdeck-server"`) {
		t.Fatalf("body = %s, want self entry", body)
	}
	if strings.Contains(body, "gopls") {
		t.Fatalf("body = %s, exited gopls must be skipped", body)
	}
	if !strings.Contains(body, `"collectedAt":`) {
		t.Fatalf("body = %s, want collectedAt", body)
	}
}

func TestHandleSystemProcessesWithoutLSPService(t *testing.T) {
	s := &Server{}
	mux := http.NewServeMux()
	s.registerSystemRoutes(mux)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/system/processes", nil))
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), `"category":"lsp"`) {
		t.Fatalf("status = %d body = %s, want 200 without lsp entries", rec.Code, rec.Body.String())
	}
}
