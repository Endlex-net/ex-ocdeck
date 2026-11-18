package task

import (
	"context"
	"testing"
)

// runtimeSummaryOf 取 ListProjectTaskSummaries 中指定任务的摘要（纯内存投影入口）。
func runtimeSummaryOf(t *testing.T, m *Manager, taskID string) ProjectTaskSummary {
	t.Helper()
	sums, err := m.ListProjectTaskSummaries(context.Background())
	if err != nil {
		t.Fatalf("ListProjectTaskSummaries: %v", err)
	}
	for _, s := range sums {
		if s.TaskID == taskID {
			return s
		}
	}
	t.Fatalf("task %s missing from summaries", taskID)
	return ProjectTaskSummary{}
}

// TestRuntimeInstanceID_SameRuntimeStable 同一存活 runtime 反复读取（accessor 与摘要投影）保持等值。
func TestRuntimeInstanceID_SameRuntimeStable(t *testing.T) {
	store := newMockStore()
	seedActiveTask(store, "t1", "p1")
	m := newTestManager(t, store, newMockProc(), newMockWorktree(), newMockOC(true))
	rt := m.newRuntime("t1")
	m.setRuntime("t1", rt)

	want := string(rt.instVersion)
	for i := 0; i < 2; i++ {
		if got := m.RuntimeInstanceID("t1"); got != want {
			t.Fatalf("RuntimeInstanceID #%d = %q, want %q", i, got, want)
		}
		if got := runtimeSummaryOf(t, m, "t1").RuntimeInstanceID; got != want {
			t.Fatalf("summary RuntimeInstanceID #%d = %q, want %q", i, got, want)
		}
	}
}

// TestRuntimeInstanceID_NewInstanceAfterMissedTransition 中间生命周期未被观察（停止→重新激活被合并）时，
// 新实例的令牌必须与旧实例不同，供前端检测重激活。
func TestRuntimeInstanceID_NewInstanceAfterMissedTransition(t *testing.T) {
	store := newMockStore()
	seedActiveTask(store, "t1", "p1")
	m := newTestManager(t, store, newMockProc(), newMockWorktree(), newMockOC(true))
	first := m.newRuntime("t1")
	m.setRuntime("t1", first)
	before := runtimeSummaryOf(t, m, "t1").RuntimeInstanceID

	m.clearRuntime("t1")
	second := m.newRuntime("t1")
	m.setRuntime("t1", second)
	after := runtimeSummaryOf(t, m, "t1").RuntimeInstanceID

	if before == "" || after == "" {
		t.Fatalf("before=%q after=%q, both want non-empty", before, after)
	}
	if before == after {
		t.Fatalf("reactivated runtime reused instance id %q", after)
	}
	if after != string(second.instVersion) {
		t.Errorf("after = %q, want current instVersion %q", after, second.instVersion)
	}
}

// TestRuntimeInstanceID_NoRuntimeOmitted 无存活 runtime 时 accessor 与摘要均为空串（DTO 省略）。
func TestRuntimeInstanceID_NoRuntimeOmitted(t *testing.T) {
	store := newMockStore()
	seedActiveTask(store, "t1", "p1")
	m := newTestManager(t, store, newMockProc(), newMockWorktree(), newMockOC(true))

	if got := m.RuntimeInstanceID("t1"); got != "" {
		t.Errorf("RuntimeInstanceID = %q, want empty without runtime", got)
	}
	if got := runtimeSummaryOf(t, m, "t1").RuntimeInstanceID; got != "" {
		t.Errorf("summary RuntimeInstanceID = %q, want empty without runtime", got)
	}
}

// TestRuntimeInstanceID_ActivatingPresent activating 窗口内存在存活 runtime 时字段必须出现。
func TestRuntimeInstanceID_ActivatingPresent(t *testing.T) {
	store := newMockStore()
	row := seedActiveTask(store, "t1", "p1")
	row.Status = StatusActivating
	store.tasks["t1"] = row
	m := newTestManager(t, store, newMockProc(), newMockWorktree(), newMockOC(true))
	rt := m.newRuntime("t1")
	m.setRuntime("t1", rt)

	sum := runtimeSummaryOf(t, m, "t1")
	if sum.Status != StatusActivating {
		t.Fatalf("status = %q, want activating", sum.Status)
	}
	if sum.RuntimeInstanceID != string(rt.instVersion) {
		t.Errorf("summary RuntimeInstanceID = %q, want %q", sum.RuntimeInstanceID, rt.instVersion)
	}
}

// TestRuntimeInstanceID_NoTombstone 清理后 Registry 保留 tombstone，但 accessor 与摘要 MUST 不读它（返回空串）。
func TestRuntimeInstanceID_NoTombstone(t *testing.T) {
	store := newMockStore()
	seedActiveTask(store, "t1", "p1")
	m := newTestManager(t, store, newMockProc(), newMockWorktree(), newMockOC(true))
	rt := m.newRuntime("t1")
	m.setRuntime("t1", rt)
	m.clearRuntime("t1")

	if tok, ok := m.runtimeRegistry.Tombstone("t1"); !ok || tok != rt.instVersion {
		t.Fatalf("precondition: tombstone = %q ok=%v, want retained %q", tok, ok, rt.instVersion)
	}
	if got := m.RuntimeInstanceID("t1"); got != "" {
		t.Errorf("RuntimeInstanceID = %q, want empty after clear (tombstone must not leak)", got)
	}
	if got := runtimeSummaryOf(t, m, "t1").RuntimeInstanceID; got != "" {
		t.Errorf("summary RuntimeInstanceID = %q, want empty after clear", got)
	}
}

// TestRuntimeInstanceID_PureRead 读取 accessor 与摘要投影不分配新令牌（tombstone 不前进）、不替换 runtime。
func TestRuntimeInstanceID_PureRead(t *testing.T) {
	store := newMockStore()
	seedActiveTask(store, "t1", "p1")
	m := newTestManager(t, store, newMockProc(), newMockWorktree(), newMockOC(true))
	rt := m.newRuntime("t1")
	m.setRuntime("t1", rt)

	tombBefore, _ := m.runtimeRegistry.Tombstone("t1")
	for i := 0; i < 3; i++ {
		_ = runtimeSummaryOf(t, m, "t1")
		_ = m.RuntimeInstanceID("t1")
	}
	tombAfter, _ := m.runtimeRegistry.Tombstone("t1")
	if tombAfter != tombBefore {
		t.Errorf("tombstone advanced %q -> %q: read path must not allocate instVersion", tombBefore, tombAfter)
	}
	if m.getRuntime("t1") != rt {
		t.Error("runtime replaced by read path")
	}
}
