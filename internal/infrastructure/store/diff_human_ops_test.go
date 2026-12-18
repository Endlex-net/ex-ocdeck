package store

import (
	"context"
	"errors"
	"testing"
)

func mustHumanOp(t *testing.T, db *DB, taskID, path string) (DiffHumanOpRow, bool) {
	t.Helper()
	r, ok, err := db.GetDiffHumanOp(context.Background(), taskID, path)
	if err != nil {
		t.Fatalf("GetDiffHumanOp: %v", err)
	}
	return r, ok
}

// fold 以固定 next 状态回调调用 FoldDiffHumanEdit（keep=false 删除）。
func foldTo(t *testing.T, db *DB, taskID, path string, next DiffHumanOpRow, keep bool) {
	t.Helper()
	if err := db.FoldDiffHumanEdit(context.Background(), taskID, path,
		func(cur DiffHumanOpRow, found bool) (DiffHumanOpRow, bool, error) { return next, keep, nil }); err != nil {
		t.Fatalf("FoldDiffHumanEdit: %v", err)
	}
}

// 折叠持久化：插入保留 first_at，更新保留 first_at 与行身份；keep=false 删除行（自抵消）。
func TestFoldDiffHumanEdit_InsertUpdateDelete(t *testing.T) {
	db := openTestDB(t)
	seedDiffReviewTask(t, db, "t1")

	foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BaselineZlib: []byte("z"), BeforeHash: "h0", AfterHash: "h1", Revision: 1, UpdatedAt: 10, Diffstat: "+1 −0"}, true)
	r, ok := mustHumanOp(t, db, "t1", "a.go")
	if !ok || r.Revision != 1 || r.BeforeHash != "h0" || r.Diffstat != "+1 −0" || string(r.BaselineZlib) != "z" || r.FirstAt == 0 {
		t.Fatalf("insert: row = %+v ok=%v", r, ok)
	}
	first := r.FirstAt

	foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BaselineZlib: []byte("z"), BeforeHash: "h0", AfterHash: "h2", Revision: 2, UpdatedAt: 20, Diffstat: "+2 −1"}, true)
	r, _ = mustHumanOp(t, db, "t1", "a.go")
	if r.Revision != 2 || r.AfterHash != "h2" || r.Diffstat != "+2 −1" || r.FirstAt != first {
		t.Fatalf("update: row = %+v (first_at want %d)", r, first)
	}

	foldTo(t, db, "t1", "a.go", DiffHumanOpRow{}, false)
	if _, ok := mustHumanOp(t, db, "t1", "a.go"); ok {
		t.Fatalf("keep=false: row still present")
	}
}

// 撤销覆盖同路径未同步 edit（op_type=discard、revision 递增、diffstat 物化）并原子清理 reviewed 全部 scope 与未提交批注。
func TestApplyDiffDiscard_TripleAtomicCleanup(t *testing.T) {
	db := openTestDB(t)
	ctx := context.Background()
	seedDiffReviewTask(t, db, "t1")
	foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BeforeHash: "h0", AfterHash: "h1", Revision: 1}, true)
	for _, scope := range []string{"task", "working"} {
		if err := db.UpsertDiffReviewedFile(ctx, "t1", scope, DiffReviewedRow{Path: "a.go", Fingerprint: "fp"}); err != nil {
			t.Fatal(err)
		}
	}
	createTestAnnotation(t, db, "a1", "t1")

	cleared, err := db.ApplyDiffDiscard(ctx, "t1", "a.go", "delete", nil, "", "−3")
	if err != nil {
		t.Fatal(err)
	}
	if cleared != 1 {
		t.Fatalf("cleared annotations = %d, want 1", cleared)
	}
	r, _ := mustHumanOp(t, db, "t1", "a.go")
	if r.OpType != "discard" || r.DiscardMode != "delete" || r.Revision != 2 || r.BaselineZlib != nil || r.Diffstat != "−3" {
		t.Fatalf("discard overwrite: row = %+v", r)
	}
	for _, scope := range []string{"task", "working"} {
		rows, err := db.ListDiffReviewedFiles(ctx, "t1", scope)
		if err != nil {
			t.Fatal(err)
		}
		if len(rows) != 0 {
			t.Fatalf("reviewed scope %s rows = %d, want 0", scope, len(rows))
		}
	}
}

