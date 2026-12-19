package procmon

import (
	"context"
	"os"
	"testing"
)

// macOS: ps -axo pid=,rss=,pcpu=,args= 的输出样本（右对齐，rss 为 KiB）。
const macPSSample = `    1     0   0.0 /sbin/launchd
  1234 12345   0.2 /Users/me/.ocdeck/bin/ocdeck-server --port 8080
    99  4096   0.0 /usr/local/bin/opencode serve --port 4096 --hostname 127.0.0.1
  4321 81920   1.5 opencode
`

// Linux procps: 内核线程 rss 为 0，args 为 [name]。
const linuxPSSample = `      1  9876   0.0 /sbin/init splash
      2     0   0.0 [kthreadd]
   1234 12345   0.2 /home/me/.ocdeck/bin/ocdeck-server --port 8080
     99  4096   0.0 opencode serve --port 4096 --hostname 127.0.0.1
`

func TestParsePSMacSample(t *testing.T) {
	rows := ParsePS([]byte(macPSSample))
	if len(rows) != 4 {
		t.Fatalf("rows = %d, want 4: %+v", len(rows), rows)
	}
	want := Row{PID: 1234, RSSBytes: 12345 * 1024, CPUPercent: 0.2, Args: "/Users/me/.ocdeck/bin/ocdeck-server --port 8080"}
	if rows[1] != want {
		t.Fatalf("rows[1] = %+v, want %+v", rows[1], want)
	}
	if rows[3].Args != "opencode" || rows[3].CPUPercent != 1.5 {
		t.Fatalf("rows[3] = %+v", rows[3])
	}
}

func TestParsePSLinuxSample(t *testing.T) {
	rows := ParsePS([]byte(linuxPSSample))
	if len(rows) != 4 {
		t.Fatalf("rows = %d, want 4: %+v", len(rows), rows)
	}
	if rows[1].PID != 2 || rows[1].RSSBytes != 0 || rows[1].Args != "[kthreadd]" {
		t.Fatalf("kernel thread row = %+v", rows[1])
	}
	if rows[3].Args != "opencode serve --port 4096 --hostname 127.0.0.1" {
		t.Fatalf("rows[3].Args = %q", rows[3].Args)
	}
}

func TestParsePSSkipsMalformedLines(t *testing.T) {
	out := "\n" +
		"  123 456\n" + // 字段不足
		"  12 abc 0.0 x\n" + // rss 非数字
		"  13 100 n/a x\n" + // pcpu 非数字
		"  14 100 0.5 ok\n" // 合法
	rows := ParsePS([]byte(out))
	if len(rows) != 1 || rows[0].PID != 14 {
		t.Fatalf("rows = %+v, want only pid 14", rows)
	}
	if rows[0].RSSBytes != 100*1024 {
		t.Fatalf("RSSBytes = %d, want %d", rows[0].RSSBytes, 100*1024)
	}
}

func TestParsePSEmpty(t *testing.T) {
	if rows := ParsePS(nil); len(rows) != 0 {
		t.Fatalf("rows = %+v, want empty", rows)
	}
}

func TestOpencodeRole(t *testing.T) {
	cases := []struct {
		name     string
		args     string
		wantRole string
		wantOK   bool
	}{
		// 正例：ocdeck 托管签名
		{"v2 shared serve", "opencode serve --port 50000 --hostname 127.0.0.1", RoleService, true},
		{"v2 serve absolute path", "/Users/me/.ocdeck/bin/opencode serve --port 50000 --hostname 127.0.0.1", RoleService, true},
		{"v1 runtime bare port", "opencode --port 50001 --hostname 127.0.0.1", RoleService, true},
		{"tui attach to ocdeck serve", "opencode --server http://127.0.0.1:50000 --session ses_abc", RoleCLI, true},
		// 负例：用户自有 opencode 与无关进程
		{"user serve with service flag", "opencode serve --service", "", false},
		{"user serve without hostname", "opencode serve --port 4096", "", false},
		{"user serve non-loopback hostname", "opencode serve --port 4096 --hostname 0.0.0.0", "", false},
		{"bare opencode", "opencode", "", false},
		{"legacy attach subcommand", "/opt/bin/opencode attach http://127.0.0.1:4096", "", false},
		{"server flag non-loopback", "opencode --server http://10.0.0.2:4096", "", false},
		{"port value not numeric", "opencode --port --hostname 127.0.0.1", "", false},
		{"opencode-pty daemon", "opencode-pty daemon --port 4096 --hostname 127.0.0.1", "", false},
		{"omm-gateway", "/usr/local/bin/omm-gateway serve --port 4096 --hostname 127.0.0.1", "", false},
		{"editor opening opencode.go", "vim opencode.go", "", false},
		{"path containing opencode dir", "/Users/me/opencode-tools/bin/ocdeck-server", "", false},
		{"ocdeck server with service flag", "ocdeck-server --service", "", false},
		{"gopls", "gopls serve", "", false},
		{"empty", "", "", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			role, ok := OpencodeRole(c.args)
			if role != c.wantRole || ok != c.wantOK {
				t.Fatalf("OpencodeRole(%q) = (%q, %v), want (%q, %v)", c.args, role, ok, c.wantRole, c.wantOK)
			}
		})
	}
}

// TestScanIncludesSelf 在真实 ps 上验证全量采集能看到当前测试进程（mac/linux 通用）。
func TestScanIncludesSelf(t *testing.T) {
	rows, err := Scan(context.Background())
	if err != nil {
		t.Fatalf("Scan: %v", err)
	}
	self := os.Getpid()
	for _, r := range rows {
		if r.PID == self {
			if r.RSSBytes <= 0 {
				t.Fatalf("self RSSBytes = %d, want > 0", r.RSSBytes)
			}
			return
		}
	}
	t.Fatalf("Scan did not include self pid %d (%d rows)", self, len(rows))
}
