package task

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"ocdeck/internal/application"
)

// setupMasterRepo 构造 master 视图测试仓库：master=C0（a.txt "a\n"），HEAD 在 work 分支上提交 C1（a.txt "a2\n"）。
// 任务 BaseRef 为空（task 视图降级为 HEAD）。master 与 HEAD 分离，使 master 视图与 working 视图可区分。
func setupMasterRepo(t *testing.T) (*Manager, string) {
	t.Helper()
	dir := t.TempDir()
	initTestGitRepo(t, dir)
	commitFile(t, dir, "a.txt", "a\n")
	runGitInit(t, dir, "update-ref", "refs/heads/master", "HEAD")
	runGitInit(t, dir, "checkout", "-q", "-b", "work")
	commitFile(t, dir, "a.txt", "a2\n")
	store := newMockStore()
	seedRepoTask(t, store, reviewedTaskID, "rp1", dir)
	m := newTestManager(t, store, newMockProc(), newMockWorktree(), newMockOC(true))
	return m, dir
}

// masterRowsByPath 将 status 列表按 path 索引（断言每路径唯一一行）。
func masterRowsByPath(t *testing.T, files []application.GitFileDTO) map[string]application.GitFileDTO {
	t.Helper()
	got := map[string]application.GitFileDTO{}
	for _, f := range files {
		if _, dup := got[f.Path]; dup {
			t.Fatalf("duplicate row for %q: %+v", f.Path, files)
		}
		got[f.Path] = f
	}
	return got
}

// master 视图基线为 master tip（two-dot），不是 HEAD：HEAD 已提交的 C1 仍按 C0→工作区列出；
// working 视图不列出；status 与 diff 同源；committedAhead 恒 false；基线可用性字段正确。
func TestGitMasterView_BaseIsMasterTipNotHead(t *testing.T) {
	ctx := context.Background()
	m, dir := setupMasterRepo(t)
	writeReviewedFile(t, dir, "n.txt", "new\n")

	master, err := m.GitStatus(ctx, reviewedTaskID, application.ReviewScopeMaster)
	if err != nil {
		t.Fatalf("GitStatus(master): %v", err)
	}
	mrows := masterRowsByPath(t, master.Files)
	a, ok := mrows["a.txt"]
	if !ok || a.Additions != 1 || a.Deletions != 1 || a.CommittedAhead {
		t.Fatalf("master a.txt row = %+v (present=%v), want +1 −1 committedAhead=false vs master tip", a, ok)
	}
	if _, ok := mrows["n.txt"]; !ok {
		t.Fatalf("untracked n.txt missing from master view: %+v", master.Files)
	}
	wantOID := gitOutput(t, dir, "rev-parse", "master")
	if !master.MasterAvailable || master.MasterRef != "master" || master.MasterShortOID != wantOID[:7] {
		t.Fatalf("master availability = %+v, want master@%s", master, wantOID[:7])
	}

	working, err := m.GitStatus(ctx, reviewedTaskID, application.ReviewScopeWorking)
	if err != nil {
		t.Fatalf("GitStatus(working): %v", err)
	}
	if _, ok := masterRowsByPath(t, working.Files)["a.txt"]; ok {
		t.Fatalf("working view lists committed a.txt: %+v", working.Files)
	}
	if !working.MasterAvailable || working.MasterRef != "master" {
		t.Fatalf("working response master fields = %+v, want available master", working)
	}

	d, err := m.GitDiff(ctx, reviewedTaskID, application.ReviewScopeMaster, "a.txt")
	if err != nil {
		t.Fatalf("GitDiff(master): %v", err)
	}
	if d.OldContent != "a\n" || d.NewContent != "a2\n" || !d.OldExists {
		t.Fatalf("master diff = old %q new %q exists=%v, want a -> a2 vs master tip", d.OldContent, d.NewContent, d.OldExists)
	}
}

// 三视图审阅状态互相独立（M1.3）：master 盖章不影响 working/task，反之亦然；
// 工作区再改动后各 scope 按各自指纹变为 outdated。
func TestGitMasterView_ReviewedThreeStatesIndependent(t *testing.T) {
	ctx := context.Background()
	m, dir := setupMasterRepo(t)
	writeReviewedFile(t, dir, "a.txt", "a3\n")

	stateOf := func(scope string) string {
		t.Helper()
		st, err := m.GitStatus(ctx, reviewedTaskID, scope)
		if err != nil {
			t.Fatalf("GitStatus(%s): %v", scope, err)
		}
		return masterRowsByPath(t, st.Files)["a.txt"].ReviewState
	}
	expectStates := func(step string, task, working, master string) {
		t.Helper()
		if got := stateOf(application.ReviewScopeTask); got != task {
			t.Fatalf("%s: task state = %q, want %q", step, got, task)
		}
		if got := stateOf(application.ReviewScopeWorking); got != working {
			t.Fatalf("%s: working state = %q, want %q", step, got, working)
		}
		if got := stateOf(application.ReviewScopeMaster); got != master {
			t.Fatalf("%s: master state = %q, want %q", step, got, master)
		}
	}

	expectStates("initial", application.ReviewStateUnreviewed, application.ReviewStateUnreviewed, application.ReviewStateUnreviewed)

	res, err := m.BatchMarkGitReviewed(ctx, reviewedTaskID, application.ReviewScopeMaster, []string{"a.txt"}, true)
	if err != nil {
		t.Fatalf("mark master: %v", err)
	}
	if len(res.Results) != 1 || res.Results[0].Result != "reviewed" {
		t.Fatalf("mark master results = %+v, want reviewed", res.Results)
	}
	expectStates("after master mark", application.ReviewStateUnreviewed, application.ReviewStateUnreviewed, application.ReviewStateReviewed)

	if _, err := m.BatchMarkGitReviewed(ctx, reviewedTaskID, application.ReviewScopeWorking, []string{"a.txt"}, true); err != nil {
		t.Fatalf("mark working: %v", err)
	}
	expectStates("after working mark", application.ReviewStateUnreviewed, application.ReviewStateReviewed, application.ReviewStateReviewed)

	writeReviewedFile(t, dir, "a.txt", "a4\n")
	expectStates("after worktree edit", application.ReviewStateUnreviewed, application.ReviewStateOutdated, application.ReviewStateOutdated)
}

