package store

import (
	"context"
	"testing"
)

// 存量兼容（契约 §3，修复 4）：重构前写入的批注行带 ref='HEAD'/untracked=1。身份已不含 ref/untracked，
// 这些旧行必须仍可列出、可编辑、可提交（快照 revision 复核）、可在 sent 清理中按 id+revision 删除，
// 且不因 ref 维度错配而丢失。
func TestAnnotationLegacyRefUntrackedRowsStillWork(t *testing.T) {
	db := openTestDB(t)
	ctx := context.Background()
	seedDiffReviewTask(t, db, "t1")
	if _, err := db.ExecContext(ctx,
		`INSERT INTO diff_annotations
		   (id, task_id, path, side, ref, untracked, start_line, end_line, snapshot_start_line, snapshot, snapshot_line_count, comment, revision, created_at, updated_at)
		 VALUES ('legacy', 't1', 'a.go', 'new', 'HEAD', 1, 2, 2, 1, 'x\n', 1, 'old', 1, 1, 1)`); err != nil {
		t.Fatal(err)
	}
	// 列表：按 task 返回旧行，path/side 可用于身份匹配。
	list, err := db.ListDiffAnnotationsByTask(ctx, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].Path != "a.go" || list[0].Side != "new" || list[0].Revision != 1 {
		t.Fatalf("legacy list = %+v, want single a.go/new rev1", list)
	}

	// 编辑：按 id 更新，revision 严格 +1。
	upd, err := db.UpdateDiffAnnotationComment(ctx, "legacy", "edited")
	if err != nil {
		t.Fatal(err)
	}
	if upd.Revision != 2 {
		t.Fatalf("legacy edit revision = %d, want 2", upd.Revision)
	}

	// 提交：快照 item 以当前 revision 复核通过（与 ref 无关），并写固定 ref ''。
	if _, err := db.CreateDiffReviewSubmission(ctx, CreateDiffReviewSubmissionInput{
		Submission: DiffReviewSubmissionRow{ID: "s1", TaskID: "t1", Kind: "review", Status: DiffReviewStatusQueued, MessageID: "msg_s1"},
		Items: []DiffReviewSubmissionItemRow{{
			SubmissionID: "s1", AnnotationID: "legacy", AnnotationRevision: 2, Path: "a.go", Side: "new",
			StartLine: 2, EndLine: 2, SnapshotStartLine: 1, Snapshot: "x\n", Comment: "edited",
		}},
	}); err != nil {
		t.Fatalf("submit legacy annotation: %v", err)
	}

	// sent 清理：按 id+revision 删除旧行（未再编辑则清理）。
	if ok, err := db.CASDiffReviewSubmission(ctx, "s1", DiffReviewStatusQueued, DiffReviewStatusSending, ""); err != nil || !ok {
		t.Fatalf("CAS queued→sending: ok=%v err=%v", ok, err)
	}
	if ok, err := db.CompleteDiffReviewSentCleanup(ctx, "s1"); err != nil || !ok {
		t.Fatalf("sent cleanup: ok=%v err=%v", ok, err)
	}
	if _, err := db.GetDiffAnnotation(ctx, "legacy"); err == nil {
		t.Fatal("legacy annotation survived sent cleanup at matching revision")
	}
}
