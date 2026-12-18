package store

import (
	"context"
	"testing"
)

// 待同步视图（修复：在途 claim 不计入待同步）：入队后 ListDiffHumanOps 为空；
// 在途期间再编辑（revision 变化）的 op 重新出现；sent 清理后仅未再编辑的 op 消失。
func TestListDiffHumanOps_ExcludesInFlightClaims(t *testing.T) {
	ctx := context.Background()

	t.Run("queued and sent without re-edit", func(t *testing.T) {
		db := openTestDB(t)
		seedDiffReviewTask(t, db, "t1")
		foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BeforeHash: "h0", AfterHash: "h1", Revision: 1}, true)
		if _, err := db.CreateDiffReviewSubmission(ctx, claimSubmission("s1", "human_ops",
			[]DiffReviewSubmissionOpRow{{Path: "a.go", OpType: "edit", OpRevision: 1, Diffstat: "+1 −0"}})); err != nil {
			t.Fatal(err)
		}
		assertPendingPaths(t, db, nil)
		if ok, err := db.CASDiffReviewSubmission(ctx, "s1", DiffReviewStatusQueued, DiffReviewStatusSending, ""); err != nil || !ok {
			t.Fatalf("CAS queued→sending: ok=%v err=%v", ok, err)
		}
		assertPendingPaths(t, db, nil)
		if ok, err := db.CompleteDiffReviewSentCleanup(ctx, "s1"); err != nil || !ok {
			t.Fatalf("sent cleanup: ok=%v err=%v", ok, err)
		}
		assertPendingPaths(t, db, nil)
	})

	t.Run("re-edited while in flight reappears after sent", func(t *testing.T) {
		db := openTestDB(t)
		seedDiffReviewTask(t, db, "t1")
		foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BeforeHash: "h0", AfterHash: "h1", Revision: 1}, true)
		if _, err := db.CreateDiffReviewSubmission(ctx, claimSubmission("s1", "human_ops",
			[]DiffReviewSubmissionOpRow{{Path: "a.go", OpType: "edit", OpRevision: 1, Diffstat: "+1 −0"}})); err != nil {
			t.Fatal(err)
		}
		if ok, err := db.CASDiffReviewSubmission(ctx, "s1", DiffReviewStatusQueued, DiffReviewStatusSending, ""); err != nil || !ok {
			t.Fatalf("CAS queued→sending: ok=%v err=%v", ok, err)
		}
		// 发送期间再编辑：revision 变为 2，不再是在途 claim，应作为新的待同步项出现。
		foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BeforeHash: "h0", AfterHash: "h2", Revision: 2}, true)
		assertPendingPaths(t, db, []string{"a.go"})
		if ok, err := db.CompleteDiffReviewSentCleanup(ctx, "s1"); err != nil || !ok {
			t.Fatalf("sent cleanup: ok=%v err=%v", ok, err)
		}
		assertPendingPaths(t, db, []string{"a.go"})
	})
}

func assertPendingPaths(t *testing.T, db *DB, want []string) {
	t.Helper()
	rows, err := db.ListDiffHumanOps(context.Background(), "t1")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != len(want) {
		t.Fatalf("pending ops = %+v, want paths %v", rows, want)
	}
	for i, p := range want {
		if rows[i].Path != p {
			t.Fatalf("pending[%d] = %q, want %q", i, rows[i].Path, p)
		}
	}
}
