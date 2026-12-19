-- migrations/0025_resource_samples.sql
-- 进程资源总计的时序采样（GET /api/v1/system/processes/stats）：后台采样器每 30s 写入一行总计快照。
-- ts 为 unix 秒；过期行（ts < now-86400）在每次写入的同一事务内清理。
CREATE TABLE IF NOT EXISTS resource_samples (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    ts              INTEGER NOT NULL,
    total_rss       INTEGER NOT NULL,
    total_cpu       REAL NOT NULL,
    self_rss        INTEGER NOT NULL,
    lsp_rss         INTEGER NOT NULL,
    opencode_rss    INTEGER NOT NULL,
    process_count   INTEGER NOT NULL
);
