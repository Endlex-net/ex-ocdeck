package diffreview

import (
	"context"
	"errors"
	"strings"
	"testing"
)

// humanOpsRepo 有状态的人类改动仓库：覆盖 mockRepo 中的 human-op 方法，其余沿用 mockRepo。
type humanOpsRepo struct {
	*mockRepo
	ops map[string]DiffHumanOpRecord
	// failFold 非 nil 时 FoldDiffHumanEdit 返回该错误（不改状态）。
	failFold error
}

func newHumanOpsRepo() *humanOpsRepo {
	return &humanOpsRepo{mockRepo: newMockRepo(), ops: map[string]DiffHumanOpRecord{}}
}

func (r *humanOpsRepo) ListDiffHumanOps(_ context.Context, _ string) ([]DiffHumanOpRecord, error) {
	out := []DiffHumanOpRecord{}
	for _, op := range r.ops {
		out = append(out, op)
	}
	return out, nil
}

func (r *humanOpsRepo) FoldDiffHumanEdit(_ context.Context, _, path string, fold func(DiffHumanOpRecord, bool) (DiffHumanOpRecord, bool, error)) error {
	if r.failFold != nil {
		return r.failFold
	}
	cur, found := r.ops[path]
	next, keep, err := fold(cur, found)
	if err != nil {
		return err
	}
	if keep {
		next.Path = path
		r.ops[path] = next
	} else {
		delete(r.ops, path)
	}
	return nil
}

func (r *humanOpsRepo) DeleteDiffHumanOps(_ context.Context, _ string, paths []string) error {
	if len(paths) == 0 {
		r.ops = map[string]DiffHumanOpRecord{}
		return nil
	}
	for _, p := range paths {
		delete(r.ops, p)
	}
	return nil
}

// writeBytes 用固定写前/写后字节模拟一次真实写回（记账在模拟写盘前调用）。
func writeBytes(t *testing.T, svc *Service, port *fakeFileEditPort, pre, post string) error {
	t.Helper()
	port.pre, port.post = []byte(pre), []byte(post)
	port.writeResult = FileEditWriteResult{BaseHash: SHA256Hex([]byte(post))}
	_, err := svc.WriteFile(context.Background(), "t1", FileEditWriteRequest{
		Path: "f.txt", Content: post, BaseHash: SHA256Hex([]byte(pre)), LineEnding: LineEndingLF, BaseMode: "0644",
	})
	return err
}

// 折叠（契约 §5.2，端到端经 WriteFile）：首次写回插入 edit；再次写回保留基线、rev+1、diffstat 按基线重算；
// 写回回到基线内容自抵消删除。
func TestWriteFile_FoldEditUpdateAndSelfCancel(t *testing.T) {
	repo := newHumanOpsRepo()
	port := &fakeFileEditPort{}
	svc := New(Options{FileEdit: port, Repo: repo})

	if err := writeBytes(t, svc, port, "a\nb\n", "a\nB\n"); err != nil {
		t.Fatal(err)
	}
	op := repo.ops["f.txt"]
	if op.OpType != "edit" || op.Revision != 1 || op.Diffstat != "+1 −1" || op.BeforeHash != SHA256Hex([]byte("a\nb\n")) {
		t.Fatalf("first write: op = %+v", op)
	}

	if err := writeBytes(t, svc, port, "a\nB\n", "a\nB\nc\n"); err != nil {
		t.Fatal(err)
	}
	op = repo.ops["f.txt"]
	if op.Revision != 2 || op.Diffstat != "+2 −1" || op.BeforeHash != SHA256Hex([]byte("a\nb\n")) {
		t.Fatalf("second write keeps baseline and recomputes diffstat: op = %+v", op)
	}

	// 回到基线内容（hash == before_hash）→ 自抵消删除。
	if err := writeBytes(t, svc, port, "a\nB\nc\n", "a\nb\n"); err != nil {
		t.Fatal(err)
	}
	if _, ok := repo.ops["f.txt"]; ok {
		t.Fatalf("self-cancel: op still present: %+v", repo.ops["f.txt"])
	}
}

// 撤销后再编辑（rebaseline，契约 §5.2 修正）：基线重置为写前内容，明细为「撤销后又改了什么」。
func TestWriteFile_DiscardRowRebaselinesOnEdit(t *testing.T) {
	repo := newHumanOpsRepo()
	repo.ops["f.txt"] = DiffHumanOpRecord{OpType: "discard", DiscardMode: "restore", BaselineZlib: HumanOpBaseline([]byte("gone\n")), BeforeHash: "x", Revision: 1}
	port := &fakeFileEditPort{}
	svc := New(Options{FileEdit: port, Repo: repo})

	if err := writeBytes(t, svc, port, "restored\n", "restored\nmore\n"); err != nil {
		t.Fatal(err)
	}
	op := repo.ops["f.txt"]
	if op.OpType != "edit" || op.DiscardMode != "" || op.Revision != 2 || op.Diffstat != "+1 −0" {
		t.Fatalf("rebaseline: op = %+v", op)
	}
	base, err := decodeHumanOpBaseline(op.BaselineZlib)
	if err != nil || string(base) != "restored\n" {
		t.Fatalf("rebaseline baseline = %q (%v), want restored content", base, err)
	}
}

