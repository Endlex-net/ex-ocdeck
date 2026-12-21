-- migrations/0021_diff_reviewed_files.sql
-- diff reviewed 三态（docs/review-mode-p0-contract.md §1.1）：每个 (task, scope, path) 只存一个
-- 最近盖章的指纹。worktree_stat/worktree_digest 为盖章时的工作区 stat 快照，仅用于 stat 快路，
-- 不参与派生判定；stat 为空表示未缓存（racy 或未计算），必须重算。任务删除由外键级联清理。
CREATE TABLE IF NOT EXISTS diff_reviewed_files (
    task_id         TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    scope           TEXT NOT NULL CHECK (scope IN ('task','working','master')),
    path            TEXT NOT NULL,
    fingerprint     TEXT NOT NULL,
    reviewed_at     INTEGER NOT NULL,
    worktree_stat   TEXT NOT NULL DEFAULT '',
    worktree_digest TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (task_id, scope, path)
);
