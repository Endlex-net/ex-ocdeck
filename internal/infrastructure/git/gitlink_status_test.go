package git

// gitlink 零 fork 指纹派生（契约 §1.4）的实测校验：对真实子模块的各状态，porcelain 派生值必须与
// ReadWorktreeDigest（readGitlinkSide 口径）逐字相等；派生不可判定的状态必须返回 ok=false 以回退。

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

// newSubmoduleFixture 构造超级仓库 superDir，其中 sub 为子模块（源为另一真实仓库）。
func newSubmoduleFixture(t *testing.T) string {
	t.Helper()
	srcDir := newTestRepo(t)
	superDir := newTestRepo(t)
	runGit(t, superDir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", srcDir, "sub")
	runGit(t, superDir, "commit", "-qm", "add sub")
	return superDir
}

func subEntry(t *testing.T, dir string) FileStatus {
	t.Helper()
	entries, err := Status(context.Background(), dir, "HEAD")
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	for _, e := range entries {
		if e.Path == "sub" {
			return e
		}
	}
	t.Fatal("sub not listed in status")
	return FileStatus{}
}

// assertSubDerivation 断言派生可判定性与期望一致；可判定时摘要必须等于 ReadWorktreeDigest 的 oracle。
func assertSubDerivation(t *testing.T, dir string, wantDerivable bool) {
	t.Helper()
	e := subEntry(t, dir)
	got, ok := GitlinkStatusDigest(dir, e)
	if ok != wantDerivable {
		t.Fatalf("derivable = %v, want %v (sub=%q mW=%q)", ok, wantDerivable, e.Submodule, e.WorktreeMode)
	}
	oracle, err := ReadWorktreeDigest(context.Background(), dir, "sub", "", "")
	if err != nil {
		t.Fatalf("oracle ReadWorktreeDigest: %v", err)
	}
	if ok && got != oracle.SideDigest {
		t.Fatalf("derived %+v != oracle %+v (sub=%q)", got, oracle.SideDigest, e.Submodule)
	}
}

// 按实测顺序推进同一子模块的状态：脏内容 / 未跟踪 / 暂存指针移动 / 未暂存新提交 / 新提交+脏 / 回退。
func TestGitlinkStatusDigest_StateMatrix(t *testing.T) {
	super := newSubmoduleFixture(t)
	sub := filepath.Join(super, "sub")

	t.Run("tracked dirty S.M. derivable", func(t *testing.T) {
		writeFile(t, sub, "README.md", "dirty\n")
		assertSubDerivation(t, super, true)
		runGit(t, sub, "checkout", "--", "README.md")
	})

	t.Run("untracked only S..U derivable", func(t *testing.T) {
		writeFile(t, sub, "new.txt", "u\n")
		assertSubDerivation(t, super, true)
		if err := os.Remove(filepath.Join(sub, "new.txt")); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("staged pointer move to sub HEAD derivable", func(t *testing.T) {
		writeFile(t, sub, "README.md", "v2\n")
		runGit(t, sub, "commit", "-qam", "v2")
		runGit(t, super, "add", "sub")
		assertSubDerivation(t, super, true)
	})

	t.Run("unstaged new commit SC.. falls back", func(t *testing.T) {
		writeFile(t, sub, "README.md", "v3\n")
		runGit(t, sub, "commit", "-qam", "v3")
		assertSubDerivation(t, super, false)
	})

	t.Run("new commit plus dirty SCM. falls back", func(t *testing.T) {
		writeFile(t, sub, "README.md", "v3 dirty\n")
		assertSubDerivation(t, super, false)
		runGit(t, sub, "checkout", "--", "README.md")
	})

	t.Run("sub rewound behind index SC.. falls back", func(t *testing.T) {
		runGit(t, sub, "reset", "-q", "--hard", "HEAD~2")
		assertSubDerivation(t, super, false)
	})
}

// 未初始化子模块（工作区无 .git）：porcelain 仍报 S...，但 readGitlinkSide 报告空 OID，必须回退。
func TestGitlinkStatusDigest_UninitializedFallsBack(t *testing.T) {
	super := newSubmoduleFixture(t)
	sub := filepath.Join(super, "sub")
	writeFile(t, sub, "README.md", "v2\n")
	runGit(t, sub, "commit", "-qam", "v2")
	runGit(t, super, "add", "sub")
	if err := os.RemoveAll(filepath.Join(sub, ".git")); err != nil {
		t.Fatal(err)
	}

	e := subEntry(t, super)
	if _, ok := GitlinkStatusDigest(super, e); ok {
		t.Fatalf("uninitialized submodule must fall back (sub=%q)", e.Submodule)
	}
}

// 非子模块条目与 mW 非 160000（已删除）不派生。
func TestGitlinkStatusDigest_NonSubmoduleRejected(t *testing.T) {
	dir := newTestRepo(t)
	cases := []FileStatus{
		{Path: "a.txt", Submodule: "N...", WorktreeMode: "100644", IndexOID: "abc"},
		{Path: "sub", Submodule: "S...", WorktreeMode: "000000", IndexOID: "abc"},
		{Path: "sub", Submodule: "S...", WorktreeMode: "160000", IndexOID: ""},
	}
	for _, e := range cases {
		if _, ok := GitlinkStatusDigest(dir, e); ok {
			t.Fatalf("entry %+v must not derive", e)
		}
	}
}

