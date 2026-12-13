// shell_counters_test.go 落实 parallel-orchestration-console tasks 1.1：task_shell_counters
// 窄接口 ReserveShellNumber 的首次分配、持久值推进、并发唯一、fail-closed、删除级联、
// 不推进 tasks.updated_at，以及从 0019 升级。
package store

import (
	"context"
	"database/sql"
	"path/filepath"
	"sync"
	"testing"
)

func seedShellCounterTask(t *testing.T, db *DB, taskID string) {
	t.Helper()
	ctx := context.Background()
	if err := db.CreateProject(ctx, "p-"+taskID, "p", "/tmp/"+taskID, "main", "repo"); err != nil {
		t.Fatalf("create project: %v", err)
	}
	if err := db.CreateTask(ctx, TaskRow{ID: taskID, ProjectID: "p-" + taskID, Name: "task", Branch: "ocdeck/" + taskID,
		Status: "active", WorktreePath: "/tmp/wt/" + taskID, BaseRef: "refs/heads/main", Mode: "worktree"}); err != nil {
		t.Fatalf("create task: %v", err)
	}
}

func TestShellCounters_ReserveSemantics(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	seedShellCounterTask(t, db, "t1")

	// 缺行：从 minNext 起始。
	if n, err := db.ReserveShellNumber(ctx, "t1", 3); err != nil || n != 3 {
		t.Fatalf("first reserve minNext=3: n=%d err=%v, want 3", n, err)
	}
	// 持久 next(4) > minNext(1)：以持久值为准，不回退。
	if n, err := db.ReserveShellNumber(ctx, "t1", 1); err != nil || n != 4 {
		t.Fatalf("reserve minNext=1 after 3: n=%d err=%v, want 4", n, err)
	}
	// minNext(10) > 持久 next(5)：以 minNext 为准（存量 liveMax 下限），之后继续递增。
	if n, err := db.ReserveShellNumber(ctx, "t1", 10); err != nil || n != 10 {
		t.Fatalf("reserve minNext=10: n=%d err=%v, want 10", n, err)
	}
	if n, err := db.ReserveShellNumber(ctx, "t1", 1); err != nil || n != 11 {
		t.Fatalf("reserve after 10: n=%d err=%v, want 11", n, err)
	}
}

func TestShellCounters_ConcurrentAllocationUnique(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	seedShellCounterTask(t, db, "t1")

	const workers = 16
	var (
		wg   sync.WaitGroup
		mu   sync.Mutex
		seen = map[int]int{}
	)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			n, err := db.ReserveShellNumber(ctx, "t1", 1)
			if err != nil {
				t.Errorf("concurrent reserve: %v", err)
				return
			}
			mu.Lock()
			seen[n]++
			mu.Unlock()
		}()
	}
	wg.Wait()
	if len(seen) != workers {
		t.Fatalf("concurrent reserve returned %d distinct numbers, want %d: %v", len(seen), workers, seen)
	}
	for n := 1; n <= workers; n++ {
		if seen[n] != 1 {
			t.Errorf("number %d issued %d times, want exactly once", n, seen[n])
		}
	}
}

