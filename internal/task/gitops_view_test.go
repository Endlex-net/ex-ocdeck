package task

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"ocdeck/internal/application"
	"ocdeck/internal/infrastructure/reviewignore"
)

// 列表每路径唯一一行（§2.1/§2.4.1）：已修改跟踪文件 + 未跟踪文件各一行，无 staged/unstaged 复制行。
func TestGitStatus_OneRowPerPathWorkingView(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	writeReviewedFile(t, dir, "a.txt", "changed\n")
	writeReviewedFile(t, dir, "n.txt", "new\n")

	st, err := m.GitStatus(context.Background(), reviewedTaskID, application.ReviewScopeWorking)
	if err != nil {
		t.Fatalf("GitStatus: %v", err)
	}
	got := map[string]application.GitFileDTO{}
	for _, f := range st.Files {
		if _, dup := got[f.Path]; dup {
			t.Fatalf("duplicate row for %q: %+v", f.Path, st.Files)
		}
		got[f.Path] = f
	}
	if len(got) != 2 {
		t.Fatalf("rows = %+v, want exactly a.txt and n.txt", st.Files)
	}
	a := got["a.txt"]
	if a.Additions != 1 || a.Deletions != 1 || a.ReviewState != application.ReviewStateUnreviewed || a.CommittedAhead {
		t.Fatalf("a.txt row = %+v", a)
	}
	if got["n.txt"].Additions != 1 {
		t.Fatalf("untracked n.txt row = %+v", got["n.txt"])
	}
}

// 契约 §8 核心收益：task 视图已审文件在 agent commit 后仍在列表且保持 reviewed（merge-base blob 与工作区字节均未变）。
func TestGitStatus_TaskViewCommitKeepsReviewed(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	initTestGitRepo(t, dir)
	commitFile(t, dir, "a.txt", "a\n")
	base := gitOutput(t, dir, "rev-parse", "HEAD")

	store := newMockStore()
	row := seedRepoTask(t, store, reviewedTaskID, "rp1", dir)
	row.BaseRef = base
	store.tasks[reviewedTaskID] = row
	m := newTestManager(t, store, newMockProc(), newMockWorktree(), newMockOC(true))

	writeReviewedFile(t, dir, "a.txt", "changed\n")
	if _, err := m.BatchMarkGitReviewed(ctx, reviewedTaskID, application.ReviewScopeTask, []string{"a.txt"}, true); err != nil {
		t.Fatalf("BatchMarkGitReviewed: %v", err)
	}
	runGitInit(t, dir, "add", "a.txt")
	runGitInit(t, dir, "commit", "-qm", "agent commit")

	st, err := m.GitStatus(ctx, reviewedTaskID, application.ReviewScopeTask)
	if err != nil {
		t.Fatalf("GitStatus: %v", err)
	}
	var got *application.GitFileDTO
	for i := range st.Files {
		if st.Files[i].Path == "a.txt" {
			got = &st.Files[i]
		}
	}
	if got == nil {
		t.Fatalf("a.txt disappeared from task view after commit: %+v", st.Files)
	}
	if got.ReviewState != application.ReviewStateReviewed {
		t.Fatalf("a.txt reviewState = %q after commit, want reviewed", got.ReviewState)
	}
	if !got.CommittedAhead {
		t.Fatalf("a.txt committedAhead = false, want true (HEAD differs from merge-base)")
	}
}

// 撤销已跟踪文件：working 视图基线为 HEAD，工作区还原为 HEAD 内容（mode=restore）。
func TestGitDiscard_TrackedRestoresWorkingBase(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	writeReviewedFile(t, dir, "a.txt", "changed\n")

	res, err := m.GitDiscard(context.Background(), reviewedTaskID, application.ReviewScopeWorking, "a.txt")
	if err != nil {
		t.Fatalf("GitDiscard: %v", err)
	}
	if res.Mode != discardModeRestore {
		t.Fatalf("mode = %q, want restore", res.Mode)
	}
	b, rerr := os.ReadFile(filepath.Join(dir, "a.txt"))
	if rerr != nil || string(b) != "a\n" {
		t.Fatalf("a.txt after discard = %q (%v), want HEAD content", b, rerr)
	}
}

