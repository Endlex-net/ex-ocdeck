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

// resourceSampleStore 读写进程资源时序采样（*store.DB 满足；New 中注入，nil 时不采样、stats 端点 503）。
type resourceSampleStore interface {
	RecordResourceSample(ctx context.Context, now int64, row storepkg.ResourceSampleRow) error
	ListResourceSampleBuckets(ctx context.Context, since int64) ([]storepkg.ResourceSampleBucket, error)
}

// systemPSTimeout 限定单次全量 ps 采集；超时按 ps 失败降级，避免轮询挂起。
const systemPSTimeout = 2 * time.Second

// systemProcessScan 为全量 ps 采集入口（生产为 procmon.Scan；测试替换以覆盖 ps 失败路径）。
var systemProcessScan = procmon.Scan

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
// 时序采样由后台采样器写入（system_processes_sampler.go），端点只读。
func (s *Server) registerSystemRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/system/processes", s.handleSystemProcesses)
	mux.HandleFunc("GET /api/v1/system/processes/stats", s.handleSystemProcessStats)
}

func (s *Server) handleSystemProcesses(w http.ResponseWriter, r *http.Request) {
	procs, err := s.collectSystemProcesses(r.Context())
	if err != nil {
		log.Printf("system processes: %v (degraded)", err)
	}
	writeJSONBody(w, http.StatusOK, systemProcessesDTO{
		Processes:   procs,
		CollectedAt: time.Now().Unix(),
	})
}

// collectSystemProcesses 为 handler 与后台采样器共用的单轮采集路径。ps 失败时返回降级条目与非 nil err，
// 由调用方决定记录或跳过；s.lsp 未注入时 lsp 条目为空。
func (s *Server) collectSystemProcesses(ctx context.Context) ([]systemProcessDTO, error) {
	var lspProcs []lsp.ProcessInfo
	if s.lsp != nil {
		lspProcs = s.lsp.ProcessSnapshot()
	}
	scanCtx, cancel := context.WithTimeout(ctx, systemPSTimeout)
	defer cancel()
	rows, err := systemProcessScan(scanCtx)
	return buildSystemProcesses(os.Getpid(), lspProcs, rows, err == nil, s.verifiedServePID(ctx)), err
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
