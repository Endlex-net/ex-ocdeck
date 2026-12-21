package lsp

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"ocdeck/internal/domain/event"
	"ocdeck/internal/infrastructure/eventbus"
)

type fixture struct {
	svc    *Service
	bus    *eventbus.Bus
	root   string
	starts string
}

// newFakeFixture 把 fake gopls（测试二进制 symlink）前置到 PATH，返回已 Start 的服务与临时 worktree。
func newFakeFixture(t *testing.T, mode string) fixture {
	t.Helper()
	binDir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(exe, filepath.Join(binDir, "gopls")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("LSP_FAKE_MODE", mode)
	f := fixture{root: t.TempDir(), starts: filepath.Join(t.TempDir(), "starts"), bus: eventbus.New()}
	t.Setenv("LSP_FAKE_STARTS", f.starts)
	writeSource(t, f.root, "a.go", "package m\n\nfunc F() {}\n")
	f.svc = New()
	f.svc.Start(context.Background(), f.bus)
	t.Cleanup(func() { f.svc.Stop(context.Background()) })
	return f
}

func writeSource(t *testing.T, root, rel, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(root, rel), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func countStarts(path string) int {
	b, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	return strings.Count(string(b), "start\n")
}

func TestSemanticTokensFakeEndToEnd(t *testing.T) {
	f := newFakeFixture(t, "")
	res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go")
	if res.Status != StatusOK {
		t.Fatalf("status = %q, want ok", res.Status)
	}
	if len(res.Legend) != len(tokenCategories) {
		t.Fatalf("legend len = %d, want %d", len(res.Legend), len(tokenCategories))
	}
	// keyword 被丢弃；delta 相对上一输出 token 重算。
	want := []uint32{
		0, 0, 4, categoryName2Index["funcDecl"],
		0, 5, 2, categoryName2Index["param"],
		1, 4, 1, categoryName2Index["builtinType"],
	}
	if !equalUint32(res.Data, want) {
		t.Fatalf("data = %v, want %v", res.Data, want)
	}
	if len(res.ContentHash) != 64 {
		t.Fatalf("contentHash = %q, want 64 hex chars", res.ContentHash)
	}
}

func TestReverseRequestAnsweredNonBlocking(t *testing.T) {
	f := newFakeFixture(t, "reverse")
	res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go")
	if res.Status != StatusOK || len(res.Data) == 0 {
		t.Fatalf("status = %q data = %v; reverse request was not answered", res.Status, res.Data)
	}
}

func TestColdTimeoutReturnsWarming(t *testing.T) {
	f := newFakeFixture(t, "slow")
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	res := f.svc.SemanticTokens(ctx, "t1", f.root, "a.go")
	if res.Status != StatusWarming {
		t.Fatalf("status = %q, want warming", res.Status)
	}
}

func TestCrashBreakerCoolsDown(t *testing.T) {
	f := newFakeFixture(t, "crash")
	for i := 0; i < crashLimit; i++ {
		if res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go"); res.Status != StatusUnavailable {
			t.Fatalf("attempt %d status = %q, want unavailable", i, res.Status)
		}
	}
	began := time.Now()
	res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go")
	if res.Status != StatusUnavailable {
		t.Fatalf("status during cooldown = %q, want unavailable", res.Status)
	}
	if time.Since(began) > time.Second {
		t.Fatalf("cooldown request took %v; breaker must short-circuit", time.Since(began))
	}
	if n := countStarts(f.starts); n != crashLimit {
		t.Fatalf("spawned %d times, want %d (no spawn during cooldown)", n, crashLimit)
	}
}

func TestConcurrentColdStartSingleflight(t *testing.T) {
	f := newFakeFixture(t, "")
	var wg sync.WaitGroup
	statuses := make([]Status, 8)
	for i := range statuses {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			statuses[i] = f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go").Status
		}(i)
	}
	wg.Wait()
	for i, st := range statuses {
		if st != StatusOK {
			t.Fatalf("request %d status = %q, want ok", i, st)
		}
	}
	if n := countStarts(f.starts); n != 1 {
		t.Fatalf("spawned %d times for 8 concurrent cold requests, want 1", n)
	}
}

func TestIdleReclaimShutsDownSession(t *testing.T) {
	f := newFakeFixture(t, "")
	if res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go"); res.Status != StatusOK {
		t.Fatalf("status = %q, want ok", res.Status)
	}
	f.svc.pool.mu.Lock()
	var sess *session
	for _, s := range f.svc.pool.sessions {
		sess = s
	}
	f.svc.pool.mu.Unlock()
	if sess == nil {
		t.Fatal("no session after ok request")
	}

	f.svc.pool.sweep(context.Background(), time.Now().Add(idleTimeout+time.Minute))

	if n := len(f.svc.pool.sessions); n != 0 {
		t.Fatalf("sessions after idle sweep = %d, want 0", n)
	}
	select {
	case <-sess.exited:
	default:
		t.Fatal("idle-reclaimed gopls process still running")
	}
}

