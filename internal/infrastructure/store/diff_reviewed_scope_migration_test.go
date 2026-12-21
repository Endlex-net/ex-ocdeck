package store

import (
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
)

// preReleaseDiffReviewedFilesDDL 为发布前 P0 版 0021 的原文（CHECK 为 working/branch）。
// 存量库已应用该版本，之后 0021 文件内容被改写，但已应用迁移不会重跑（迁移记录按版本号跳过）。
const preReleaseDiffReviewedFilesDDL = `
CREATE TABLE IF NOT EXISTS diff_reviewed_files (
    task_id         TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    scope           TEXT NOT NULL CHECK (scope IN ('working','branch')),
    path            TEXT NOT NULL,
    fingerprint     TEXT NOT NULL,
    reviewed_at     INTEGER NOT NULL,
    worktree_stat   TEXT NOT NULL DEFAULT '',
    worktree_digest TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (task_id, scope, path)
);`

// 线上事故复现：存量库以 P0 旧 CHECK 应用 0021，标记已审报 CHECK 失败。0024 重建后：
// working 行原样保留；branch 行映射为 task（保留全部列值）；新 CHECK 接受 master、拒绝 branch。
func TestMigration0024_DiffReviewedScopeRebuild_FromPreReleaseCheck(t *testing.T) {
	ctx := context.Background()
	dataDir := t.TempDir()
	createPreReleaseStore(t, dataDir)

	db, err := Open(ctx, dataDir)
	if err != nil {
		t.Fatalf("Open (apply 0024 on pre-release store): %v", err)
	}
	t.Cleanup(func() { db.Close() })

	rows, err := db.QueryContext(ctx,
		`SELECT scope, path, fingerprint, reviewed_at, worktree_stat, worktree_digest
		   FROM diff_reviewed_files ORDER BY scope, path`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	type row struct {
		scope, path, fp, stat, digest string
		at                            int64
	}
	var got []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.scope, &r.path, &r.fp, &r.at, &r.stat, &r.digest); err != nil {
			t.Fatal(err)
		}
		got = append(got, r)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	want := []row{
		{scope: "task", path: "a.go", fp: "fpB", at: 2, stat: "statB", digest: "dgB"},
		{scope: "task", path: "b.go", fp: "fpB2", at: 3, stat: "", digest: "dgB2"},
		{scope: "working", path: "a.go", fp: "fpW", at: 1, stat: "statW", digest: "dgW"},
	}
	if len(got) != len(want) {
		t.Fatalf("rows after 0024 = %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("row %d = %+v, want %+v", i, got[i], want[i])
		}
	}

	assertDiffReviewedScopeCheck(t, db)
	assertMaxSchemaVersion(t, db, 25)
}

// 新库：0021 已是最新 CHECK，0024 为等价空表重建，不影响既有行为（master 可写、branch 不可写）。
func TestMigration0024_FreshStoreIsNoop(t *testing.T) {
	db := openTestDB(t)
	seedProjectTask(t, db, "t1")
	assertDiffReviewedScopeCheck(t, db)
	assertMaxSchemaVersion(t, db, 25)
}

// createPreReleaseStore 在 dataDir 下按真实迁移序列构造「0021 为 P0 旧 CHECK、0022/0023 已应用」的存量库，
// 并写入含 working/branch 行的种子数据，随后关闭连接交由 Open 执行剩余迁移（0024）。
func createPreReleaseStore(t *testing.T, dataDir string) {
	t.Helper()
	sqlDB, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "ocdeck.db")+"?_pragma=foreign_keys(1)")
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer sqlDB.Close()
	sqlDB.SetMaxOpenConns(1)

	tx, err := sqlDB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)"); err != nil {
		t.Fatal(err)
	}
	names, err := migrationNames()
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		ver, err := migrationVersion(name)
		if err != nil {
			t.Fatal(err)
		}
		if ver >= 24 {
			continue
		}
		content := preReleaseDiffReviewedFilesDDL
		if ver != 21 {
			b, err := migrationsFS.ReadFile("migrations/" + name)
			if err != nil {
				t.Fatalf("read %s: %v", name, err)
			}
			content = string(b)
		}
		if _, err := tx.Exec(content); err != nil {
			t.Fatalf("apply %s: %v", name, err)
		}
		if _, err := tx.Exec("INSERT INTO schema_version (version) VALUES (?)", ver); err != nil {
			t.Fatal(err)
		}
	}
	seed := []string{
		`INSERT INTO projects (id, name, path, default_branch, kind, created_at) VALUES ('pr', 'r', '/tmp/r', 'main', 'repo', 1)`,
		`INSERT INTO tasks (id, project_id, name, branch, status, worktree_path, base_ref, created_at, updated_at)
		 VALUES ('t1', 'pr', 'task', 'ocdeck/a', 'active', '/tmp/wt', 'refs/heads/main', 1, 1)`,
		`INSERT INTO diff_reviewed_files (task_id, scope, path, fingerprint, reviewed_at, worktree_stat, worktree_digest)
		 VALUES ('t1', 'working', 'a.go', 'fpW', 1, 'statW', 'dgW')`,
		`INSERT INTO diff_reviewed_files (task_id, scope, path, fingerprint, reviewed_at, worktree_stat, worktree_digest)
		 VALUES ('t1', 'branch', 'a.go', 'fpB', 2, 'statB', 'dgB')`,
		`INSERT INTO diff_reviewed_files (task_id, scope, path, fingerprint, reviewed_at, worktree_stat, worktree_digest)
		 VALUES ('t1', 'branch', 'b.go', 'fpB2', 3, '', 'dgB2')`,
	}
	for _, s := range seed {
		if _, err := tx.Exec(s); err != nil {
			t.Fatalf("seed %q: %v", s, err)
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

// assertDiffReviewedScopeCheck 断言新 CHECK：接受 task/working/master，拒绝 branch 与未知值。
func assertDiffReviewedScopeCheck(t *testing.T, db *DB) {
	t.Helper()
	ctx := context.Background()
	var ddl string
	if err := db.QueryRowContext(ctx, `SELECT sql FROM sqlite_schema WHERE type='table' AND name='diff_reviewed_files'`).Scan(&ddl); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(ddl, "('task','working','master')") {
		t.Fatalf("diff_reviewed_files DDL lacks new scope CHECK: %s", ddl)
	}
	for _, scope := range []string{"task", "working", "master"} {
		if _, err := db.ExecContext(ctx,
			`INSERT INTO diff_reviewed_files (task_id, scope, path, fingerprint, reviewed_at) VALUES ('t1', ?, 'probe-'||?, 'f', 1)`,
			scope, scope); err != nil {
			t.Fatalf("scope %q rejected: %v", scope, err)
		}
	}
	if _, err := db.ExecContext(ctx,
		`INSERT INTO diff_reviewed_files (task_id, scope, path, fingerprint, reviewed_at) VALUES ('t1', 'branch', 'x', 'f', 1)`); err == nil {
		t.Fatal("legacy scope 'branch' accepted, want CHECK failure")
	}
}

func assertMaxSchemaVersion(t *testing.T, db *DB, want int) {
	t.Helper()
	var maxVer int
	if err := db.QueryRowContext(context.Background(), "SELECT max(version) FROM schema_version").Scan(&maxVer); err != nil {
		t.Fatal(err)
	}
	if maxVer != want {
		t.Fatalf("max schema_version = %d, want %d", maxVer, want)
	}
}
