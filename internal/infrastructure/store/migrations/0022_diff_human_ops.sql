-- migrations/0022_diff_human_ops.sql
-- 人类手动改动明细（docs/review-centric-refactor-contract.md §5.2）：每个 (task, path) 一行，
-- 记录自上次同步给 AI 以来的人类编辑（edit）或撤销（discard）。baseline_zlib 为基线（最近一次
-- 人类改动前的文件内容）快照（zlib），用于生成逐行明细；超大/二进制文件置空。
-- diffstat 在记账时（写回/撤销成功时）物化为 "+x −y"（或 discard 的 "−N"），GET 列表纯 DB 读取。
-- diff_review_submission_ops 为入队时刻的待同步快照，sent 清理按 (path, op_revision) 匹配。
CREATE TABLE IF NOT EXISTS diff_human_ops (
    task_id         TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    path            TEXT NOT NULL,
    op_type         TEXT NOT NULL CHECK (op_type IN ('edit','discard')),
    discard_mode    TEXT NOT NULL DEFAULT '',
    baseline_zlib   BLOB,
    before_hash     TEXT NOT NULL DEFAULT '',
    after_hash      TEXT NOT NULL DEFAULT '',
    revision        INTEGER NOT NULL DEFAULT 1,
    first_at        INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    diffstat        TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (task_id, path)
);

CREATE TABLE IF NOT EXISTS diff_review_submission_ops (
    submission_id   TEXT NOT NULL REFERENCES diff_review_submissions(id) ON DELETE CASCADE,
    path            TEXT NOT NULL,
    op_type         TEXT NOT NULL,
    discard_mode    TEXT NOT NULL DEFAULT '',
    op_revision     INTEGER NOT NULL,
    diffstat        TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (submission_id, path)
);

-- 提交类型（契约 §5.4）：review 批注+顺带 ops；commit 通知提交+顺带 ops；human_ops 纯同步。
ALTER TABLE diff_review_submissions ADD COLUMN kind TEXT NOT NULL DEFAULT 'review'
    CHECK (kind IN ('review','commit','human_ops'));
