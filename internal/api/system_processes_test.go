package api

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"ocdeck/internal/infrastructure/lsp"
	"ocdeck/internal/infrastructure/procmon"
	storepkg "ocdeck/internal/infrastructure/store"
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
		{PID: 0, RSSBytes: 9 << 20, CPUPercent: 0.0, Args: "kernel_task"}, // pid 0 不得因 servePID 未设而误判
		{PID: self, RSSBytes: 1 << 20, CPUPercent: 0.5, Args: "/bin/ocdeck-server"},
		{PID: goplsPID, RSSBytes: 2 << 20, CPUPercent: 1.0, Args: "gopls serve"},
		{PID: 400, RSSBytes: 3 << 20, CPUPercent: 2.0, Args: "opencode serve --port 4096 --hostname 127.0.0.1"},
		{PID: 401, RSSBytes: 4 << 20, CPUPercent: 0.1, Args: "opencode --server http://127.0.0.1:4096 --session ses_x"},
		{PID: 402, RSSBytes: 5 << 20, CPUPercent: 0.0, Args: "vim opencode.go"},
		{PID: 403, RSSBytes: 6 << 20, CPUPercent: 0.0, Args: "opencode serve --service"},
		{PID: 404, RSSBytes: 7 << 20, CPUPercent: 0.0, Args: "opencode"},
	}

	got := buildSystemProcesses(self, lspProcs, rows, true, 0)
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

func TestBuildSystemProcessesExcludesUserOpencode(t *testing.T) {
	rows := []procmon.Row{
		{PID: 402, Args: "vim opencode.go"},
		{PID: 403, Args: "opencode serve --service"},
		{PID: 404, Args: "opencode"},
		{PID: 405, Args: "opencode-pty daemon --port 4096 --hostname 127.0.0.1"},
		{PID: 406, Args: "/usr/local/bin/omm-gateway serve --port 4096 --hostname 127.0.0.1"},
	}
	got := buildSystemProcesses(100, nil, rows, true, 0)
	if len(got) != 1 || got[0].Category != procCategorySelf {
		t.Fatalf("processes = %+v, want self only", got)
	}
}

func TestBuildSystemProcessesServePIDAttribution(t *testing.T) {
	rows := []procmon.Row{
		{PID: 500, RSSBytes: 1 << 20, Args: "/usr/local/libexec/serve-wrapper --flag"},                 // 签名不符，但为 DB 已验证 pid
		{PID: 501, RSSBytes: 2 << 20, Args: "opencode serve --service"},                                // 用户自有，pid 不在 DB
		{PID: 502, RSSBytes: 3 << 20, Args: "opencode serve --port 4097 --hostname 127.0.0.1"},         // 签名符合，pid 与 DB 不同（v1/多实例）
		{PID: 503, RSSBytes: 4 << 20, Args: "opencode --server http://127.0.0.1:4096 --session ses_y"}, // DB pid 命中但签名为 cli：角色保持 cli
	}
	got := buildSystemProcesses(100, nil, rows, true, 500)
	if len(got) != 4 {
		t.Fatalf("processes = %+v, want self + 3 opencode", got)
	}
	want := map[int]string{500: "opencode service", 502: "opencode service", 503: "opencode cli"}
	for _, p := range got[1:] {
		if name, ok := want[p.PID]; !ok || p.Name != name || p.Category != procCategoryOpencode {
			t.Fatalf("process = %+v, want one of %v", p, want)
		}
	}
}

func TestBuildSystemProcessesPSFailureKeepsSelfAndLSPUnavailable(t *testing.T) {
	lspProcs := []lsp.ProcessInfo{{PID: 200, Root: "/wt/a"}}
	got := buildSystemProcesses(100, lspProcs, nil, false, 0)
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

type fakeProviderRuntime struct {
	rec      storepkg.ProviderRuntimeRecord
	ok       bool
	err      error
	provider string
	instance string
}

func (f *fakeProviderRuntime) GetProviderRuntime(_ context.Context, providerID, instanceID string) (storepkg.ProviderRuntimeRecord, bool, error) {
	f.provider, f.instance = providerID, instanceID
	return f.rec, f.ok, f.err
}

func TestVerifiedServePID(t *testing.T) {
	cases := []struct {
		name string
		rt   providerRuntimeReader
		want int
	}{
		{"not injected degrades", nil, 0},
		{"no record", &fakeProviderRuntime{}, 0},
		{"starting pid null", &fakeProviderRuntime{ok: true}, 0},
		{"read error degrades", &fakeProviderRuntime{err: errors.New("db busy")}, 0},
		{"verified pid", &fakeProviderRuntime{ok: true, rec: storepkg.ProviderRuntimeRecord{PID: sql.NullInt64{Int64: 64718, Valid: true}}}, 64718},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s := &Server{providerRuntime: c.rt}
			if got := s.verifiedServePID(context.Background()); got != c.want {
				t.Fatalf("verifiedServePID() = %d, want %d", got, c.want)
			}
			if f, ok := c.rt.(*fakeProviderRuntime); ok && (f.provider != storepkg.ProviderIDV2 || f.instance != storepkg.ProviderInstanceV2Default) {
				t.Fatalf("queried (%q, %q), want v2 default instance", f.provider, f.instance)
			}
		})
	}
}
