package task

// 浏览模式文件列表（契约 §2.3）：真实 git 仓库；已跟踪 + 未跟踪非忽略、.gitignore 排除、unmerged 去重、
// 路径防御过滤。

import (
	"context"
	"reflect"
	"testing"

	"ocdeck/internal/infrastructure/reviewignore"
)

func TestGitFiles_TrackedUntrackedIgnoredSorted(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	writeReviewedFile(t, dir, ".gitignore", "*.log\n")
	writeReviewedFile(t, dir, "n.txt", "new\n")
	writeReviewedFile(t, dir, "debug.log", "ignored\n")

	res, err := m.GitFiles(context.Background(), reviewedTaskID)
	if err != nil {
		t.Fatalf("GitFiles: %v", err)
	}
	var got []string
	for _, f := range res.Files {
		got = append(got, f.Path)
	}
	want := []string{".gitignore", "README.md", "a.txt", "n.txt"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("GitFiles = %v, want %v", got, want)
	}
}

func TestGitFiles_UnmergedListedOnce(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	seedUnmergedPath(t, dir, "a.txt")

	res, err := m.GitFiles(context.Background(), reviewedTaskID)
	if err != nil {
		t.Fatalf("GitFiles: %v", err)
	}
	count := 0
	for _, f := range res.Files {
		if f.Path == "a.txt" {
			count++
		}
	}
	if count != 1 {
		t.Fatalf("a.txt listed %d times, want 1", count)
	}
}

// git 输出不会产生空/绝对/`..`/NUL 路径，此处直接验证防御过滤：非法条目丢弃、合法条目保序保留。
func TestBrowseEntries_DropsInvalidPaths(t *testing.T) {
	got := browseEntries([]string{"", "/etc/passwd", "../escape", "a\x00b", "ok/file.txt", "z.txt"}, reviewignore.Matcher{})
	if len(got) != 2 || got[0].Path != "ok/file.txt" || got[1].Path != "z.txt" {
		t.Fatalf("browseEntries = %+v, want [ok/file.txt z.txt]", got)
	}
}

func TestBrowseEntries_EmptyInputNonNil(t *testing.T) {
	got := browseEntries(nil, reviewignore.Matcher{})
	if got == nil || len(got) != 0 {
		t.Fatalf("browseEntries(nil) = %#v, want empty non-nil slice (JSON [])", got)
	}
}