// 撤销未跟踪文件：基线侧不存在该路径 → mode=delete，文件被删除（契约 §4/§2.4.2）。
func TestGitDiscard_UntrackedDeletes(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	writeReviewedFile(t, dir, "n.txt", "new\n")

	res, err := m.GitDiscard(context.Background(), reviewedTaskID, application.ReviewScopeWorking, "n.txt")
	if err != nil {
		t.Fatalf("GitDiscard: %v", err)
	}
	if res.Mode != discardModeDelete {
		t.Fatalf("mode = %q, want delete", res.Mode)
	}
	if _, serr := os.Stat(filepath.Join(dir, "n.txt")); !os.IsNotExist(serr) {
		t.Fatalf("n.txt still exists after delete discard: %v", serr)
	}
}

// 越界路径词法拒绝（invalid_input），先于任务锁与任何 git 调用。
func TestGitDiscard_OutOfBoundsPathInvalidInput(t *testing.T) {
	m, _ := setupReviewedRepo(t)
	_, err := m.GitDiscard(context.Background(), reviewedTaskID, application.ReviewScopeWorking, "../escape.txt")
	if !isOpErrCode(err, codeInvalidInput) {
		t.Fatalf("out-of-bounds discard: err = %v, want codeInvalidInput", err)
	}
}

// 撤销可重入（修复 2）：文件操作成功后记录事务失败的场景下，用户重试撤销必须成功完成清理。
// 第二次撤销时文件已恢复/已删除，restore 重写同内容、delete 对缺失视为成功。
func TestGitDiscard_RetryAfterFileAlreadyUndoneIsIdempotent(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	writeReviewedFile(t, dir, "a.txt", "changed\n")
	writeReviewedFile(t, dir, "n.txt", "new\n")

	for i := 0; i < 2; i++ {
		if _, err := m.GitDiscard(context.Background(), reviewedTaskID, application.ReviewScopeWorking, "a.txt"); err != nil {
			t.Fatalf("restore discard attempt %d: %v", i+1, err)
		}
		if _, err := m.GitDiscard(context.Background(), reviewedTaskID, application.ReviewScopeWorking, "n.txt"); err != nil {
			t.Fatalf("delete discard attempt %d: %v", i+1, err)
		}
	}
	if b, rerr := os.ReadFile(filepath.Join(dir, "a.txt")); rerr != nil || string(b) != "a\n" {
		t.Fatalf("a.txt = %q (%v), want HEAD content after repeated restore", b, rerr)
	}
	if _, serr := os.Stat(filepath.Join(dir, "n.txt")); !os.IsNotExist(serr) {
		t.Fatalf("n.txt still exists after repeated delete: %v", serr)
	}
}

// 未跟踪 symlink 指向仓外文件：撤销仅删除链接本身，目标文件保留（契约 §4：symlink 按链接本身处理）。
func TestGitDiscard_UntrackedSymlinkToOutsideKeepsTarget(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("keep\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "ln")); err != nil {
		t.Fatal(err)
	}

	res, err := m.GitDiscard(context.Background(), reviewedTaskID, application.ReviewScopeWorking, "ln")
	if err != nil {
		t.Fatalf("GitDiscard: %v", err)
	}
	if res.Mode != discardModeDelete {
		t.Fatalf("mode = %q, want delete", res.Mode)
	}
	if _, lerr := os.Lstat(filepath.Join(dir, "ln")); !os.IsNotExist(lerr) {
		t.Fatalf("symlink still exists after discard: %v", lerr)
	}
	if b, rerr := os.ReadFile(outside); rerr != nil || string(b) != "keep\n" {
		t.Fatalf("outside target after discard = %q (%v), want untouched", b, rerr)
	}
}