// 记账失败（先记账后写文件，修复 2）：记账重试一次仍失败 → ErrHumanOpRecordFailed，
// 文案表明文件未写入、可重试（不再是"需重新读取"）。
func TestWriteFile_RecordFailureSurfacesExplicitError(t *testing.T) {
	repo := newHumanOpsRepo()
	repo.failFold = errors.New("db locked")
	port := &fakeFileEditPort{}
	svc := New(Options{FileEdit: port, Repo: repo})

	err := writeBytes(t, svc, port, "a\n", "b\n")
	if !errors.Is(err, ErrHumanOpRecordFailed) {
		t.Fatalf("err = %v, want ErrHumanOpRecordFailed", err)
	}
	if !strings.Contains(err.Error(), "not written") {
		t.Fatalf("error text must state the file was not written: %v", err)
	}
}

// rename 失败：记账经 rollback 恢复到记账前状态（既有 edit 行的原值保留；新建行被删除）。
func TestWriteFile_RenameFailureRollsBackRecord(t *testing.T) {
	repo := newHumanOpsRepo()
	port := &fakeFileEditPort{}
	svc := New(Options{FileEdit: port, Repo: repo})

	// 无既有行：rename 失败后不得残留新建的 edit 行。
	port.renameErr = errors.New("rename: EIO")
	if err := writeBytes(t, svc, port, "a\n", "b\n"); err == nil {
		t.Fatal("want rename error")
	}
	if _, ok := repo.ops["f.txt"]; ok {
		t.Fatalf("rollback left a phantom op: %+v", repo.ops["f.txt"])
	}

	// 既有 edit 行：rename 失败后须恢复为原值（rev/after_hash 不变）。
	port.renameErr = nil
	if err := writeBytes(t, svc, port, "a\n", "a\nB\n"); err != nil {
		t.Fatal(err)
	}
	before := repo.ops["f.txt"]
	port.renameErr = errors.New("rename: EIO")
	if err := writeBytes(t, svc, port, "a\nB\n", "a\nB\nc\n"); err == nil {
		t.Fatal("want rename error")
	}
	if got := repo.ops["f.txt"]; got.Revision != before.Revision || got.AfterHash != before.AfterHash || got.Diffstat != before.Diffstat {
		t.Fatalf("rollback did not restore prior row: got %+v, want %+v", got, before)
	}
}

// 列表为纯 DB 读取（契约 §7）：service 未注入 FileEdit 时仍可工作，证明 GET 路径不触达工作区/git。
func TestListHumanOps_PureDBNoFileEdit(t *testing.T) {
	repo := newHumanOpsRepo()
	repo.ops["a.go"] = DiffHumanOpRecord{Path: "a.go", OpType: "edit", Diffstat: "+3 −1", UpdatedAt: 7}
	svc := New(Options{Repo: repo})

	views, err := svc.ListHumanOps(context.Background(), "t1")
	if err != nil {
		t.Fatal(err)
	}
	if len(views) != 1 || views[0].Diffstat != "+3 −1" || views[0].UpdatedAt != 7 {
		t.Fatalf("views = %+v", views)
	}
}

// 明细渲染：超 200 行截断并标注（§5.3）。
func TestRenderHumanOp_TruncatesAt200Lines(t *testing.T) {
	var b strings.Builder
	for i := 0; i < 300; i++ {
		b.WriteString("line\n")
	}
	op := DiffHumanOpRecord{Path: "big.txt", OpType: "edit", BaselineZlib: HumanOpBaseline([]byte(""))}
	detail, err := renderHumanOp(op, []byte(b.String()), true)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(detail, "已截断，共 300 行变更") {
		t.Fatalf("truncation note missing")
	}
	if got := strings.Count(detail, "+line"); got != 200 {
		t.Fatalf("kept changed lines = %d, want 200", got)
	}
}

// 基线缺失（超限/二进制降级）→ 明细说明降级。
func TestRenderHumanOp_MissingBaselineDegrades(t *testing.T) {
	detail, err := renderHumanOp(DiffHumanOpRecord{Path: "huge.bin", OpType: "edit"}, []byte("x"), true)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(detail, "无法展示逐行明细") {
		t.Fatalf("degrade detail = %q", detail)
	}
}

