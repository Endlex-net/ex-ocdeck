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

// Row 是 ps -axo pid=,rss=,pcpu=,args= 的一行解析结果。
type Row struct {
	PID        int
	RSSBytes   int64
	CPUPercent float64
	Args       string
}

// Scan 执行一次全量 ps 采集。LC_ALL=C 保证 %cpu 小数点为 '.'，便于解析。
func Scan(ctx context.Context) ([]Row, error) {
	cmd := exec.CommandContext(ctx, "ps", "-axo", "pid=,rss=,pcpu=,args=")
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("ps -axo pid,rss,pcpu,args: %w", err)
	}
	return ParsePS(out), nil
}

// ParsePS 解析 ps 输出。字段不足或数值非法的行跳过，不影响其他行。
// rss 单位为 KiB（macOS 与 Linux 一致），换算为字节。
func ParsePS(out []byte) []Row {
	var rows []Row
	for line := range strings.SplitSeq(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		pid, err1 := strconv.Atoi(fields[0])
		rssKiB, err2 := strconv.ParseInt(fields[1], 10, 64)
		cpu, err3 := strconv.ParseFloat(fields[2], 64)
		if err1 != nil || err2 != nil || err3 != nil {
			continue
		}
		rows = append(rows, Row{
			PID:        pid,
			RSSBytes:   rssKiB * 1024,
			CPUPercent: cpu,
			Args:       strings.Join(fields[3:], " "),
		})
	}
	return rows
}

// OpencodeRole 按命令行判定 opencode 进程角色；非 opencode 进程返回 ok=false。
// 仅以 argv[0] 的 basename 为 opencode 判定，避免参数或路径中含 opencode 的进程误匹配
// （如编辑器打开 opencode.go）。service：argv[1] 为 serve，或参数含 --service；其余为 cli。
func OpencodeRole(args string) (role string, ok bool) {
	argv := strings.Fields(args)
	if len(argv) == 0 || filepath.Base(argv[0]) != "opencode" {
		return "", false
	}
	if (len(argv) > 1 && argv[1] == "serve") || slices.Contains(argv[1:], "--service") {
		return RoleService, true
	}
	return RoleCLI, true
}
