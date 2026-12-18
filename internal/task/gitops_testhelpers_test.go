package task

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"ocdeck/internal/application/diffreview"
)

const reviewedTaskID = "rv1"

// noopDiffReviewRepo 仅满足文件写回记账（FoldDiffHumanEdit）所需的 repo；其余方法不会被这些用例调用。
type noopDiffReviewRepo struct {
	diffreview.DiffReviewRepository
}

func (noopDiffReviewRepo) FoldDiffHumanEdit(context.Context, string, string, func(diffreview.DiffHumanOpRecord, bool) (diffreview.DiffHumanOpRecord, bool, error)) error {
	return nil
}

// setupReviewedRepo 建立真实 git 仓库（README.md + 已提交 a.txt）与挂载该仓库的 repo 任务。
func setupReviewedRepo(t *testing.T) (*Manager, string) {
	t.Helper()
	dir := t.TempDir()
	initTestGitRepo(t, dir)
	commitFile(t, dir, "a.txt", "a\n")
	store := newMockStore()
	seedRepoTask(t, store, reviewedTaskID, "rp1", dir)
	m := newTestManager(t, store, newMockProc(), newMockWorktree(), newMockOC(true))
	return m, dir
}

// seedRepoTask 在 mockStore 中创建 repo 项目与挂起任务，WorktreePath 指向真实 git 仓库 dir。
func seedRepoTask(t *testing.T, store *mockStore, taskID, projectID, dir string) TaskRow {
	t.Helper()
	store.seedProject(ProjectRow{ID: projectID, Name: "p", Path: dir, DefaultBranch: "main", Kind: ProjectKindRepo})
	row := TaskRow{ID: taskID, ProjectID: projectID, Name: "my task",
		Status: StatusSuspended, WorktreePath: dir, InitStatus: InitStatusNone, Mode: TaskModeWorktree}
	store.tasks[taskID] = row
	return row
}

// commitFile 写入并提交单文件。
func commitFile(t *testing.T, dir, path, content string) {
	t.Helper()
	full := filepath.Join(dir, path)
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	runGitInit(t, dir, "add", path)
	runGitInit(t, dir, "commit", "-qm", "update "+path)
}

// gitOutput 执行 git 并返回 trim 后的 stdout（失败 fatal）。
func gitOutput(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("git %v in %s: %v", args, dir, err)
	}
	return strings.TrimSpace(string(out))
}

// seedUnmergedPath 用 update-index --index-info 把 path 写入 stage 1 与 stage 2（无 stage 0），
// 模拟未解决冲突。
func seedUnmergedPath(t *testing.T, dir, path string) {
	t.Helper()
	// 用 hash-object 造一个合法 blob oid 作为冲突双方的占位内容。
	blobFile := filepath.Join(t.TempDir(), "blob")
	if err := os.WriteFile(blobFile, []byte("base\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	oid := gitOutput(t, dir, "hash-object", "-w", blobFile)
	// 先删除已有 stage-0 记录（若有）：--index-info 会追加而非替换已有 stage。
	runGitInit(t, dir, "rm", "--cached", "--quiet", "--ignore-unmatch", "--", path)
	info := "100644 " + oid + " 1\t" + path + "\n" +
		"100644 " + oid + " 2\t" + path + "\n"
	cmd := exec.Command("git", "update-index", "--index-info")
	cmd.Dir = dir
	cmd.Stdin = strings.NewReader(info)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git update-index --index-info: %v\n%s", err, out)
	}
}

// assertOld 断言 DTO 旧侧 content/exists。
func assertOld(d GitDiffDTO, wantContent string, wantExists bool, t *testing.T) {
	t.Helper()
	if d.OldContent != wantContent {
		t.Errorf("oldContent = %q, want %q", d.OldContent, wantContent)
	}
	if d.OldExists != wantExists {
		t.Errorf("oldExists = %v, want %v", d.OldExists, wantExists)
	}
}

// assertNew 断言 DTO 新侧 content/exists。
func assertNew(d GitDiffDTO, wantContent string, wantExists bool, t *testing.T) {
	t.Helper()
	if d.NewContent != wantContent {
		t.Errorf("newContent = %q, want %q", d.NewContent, wantContent)
	}
	if d.NewExists != wantExists {
		t.Errorf("newExists = %v, want %v", d.NewExists, wantExists)
	}
}

// writeReviewedFile 写入工作区文件（自动建父目录）。
func writeReviewedFile(t *testing.T, dir, path, content string) {
	t.Helper()
	full := filepath.Join(dir, path)
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// initTestGitRepo 在 dir 初始化一个 git 仓库供测试使用（建立 HEAD）。
func initTestGitRepo(t *testing.T, dir string) {
	t.Helper()
	runGitInit(t, dir, "init", "-q")
	runGitInit(t, dir, "config", "user.email", "t@t.com")
	runGitInit(t, dir, "config", "user.name", "tester")
	readme := filepath.Join(dir, "README.md")
	if err := os.WriteFile(readme, []byte("init\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	runGitInit(t, dir, "add", "README.md")
	runGitInit(t, dir, "commit", "-qm", "init")
}

func runGitInit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v in %s: %v\n%s", args, dir, err, out)
	}
}
