// diff_discard.go 实现单文件撤销的原子三连（docs/review-centric-refactor-contract.md §4）。
package store

import (
	"context"
	"fmt"
)

// ApplyDiffDiscard 单事务执行撤销记账：
//  1. UPSERT diff_human_ops 为 discard（覆盖同路径未同步 edit；revision 递增；diffstat 物化）；
//  2. 删除 diff_reviewed_files 该 (task, path) 全部 scope 记录；
//  3. 删除 diff_annotations 该路径未提交批注（未被任何 submission item 引用；在途/历史快照不动）。
//
// 返回清除的批注数。
func (q *Queries) ApplyDiffDiscard(ctx context.Context, taskID, path, mode string, baselineZlib []byte, beforeHash, diffstat string) (int64, error) {
	var cleared int64
	err := withTxQueries(ctx, q.db, func(qtx *Queries) error {
		cur, found, err := qtx.GetDiffHumanOp(ctx, taskID, path)
		if err != nil {
			return err
		}
		now := nowUnix()
		next := DiffHumanOpRow{
			TaskID: taskID, Path: path, OpType: "discard", DiscardMode: mode,
			BaselineZlib: baselineZlib, BeforeHash: beforeHash, Revision: 1,
			FirstAt: now, UpdatedAt: now, Diffstat: diffstat,
		}
		if found {
			next.Revision = cur.Revision + 1
			next.FirstAt = cur.FirstAt
		}
		if err := upsertDiffHumanOp(ctx, qtx, next); err != nil {
			return err
		}
		if _, err := qtx.db.ExecContext(ctx,
			`DELETE FROM diff_reviewed_files WHERE task_id = ? AND path = ?`, taskID, path); err != nil {
			return fmt.Errorf("store: clear reviewed files for discard %s: %w", path, err)
		}
		res, err := qtx.db.ExecContext(ctx,
			`DELETE FROM diff_annotations
			  WHERE task_id = ? AND path = ?
			    AND id NOT IN (SELECT annotation_id FROM diff_review_submission_items)`, taskID, path)
		if err != nil {
			return fmt.Errorf("store: clear unsubmitted annotations for discard %s: %w", path, err)
		}
		cleared, err = res.RowsAffected()
		if err != nil {
			return fmt.Errorf("store: rows affected for discard %s: %w", path, err)
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return cleared, nil
}
