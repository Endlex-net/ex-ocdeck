package api

import (
	"strings"
	"testing"

	"ocdeck/internal/infrastructure/procmon"
)

// 合成 macOS ps -axo pid=,ppid=,pgid=,rss=,pcpu=,args= 快照（rss 为 KiB；args 与 ps 一致，不带引号）。
// 覆盖：serve(400) 与 pty daemon(410) 托管的三组命令进程（500 zsh 包装、600 exec 优化、640 组根已退出），
// 600 组内后台逃逸成员 610（ppid=1 保留 pgid）、MCP(420)、与 serve 同 pgid 的后代 660、
// 逃逸孤儿 620（组内无在树成员）、用户自有 opencode(800/801)、非 serve 下的 daemon(411)、无关进程(900)。
const shellPSSnapshot = `  100     1   100   1024   0.5 /Users/me/.ocdeck/bin/ocdeck-server --port 8080
  400     1   400   4096   2.0 /usr/local/bin/opencode serve --port 4096 --hostname 127.0.0.1
  410   400   410   2048   0.1 /usr/local/bin/opencode-pty daemon --port 4096 --hostname 127.0.0.1
  420   400   420  30720   0.0 npx -y @acme/mcp-server
  500   410   500  10240   1.0 /bin/zsh +o nomatch -c go test ./...
  501   500   500 102400  50.0 /usr/local/go/bin/go test ./...
  502   501   500 204800 100.0 /var/folders/x/ocdeck.test -test.run TestX
  600   410   600  51200   5.0 npm run build
  610     1   600  20480   1.0 node watcher.js
  620     1   700   1024   0.0 sleep 300
  630   410   640   3072   0.5 make -j
  660   410   400    512   0.0 weird-child
  800     1   800   8192   0.0 opencode serve --service
  801     1   801   8192   0.0 opencode
  900     1   900   4096   0.0 vim x
  411     1   411   2048   0.0 /usr/local/bin/opencode-pty daemon --port 9999 --hostname 127.0.0.1
  412   411   412   1024   0.0 ls
`

func TestBuildSystemProcessesCollectsShellGroups(t *testing.T) {
	rows := procmon.ParsePS([]byte(shellPSSnapshot))
	got := buildSystemProcesses(100, nil, rows, true, 0)
	if len(got) != 6 {
		t.Fatalf("processes = %+v, want self, serve, daemon and 3 shell groups", got)
	}
	findSystemProcess(t, got, "opencode service")
	daemon := findSystemProcess(t, got, "opencode pty daemon")
	if daemon.Category != procCategoryOpencode || daemon.PID != 410 {
		t.Fatalf("daemon = %+v", daemon)
	}
	cmd := findSystemProcess(t, got, "shell: go test ./...")
	if cmd.Category != procCategoryShell || cmd.PID != 500 || cmd.RSSBytes != 310<<20 || cmd.CPUPercent != 151 || cmd.Status != procStatusRunning {
		t.Fatalf("zsh-wrapped group = %+v", cmd)
	}
	build := findSystemProcess(t, got, "shell: npm run build")
	if build.Category != procCategoryShell || build.PID != 600 || build.RSSBytes != 70<<20 || build.CPUPercent != 6 {
		t.Fatalf("exec-optimized group with reparented member = %+v", build)
	}
	mk := findSystemProcess(t, got, "shell: make -j")
	if mk.Category != procCategoryShell || mk.PID != 640 || mk.RSSBytes != 3<<20 || mk.CPUPercent != 0.5 {
		t.Fatalf("group with exited root = %+v", mk)
	}
}

func TestBuildSystemProcessesShellRequiresDaemon(t *testing.T) {
	rows := procmon.ParsePS([]byte("  400 1 400 4096 2.0 opencode serve --port 4096 --hostname 127.0.0.1\n" +
		"  500 400 500 10240 1.0 go test ./...\n"))
	got := buildSystemProcesses(100, nil, rows, true, 0)
	if len(got) != 2 || got[1].Name != "opencode service" {
		t.Fatalf("processes = %+v, want self + serve only (no daemon, no shell groups)", got)
	}
}

func TestSummarizeResourceSampleShellGroupsCountAsOpencode(t *testing.T) {
	rows := procmon.ParsePS([]byte(shellPSSnapshot))
	procs := buildSystemProcesses(100, nil, rows, true, 0)
	got := summarizeResourceSample(procs)
	if got.OpencodeRSSBytes != (4+2+310+70+3)<<20 || got.SelfRSSBytes != 1<<20 || got.ProcessCount != 6 {
		t.Fatalf("summarizeResourceSample() = %+v", got)
	}
}

func TestShellCommandName(t *testing.T) {
	cases := []struct {
		name string
		args string
		want string
	}{
		{"zsh wrapper", "/bin/zsh +o nomatch -c go test ./...", "go test ./..."},
		{"exec optimized", "npm run build", "npm run build"},
		{"non-shell argv0 keeps -c", "/usr/local/go/bin/go test -c -o x.test", "/usr/local/go/bin/go test -c -o x.test"},
		{"truncated", "/bin/zsh -c " + strings.Repeat("a", 70), strings.Repeat("a", 60) + "…"},
		{"empty", "", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := shellCommandName(c.args); got != c.want {
				t.Fatalf("shellCommandName(%q) = %q, want %q", c.args, got, c.want)
			}
		})
	}
}
