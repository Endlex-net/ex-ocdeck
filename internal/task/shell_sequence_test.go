// shell_sequence_test.go 落实 parallel-orchestration-console tasks 1.2：CreateShell 经
// 持久化 ReserveShellNumber 预留序号（liveMax 下限、reserve-first、零副作用失败、
// 创建失败留空洞），序号在关闭全部/挂起重激活/重启后不复用。
package task

import (
	"context"
	"errors"
	"sync"
	"testing"

	"ocdeck/internal/infrastructure/process"
)

// reserveFailStore 包装 TaskStore，使 ReserveShellNumber 恒返回注入错误（预留失败 failpoint）。
type reserveFailStore struct {
	TaskStore
	err error
}

func (s *reserveFailStore) ReserveShellNumber(ctx context.Context, taskID string, minNext int) (int, error) {
	return 0, s.err
}

// newShellSeqFixture 构造 active 任务（带 env 快照）与存活 serve 的 mock 进程，供 CreateShell 测试。
func newShellSeqFixture(t *testing.T) (*mockStore, *mockProc) {
	t.Helper()
	store := newMockStore()
	seedActiveTask(store, "t1", "p1")
	seedShellSeqEnvSnapshot(t, store)
	proc := newMockProc()
	proc.sessions[serveSessionName("t1")] = true
	proc.envValues[serveSessionName("t1")] = map[string]string{"OPENCODE_SERVER_PASSWORD": "pw", "OCDECK_SERVE_PORT": "50001"}
	return store, proc
}

// seedShellSeqEnvSnapshot 写入 CreateShell 所需的 env 快照（激活路径的持久产物）。
func seedShellSeqEnvSnapshot(t *testing.T, store *mockStore) {
	t.Helper()
	snapBytes, err := encodeEnvSnapshot(envSnapshot{Vars: map[string]string{"OCDECK_SERVE_PORT": "50001", "OCDECK_TASK_ID": "t1"}})
	if err != nil {
		t.Fatalf("encode env snapshot: %v", err)
	}
	store.mutTask("t1", func(r *TaskRow) { r.EnvSnapshot = snapBytes })
}

// newShellSeqManager 以给定 store 构造 Manager 并挂载存活 runtime（模拟已激活）。
func newShellSeqManager(t *testing.T, store TaskStore, proc *mockProc) *Manager {
	t.Helper()
	m := newTestManager(t, store, proc, newMockWorktree(), newMockOC(true))
	rt := m.newRuntime("t1")
	m.setRuntime("t1", rt)
	rt.registerGroup(roleRuntime, runtimeSessionName("t1"))
	return m
}

func mustCreateShell(t *testing.T, m *Manager) string {
	t.Helper()
	tid, err := m.CreateShell(context.Background(), "t1")
	if err != nil {
		t.Fatalf("CreateShell: %v", err)
	}
	return string(tid)
}

// TestCreateShell_CloseAllThenCreate_NoReuse：关闭全部 Shell 后新建不复用 shell-1。
// 存活 liveMax 此时为 0，序号只能来自持久计数。
func TestCreateShell_CloseAllThenCreate_NoReuse(t *testing.T) {
	store, proc := newShellSeqFixture(t)
	m := newShellSeqManager(t, store, proc)

	first := mustCreateShell(t, m)
	if first != shellSessionName("t1", 1) {
		t.Fatalf("first shell = %s, want shell-1", first)
	}
	proc.killResults[first] = process.KillResult{SessionKilled: true, Disposition: process.DispositionClean}
	if err := m.CloseShell(context.Background(), TerminalID(first)); err != nil {
		t.Fatalf("CloseShell: %v", err)
	}

	second := mustCreateShell(t, m)
	if second != shellSessionName("t1", 2) {
		t.Fatalf("shell after close-all = %s, want shell-2 (no reuse of shell-1)", second)
	}
}

// TestCreateShell_SuspendReactivate_NoReuse：挂起终止全部 Shell 后重新激活新建，序号大于此前已发放最大值。
func TestCreateShell_SuspendReactivate_NoReuse(t *testing.T) {
	store, proc := newShellSeqFixture(t)
	m := newShellSeqManager(t, store, proc)

	first := mustCreateShell(t, m)
	if first != shellSessionName("t1", 1) {
		t.Fatalf("first shell = %s, want shell-1", first)
	}
	if err := m.Suspend(context.Background(), "t1"); err != nil {
		t.Fatalf("Suspend: %v", err)
	}
	if proc.sessions[first] {
		t.Fatalf("suspend must terminate shell %s", first)
	}

	// 重新激活（以 active + 新 runtime 模拟；激活本身不在本用例范围）。
	store.mutTask("t1", func(r *TaskRow) { r.Status = StatusActive })
	seedShellSeqEnvSnapshot(t, store)
	m = newShellSeqManager(t, store, proc)

	next := mustCreateShell(t, m)
	if next != shellSessionName("t1", 2) {
		t.Fatalf("shell after reactivate = %s, want shell-2", next)
	}
}

