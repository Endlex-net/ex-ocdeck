package git

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

// TestStatusTypechangeListed 验证 typechange（普通文件 ↔ symlink）经 raw 路径集列出，
// 且 numstat 可解析（不因 mode 变化丢失条目）。
func TestStatusTypechangeListed(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("running as root; symlink permissions may differ")
	}
	repo := newTestRepo(t)
	writeFile(t, repo, "f.txt", "one\ntwo\n")
	writeFile(t, repo, "target.txt", "target\n")
	runGit(t, repo, "add", "-A")
	runGit(t, repo, "commit", "-qm", "base")

	if err := os.Remove(filepath.Join(repo, "f.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("target.txt", filepath.Join(repo, "f.txt")); err != nil {
		t.Skipf("cannot create symlink: %v", err)
	}

	entries, err := Status(context.Background(), repo, "HEAD")
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	e, ok := findEntry(entries, "f.txt")
	if !ok {
		t.Fatalf("typechange f.txt not listed: %+v", entries)
	}
	if e.Untracked || e.IsBinary {
		t.Errorf("typechange f.txt: want tracked text entry, got %+v", e)
	}
}

// TestStatusMergeBaseTreeishIgnoresHeadOnlyChange 验证任务视图（treeish=merge-base）语义：
// 路径在 HEAD 中相对 merge-base 已改、但工作区已还原为 merge-base 内容 → 不列出；
// 路径工作区相对 merge-base 有改动 → 列出（committedAhead 语义由调用方另算）。
func TestStatusMergeBaseTreeishIgnoresHeadOnlyChange(t *testing.T) {
	repo := newTestRepo(t)
	writeFile(t, repo, "a.txt", "base\n")
	writeFile(t, repo, "b.txt", "base\n")
	runGit(t, repo, "add", "-A")
	runGit(t, repo, "commit", "-qm", "base")
	mb, err := runCapture(t, repo, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}

	writeFile(t, repo, "a.txt", "committed change\n")
	writeFile(t, repo, "b.txt", "worktree change\n")
	runGit(t, repo, "add", "-A")
	runGit(t, repo, "commit", "-qm", "head change")
	writeFile(t, repo, "a.txt", "base\n") // 工作区还原为 merge-base 内容

	entries, err := Status(context.Background(), repo, mb)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if _, ok := findEntry(entries, "a.txt"); ok {
		t.Errorf("a.txt equals merge-base in worktree, must not be listed: %+v", entries)
	}
	// b.txt 相对 merge-base 已改（已提交部分），工作区与 HEAD 一致 → 任务视图仍列出。
	if _, ok := findEntry(entries, "b.txt"); !ok {
		t.Errorf("b.txt differs from merge-base (committed), must be listed under merge-base treeish: %+v", entries)
	}
}

// TestHeadTreeishUnbornUsesEmptyTree 验证 unborn HEAD 的 HEAD 侧 treeish 为 EmptyTreeOID，
// 已暂存文件按新增列出（HEAD 侧全空）。
func TestHeadTreeishUnbornUsesEmptyTree(t *testing.T) {
	repo := newUnbornTestRepo(t)
	writeFile(t, repo, "new.txt", "x\ny\n")
	runGit(t, repo, "add", "new.txt")

	treeish, err := HeadTreeish(context.Background(), repo)
	if err != nil {
		t.Fatalf("HeadTreeish: %v", err)
	}
	if treeish != EmptyTreeOID {
		t.Fatalf("unborn HeadTreeish = %q, want EmptyTreeOID", treeish)
	}
	entries, err := Status(context.Background(), repo, treeish)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	e, ok := findEntry(entries, "new.txt")
	if !ok || e.Additions != 2 {
		t.Fatalf("unborn: want new.txt +2, got %+v", entries)
	}
}

// TestHeadTreeishBornReturnsHead 验证有提交仓库的 HEAD 侧 treeish 为 HEAD OID（非空树）。
func TestHeadTreeishBornReturnsHead(t *testing.T) {
	repo := newTestRepo(t)
	want, err := runCapture(t, repo, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	got, err := HeadTreeish(context.Background(), repo)
	if err != nil || got != want {
		t.Fatalf("HeadTreeish = %q (err %v), want %q", got, err, want)
	}
}