func TestTaskSuspendReleasesRootProcess(t *testing.T) {
	f := newFakeFixture(t, "")
	if res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go"); res.Status != StatusOK {
		t.Fatalf("status = %q, want ok", res.Status)
	}
	f.bus.Publish(event.Event{
		Topic:   event.TopicTask,
		Type:    event.TypeTaskStatusChanged,
		RID:     "t1",
		Payload: event.TaskStatusChangedPayload{From: "active", To: "suspended"},
	})
	waitFor(t, func() bool {
		f.svc.pool.mu.Lock()
		defer f.svc.pool.mu.Unlock()
		return len(f.svc.pool.sessions) == 0
	})
}

func TestUnsupportedSuffixAndOversizeShortCircuit(t *testing.T) {
	f := newFakeFixture(t, "")
	writeSource(t, f.root, "notes.txt", "hello")
	if res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "notes.txt"); res.Status != StatusUnsupported {
		t.Fatalf("txt status = %q, want unsupported", res.Status)
	}
	writeSource(t, f.root, "big.go", "package m\n"+strings.Repeat("// x\n", 130*1024))
	if res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "big.go"); res.Status != StatusUnsupported {
		t.Fatalf("oversize status = %q, want unsupported", res.Status)
	}
	if n := countStarts(f.starts); n != 0 {
		t.Fatalf("short-circuited requests spawned gopls %d times", n)
	}
}

func TestHoverPassthrough(t *testing.T) {
	f := newFakeFixture(t, "")
	res := f.svc.Hover(context.Background(), "t1", f.root, "a.go", 2, 5)
	if res.Status != StatusOK {
		t.Fatalf("status = %q, want ok", res.Status)
	}
	if !strings.Contains(string(res.Contents), `"value":"fake"`) {
		t.Fatalf("contents = %s, want passthrough", res.Contents)
	}
}

func TestProberNegativeCacheIsNotReprobed(t *testing.T) {
	p := newProber()
	spec := serverSpec{Binary: "ocdeck-no-such-language-server"}
	ctx := context.Background()
	if _, ok := p.locate(ctx, spec); ok {
		t.Fatal("missing binary reported as found")
	}
	first := p.binary2Result[spec.Binary].at
	if _, ok := p.locate(ctx, spec); ok {
		t.Fatal("missing binary reported as found on second probe")
	}
	if p.binary2Result[spec.Binary].at != first {
		t.Fatal("negative result re-probed within TTL")
	}
}

func TestServerStatusIdleBeforeAnyRequest(t *testing.T) {
	f := newFakeFixture(t, "")
	if got := f.svc.ServerStatus(f.root); got.State != ServerIdle {
		t.Fatalf("status = %+v, want idle", got)
	}
	if n := countStarts(f.starts); n != 0 {
		t.Fatalf("status query spawned gopls %d times, want 0", n)
	}
}

func TestServerStatusReadyAfterOKRequest(t *testing.T) {
	f := newFakeFixture(t, "")
	if res := f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go"); res.Status != StatusOK {
		t.Fatalf("status = %q, want ok", res.Status)
	}
	if got := f.svc.ServerStatus(f.root); got.State != ServerReady {
		t.Fatalf("status = %+v, want ready", got)
	}
}

func TestServerStatusWarmingDuringColdStart(t *testing.T) {
	f := newFakeFixture(t, "slow")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.svc.SemanticTokens(ctx, "t1", f.root, "a.go")
	}()
	waitFor(t, func() bool { return f.svc.ServerStatus(f.root).State == ServerWarming })
	cancel()
	<-done
	waitFor(t, func() bool { return f.svc.ServerStatus(f.root).State != ServerWarming })
}

func TestServerStatusUnavailableWhenNotInstalled(t *testing.T) {
	f := newFakeFixture(t, "")
	spec := serverSpecs[0]
	f.svc.pool.probe.mu.Lock()
	f.svc.pool.probe.binary2Result[spec.Binary] = probeResult{at: time.Now()}
	f.svc.pool.probe.mu.Unlock()
	got := f.svc.ServerStatus(f.root)
	if got.State != ServerUnavailable || got.Detail != detailNotInstalled || got.InstallHint != spec.InstallHint {
		t.Fatalf("status = %+v, want unavailable with install hint", got)
	}
}

func TestServerStatusCrashThenCooldown(t *testing.T) {
	f := newFakeFixture(t, "crash")
	ctx := context.Background()
	f.svc.SemanticTokens(ctx, "t1", f.root, "a.go")
	if got := f.svc.ServerStatus(f.root); got.State != ServerUnavailable || got.Detail != detailCrashed {
		t.Fatalf("status after one crash = %+v, want unavailable %q", got, detailCrashed)
	}
	for range crashLimit - 1 {
		f.svc.SemanticTokens(ctx, "t1", f.root, "a.go")
	}
	if got := f.svc.ServerStatus(f.root); got.State != ServerUnavailable || got.Detail != detailCooling {
		t.Fatalf("status after breaker trips = %+v, want unavailable %q", got, detailCooling)
	}
	if n := countStarts(f.starts); n != crashLimit {
		t.Fatalf("status queries spawned gopls; starts = %d, want %d", n, crashLimit)
	}
}

func equalUint32(a, b []uint32) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met within 5s")
		}
		time.Sleep(10 * time.Millisecond)
	}
}
