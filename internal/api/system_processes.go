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
	"slices"
	"strings"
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
	procCategoryShell    = "shell"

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

// buildSystemProcesses 组装 self / lsp / opencode / shell 条目。psOK 为 false（ps 整体失败）时，
// self 与已知 lsp 以 unavailable 保留，无 opencode 与 shell 条目；psOK 为 true 时，已不在 ps 输出中的
// lsp 进程视为已退出，跳过。opencode 条目仅含 ocdeck 托管进程：命令行签名命中（procmon.OpencodeRole），
// 或 pid 等于 provider_runtime 已验证的 servePID（签名边缘兜底；servePID=0 表示无）。
// serve 直接子进程中的 opencode-pty daemon 同属 opencode 条目，其后代命令进程按 shell 组归集（见 shellProcesses）。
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
	hostSet := make(map[int]bool)
	for _, row := range rows {
		role, ok := procmon.OpencodeRole(row.Args)
		if !ok && servePID > 0 && row.PID == servePID {
			role, ok = procmon.RoleService, true
		}
		if !ok {
			continue
		}
		if role == procmon.RoleService {
			hostSet[row.PID] = true
		}
		out = append(out, newSystemProcess("opencode "+role, procCategoryOpencode, row.PID, row, true))
	}
	var daemons []int
	for _, row := range rows {
		if !hostSet[row.PPID] || !procmon.IsPTYDaemon(row.Args) {
			continue
		}
		daemons = append(daemons, row.PID)
		out = append(out, newSystemProcess("opencode pty daemon", procCategoryOpencode, row.PID, row, true))
	}
	for _, pid := range daemons {
		hostSet[pid] = true
	}
	return append(out, shellProcesses(rows, daemons, hostSet)...)
}

// shellProcesses 把 daemon 后代的命令进程按进程组归集为 shell 条目（每组一条，RSS / CPU 求和）。
// 归集域为 daemon 的后代；组内若有进程已后台逃逸（reparent 到 ppid=1 但保留 pgid），且同组另有成员在归集域内，
// 则按 pgid 闭包并入。hostSet（serve 与 daemon）的 pgid 不参与归集，避免把 serve 或同组 MCP 误纳。
// 无 daemon 时不归集 shell 组。
func shellProcesses(rows []procmon.Row, daemons []int, hostSet map[int]bool) []systemProcessDTO {
	if len(daemons) == 0 {
		return nil
	}
	excludedPGIDSet := make(map[int]bool)
	for _, row := range rows {
		if hostSet[row.PID] {
			excludedPGIDSet[row.PGID] = true
		}
	}
	ppid2Kids := make(map[int][]int)
	for _, row := range rows {
		ppid2Kids[row.PPID] = append(ppid2Kids[row.PPID], row.PID)
	}
	inScopeSet := make(map[int]bool)
	queue := slices.Clone(daemons)
	for len(queue) > 0 {
		pid := queue[0]
		queue = queue[1:]
		for _, kid := range ppid2Kids[pid] {
			if !inScopeSet[kid] {
				inScopeSet[kid] = true
				queue = append(queue, kid)
			}
		}
	}
	scopePGIDSet := make(map[int]bool)
	for _, row := range rows {
		if inScopeSet[row.PID] && row.PGID > 0 && !excludedPGIDSet[row.PGID] {
			scopePGIDSet[row.PGID] = true
		}
	}
	pgid2Members := make(map[int][]procmon.Row)
	var pgids []int
	for _, row := range rows {
		if row.PGID <= 0 || excludedPGIDSet[row.PGID] || (!inScopeSet[row.PID] && !scopePGIDSet[row.PGID]) {
			continue
		}
		if _, seen := pgid2Members[row.PGID]; !seen {
			pgids = append(pgids, row.PGID)
		}
		pgid2Members[row.PGID] = append(pgid2Members[row.PGID], row)
	}
	out := make([]systemProcessDTO, 0, len(pgids))
	for _, pgid := range pgids {
		out = append(out, newShellProcess(pgid, pgid2Members[pgid]))
	}
	return out
}

// newShellProcess 以组根（pid == pgid）为名称与 pid 来源；组根已退出（后台逃逸残留）时取组内首个进程，pid 记 pgid。
func newShellProcess(pgid int, members []procmon.Row) systemProcessDTO {
	pid, args := pgid, members[0].Args
	var rss int64
	var cpu float64
	for _, m := range members {
		rss += m.RSSBytes
		cpu += m.CPUPercent
		if m.PID == pgid {
			pid, args = m.PID, m.Args
		}
	}
	return systemProcessDTO{
		Name:       "shell: " + shellCommandName(args),
		Category:   procCategoryShell,
		PID:        pid,
		RSSBytes:   rss,
		CPUPercent: cpu,
		Status:     procStatusRunning,
	}
}

const shellNameMaxRunes = 60

// shellCommandName 去掉 `zsh +o nomatch -c "..."` 包装层（仅 shell 作为 argv[0] 时），返回截断后的命令文本。
// 单条命令被 zsh exec 优化时根进程即命令本身，原样返回。
func shellCommandName(args string) string {
	argv := strings.Fields(args)
	cmd := args
	if len(argv) > 0 {
		switch filepath.Base(argv[0]) {
		case "zsh", "bash", "sh":
			for i := 1; i+1 < len(argv); i++ {
				if argv[i] == "-c" {
					cmd = strings.Join(argv[i+1:], " ")
					break
				}
			}
		}
	}
	if r := []rune(cmd); len(r) > shellNameMaxRunes {
		cmd = string(r[:shellNameMaxRunes]) + "…"
	}
	return cmd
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
