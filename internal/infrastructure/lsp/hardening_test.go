package lsp

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"ocdeck/internal/domain/event"
)

// readPids 返回 fake gopls 记录的所有拉起进程 pid。
func readPids(starts string) []int {
	b, err := os.ReadFile(starts)
	if err != nil {
		return nil
	}
	var pids []int
	for _, line := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(line, "pid "); ok {
			if n, err := strconv.Atoi(v); err == nil {
				pids = append(pids, n)
			}
		}
	}
	return pids
}

func pidAlive(pid int) bool {
	return syscall.Kill(pid, 0) == nil
}

func aliveCount(starts string) int {
	n := 0
	for _, pid := range readPids(starts) {
		if pidAlive(pid) {
			n++
		}
	}
	return n
}

func procsOf(p *pool) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.procs
}

// bigSource 生成接近 512KiB 上限的源文件（不超限，保证会真正写入 stdin）。
func bigSource() string {
	return "package m\n" + strings.Repeat("// pad\n", 70*1024)
}

func TestStalledStdinKillsGoplsAndRecovers(t *testing.T) {
	f := newFakeFixture(t, "stall")
	writeSource(t, f.root, "big.go", bigSource())

	began := time.Now()
	res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "big.go")
	if res.Status == StatusOK {
		t.Fatalf("status = ok; stalled stdin must not succeed")
	}
	if elapsed := time.Since(began); elapsed > coldBudget {
		t.Fatalf("stalled write took %v, want within cold budget %v", elapsed, coldBudget)
	}
	for _, pid := range readPids(f.starts) {
		if pidAlive(pid) {
			t.Fatalf("pid %d still alive after stalled write", pid)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	began = time.Now()
	if res := f.svc.SemanticTokens(ctx, "t1", f.root, "big.go"); res.Status == StatusOK {
		t.Fatalf("second request status = ok against stalled gopls")
	}
	if elapsed := time.Since(began); elapsed > 4*time.Second {
		t.Fatalf("second request took %v; stalled requests must not back up", elapsed)
	}
}

func TestStopNotBlockedByStalledWrite(t *testing.T) {
	f := newFakeFixture(t, "stall")
	writeSource(t, f.root, "big.go", bigSource())

	done := make(chan struct{})
	go func() {
		f.svc.SemanticTokens(context.Background(), "t1", f.root, "big.go")
		close(done)
	}()
	waitFor(t, func() bool {
		f.svc.pool.mu.Lock()
		defer f.svc.pool.mu.Unlock()
		return len(f.svc.pool.sessions) == 1
	})

	began := time.Now()
	f.svc.Stop(context.Background())
	if elapsed := time.Since(began); elapsed > 4*time.Second {
		t.Fatalf("Stop took %v while a write was stalled", elapsed)
	}
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("request still blocked after Stop")
	}
	if n := aliveCount(f.starts); n != 0 {
		t.Fatalf("%d gopls processes alive after Stop", n)
	}
}

func TestCapacityNeverExceedsMaxActive(t *testing.T) {
	f := newFakeFixture(t, "delay")
	var roots []string
	for i := 0; i < 4; i++ {
		root := t.TempDir()
		writeSource(t, root, "a.go", "package m\n")
		roots = append(roots, root)
	}

	var mu sync.Mutex
	maxAlive, maxProcs := 0, 0
	stop := make(chan struct{})
	sampled := make(chan struct{})
	go func() {
		defer close(sampled)
		for {
			select {
			case <-stop:
				return
			case <-time.After(5 * time.Millisecond):
			}
			n := aliveCount(f.starts)
			p := procsOf(f.svc.pool)
			mu.Lock()
			maxAlive, maxProcs = max(maxAlive, n), max(maxProcs, p)
			mu.Unlock()
		}
	}()

	warming := 0
	var warmMu sync.Mutex
	for round := 0; round < 3; round++ {
		var wg sync.WaitGroup
		for _, root := range roots {
			wg.Add(1)
			go func(root string) {
				defer wg.Done()
				res := f.svc.SemanticTokens(context.Background(), "t1", root, "a.go")
				if res.Status == StatusWarming {
					warmMu.Lock()
					warming++
					warmMu.Unlock()
				}
			}(root)
		}
		wg.Wait()
	}
	close(stop)
	<-sampled

	if maxAlive > maxActive || maxProcs > maxActive {
		t.Fatalf("max alive gopls = %d, max reserved = %d; want <= %d", maxAlive, maxProcs, maxActive)
	}
	if warming == 0 {
		t.Fatal("no request was refused at capacity")
	}
}