// 未跟踪 symlink 指向仓内文件：同样只删链接，仓内目标保留。
func TestGitDiscard_UntrackedSymlinkToInsideKeepsTarget(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	writeReviewedFile(t, dir, "n.txt", "inside\n")
	if err := os.Symlink("n.txt", filepath.Join(dir, "ln")); err != nil {
		t.Fatal(err)
	}

	if _, err := m.GitDiscard(context.Background(), reviewedTaskID, application.ReviewScopeWorking, "ln"); err != nil {
		t.Fatalf("GitDiscard: %v", err)
	}
	if _, lerr := os.Lstat(filepath.Join(dir, "ln")); !os.IsNotExist(lerr) {
		t.Fatalf("symlink still exists after discard: %v", lerr)
	}
	if b, rerr := os.ReadFile(filepath.Join(dir, "n.txt")); rerr != nil || string(b) != "inside\n" {
		t.Fatalf("in-repo target after discard = %q (%v), want untouched", b, rerr)
	}
}

// 父目录为指向仓外的 symlink：路径越界必须拒绝（invalid_input），仓外文件不得被删除。
func TestGitDiscard_ParentSymlinkEscapeRejected(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	outsideDir := t.TempDir()
	victim := filepath.Join(outsideDir, "victim.txt")
	if err := os.WriteFile(victim, []byte("keep\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(dir, "sub")); err != nil {
		t.Fatal(err)
	}

	_, err := m.GitDiscard(context.Background(), reviewedTaskID, application.ReviewScopeWorking, "sub/victim.txt")
	if !isOpErrCode(err, codeInvalidInput) {
		t.Fatalf("parent symlink escape: err = %v, want codeInvalidInput", err)
	}
	if _, serr := os.Stat(victim); serr != nil {
		t.Fatalf("outside victim removed by rejected discard: %v", serr)
	}
}

// 已跟踪 symlink 被替换为普通文件：撤销按基线 restore，还原为原链接目标（不跟随、不写入目标）。
func TestGitDiscard_TrackedSymlinkRestored(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	if err := os.Symlink("a.txt", filepath.Join(dir, "ln")); err != nil {
		t.Fatal(err)
	}
	runGitInit(t, dir, "add", "-A")
	runGitInit(t, dir, "commit", "-qm", "add link")

	if err := os.Remove(filepath.Join(dir, "ln")); err != nil {
		t.Fatal(err)
	}
	writeReviewedFile(t, dir, "ln", "replaced\n")

	res, err := m.GitDiscard(context.Background(), reviewedTaskID, application.ReviewScopeWorking, "ln")
	if err != nil {
		t.Fatalf("GitDiscard: %v", err)
	}
	if res.Mode != discardModeRestore {
		t.Fatalf("mode = %q, want restore", res.Mode)
	}
	target, lerr := os.Readlink(filepath.Join(dir, "ln"))
	if lerr != nil || target != "a.txt" {
		t.Fatalf("symlink after restore = %q (%v), want a.txt", target, lerr)
	}
}

// review-ignore 语法（契约 §2.5.2）：无 / 的模式匹配任意层 basename；含 / 的相对仓库根；** 跨目录。
func TestReviewIgnoreMatching(t *testing.T) {
	rules, err := reviewignore.Compile([]string{"*_test.go", "web/dist/**", "package-lock.json"})
	if err != nil {
		t.Fatalf("reviewignore.Compile: %v", err)
	}
	cases := map[string]bool{
		"pkg/a_test.go":         true,
		"a_test.go":             true,
		"web/dist/x/y.js":       true,
		"x/web/dist/a.js":       false,
		"web/src/a.js":          false,
		"sub/package-lock.json": true,
		"a.go":                  false,
	}
	for p, want := range cases {
		if got := rules.Ignored(p); got != want {
			t.Errorf("ignored(%q) = %v, want %v", p, got, want)
		}
	}
}

// 根锚定（契约 §2.5.2）：前导 / 与中间 / 均锚定仓库根；无 / 的模式才是任意层 basename。
func TestReviewIgnoreRootAnchoring(t *testing.T) {
	cases := []struct {
		pattern string
		path    string
		want    bool
	}{
		{"/foo", "foo", true},
		{"/foo", "pkg/foo", false},
		{"foo", "foo", true},
		{"foo", "pkg/foo", true},
		{"a/foo", "a/foo", true},
		{"a/foo", "x/a/foo", false},
	}
	for _, c := range cases {
		rules, err := reviewignore.Compile([]string{c.pattern})
		if err != nil {
			t.Fatalf("reviewignore.Compile(%q): %v", c.pattern, err)
		}
		if got := rules.Ignored(c.path); got != c.want {
			t.Errorf("pattern %q ignored(%q) = %v, want %v", c.pattern, c.path, got, c.want)
		}
	}
}

// 降级链（契约 §2.1）：无 baseRef → 视图退化为 HEAD→工作区。
func TestGitStatus_TaskViewDegradesToHeadWithoutBaseRef(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	writeReviewedFile(t, dir, "a.txt", "changed\n")
	st, err := m.GitStatus(context.Background(), reviewedTaskID, application.ReviewScopeTask)
	if err != nil {
		t.Fatalf("GitStatus: %v", err)
	}
	if len(st.Files) != 1 || st.Files[0].Path != "a.txt" || st.Files[0].CommittedAhead {
		t.Fatalf("degraded task view = %+v, want a.txt only, committedAhead=false", st.Files)
	}
}

// 降级链：unborn HEAD → 旧侧全空（空树），未跟踪文件全部按新增列出。
func TestGitStatus_TaskViewUnbornHeadListsAllAsAdded(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	runGitInit(t, dir, "init", "-q")
	store := newMockStore()
	seedRepoTask(t, store, reviewedTaskID, "rp1", dir)
	m := newTestManager(t, store, newMockProc(), newMockWorktree(), newMockOC(true))
	writeReviewedFile(t, dir, "b.txt", "b\n")

	st, err := m.GitStatus(ctx, reviewedTaskID, application.ReviewScopeTask)
	if err != nil {
		t.Fatalf("GitStatus on unborn HEAD: %v", err)
	}
	if len(st.Files) != 1 || st.Files[0].Path != "b.txt" || st.Files[0].Additions != 1 || st.Files[0].ReviewState != application.ReviewStateUnreviewed {
		t.Fatalf("unborn task view = %+v, want b.txt added", st.Files)
	}
}

// 降级链：baseRef 存在但与 HEAD 无 merge-base（孤立历史）→ 退化为 HEAD→工作区。
func TestGitStatus_TaskViewNoMergeBaseDegradesToHead(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	initTestGitRepo(t, dir)
	unrelated := gitOutput(t, dir, "rev-parse", "HEAD")
	runGitInit(t, dir, "checkout", "-q", "--orphan", "other")
	runGitInit(t, dir, "rm", "-q", "-f", "--", "README.md")
	commitFile(t, dir, "o.txt", "o\n")

	store := newMockStore()
	row := seedRepoTask(t, store, reviewedTaskID, "rp1", dir)
	row.BaseRef = unrelated
	store.tasks[reviewedTaskID] = row
	m := newTestManager(t, store, newMockProc(), newMockWorktree(), newMockOC(true))
	writeReviewedFile(t, dir, "o.txt", "changed\n")

	st, err := m.GitStatus(ctx, reviewedTaskID, application.ReviewScopeTask)
	if err != nil {
		t.Fatalf("GitStatus without merge-base: %v", err)
	}
	if len(st.Files) != 1 || st.Files[0].Path != "o.txt" || st.Files[0].CommittedAhead {
		t.Fatalf("no-merge-base task view = %+v, want o.txt degraded to HEAD", st.Files)
	}
}

// 撤销拒绝（契约 §4/§8）：unmerged 路径 → invalid_state。
func TestGitDiscard_RejectsUnmerged(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	seedUnmergedPath(t, dir, "a.txt")
	_, err := m.GitDiscard(context.Background(), reviewedTaskID, application.ReviewScopeWorking, "a.txt")
	if !isOpErrCode(err, codeInvalidState) {
		t.Fatalf("unmerged discard: err = %v, want codeInvalidState", err)
	}
}

// 撤销拒绝（契约 §4/§8）：gitlink（子模块条目）→ invalid_state，且不改动工作区。
func TestGitDiscard_RejectsGitlink(t *testing.T) {
	m, dir := setupReviewedRepo(t)
	head := gitOutput(t, dir, "rev-parse", "HEAD")
	runGitInit(t, dir, "update-index", "--add", "--cacheinfo", "160000,"+head+",sub")
	subDir := filepath.Join(dir, "sub")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	runGitInit(t, subDir, "init", "-q")

	_, err := m.GitDiscard(context.Background(), reviewedTaskID, application.ReviewScopeWorking, "sub")
	if !isOpErrCode(err, codeInvalidState) {
		t.Fatalf("gitlink discard: err = %v, want codeInvalidState", err)
	}
	if _, serr := os.Stat(subDir); serr != nil {
		t.Fatalf("gitlink dir touched by rejected discard: %v", serr)
	}
}

// installGitCallCounter 以 PATH 垫片记录每次 git 调用（契约 §8 性能断言：计数调用次数）。
func installGitCallCounter(t *testing.T) string {
	t.Helper()
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	shimDir := t.TempDir()
	logPath := filepath.Join(shimDir, "calls.log")
	script := "#!/bin/sh\necho call >> '" + logPath + "'\nexec '" + realGit + "' \"$@\"\n"
	if err := os.WriteFile(filepath.Join(shimDir, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", shimDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return logPath
}

func gitCallCount(t *testing.T, logPath string) int {
	t.Helper()
	b, err := os.ReadFile(logPath)
	if os.IsNotExist(err) {
		return 0
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Count(string(b), "call")
}

// 性能（契约 §7/§8）：status 刷新的 git 调用次数与变更文件数无关（10 与 100 变更、20 已审 → 调用次数相等）。
func TestGitStatus_ForkCountIndependentOfChangedFiles(t *testing.T) {
	ctx := context.Background()
	counts := map[int]int{}
	for _, n := range []int{10, 100} {
		m, dir := setupReviewedRepo(t)
		for i := 0; i < n; i++ {
			writeReviewedFile(t, dir, fmt.Sprintf("f%03d.txt", i), "v1\n")
		}
		runGitInit(t, dir, "add", "-A")
		runGitInit(t, dir, "commit", "-qm", "many")
		for i := 0; i < n; i++ {
			writeReviewedFile(t, dir, fmt.Sprintf("f%03d.txt", i), "v2\n")
		}
		reviewed := make([]string, 0, 20)
		for i := 0; i < 20; i++ {
			reviewed = append(reviewed, fmt.Sprintf("f%03d.txt", i))
		}
		if _, err := m.BatchMarkGitReviewed(ctx, reviewedTaskID, application.ReviewScopeWorking, reviewed, true); err != nil {
			t.Fatalf("BatchMarkGitReviewed: %v", err)
		}

		logPath := installGitCallCounter(t)
		st, err := m.GitStatus(ctx, reviewedTaskID, application.ReviewScopeWorking)
		if err != nil {
			t.Fatalf("GitStatus(%d): %v", n, err)
		}
		if len(st.Files) != n {
			t.Fatalf("rows = %d for %d changed files", len(st.Files), n)
		}
		counts[n] = gitCallCount(t, logPath)
	}
	if counts[10] != counts[100] {
		t.Fatalf("git fork count depends on file count: 10 files=%d, 100 files=%d", counts[10], counts[100])
	}
	if counts[100] > 8 {
		t.Fatalf("git fork count = %d for 100 changed files, want bounded constant", counts[100])
	}
}

// 规范化：去空白、丢弃空行与 # 注释、去重保序（契约 §2.5.3）。
func TestNormalizeReviewIgnorePatterns(t *testing.T) {
	got, err := reviewignore.Normalize([]string{"# c", "", "  *.snap  ", "*.snap", "*_test.go"})
	if err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if want := []string{"*.snap", "*_test.go"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("normalize = %v, want %v", got, want)
	}
	if _, err := reviewignore.Normalize([]string{"["}); err == nil {
		t.Fatalf("invalid glob accepted")
	}
}