func TestShellCounters_FailClosed(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	seedShellCounterTask(t, db, "t1")

	if _, err := db.ReserveShellNumber(ctx, "missing", 1); err == nil {
		t.Fatal("reserve for unknown task must fail (FK)")
	}
	if _, err := db.ReserveShellNumber(ctx, "t1", 0); err == nil {
		t.Fatal("reserve with minNext<1 must fail")
	}
	var rows int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM task_shell_counters`).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 0 {
		t.Fatalf("failed reserves must not persist counters, got %d rows", rows)
	}
}

func TestShellCounters_DoesNotAdvanceTaskUpdatedAt(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	seedShellCounterTask(t, db, "t1")

	before, err := db.GetTask(ctx, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.ReserveShellNumber(ctx, "t1", 1); err != nil {
		t.Fatal(err)
	}
	after, err := db.GetTask(ctx, "t1")
	if err != nil {
		t.Fatal(err)
	}
	if after.UpdatedAt != before.UpdatedAt {
		t.Fatalf("updated_at advanced by shell reserve: %d -> %d", before.UpdatedAt, after.UpdatedAt)
	}
}

func TestShellCounters_DeleteTaskCascades(t *testing.T) {
	ctx := context.Background()
	db := openTestDB(t)
	seedShellCounterTask(t, db, "t1")
	if _, err := db.ReserveShellNumber(ctx, "t1", 1); err != nil {
		t.Fatal(err)
	}
	if _, err := db.DeleteTask(ctx, "t1"); err != nil {
		t.Fatalf("delete task: %v", err)
	}
	var rows int
	if err := db.QueryRowContext(ctx, `SELECT count(*) FROM task_shell_counters WHERE task_id = 't1'`).Scan(&rows); err != nil {
		t.Fatal(err)
	}
	if rows != 0 {
		t.Fatalf("counter must cascade with task delete, got %d rows", rows)
	}
}

// TestMigration0020_ShellCounters_UpgradeFrom0019 验证从 0019 升级：存量任务无计数行，
// 首次预留从 minNext 起始，之后持久推进；tasks 列结构不变（独立表）。
func TestMigration0020_ShellCounters_UpgradeFrom0019(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	sqlDB, err := sql.Open("sqlite", "file:"+filepath.Join(dir, "ocdeck.db")+"?_pragma=foreign_keys(1)")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer sqlDB.Close()
	sqlDB.SetMaxOpenConns(1)
	sqlDB.SetMaxIdleConns(1)

	{
		tx, err := sqlDB.Begin()
		if err != nil {
			t.Fatalf("begin tx: %v", err)
		}
		if _, err := tx.Exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)"); err != nil {
			t.Fatalf("ensure schema_version: %v", err)
		}
		names, err := migrationNames()
		if err != nil {
			t.Fatalf("migration names: %v", err)
		}
		for _, name := range names {
			ver, err := migrationVersion(name)
			if err != nil {
				t.Fatalf("migration version %s: %v", name, err)
			}
			if ver >= 20 {
				continue
			}
			content, err := migrationsFS.ReadFile(filepath.Join("migrations", name))
			if err != nil {
				t.Fatalf("read migration %s: %v", name, err)
			}
			if _, err := tx.Exec(string(content)); err != nil {
				t.Fatalf("apply migration %s: %v", name, err)
			}
			if _, err := tx.Exec("INSERT INTO schema_version (version) VALUES (?)", ver); err != nil {
				t.Fatalf("record migration %s: %v", name, err)
			}
		}
		seed := []string{
			`INSERT INTO projects (id, name, path, default_branch, kind, created_at) VALUES ('pr', 'r', '/tmp/r', 'main', 'repo', 1)`,
			`INSERT INTO tasks (id, project_id, name, branch, status, worktree_path, base_ref, created_at, updated_at)
			 VALUES ('t1', 'pr', 'task', 'ocdeck/a', 'active', '/tmp/wt', 'refs/heads/main', 1, 1)`,
		}
		for _, s := range seed {
			if _, err := tx.Exec(s); err != nil {
				t.Fatalf("seed %q: %v", s, err)
			}
		}
		if err := tx.Commit(); err != nil {
			t.Fatalf("commit pre-0020 state: %v", err)
		}
	}

	db := &DB{DB: sqlDB, Queries: New(sqlDB)}
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("Migrate from 0019: %v", err)
	}

	if n, err := db.ReserveShellNumber(ctx, "t1", 1); err != nil || n != 1 {
		t.Fatalf("first reserve after upgrade: n=%d err=%v, want 1", n, err)
	}
	if n, err := db.ReserveShellNumber(ctx, "t1", 1); err != nil || n != 2 {
		t.Fatalf("second reserve after upgrade: n=%d err=%v, want 2", n, err)
	}
}