func TestReleaseDuringColdStartLeavesNoProcess(t *testing.T) {
	f := newFakeFixture(t, "delay")
	writeSource(t, f.root, "a.go", "package m\n")

	done := make(chan struct{})
	go func() {
		f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go")
		close(done)
	}()
	waitFor(t, func() bool { return len(readPids(f.starts)) > 0 })
	f.bus.Publish(event.Event{
		Topic:   event.TopicTask,
		Type:    event.TypeTaskStatusChanged,
		RID:     "t1",
		Payload: event.TaskStatusChangedPayload{From: "active", To: "suspended"},
	})
	<-done

	waitFor(t, func() bool { return aliveCount(f.starts) == 0 })
	waitFor(t, func() bool { return procsOf(f.svc.pool) == 0 })
	f.svc.pool.mu.Lock()
	n := len(f.svc.pool.sessions)
	f.svc.pool.mu.Unlock()
	if n != 0 {
		t.Fatalf("sessions after release during start = %d, want 0", n)
	}
}

func TestAbandonedStartIsReclaimed(t *testing.T) {
	f := newFakeFixture(t, "slow")
	writeSource(t, f.root, "a.go", "package m\n")
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if res := f.svc.SemanticTokens(ctx, "t1", f.root, "a.go"); res.Status != StatusWarming {
		t.Fatalf("status = %q, want warming", res.Status)
	}
	waitFor(t, func() bool { return aliveCount(f.starts) == 0 })
	waitFor(t, func() bool { return procsOf(f.svc.pool) == 0 })
}

func TestEmptyWorktreeRootUnavailable(t *testing.T) {
	f := newFakeFixture(t, "")
	if res := f.svc.SemanticTokens(context.Background(), "t1", "", "a.go"); res.Status != StatusUnavailable {
		t.Fatalf("status = %q, want unavailable for empty root", res.Status)
	}
	if n := countStarts(f.starts); n != 0 {
		t.Fatalf("empty root spawned gopls %d times", n)
	}
}

func TestLeafSymlinkEscapeUnsupported(t *testing.T) {
	f := newFakeFixture(t, "")
	outside := t.TempDir()
	writeSource(t, outside, "secret.go", "package m\n")
	if err := os.Symlink(filepath.Join(outside, "secret.go"), filepath.Join(f.root, "leak.go")); err != nil {
		t.Fatal(err)
	}
	if res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "leak.go"); res.Status != StatusUnsupported {
		t.Fatalf("leaf symlink status = %q, want unsupported", res.Status)
	}
	if n := countStarts(f.starts); n != 0 {
		t.Fatalf("escaping leaf spawned gopls %d times", n)
	}
}

func TestMiddleDirSymlinkEscapeUnsupported(t *testing.T) {
	f := newFakeFixture(t, "")
	outside := t.TempDir()
	writeSource(t, outside, "secret.go", "package m\n")
	if err := os.Symlink(outside, filepath.Join(f.root, "linkdir")); err != nil {
		t.Fatal(err)
	}
	if res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "linkdir/secret.go"); res.Status != StatusUnsupported {
		t.Fatalf("middle-dir symlink status = %q, want unsupported", res.Status)
	}
	if n := countStarts(f.starts); n != 0 {
		t.Fatalf("escaping middle-dir spawned gopls %d times", n)
	}
}

func TestReadBoundedRejectsGrowthBeyondLimit(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	writeSource(t, root, "grow.go", strings.Repeat("x", 200))
	f, _, fi, err := openSource(root, "grow.go")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	// Stat 之后文件增长（此处以更小的上限模拟）必须被有界读取拒绝。
	if _, err := readBounded(f, fi.Size()-100); !errors.Is(err, errUnsupported) {
		t.Fatalf("readBounded over limit err = %v, want errUnsupported", err)
	}
	if _, err := f.Seek(0, 0); err != nil {
		t.Fatal(err)
	}
	raw, err := readBounded(f, fi.Size())
	if err != nil || len(raw) != 200 {
		t.Fatalf("readBounded at limit = %d bytes, err %v", len(raw), err)
	}
}
