package api

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"ocdeck/internal/infrastructure/lsp"
	"ocdeck/internal/infrastructure/procmon"
	"os"
	"path/filepath"
	"time"
)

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
		Processes:   buildSystemProcesses(os.Getpid(), lspProcs, rows, err == nil),
		CollectedAt: time.Now().Unix(),
	})
}

// buildSystemProcesses 组装 self / lsp / opencode 三类条目。psOK 为 false（ps 整体失败）时，
// self 与已知 lsp 以 unavailable 保留，无 opencode 条目；psOK 为 true 时，已不在 ps 输出中的
// lsp 进程视为已退出，跳过。
func buildSystemProcesses(self int, lspProcs []lsp.ProcessInfo, rows []procmon.Row, psOK bool) []systemProcessDTO {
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
