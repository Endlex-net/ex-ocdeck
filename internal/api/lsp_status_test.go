package api

import (
	"errors"
	"strings"
	"testing"

	"ocdeck/internal/application"
	"ocdeck/internal/infrastructure/lsp"
)

func TestLSPStatusPassthroughReadyWithoutDetail(t *testing.T) {
	backend := &lspFakeBackend{state: lsp.ServerStatusResult{State: lsp.ServerReady}}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	body := serveLSP(t, s, "/api/v1/tasks/t1/lsp/status").Body.String()
	if !strings.Contains(body, `"status":"ready"`) || strings.Contains(body, `"detail"`) || strings.Contains(body, `"installHint"`) {
		t.Fatalf("body = %s, want ready without detail/installHint", body)
	}
}

func TestLSPStatusUnavailableCarriesInstallHint(t *testing.T) {
	backend := &lspFakeBackend{state: lsp.ServerStatusResult{State: lsp.ServerUnavailable, Detail: "gopls 未安装", InstallHint: "go install golang.org/x/tools/gopls@latest"}}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	body := serveLSP(t, s, "/api/v1/tasks/t1/lsp/status").Body.String()
	if !strings.Contains(body, `"status":"unavailable"`) || !strings.Contains(body, `"detail":"gopls 未安装"`) || !strings.Contains(body, `"installHint":"go install golang.org/x/tools/gopls@latest"`) {
		t.Fatalf("body = %s, want unavailable with detail and installHint", body)
	}
}

func TestLSPStatusNilServiceUnavailable(t *testing.T) {
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}}
	body := serveLSP(t, s, "/api/v1/tasks/t1/lsp/status").Body.String()
	if !strings.Contains(body, `"status":"unavailable"`) {
		t.Fatalf("body = %s, want unavailable", body)
	}
}

func TestLSPStatusTaskLookupFailureFailOpen(t *testing.T) {
	backend := &lspFakeBackend{}
	s := &Server{tasks: lspFakeTasks{err: errors.New("db down")}, lsp: backend}
	body := serveLSP(t, s, "/api/v1/tasks/t1/lsp/status").Body.String()
	if backend.calls != 0 || !strings.Contains(body, `"status":"unavailable"`) {
		t.Fatalf("calls=%d body=%s; lookup failure must fail-open unavailable", backend.calls, body)
	}
}

func TestLSPNavigateHoverPassthrough(t *testing.T) {
	backend := &lspFakeBackend{nav: lsp.NavigateResult{Status: lsp.StatusOK, Kind: lsp.KindDefinition, HoverText: "func Println(a ...any)"}}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	body := serveLSP(t, s, "/api/v1/tasks/t1/lsp/navigate?path=a.go&line=1&character=1").Body.String()
	if !strings.Contains(body, `"hover":{"contents":"func Println(a ...any)"}`) {
		t.Fatalf("body = %s, want hover contents passthrough", body)
	}
}

func TestLSPNavigateHoverOmittedWhenEmpty(t *testing.T) {
	backend := &lspFakeBackend{nav: lsp.NavigateResult{Status: lsp.StatusOK, Kind: lsp.KindDefinition}}
	s := &Server{tasks: lspFakeTasks{row: application.TaskRow{WorktreePath: "/wt"}}, lsp: backend}
	body := serveLSP(t, s, "/api/v1/tasks/t1/lsp/navigate?path=a.go&line=1&character=1").Body.String()
	if strings.Contains(body, `"hover"`) {
		t.Fatalf("body = %s, want hover omitted when empty", body)
	}
}
