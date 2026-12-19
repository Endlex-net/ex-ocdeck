package lsp

import (
	"context"
	"path/filepath"
	"sync"
	"testing"
)

func TestProcessSnapshotTracksRunningGopls(t *testing.T) {
	f := newFakeFixture(t, "")
	if got := f.svc.ProcessSnapshot(); len(got) != 0 {
		t.Fatalf("snapshot before any start = %+v, want empty", got)
	}
	if res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go"); res.Status != StatusOK {
		t.Fatalf("status = %s, want ok", res.Status)
	}
	got := f.svc.ProcessSnapshot()
	pids := readPids(f.starts)
	if len(got) != 1 || len(pids) == 0 || got[0].PID != pids[len(pids)-1] {
		t.Fatalf("snapshot = %+v, started pids = %v", got, pids)
	}
	canon, err := filepath.EvalSymlinks(f.root)
	if err != nil {
		t.Fatal(err)
	}
	if got[0].Root != canon {
		t.Fatalf("root = %q, want canonical %q", got[0].Root, canon)
	}
}

// TestProcessSnapshotConcurrentWithLifecycle 验证快照读与启动/释放并发时无数据竞争
// （需 -race 运行才有检测力）；快照只含仍存活的 gopls。
func TestProcessSnapshotConcurrentWithLifecycle(t *testing.T) {
	f := newFakeFixture(t, "")
	canon, err := filepath.EvalSymlinks(f.root)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 100 {
				_ = f.svc.ProcessSnapshot()
			}
		}()
	}
	for range 5 {
		f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go")
		f.svc.pool.releaseRoot(context.Background(), canon)
	}
	wg.Wait()

	f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go")
	got := f.svc.ProcessSnapshot()
	if len(got) != 1 || !pidAlive(got[0].PID) {
		t.Fatalf("final snapshot = %+v, want one live gopls", got)
	}
}
