package store

import (
	"context"
	"testing"

	"ocdeck/internal/application/diffreview"
)

// e2eFileEdit 以内存字节模拟工作区文件（适配器持锁写盘的语义由 task 层测试覆盖；这里只验证记账链路）。
type e2eFileEdit struct {
	cur []byte
}

func (f *e2eFileEdit) ReadRaw(_ context.Context, _, _ string) (diffreview.FileEditRawFile, error) {
	return diffreview.FileEditRawFile{Exists: true, Mode: 0o644, Bytes: f.cur}, nil
}

// Write 模拟 adapter：记账在写盘前调用（先记账后写文件）。
func (f *e2eFileEdit) Write(ctx context.Context, _ string, req diffreview.FileEditWriteRequest, record diffreview.HumanEditRecorder) (diffreview.FileEditWriteResult, error) {
	post := []byte(req.Content)
	if _, err := record(ctx, f.cur, post, diffreview.SHA256Hex(post)); err != nil {
		return diffreview.FileEditWriteResult{}, err
	}
	f.cur = post
	return diffreview.FileEditWriteResult{BaseHash: diffreview.SHA256Hex(f.cur)}, nil
}

// 端到端（契约 §8）：POST /git/file 写回 → 真实 SQLite 记账（edit 行 + 物化 diffstat）→ 列表纯 DB 读取；
// 写回回到基线内容自抵消删除；撤销后 discard 覆盖。
func TestHumanOps_E2E_WriteRecordsAndSelfCancelsInRealDB(t *testing.T) {
	db := openTestDB(t)
	ctx := context.Background()
	seedDiffReviewTask(t, db, "t1")

	port := &e2eFileEdit{cur: []byte("a\nb\n")}
	svc := diffreview.New(diffreview.Options{FileEdit: port, Repo: NewDiffReviewRepoAdapter(db.Queries)})
	write := func(content string) {
		t.Helper()
		if _, err := svc.WriteFile(ctx, "t1", diffreview.FileEditWriteRequest{
			Path: "a.go", Content: content, BaseHash: diffreview.SHA256Hex(port.cur),
			LineEnding: diffreview.LineEndingLF, BaseMode: "0644",
		}); err != nil {
			t.Fatalf("WriteFile(%q): %v", content, err)
		}
	}

	write("a\nB\n")
	rows, err := db.ListDiffHumanOps(ctx, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 || rows[0].OpType != "edit" || rows[0].Revision != 1 || rows[0].Diffstat != "+1 −1" {
		t.Fatalf("after first write: rows = %+v", rows)
	}

	// 列表走纯 DB 读取，diffstat 无需触达工作区。
	views, err := svc.ListHumanOps(ctx, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if len(views) != 1 || views[0].Diffstat != "+1 −1" {
		t.Fatalf("ListHumanOps = %+v", views)
	}

	write("a\nB\nc\n")
	rows, _ = db.ListDiffHumanOps(ctx, "t1")
	if len(rows) != 1 || rows[0].Revision != 2 || rows[0].Diffstat != "+2 −1" {
		t.Fatalf("after second write: rows = %+v", rows)
	}

	// 回到基线内容 → 自抵消删除。
	write("a\nb\n")
	rows, _ = db.ListDiffHumanOps(ctx, "t1")
	if len(rows) != 0 {
		t.Fatalf("self-cancel: rows = %+v", rows)
	}
}
