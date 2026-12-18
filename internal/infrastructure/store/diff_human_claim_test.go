package store

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
)

// claimSubmission 构造携带 ops 快照的提交入参（kind 由调用方指定）。
func claimSubmission(id, kind string, ops []DiffReviewSubmissionOpRow) CreateDiffReviewSubmissionInput {
	return CreateDiffReviewSubmissionInput{
		Submission: DiffReviewSubmissionRow{ID: id, TaskID: "t1", Kind: kind, Status: DiffReviewStatusQueued, MessageID: "msg_" + id},
		Ops:        ops,
	}
}

// 并发 claim（契约 §5.4，P1-3）：8 个 goroutine 同时以同一份 op 快照创建 human_ops 提交，
// 仅一个落库，其余整体拒绝；快照表只有一条 op 行。
func TestCreateDiffReviewSubmission_ConcurrentHumanOpsClaimOnce(t *testing.T) {
	db := openTestDB(t)
	ctx := context.Background()
	seedDiffReviewTask(t, db, "t1")
	foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BeforeHash: "h0", AfterHash: "h1", Revision: 1}, true)
	ops := []DiffReviewSubmissionOpRow{{Path: "a.go", OpType: "edit", OpRevision: 1, Diffstat: "+1 −0"}}

	const n = 8
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("s%d", i)
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := db.CreateDiffReviewSubmission(ctx, claimSubmission(id, "human_ops", ops))
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)

	created, rejected := 0, 0
	for err := range errs {
		switch {
		case err == nil:
			created++
		case errors.Is(err, ErrDiffReviewNoHumanOps):
			rejected++
		default:
			t.Fatalf("unexpected error: %v", err)
		}
	}
	if created != 1 || rejected != n-1 {
		t.Fatalf("created=%d rejected=%d, want 1 and %d", created, rejected, n-1)
	}
	var subs, snaps int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM diff_review_submissions WHERE task_id = 't1'`).Scan(&subs); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM diff_review_submission_ops`).Scan(&snaps); err != nil {
		t.Fatal(err)
	}
	if subs != 1 || snaps != 1 {
		t.Fatalf("submissions=%d snapshot ops=%d, want 1 and 1", subs, snaps)
	}
}

// 部分 claim：快照含一条已在途 op 与一条可 claim 的 op → 整体回滚为 ErrDiffReviewHumanOpsChanged，
// 可 claim 的 op 不得被占用（零落库）。
func TestCreateDiffReviewSubmission_PartialClaimRollsBack(t *testing.T) {
	db := openTestDB(t)
	ctx := context.Background()
	seedDiffReviewTask(t, db, "t1")
	foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BeforeHash: "h0", AfterHash: "h1", Revision: 1}, true)
	foldTo(t, db, "t1", "b.go", DiffHumanOpRow{OpType: "edit", BeforeHash: "h0", AfterHash: "h1", Revision: 1}, true)
	aOp := DiffReviewSubmissionOpRow{Path: "a.go", OpType: "edit", OpRevision: 1, Diffstat: "+1 −0"}
	bOp := DiffReviewSubmissionOpRow{Path: "b.go", OpType: "edit", OpRevision: 1, Diffstat: "+1 −0"}

	if _, err := db.CreateDiffReviewSubmission(ctx, claimSubmission("s1", "human_ops", []DiffReviewSubmissionOpRow{aOp})); err != nil {
		t.Fatal(err)
	}
	_, err := db.CreateDiffReviewSubmission(ctx, claimSubmission("s2", "human_ops", []DiffReviewSubmissionOpRow{aOp, bOp}))
	if !errors.Is(err, ErrDiffReviewHumanOpsChanged) {
		t.Fatalf("err = %v, want ErrDiffReviewHumanOpsChanged", err)
	}
	inFlight, err := db.ListInFlightDiffReviewOps(ctx, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if len(inFlight) != 1 || inFlight[0].Path != "a.go" {
		t.Fatalf("in-flight = %+v, want only a.go (b.go must stay claimable)", inFlight)
	}
	if _, err := db.GetDiffReviewSubmission(ctx, "s2"); err == nil {
		t.Fatal("s2 persisted after partial claim, want rollback")
	}
}

// 快照 revision 已过期（发送准备期间再编辑）：human_ops 无可 claim → ErrDiffReviewNoHumanOps；
// review/commit 顺带 ops 同样整体拒绝为 ErrDiffReviewHumanOpsChanged（调用方重组装重试）。
func TestCreateDiffReviewSubmission_StaleOpRevisionRejected(t *testing.T) {
	cases := []struct {
		kind    string
		wantErr error
	}{
		{"human_ops", ErrDiffReviewNoHumanOps},
		{"review", ErrDiffReviewHumanOpsChanged},
		{"commit", ErrDiffReviewHumanOpsChanged},
	}
	for _, tc := range cases {
		t.Run(tc.kind, func(t *testing.T) {
			db := openTestDB(t)
			ctx := context.Background()
			seedDiffReviewTask(t, db, "t1")
			foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BeforeHash: "h0", AfterHash: "h1", Revision: 1}, true)
			foldTo(t, db, "t1", "a.go", DiffHumanOpRow{OpType: "edit", BeforeHash: "h0", AfterHash: "h2", Revision: 2}, true)
			stale := []DiffReviewSubmissionOpRow{{Path: "a.go", OpType: "edit", OpRevision: 1, Diffstat: "+1 −0"}}
			if _, err := db.CreateDiffReviewSubmission(ctx, claimSubmission("s1", tc.kind, stale)); !errors.Is(err, tc.wantErr) {
				t.Fatalf("err = %v, want %v", err, tc.wantErr)
			}
			var subs int
			if err := db.QueryRowContext(ctx, `SELECT count(*) FROM diff_review_submissions`).Scan(&subs); err != nil {
				t.Fatal(err)
			}
			if subs != 0 {
				t.Fatalf("submissions = %d, want 0 (zero persistence)", subs)
			}
		})
	}
}