// master 视图禁用撤销（M1.3）：POST discard scope=master → invalid_input，工作区文件不被改动。
func TestGitDiscard_RejectsMasterScope(t *testing.T) {
	m, dir := setupMasterRepo(t)
	writeReviewedFile(t, dir, "a.txt", "a3\n")

	_, err := m.GitDiscard(context.Background(), reviewedTaskID, application.ReviewScopeMaster, "a.txt")
	if !isOpErrCode(err, codeInvalidInput) {
		t.Fatalf("discard scope=master: err = %v, want codeInvalidInput", err)
	}
	b, rerr := os.ReadFile(filepath.Join(dir, "a.txt"))
	if rerr != nil || string(b) != "a3\n" {
		t.Fatalf("a.txt after rejected discard = %q (%v), want untouched", b, rerr)
	}
}

// 无 master/main 类基线（M1.2）：view=master 与 diff scope=master 返回 invalid_state；
// working/task 响应仍成功，masterAvailable=false 且基线字段为空。
func TestGitMasterView_UnavailableWithoutMasterOrMain(t *testing.T) {
	ctx := context.Background()
	m, dir := setupMasterRepo(t)
	for _, ref := range []string{"refs/heads/master", "refs/heads/main"} {
		// 不存在的 ref 删除失败无需处理：目的只是保证候选全部缺失。
		_ = exec.Command("git", "-C", dir, "update-ref", "-d", ref).Run()
	}

	if _, err := m.GitStatus(ctx, reviewedTaskID, application.ReviewScopeMaster); !isOpErrCode(err, codeInvalidState) {
		t.Fatalf("GitStatus(master) err = %v, want codeInvalidState", err)
	}
	if _, err := m.GitDiff(ctx, reviewedTaskID, application.ReviewScopeMaster, "a.txt"); !isOpErrCode(err, codeInvalidState) {
		t.Fatalf("GitDiff(master) err = %v, want codeInvalidState", err)
	}
	for _, scope := range []string{application.ReviewScopeWorking, application.ReviewScopeTask} {
		st, err := m.GitStatus(ctx, reviewedTaskID, scope)
		if err != nil {
			t.Fatalf("GitStatus(%s): %v", scope, err)
		}
		if st.MasterAvailable || st.MasterRef != "" || st.MasterShortOID != "" {
			t.Fatalf("GitStatus(%s) master fields = %+v, want unavailable", scope, st)
		}
	}
}

// 性能（M1.4）：master 视图 status 的 git 调用次数与变更文件数无关（10 与 100 变更、20 已审）。
func TestGitStatusMasterForkCountIndependentOfChangedFiles(t *testing.T) {
	ctx := context.Background()
	counts := map[int]int{}
	for _, n := range []int{10, 100} {
		dir := t.TempDir()
		initTestGitRepo(t, dir)
		for i := 0; i < n; i++ {
			writeReviewedFile(t, dir, fmt.Sprintf("f%03d.txt", i), "v1\n")
		}
		runGitInit(t, dir, "add", "-A")
		runGitInit(t, dir, "commit", "-qm", "many")
		runGitInit(t, dir, "update-ref", "refs/heads/master", "HEAD")
		runGitInit(t, dir, "checkout", "-q", "-b", "work")
		for i := 0; i < n; i++ {
			writeReviewedFile(t, dir, fmt.Sprintf("f%03d.txt", i), "v2\n")
		}
		store := newMockStore()
		seedRepoTask(t, store, reviewedTaskID, "rp1", dir)
		m := newTestManager(t, store, newMockProc(), newMockWorktree(), newMockOC(true))

		reviewed := make([]string, 0, 20)
		for i := 0; i < 20; i++ {
			reviewed = append(reviewed, fmt.Sprintf("f%03d.txt", i))
		}
		if _, err := m.BatchMarkGitReviewed(ctx, reviewedTaskID, application.ReviewScopeMaster, reviewed, true); err != nil {
			t.Fatalf("BatchMarkGitReviewed(master): %v", err)
		}

		logPath := installGitCallCounter(t)
		st, err := m.GitStatus(ctx, reviewedTaskID, application.ReviewScopeMaster)
		if err != nil {
			t.Fatalf("GitStatus(master, %d): %v", n, err)
		}
		if len(st.Files) != n {
			t.Fatalf("rows = %d for %d changed files", len(st.Files), n)
		}
		counts[n] = gitCallCount(t, logPath)
	}
	if counts[10] != counts[100] {
		t.Fatalf("master status fork count depends on file count: 10 files=%d, 100 files=%d", counts[10], counts[100])
	}
	if counts[100] > 8 {
		t.Fatalf("master status fork count = %d for 100 changed files, want bounded constant", counts[100])
	}
}
