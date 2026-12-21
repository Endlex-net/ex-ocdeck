package git

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// masterTestGit 在 dir 执行 git（测试辅助，失败 fatal）。
func masterTestGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// 基线优先级链（M1.2）：origin/master → master → origin/main → main，每个组合用真实 ref 验证。
// 仓库 HEAD 固定在 trunk（不与 master/main 冲突），其余 ref 由用例显式创建。
func TestResolveMasterBasePriorityChain(t *testing.T) {
	cases := []struct {
		name string
		refs []string
		want string // ShortName；空串表示全部缺失
	}{
		{"none", nil, ""},
		{"heads main", []string{"refs/heads/main"}, "main"},
		{"origin main beats heads main", []string{"refs/heads/main", "refs/remotes/origin/main"}, "origin/main"},
		{"heads master beats origin main", []string{"refs/remotes/origin/main", "refs/heads/master"}, "master"},
		{"heads master beats heads main", []string{"refs/heads/main", "refs/heads/master"}, "master"},
		{"origin master beats heads master", []string{"refs/heads/master", "refs/remotes/origin/master"}, "origin/master"},
		{"origin master alone", []string{"refs/remotes/origin/master"}, "origin/master"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			masterTestGit(t, dir, "init", "-q", "-b", "trunk")
			masterTestGit(t, dir, "config", "user.email", "t@t.com")
			masterTestGit(t, dir, "config", "user.name", "tester")
			if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("a\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			masterTestGit(t, dir, "add", "a.txt")
			masterTestGit(t, dir, "commit", "-qm", "init")
			for _, ref := range tc.refs {
				masterTestGit(t, dir, "update-ref", ref, "HEAD")
			}

			mb, ok, err := ResolveMasterBase(context.Background(), dir)
			if err != nil {
				t.Fatalf("ResolveMasterBase: %v", err)
			}
			if tc.want == "" {
				if ok {
					t.Fatalf("resolved %+v, want unavailable", mb)
				}
				return
			}
			if !ok || mb.ShortName() != tc.want {
				t.Fatalf("resolved ok=%v %+v, want %q", ok, mb, tc.want)
			}
			if mb.OID != masterTestGit(t, dir, "rev-parse", "HEAD") || mb.ShortOID() != mb.OID[:7] {
				t.Fatalf("oid = %q short = %q, want HEAD tip", mb.OID, mb.ShortOID())
			}
		})
	}
}
