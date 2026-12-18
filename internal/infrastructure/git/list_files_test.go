package git

import (
	"context"
	"os/exec"
	"reflect"
	"strings"
	"testing"
)

// 浏览模式路径列表（契约 §2.3）：已跟踪 + 未跟踪非忽略，排除 .gitignore 命中项，unmerged 去重，排序。
func TestListFiles_TrackedUntrackedIgnoredSorted(t *testing.T) {
	dir := newTestRepo(t)
	writeFile(t, dir, "src/main.go", "package main\n")
	runGit(t, dir, "add", "src/main.go")
	runGit(t, dir, "commit", "-qm", "add main")

	writeFile(t, dir, ".gitignore", "*.log\n")
	writeFile(t, dir, "n/untracked.txt", "u\n")
	writeFile(t, dir, "debug.log", "ignored\n")

	got, err := ListFiles(context.Background(), dir)
	if err != nil {
		t.Fatalf("ListFiles: %v", err)
	}
	want := []string{".gitignore", "README.md", "n/untracked.txt", "src/main.go"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ListFiles = %v, want %v", got, want)
	}
}

// unmerged 路径在 --cached 下按 stage 出现多次，列表中仅保留一条。
func TestListFiles_UnmergedPathListedOnce(t *testing.T) {
	dir := newTestRepo(t)
	writeFile(t, dir, "x.txt", "x\n")
	runGit(t, dir, "add", "x.txt")
	runGit(t, dir, "commit", "-qm", "x")

	blob, err := exec.Command("git", "-C", dir, "rev-parse", "HEAD:x.txt").Output()
	if err != nil {
		t.Fatal(err)
	}
	oid := strings.TrimSpace(string(blob))
	index := "100644 " + oid + " 1\tx.txt\n100644 " + oid + " 2\tx.txt\n"
	cmd := exec.Command("git", "update-index", "--index-info")
	cmd.Dir = dir
	cmd.Stdin = strings.NewReader(index)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("update-index: %v\n%s", err, out)
	}

	got, err := ListFiles(context.Background(), dir)
	if err != nil {
		t.Fatalf("ListFiles: %v", err)
	}
	if want := []string{"README.md", "x.txt"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("ListFiles = %v, want %v", got, want)
	}
}

// 无提交、无文件的仓库：返回空列表而非错误。
func TestListFiles_EmptyRepo(t *testing.T) {
	dir := t.TempDir()
	runGit(t, dir, "init", "-q", "-b", "main")

	got, err := ListFiles(context.Background(), dir)
	if err != nil {
		t.Fatalf("ListFiles: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("ListFiles = %v, want empty", got)
	}
}
