package store

import (
	"context"
	"testing"

	"ocdeck/internal/application/diffreview"
)

// 批注身份不再含 ref/untracked 维度（契约 §3）：经 diffreview 适配器写入（入参不再携带二者）后，
// 列列固定为 ''/0，列表按任务返回，与 git add/commit 造成的 HEAD/index 变化无关。
func TestAnnotationIdentity_FixedRefUntrackedAndListedByPathSide(t *testing.T) {
	db := openTestDB(t)
	ctx := context.Background()
	seedDiffReviewTask(t, db, "t1")
	repo := NewDiffReviewRepoAdapter(db.Queries)

	if _, err := repo.CreateDiffAnnotation(ctx, diffreview.CreateDiffAnnotationInput{
		ID: "a1", TaskID: "t1", Path: "a.go", Side: "new",
		StartLine: 1, EndLine: 1, SnapshotStartLine: 1, SnapshotLineCount: 1, Snapshot: "x", Comment: "c",
	}); err != nil {
		t.Fatal(err)
	}

	var ref string
	var untracked int
	if err := db.QueryRow(`SELECT ref, untracked FROM diff_annotations WHERE id = 'a1'`).Scan(&ref, &untracked); err != nil {
		t.Fatal(err)
	}
	if ref != "" || untracked != 0 {
		t.Fatalf("fixed columns = ref %q untracked %d, want '' and 0", ref, untracked)
	}

	list, err := repo.ListDiffAnnotationsByTask(ctx, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].Path != "a.go" || list[0].Side != "new" {
		t.Fatalf("list by task = %+v, want single a.go/new annotation", list)
	}
}
