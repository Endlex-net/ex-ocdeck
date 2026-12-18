-- migrations/0024_diff_reviewed_files_scope_rebuild.sql
-- 修复存量库 CHECK 过期：0021 在发布前以 CHECK (scope IN ('working','branch')) 应用过的库不会重跑 0021，
-- 而 SQLite 无法原地修改 CHECK，故标准表重建为最新 scope 值域 ('task','working','master')。
-- 数据映射：'working' 原样保留；'branch' 映射为 'task'（branch 视图基线 merge-base 与 task 视图一致）。
-- 同一库不可能同时含 'branch' 与 'task' 行（两版 CHECK 互斥），故映射无主键冲突。
-- 新库：0021 已建最新 CHECK 的空表，本迁移重建为等价空表，结果不变。
CREATE TABLE diff_reviewed_files_new (
    task_id         TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    scope           TEXT NOT NULL CHECK (scope IN ('task','working','master')),
    path            TEXT NOT NULL,
    fingerprint     TEXT NOT NULL,
    reviewed_at     INTEGER NOT NULL,
    worktree_stat   TEXT NOT NULL DEFAULT '',
    worktree_digest TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (task_id, scope, path)
);

INSERT INTO diff_reviewed_files_new
    (task_id, scope, path, fingerprint, reviewed_at, worktree_stat, worktree_digest)
SELECT task_id,
       CASE WHEN scope = 'branch' THEN 'task' ELSE scope END,
       path, fingerprint, reviewed_at, worktree_stat, worktree_digest
  FROM diff_reviewed_files;

DROP TABLE diff_reviewed_files;

ALTER TABLE diff_reviewed_files_new RENAME TO diff_reviewed_files;
