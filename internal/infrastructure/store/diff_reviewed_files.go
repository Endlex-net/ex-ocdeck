// diff_reviewed_files.go 实现 diff reviewed 三态的持久化原语（docs/review-mode-p0-contract.md §1.1）。
//
// 每个 (task_id, scope, path) 仅存一个指纹（最近一次盖章）；派生状态由 task 层实时计算。
// worktree_stat/worktree_digest 为盖章时的工作区侧 stat 快照与摘要，仅用于 stat 快路。
package store

import (
	"context"
	"fmt"
)

// DiffReviewedRow diff_reviewed_files 表行映射（scope/task 由调用参数给出）。
type DiffReviewedRow struct {
	Path           string
	Fingerprint    string
	WorktreeStat   string
	WorktreeDigest string
}

// ListDiffReviewedFiles 列出任务在 scope 下的全部已盖章记录。
func (q *Queries) ListDiffReviewedFiles(ctx context.Context, taskID, scope string) (out []DiffReviewedRow, err error) {
	rows, err := q.db.QueryContext(ctx,
		`SELECT path, fingerprint, worktree_stat, worktree_digest
		 FROM diff_reviewed_files WHERE task_id = ? AND scope = ?`, taskID, scope)
	if err != nil {
		return nil, fmt.Errorf("store: list diff reviewed files for task %s: %w", taskID, err)
	}
	defer func() {
		if cerr := rows.Close(); cerr != nil && err == nil {
			err = fmt.Errorf("store: close diff reviewed rows: %w", cerr)
		}
	}()
	for rows.Next() {
		var r DiffReviewedRow
		if err := rows.Scan(&r.Path, &r.Fingerprint, &r.WorktreeStat, &r.WorktreeDigest); err != nil {
			return nil, fmt.Errorf("store: scan diff reviewed file: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: iterate diff reviewed files: %w", err)
	}
	return out, nil
}

// UpsertDiffReviewedFile 写入或覆盖 (task, scope, path) 的盖章记录（一键一指纹）。
func (q *Queries) UpsertDiffReviewedFile(ctx context.Context, taskID, scope string, r DiffReviewedRow) error {
	_, err := q.db.ExecContext(ctx,
		`INSERT INTO diff_reviewed_files (task_id, scope, path, fingerprint, reviewed_at, worktree_stat, worktree_digest)
		 VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(task_id, scope, path) DO UPDATE SET
		   fingerprint = excluded.fingerprint, reviewed_at = excluded.reviewed_at,
		   worktree_stat = excluded.worktree_stat, worktree_digest = excluded.worktree_digest`,
		taskID, scope, r.Path, r.Fingerprint, nowUnix(), r.WorktreeStat, r.WorktreeDigest)
	if err != nil {
		return fmt.Errorf("store: upsert diff reviewed file %s: %w", r.Path, err)
	}
	return nil
}

// DeleteDiffReviewedFile 删除盖章记录；不存在时静默成功（取消已审无过期风险，幂等）。
func (q *Queries) DeleteDiffReviewedFile(ctx context.Context, taskID, scope, path string) error {
	_, err := q.db.ExecContext(ctx,
		`DELETE FROM diff_reviewed_files WHERE task_id = ? AND scope = ? AND path = ?`,
		taskID, scope, path)
	if err != nil {
		return fmt.Errorf("store: delete diff reviewed file %s: %w", path, err)
	}
	return nil
}
