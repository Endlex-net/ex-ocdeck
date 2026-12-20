// Package procmon 通过一次全量 ps 采集进程的 RSS / CPU / 命令行，并识别 opencode 进程角色。
// 仅使用 POSIX 兼容的 ps -axo 选项（macOS 与 Linux 一致）。%cpu 为 ps 给出的进程生命周期均值，
// 不做二次采样。
package procmon

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// opencode 进程角色。
const (
	RoleService = "service"
	RoleCLI     = "cli"
)

// Row 是 ps -axo pid=,ppid=,pgid=,rss=,pcpu=,args= 的一行解析结果。
type Row struct {
	PID        int
	PPID       int
	PGID       int
	RSSBytes   int64
	CPUPercent float64
	Args       string
}

// Scan 执行一次全量 ps 采集。LC_ALL=C 保证 %cpu 小数点为 '.'，便于解析。
func Scan(ctx context.Context) ([]Row, error) {
	cmd := exec.CommandContext(ctx, "ps", "-axo", "pid=,ppid=,pgid=,rss=,pcpu=,args=")
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("ps -axo pid,ppid,pgid,rss,pcpu,args: %w", err)
	}
	return ParsePS(out), nil
}

// ParsePS 解析 ps 输出。字段不足或数值非法的行跳过，不影响其他行。
// rss 单位为 KiB（macOS 与 Linux 一致），换算为字节。args 可为空（僵尸 / 内核线程）。
func ParsePS(out []byte) []Row {
	var rows []Row
	for line := range strings.SplitSeq(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 {
			continue
		}
		pid, err1 := strconv.Atoi(fields[0])
		ppid, err2 := strconv.Atoi(fields[1])
		pgid, err3 := strconv.Atoi(fields[2])
		rssKiB, err4 := strconv.ParseInt(fields[3], 10, 64)
		cpu, err5 := strconv.ParseFloat(fields[4], 64)
		if err1 != nil || err2 != nil || err3 != nil || err4 != nil || err5 != nil {
			continue
		}
		rows = append(rows, Row{
			PID:        pid,
			PPID:       ppid,
			PGID:       pgid,
			RSSBytes:   rssKiB * 1024,
			CPUPercent: cpu,
			Args:       strings.Join(fields[5:], " "),
		})
	}
	return rows
}

// OpencodeRole 按命令行判定 ocdeck 托管的 opencode 进程角色；非托管进程返回 ok=false。
// 仅以 argv[0] 的 basename 为 opencode 判定，避免参数或路径中含 opencode 的进程误匹配
// （如编辑器打开 opencode.go）。托管签名与 opencode2 supervisor 的启动形态一致：
//   - service：--port <N> 与 --hostname 127.0.0.1 成对出现（v2 `opencode serve ...`，
//     v1 每任务 runtime `opencode --port ...` 均满足）；
//   - cli：--server http://127.0.0.1:<port> 成对出现（TUI attach）。
//
// 用户自有 opencode（`opencode serve --service`、裸 `opencode`）不满足上述签名，一律 ok=false。
func OpencodeRole(args string) (role string, ok bool) {
	argv := strings.Fields(args)
	if len(argv) == 0 || filepath.Base(argv[0]) != "opencode" {
		return "", false
	}
	if _, err := strconv.Atoi(flagValue(argv, "--port")); err == nil && flagValue(argv, "--hostname") == "127.0.0.1" {
		return RoleService, true
	}
	if strings.HasPrefix(flagValue(argv, "--server"), "http://127.0.0.1:") {
		return RoleCLI, true
	}
	return "", false
}

// IsPTYDaemon 判定 serve 托管的持久化 opencode-pty daemon：argv[0] 的 basename 为 opencode-pty 且 argv 含 daemon。
// 它不是 opencode 角色（OpencodeRole 不匹配），仅作为归集 shell 命令进程的锚点。
func IsPTYDaemon(args string) bool {
	argv := strings.Fields(args)
	return len(argv) > 0 && filepath.Base(argv[0]) == "opencode-pty" && slices.Contains(argv, "daemon")
}

// flagValue 返回 argv 中 flag 紧随其后的参数值；flag 缺失或位于末尾时返回 ""。
func flagValue(argv []string, flag string) string {
	for i := 0; i+1 < len(argv); i++ {
		if argv[i] == flag {
			return argv[i+1]
		}
	}
	return ""
}
