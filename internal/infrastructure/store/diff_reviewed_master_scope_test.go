package store

import (
	"context"
	"testing"
)

// diff_reviewed_files.scope CHECK 扩展为 ('task','working','master')（M1.3）：master 可写、三视图互相独立，
// 已废弃的 branch 值被拒绝。
func TestDiffReviewedFiles_MasterScopeAcceptedBranchRejected(t *testing.T) {
	db := openTestDB(t)
	ctx := context.Background()
	seedDiffReviewTask(t, db, "t1")

	if err := db.UpsertDiffReviewedFile(ctx, "t1", "master", DiffReviewedRow{Path: "a.txt", Fingerprint: "fp-m"}); err != nil {
		t.Fatalf("upsert master: %v", err)
	}
	if err := db.UpsertDiffReviewedFile(ctx, "t1", "working", DiffReviewedRow{Path: "a.txt", Fingerprint: "fp-w"}); err != nil {
		t.Fatalf("upsert working: %v", err)
	}
	rows, err := db.ListDiffReviewedFiles(ctx, "t1", "master")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].Fingerprint != "fp-m" {
		t.Fatalf("master rows = %+v, want single fp-m (scopes independent)", rows)
	}
	if err := db.UpsertDiffReviewedFile(ctx, "t1", "branch", DiffReviewedRow{Path: "a.txt", Fingerprint: "x"}); err == nil {
		t.Fatal("retired scope 'branch' accepted, want CHECK rejection")
	}
}