// 已进入提交快照的批注不被撤销清理（在途/历史快照不动，契约 §4）。
func TestApplyDiffDiscard_KeepsSubmittedAnnotations(t *testing.T) {
	db := openTestDB(t)
	ctx := context.Background()
	seedDiffReviewTask(t, db, "t1")
	a := createTestAnnotation(t, db, "a1", "t1")
	createQueuedSubmissionWithItems(t, db, "s1", "t1", "msg_s1", []DiffAnnotationRow{a})

	cleared, err := db.ApplyDiffDiscard(ctx, "t1", "a.go", "restore", nil, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if cleared != 0 {
		t.Fatalf("cleared = %d, want 0 (annotation already submitted)", cleared)
	}
	if _, err := db.GetDiffAnnotation(ctx, "a1"); err != nil {
		t.Fatalf("submitted annotation removed: %v", err)
	}
}

// 提交同事务 claim 人类改动快照：同 (path, revision) 已在途时第二个 human_ops 提交整体拒绝（零落库），
// 不产生"无快照却带 payload"的第二条提交（契约 §5.4 去重）。
func TestCreateDiffReviewSubmission_OpsDedupeInFlight(t *testing.T) {
	db := openTestDB(t)
	ctx := context.Background()
	seedDiffReviewTask(t, db, "t1")
	foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BeforeHash: "h0", AfterHash: "h1", Revision: 1}, true)
	ops := []DiffReviewSubmissionOpRow{{Path: "a.go", OpType: "edit", OpRevision: 1, Diffstat: "+1 −0"}}
	mk := func(id string) CreateDiffReviewSubmissionInput {
		return CreateDiffReviewSubmissionInput{
			Submission: DiffReviewSubmissionRow{ID: id, TaskID: "t1", Kind: "human_ops", Status: DiffReviewStatusQueued, MessageID: "msg_" + id},
			Ops:        ops,
		}
	}
	if _, err := db.CreateDiffReviewSubmission(ctx, mk("s1")); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CreateDiffReviewSubmission(ctx, mk("s2")); !errors.Is(err, ErrDiffReviewNoHumanOps) {
		t.Fatalf("second submission err = %v, want ErrDiffReviewNoHumanOps", err)
	}
	inFlight, err := db.ListInFlightDiffReviewOps(ctx, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if len(inFlight) != 1 {
		t.Fatalf("in-flight ops = %d, want 1", len(inFlight))
	}
	if _, err := db.GetDiffReviewSubmission(ctx, "s2"); err == nil {
		t.Fatal("second submission persisted, want zero persistence")
	}
}

// sent 清理按 (path, op_revision) 匹配：发送期间再编辑（revision 递增）保留，未变更则删除（契约 §5.4）。
func TestCompleteSentCleanup_HumanOpsRevisionCAS(t *testing.T) {
	cases := []struct {
		name             string
		reeditDuringSend bool
		wantRows         int
	}{
		{"unchanged revision cleared", false, 0},
		{"re-edited during send kept", true, 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			db := openTestDB(t)
			ctx := context.Background()
			seedDiffReviewTask(t, db, "t1")
			foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BeforeHash: "h0", AfterHash: "h1", Revision: 1}, true)
			if _, err := db.CreateDiffReviewSubmission(ctx, CreateDiffReviewSubmissionInput{
				Submission: DiffReviewSubmissionRow{ID: "s1", TaskID: "t1", Kind: "human_ops", Status: DiffReviewStatusQueued, MessageID: "msg_s1"},
				Ops:        []DiffReviewSubmissionOpRow{{Path: "a.go", OpType: "edit", OpRevision: 1, Diffstat: "+1 −0"}},
			}); err != nil {
				t.Fatal(err)
			}
			if ok, err := db.CASDiffReviewSubmission(ctx, "s1", DiffReviewStatusQueued, DiffReviewStatusSending, ""); err != nil || !ok {
				t.Fatalf("CAS queued→sending: ok=%v err=%v", ok, err)
			}
			if tc.reeditDuringSend {
				foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BeforeHash: "h0", AfterHash: "h2", Revision: 2}, true)
			}
			if ok, err := db.CompleteDiffReviewSentCleanup(ctx, "s1"); err != nil || !ok {
				t.Fatalf("CompleteDiffReviewSentCleanup: ok=%v err=%v", ok, err)
			}
			rows, err := db.ListDiffHumanOps(ctx, "t1")
			if err != nil {
				t.Fatal(err)
			}
			if len(rows) != tc.wantRows {
				t.Fatalf("human ops after sent = %d, want %d", len(rows), tc.wantRows)
			}
		})
	}
}
