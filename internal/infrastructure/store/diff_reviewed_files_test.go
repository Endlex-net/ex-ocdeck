// diff_reviewed_files_test.go 落实 diff reviewed 三态持久化（docs/review-mode-p0-contract.md §1.1）：
// 一键一指纹的 upsert 覆盖、scope 过滤、幂等删除、scope CHECK 约束、任务删除级联。
package store

import (
	"context"
	"testing"
)

func TestDiffReviewedFiles_UpsertListDelete(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	seedShellCounterTask(t, db, "t1")

	if err := db.UpsertDiffReviewedFile(ctx, "t1", "working", DiffReviewedRow{Path: "a.txt", Fingerprint: "fp1", WorktreeStat: "s1", WorktreeDigest: "d1"}); err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if err := db.UpsertDiffReviewedFile(ctx, "t1", "working", DiffReviewedRow{Path: "a.txt", Fingerprint: "fp2", WorktreeStat: "s2", WorktreeDigest: "d2"}); err != nil {
		t.Fatalf("upsert overwrite: %v", err)
	}
	if err := db.UpsertDiffReviewedFile(ctx, "t1", "task", DiffReviewedRow{Path: "a.txt", Fingerprint: "fb"}); err != nil {
		t.Fatalf("upsert task: %v", err)
	}

	rows, err := db.ListDiffReviewedFiles(ctx, "t1", "working")
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(rows) != 1 || rows[0] != (DiffReviewedRow{Path: "a.txt", Fingerprint: "fp2", WorktreeStat: "s2", WorktreeDigest: "d2"}) {
		t.Fatalf("working rows = %+v, want single overwritten row", rows)
	}
	if rows, err := db.ListDiffReviewedFiles(ctx, "t1", "task"); err != nil || len(rows) != 1 || rows[0].Fingerprint != "fb" {
		t.Fatalf("task rows = %+v err=%v, want scope-isolated row", rows, err)
	}

	if err := db.DeleteDiffReviewedFile(ctx, "t1", "working", "a.txt"); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if err := db.DeleteDiffReviewedFile(ctx, "t1", "working", "a.txt"); err != nil {
		t.Fatalf("delete must be idempotent: %v", err)
	}
	if rows, _ := db.ListDiffReviewedFiles(ctx, "t1", "working"); len(rows) != 0 {
		t.Fatalf("rows after delete = %+v, want empty", rows)
	}
}

func TestDiffReviewedFiles_ScopeCheckAndCascade(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	seedShellCounterTask(t, db, "t1")

	if err := db.UpsertDiffReviewedFile(ctx, "t1", "staged", DiffReviewedRow{Path: "a.txt", Fingerprint: "x"}); err == nil {
		t.Fatal("scope outside task|working must be rejected by CHECK")
	}
	if err := db.UpsertDiffReviewedFile(ctx, "missing", "working", DiffReviewedRow{Path: "a.txt", Fingerprint: "x"}); err == nil {
		t.Fatal("upsert for unknown task must fail (FK)")
	}

	if err := db.UpsertDiffReviewedFile(ctx, "t1", "working", DiffReviewedRow{Path: "a.txt", Fingerprint: "x"}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.DeleteTask(ctx, "t1"); err != nil {
		t.Fatalf("delete task: %v", err)
	}
	var n int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM diff_reviewed_files`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("reviewed rows after task delete = %d, want 0 (cascade)", n)
	}
}
