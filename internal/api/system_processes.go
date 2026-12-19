package api

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"ocdeck/internal/infrastructure/lsp"
	"ocdeck/internal/infrastructure/procmon"
	storepkg "ocdeck/internal/infrastructure/store"
	"os"
	"path/filepath"
	"time"
)

// providerRuntimeReader 读取 v2 共享 serve 的实例记录（*store.DB 满足）。
type providerRuntimeReader interface {
	GetProviderRuntime(ctx context.Context, providerID, instanceID string) (rec storepkg.ProviderRuntimeRecord, ok bool, err error)
}

// systemPSTimeout 限定单次全量 ps 采集；超时按 ps 失败降级，避免轮询挂起。
const systemPSTimeout = 2 * time.Second

const (
	procCategorySelf     = "self"
	procCategoryLSP      = "lsp"
	procCategoryOpencode = "opencode"

	procStatusRunning     = "running"
	procStatusUnavailable = "unavailable"
)

type systemProcessDTO struct {
	Name       string  `json:"name"`
	Category   string  `json:"category"`
	PID        int     `json:"pid"`
	RSSBytes   int64   `json:"rssBytes"`
	CPUPercent float64 `json:"cpuPercent"`
	Status     string  `json:"status"`
}

type systemProcessesDTO struct {
	Processes   []systemProcessDTO `json:"processes"`
	CollectedAt int64              `json:"collectedAt"`
}

// registerSystemRoutes 注册系统进程资源监控端点（只读，不加任务锁，不依赖 git）。
func (s *Server) registerSystemRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/system/processes", s.handleSystemProcesses)
}

func (s *Server) handleSystemProcesses(w http.ResponseWriter, r *http.Request) {
	var lspProcs []lsp.ProcessInfo
	if s.lsp != nil {
		lspProcs = s.lsp.ProcessSnapshot()
	}
	ctx, cancel := context.WithTimeout(r.Context(), systemPSTimeout)
	defer cancel()
	rows, err := procmon.Scan(ctx)
	if err != nil {
		log.Printf("system processes: %v (degraded)", err)
	}
	writeJSONBody(w, http.StatusOK, systemProcessesDTO{
		Processes:   buildSystemProcesses(os.Getpid(), lspProcs, rows, err == nil, s.verifiedServePID(r.Context())),
		CollectedAt: time.Now().Unix(),
	})
}

// verifiedServePID 返回 provider_runtime 中已验证的 v2 共享 serve pid；无记录、pid 为 NULL、
// 未注入或读取失败时返回 0（退化为仅按命令行签名判定）。
func (s *Server) verifiedServePID(ctx context.Context) int {
	if s.providerRuntime == nil {
		return 0
	}
	rec, ok, err := s.providerRuntime.GetProviderRuntime(ctx, storepkg.ProviderIDV2, storepkg.ProviderInstanceV2Default)
	if err != nil {
		log.Printf("system processes: provider runtime: %v (degraded)", err)
		return 0
	}
	if !ok || !rec.PID.Valid {
		return 0
	}
	return int(rec.PID.Int64)
}

// buildSystemProcesses 组装 self / lsp / opencode 三类条目。psOK 为 false（ps 整体失败）时，
// self 与已知 lsp 以 unavailable 保留，无 opencode 条目；psOK 为 true 时，已不在 ps 输出中的
// lsp 进程视为已退出，跳过。opencode 条目仅含 ocdeck 托管进程：命令行签名命中（procmon.OpencodeRole），
// 或 pid 等于 provider_runtime 已验证的 servePID（签名边缘兜底；servePID=0 表示无）。
func buildSystemProcesses(self int, lspProcs []lsp.ProcessInfo, rows []procmon.Row, psOK bool, servePID int) []systemProcessDTO {
	pid2Row := make(map[int]procmon.Row, len(rows))
	for _, row := range rows {
		pid2Row[row.PID] = row
	}
	selfRow, selfOK := pid2Row[self]
	out := []systemProcessDTO{newSystemProcess("ocdeck-server", procCategorySelf, self, selfRow, selfOK)}
	for _, p := range lspProcs {
		row, ok := pid2Row[p.PID]
		if !ok && psOK {
			continue
		}
		name := fmt.Sprintf("gopls (%s)", filepath.Base(p.Root))
		out = append(out, newSystemProcess(name, procCategoryLSP, p.PID, row, ok))
	}
	for _, row := range rows {
		role, ok := procmon.OpencodeRole(row.Args)
		if !ok && servePID > 0 && row.PID == servePID {
			role, ok = procmon.RoleService, true
		}
		if !ok {
			continue
		}
		out = append(out, newSystemProcess("opencode "+role, procCategoryOpencode, row.PID, row, true))
	}
	return out
}

func newSystemProcess(name, category string, pid int, row procmon.Row, sampled bool) systemProcessDTO {
	if !sampled {
		return systemProcessDTO{Name: name, Category: category, PID: pid, Status: procStatusUnavailable}
	}
	return systemProcessDTO{
		Name:       name,
		Category:   category,
		PID:        pid,
		RSSBytes:   row.RSSBytes,
		CPUPercent: row.CPUPercent,
		Status:     procStatusRunning,
	}
}
