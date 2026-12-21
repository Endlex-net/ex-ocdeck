-- migrations/0023_review_ignore_patterns.sql
-- 项目级文件屏蔽规则（docs/review-centric-refactor-contract.md §2.5.3）：同项目各任务共享。
-- 仅作展示与统计层过滤，不删除既有 reviewed/annotation/human-op 记录。项目删除由外键级联清理。
CREATE TABLE IF NOT EXISTS review_ignore_patterns (
    project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    pattern     TEXT NOT NULL,
    position    INTEGER NOT NULL,
    PRIMARY KEY (project_id, pattern)
);
