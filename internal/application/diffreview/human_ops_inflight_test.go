package diffreview

import (
	"context"
	"errors"
	"testing"
)

// inFlightOpsRepo 在 humanOpsRepo 基础上返回指定的在途快照（模拟已入队未 sent 的同步）。
type inFlightOpsRepo struct {
	*humanOpsRepo
	inFlight []DiffReviewSubmissionOpRecord
}

func (r *inFlightOpsRepo) ListDiffReviewInFlightOps(context.Context, string) ([]DiffReviewSubmissionOpRecord, error) {
	return r.inFlight, nil
}

// 在途同步期间：待同步为空时 human_ops 提交必须报「同步进行中」而非「无改动」（修复：前端误导）。
func TestCreateSubmission_HumanOpsInFlightReportsInProgress(t *testing.T) {
	newSvc := func(repo DiffReviewRepository) *Service {
		rt := &mockRuntime{snap: RuntimeSnapshot{HasRuntime: true, HasAnchorSession: true, AnchorSessionID: "sess1", InstVersion: "v1"}, probeCap: CapabilitySupported}
		return newTestService(repo, &mockScope{found: true, kind: "repo"}, &mockDiff{}, rt, &mockPrompt{})
	}

	busy := &inFlightOpsRepo{humanOpsRepo: newHumanOpsRepo(), inFlight: []DiffReviewSubmissionOpRecord{{Path: "a.go", OpRevision: 1}}}
	_, _, err := newSvc(busy).CreateSubmission(context.Background(), CreateSubmissionRequest{TaskID: "t1", Kind: SubmissionKindHumanOps})
	if !errors.Is(err, ErrHumanOpsInFlight) {
		t.Fatalf("in-flight human_ops: err = %v, want ErrHumanOpsInFlight", err)
	}
	if errors.Is(err, ErrNoHumanOps) {
		t.Fatal("in-flight sync must not be reported as no pending ops")
	}

	idle := &inFlightOpsRepo{humanOpsRepo: newHumanOpsRepo()}
	if _, _, err := newSvc(idle).CreateSubmission(context.Background(), CreateSubmissionRequest{TaskID: "t1", Kind: SubmissionKindHumanOps}); !errors.Is(err, ErrNoHumanOps) {
		t.Fatalf("idle human_ops: err = %v, want ErrNoHumanOps", err)
	}
}
