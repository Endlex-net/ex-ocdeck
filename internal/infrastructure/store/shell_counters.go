// shell_counters.go 实现任务级 shell 序号持久化预留（parallel-orchestration-console
// design D0）：序号在任务生命周期内不复用，关闭/挂起/重启后仍从持久计数继续。
package store

import (
	"context"
	"fmt"
)

// ReserveShellNumber 原子预留任务的下一个 shell 序号：返回 max(持久 next_seq, minNext)，
// 并将持久 next_seq 推进为 n+1；无计数行时从 minNext 起始。单条 UPSERT...RETURNING
// 即原子单元（单连接 + BEGIN IMMEDIATE 下无并发窗口）。不写 tasks，不推进 updated_at。
// 任务行不存在 → 外键失败（fail-closed）。
func (q *Queries) ReserveShellNumber(ctx context.Context, taskID string, minNext int) (int, error) {
	if minNext < 1 {
		return 0, fmt.Errorf("store: reserve shell number: minNext %d < 1", minNext)
	}
	var n int
	err := q.db.QueryRowContext(ctx,
		`INSERT INTO task_shell_counters (task_id, next_seq) VALUES (?, ? + 1)
		 ON CONFLICT(task_id) DO UPDATE SET next_seq = max(next_seq, ?) + 1
		 RETURNING next_seq - 1`,
		taskID, minNext, minNext).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("store: reserve shell number for task %s: %w", taskID, err)
	}
	return n, nil
}