// discard 明细只给撤销行数摘要，不含被撤销内容全文（§5.3）。
func TestRenderHumanOp_DiscardSummaryOnly(t *testing.T) {
	op := DiffHumanOpRecord{Path: "a.go", OpType: "discard", DiscardMode: "restore", BaselineZlib: HumanOpBaseline([]byte("l1\nl2\n"))}
	detail, err := renderHumanOp(op, nil, false)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(detail, "撤销（restore）：撤销了 2 行") || strings.Contains(detail, "l1") {
		t.Fatalf("discard summary = %q", detail)
	}
}

// AI 混入标注（§5.3 必须）：mixed=true 时块内带固定警告；否则不带。
func TestRenderHumanOpBlock_AIMixWarning(t *testing.T) {
	op := DiffHumanOpRecord{Path: "a.go", OpType: "edit", Diffstat: "+1 −0"}
	if got := renderHumanOpBlock(op, "+x", true); !strings.Contains(got, humanOpMixedWarning) {
		t.Fatalf("mixed block missing warning: %q", got)
	}
	if got := renderHumanOpBlock(op, "+x", false); strings.Contains(got, "⚠") {
		t.Fatalf("clean block carries warning: %q", got)
	}
}

// human_ops 提交携带期间人类改动节（§5.3/§5.4）：明细块带 diffstat 快照；工作区 hash 偏离 after_hash 时标注 AI 混入。
func TestCreateSubmission_HumanOpsPayloadSectionAndMixLabel(t *testing.T) {
	build := func(current string) (DiffReviewSubmissionRecord, error) {
		repo := newHumanOpsRepo()
		repo.ops["f.txt"] = DiffHumanOpRecord{
			Path: "f.txt", OpType: "edit", BaselineZlib: HumanOpBaseline([]byte("a\n")),
			BeforeHash: SHA256Hex([]byte("a\n")), AfterHash: SHA256Hex([]byte("a\nb\n")),
			Revision: 3, Diffstat: "+1 −0",
		}
		rt := &mockRuntime{snap: RuntimeSnapshot{HasRuntime: true, HasAnchorSession: true, AnchorSessionID: "sess1", InstVersion: "v1"}, probeCap: CapabilitySupported}
		svc := newTestService(repo, &mockScope{found: true, kind: "repo"}, &mockDiff{}, rt, &mockPrompt{})
		svc.fileEdit = &fakeFileEditPort{rawResult: FileEditRawFile{Exists: true, Bytes: []byte(current)}}
		sub, _, err := svc.CreateSubmission(context.Background(), CreateSubmissionRequest{TaskID: "t1", Kind: SubmissionKindHumanOps})
		return sub, err
	}

	sub, err := build("a\nb\n")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"## 期间人类手动改动", humanOpsInstruction, "### f.txt · 人类编辑 +1 −0", "+b"} {
		if !strings.Contains(sub.Payload, want) {
			t.Fatalf("payload missing %q:\n%s", want, sub.Payload)
		}
	}
	if strings.Contains(sub.Payload, humanOpMixedWarning) {
		t.Fatalf("clean payload carries AI-mix warning")
	}

	mixed, err := build("a\nb\nc\n")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(mixed.Payload, humanOpMixedWarning) {
		t.Fatalf("AI-mix warning missing when worktree diverged from after_hash:\n%s", mixed.Payload)
	}
}

// 提交 kind 准入（契约 §5.4）：human_ops 无待同步改动 → ErrNoHumanOps；commit 可零批注零 ops；未知 kind 拒绝。
func TestCreateSubmission_KindAdmission(t *testing.T) {
	newSvc := func(repo DiffReviewRepository) *Service {
		rt := &mockRuntime{snap: RuntimeSnapshot{HasRuntime: true, HasAnchorSession: true, AnchorSessionID: "sess1", InstVersion: "v1"}, probeCap: CapabilitySupported}
		return newTestService(repo, &mockScope{found: true, kind: "repo"}, &mockDiff{}, rt, &mockPrompt{})
	}

	svc := newSvc(newHumanOpsRepo())
	if _, _, err := svc.CreateSubmission(context.Background(), CreateSubmissionRequest{TaskID: "t1", Kind: SubmissionKindHumanOps}); !errors.Is(err, ErrNoHumanOps) {
		t.Fatalf("human_ops without ops: err = %v, want ErrNoHumanOps", err)
	}

	svc = newSvc(newHumanOpsRepo())
	sub, _, err := svc.CreateSubmission(context.Background(), CreateSubmissionRequest{TaskID: "t1", Kind: SubmissionKindCommit})
	if err != nil {
		t.Fatalf("commit with zero annotations: %v", err)
	}
	if sub.Kind != SubmissionKindCommit {
		t.Fatalf("kind = %q, want commit", sub.Kind)
	}

	svc = newSvc(newHumanOpsRepo())
	if _, _, err := svc.CreateSubmission(context.Background(), CreateSubmissionRequest{TaskID: "t1", Kind: "bogus"}); !errors.Is(err, ErrInvalidSubmissionKind) {
		t.Fatalf("unknown kind: err = %v, want ErrInvalidSubmissionKind", err)
	}
}