// TestCreateShell_RestartResumesPersistedCounter：服务重启（新 Manager、同一持久 store）且
// 无存活 Shell 时，分配继续依据持久计数推进，不从 shell-1 重新开始。
func TestCreateShell_RestartResumesPersistedCounter(t *testing.T) {
	store, proc := newShellSeqFixture(t)
	m := newShellSeqManager(t, store, proc)

	first := mustCreateShell(t, m)
	if first != shellSessionName("t1", 1) {
		t.Fatalf("first shell = %s, want shell-1", first)
	}
	// 进程退出：tmux 会话随之消失，持久计数保留。
	if _, err := proc.KillSession(first); err != nil {
		t.Fatalf("kill: %v", err)
	}

	restarted := newShellSeqManager(t, store, proc)
	next := mustCreateShell(t, restarted)
	if next != shellSessionName("t1", 2) {
		t.Fatalf("shell after restart = %s, want shell-2 (persisted counter)", next)
	}
}

// TestCreateShell_LegacyLiveMaxFloor：升级前存量存活 shell-3 且无计数行时，首次分配以 liveMax 为下限得 shell-4。
func TestCreateShell_LegacyLiveMaxFloor(t *testing.T) {
	store, proc := newShellSeqFixture(t)
	proc.sessions[shellSessionName("t1", 3)] = true
	m := newShellSeqManager(t, store, proc)

	got := mustCreateShell(t, m)
	if got != shellSessionName("t1", 4) {
		t.Fatalf("legacy liveMax floor: shell = %s, want shell-4", got)
	}
}

// TestCreateShell_ReserveFailureZeroSideEffect：预留失败 → internal 错误，零 NewSession、零新会话。
func TestCreateShell_ReserveFailureZeroSideEffect(t *testing.T) {
	store, proc := newShellSeqFixture(t)
	m := newShellSeqManager(t, &reserveFailStore{TaskStore: store, err: errors.New("reserve boom")}, proc)

	_, err := m.CreateShell(context.Background(), "t1")
	if err == nil {
		t.Fatal("CreateShell must fail when shell number reserve fails")
	}
	if OpErrorCode(err) != codeInternal {
		t.Errorf("code=%v want internal; err=%v", OpErrorCode(err), err)
	}
	if n := len(proc.newSessionNamesSnapshot()); n != 0 {
		t.Errorf("NewSession calls = %d, want 0 after reserve failure", n)
	}
	if proc.sessions[shellSessionName("t1", 1)] {
		t.Error("shell-1 must not exist after reserve failure")
	}
}

// TestCreateShell_NewSessionFailureConsumesNumber：预留成功后 NewSession 失败允许消耗序号，
// 重试使用新序号（shell-1 空洞不复用）。
func TestCreateShell_NewSessionFailureConsumesNumber(t *testing.T) {
	store, proc := newShellSeqFixture(t)
	m := newShellSeqManager(t, store, proc)

	proc.newSessionErr = errors.New("tmux spawn failed")
	if _, err := m.CreateShell(context.Background(), "t1"); err == nil {
		t.Fatal("CreateShell must fail when NewSession fails")
	}
	proc.newSessionErr = nil

	got := mustCreateShell(t, m)
	if got != shellSessionName("t1", 2) {
		t.Fatalf("retry after create failure = %s, want shell-2 (shell-1 gap not reused)", got)
	}
}

// TestCreateShell_ConcurrentAllocationUnique：并发 CreateShell 下成功的序号两两不同；
// per-task mutex 使冲突请求返回 conflict，不得产生重复序号。
func TestCreateShell_ConcurrentAllocationUnique(t *testing.T) {
	store, proc := newShellSeqFixture(t)
	m := newShellSeqManager(t, store, proc)

	const workers = 8
	var (
		wg    sync.WaitGroup
		mu    sync.Mutex
		names []string
	)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			tid, err := m.CreateShell(context.Background(), "t1")
			if err != nil {
				if OpErrorCode(err) != codeConflict {
					t.Errorf("concurrent CreateShell: unexpected err %v", err)
				}
				return
			}
			mu.Lock()
			names = append(names, string(tid))
			mu.Unlock()
		}()
	}
	wg.Wait()

	if len(names) == 0 {
		t.Fatal("at least one concurrent CreateShell must succeed")
	}
	seen := map[string]bool{}
	for _, n := range names {
		if seen[n] {
			t.Fatalf("duplicate shell name %s in %v", n, names)
		}
		seen[n] = true
	}
	// 之后的顺序分配严格大于并发期间已发放的最大序号。
	maxN := 0
	for _, n := range names {
		if v := shellNumberOf("t1", n); v > maxN {
			maxN = v
		}
	}
	next := mustCreateShell(t, m)
	if shellNumberOf("t1", next) <= maxN {
		t.Fatalf("next shell %s must exceed max issued shell-%d", next, maxN)
	}
}
