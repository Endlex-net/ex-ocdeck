-- migrations/0020_task_shell_counters.sql
-- 任务级 shell 序号持久化计数（parallel-orchestration-console design D0）：独立表，
-- 不改 tasks 位置扫描列；next_seq 为下一待发放序号。任务删除由外键级联清理。
CREATE TABLE IF NOT EXISTS task_shell_counters (
    task_id  TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    next_seq INTEGER NOT NULL CHECK (next_seq >= 1)
);
