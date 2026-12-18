// diff_human_ops.go 实现人类手动改动记账的持久化原语（docs/review-centric-refactor-contract.md §5.2）。
// 每个 (task, path) 一行。折叠规则由调用方（application 层）经回调给出，store 在单事务内读-改-写，零 git 调用。
package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// DiffHumanOpRow diff_human_ops 表行映射。
type DiffHumanOpRow struct {
	TaskID       string
	Path         string
	OpType       string // edit|discard
	DiscardMode  string // ''|restore|delete
	BaselineZlib []byte // nil 表示无快照（超限/binary 降级）
	BeforeHash   string
	AfterHash    string
	Revision     int64
	FirstAt      int64
	UpdatedAt    int64
	Diffstat     string // 记账时物化的 "+x −y" / "−N"，无法计算为空串
}

const diffHumanOpColumns = `task_id, path, op_type, discard_mode, baseline_zlib, before_hash, after_hash, revision, first_at, updated_at, diffstat`

func scanDiffHumanOp(s interface{ Scan(dest ...any) error }, r *DiffHumanOpRow) error {
	return s.Scan(&r.TaskID, &r.Path, &r.OpType, &r.DiscardMode, &r.BaselineZlib,
		&r.BeforeHash, &r.AfterHash, &r.Revision, &r.FirstAt, &r.UpdatedAt, &r.Diffstat)
}

// ListDiffHumanOps 返回任务「待同步」人类改动（未入队，或入队后又被编辑），按 path 升序（纯 DB 读取）。
// 在途（queued/sending）提交已 claim 且 revision 未变的 op 排除在外：用户视角的待同步=未入队的；
// 在途进度由提交队列展示。与 CreateDiffReviewSubmission 的 claim 复核同一判定规则。
func (q *Queries) ListDiffHumanOps(ctx context.Context, taskID string) (out []DiffHumanOpRow, err error) {
	out = []DiffHumanOpRow{}
	rows, err := q.db.QueryContext(ctx,
		`SELECT `+diffHumanOpColumns+` FROM diff_human_ops h
		  WHERE h.task_id = ?
		    AND NOT EXISTS (
		        SELECT 1 FROM diff_review_submission_ops o
		          JOIN diff_review_submissions s ON s.id = o.submission_id
		         WHERE s.task_id = h.task_id AND s.status IN (?, ?)
		           AND o.path = h.path AND o.op_revision = h.revision)
		  ORDER BY path`,
		taskID, DiffReviewStatusQueued, DiffReviewStatusSending)
	if err != nil {
		return nil, fmt.Errorf("store: list diff human ops for task %s: %w", taskID, err)
	}
	defer func() {
		if cerr := rows.Close(); cerr != nil && err == nil {
			err = fmt.Errorf("store: close diff human ops rows: %w", cerr)
		}
	}()
	for rows.Next() {
		var r DiffHumanOpRow
		if err := scanDiffHumanOp(rows, &r); err != nil {
			return nil, fmt.Errorf("store: scan diff human op: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: iterate diff human ops: %w", err)
	}
	return out, nil
}

// GetDiffHumanOp 返回 (task, path) 的人类改动行；不存在返回 (zero, false, nil)。
func (q *Queries) GetDiffHumanOp(ctx context.Context, taskID, path string) (row DiffHumanOpRow, found bool, err error) {
	err = scanDiffHumanOp(q.db.QueryRowContext(ctx,
		`SELECT `+diffHumanOpColumns+` FROM diff_human_ops WHERE task_id = ? AND path = ?`, taskID, path), &row)
	if errors.Is(err, sql.ErrNoRows) {
		return DiffHumanOpRow{}, false, nil
	}
	if err != nil {
		return DiffHumanOpRow{}, false, fmt.Errorf("store: get diff human op %s: %w", path, err)
	}
	return row, true, nil
}

// upsertDiffHumanOp 写入整行（first_at 仅插入时生效，冲突更新保留最初记账时间）。
func upsertDiffHumanOp(ctx context.Context, qx *Queries, r DiffHumanOpRow) error {
	if _, err := qx.db.ExecContext(ctx,
		`INSERT INTO diff_human_ops (task_id, path, op_type, discard_mode, baseline_zlib, before_hash, after_hash, revision, first_at, updated_at, diffstat)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT (task_id, path) DO UPDATE SET
		   op_type = excluded.op_type, discard_mode = excluded.discard_mode, baseline_zlib = excluded.baseline_zlib,
		   before_hash = excluded.before_hash, after_hash = excluded.after_hash, revision = excluded.revision,
		   updated_at = excluded.updated_at, diffstat = excluded.diffstat`,
		r.TaskID, r.Path, r.OpType, r.DiscardMode, r.BaselineZlib, r.BeforeHash, r.AfterHash,
		r.Revision, r.FirstAt, r.UpdatedAt, r.Diffstat); err != nil {
		return fmt.Errorf("store: upsert diff human op %s: %w", r.Path, err)
	}
	return nil
}

// FoldDiffHumanEdit 在单事务内读-改-写 (task, path) 的人类改动行：fold 接收当前行（found 表示是否存在），
// 返回下一状态；keep=false 表示删除该行（自抵消）。折叠规则属 application 层，store 只保证原子性。
func (q *Queries) FoldDiffHumanEdit(ctx context.Context, taskID, path string,
	fold func(cur DiffHumanOpRow, found bool) (next DiffHumanOpRow, keep bool, err error),
) error {
	return withTxQueries(ctx, q.db, func(qtx *Queries) error {
		cur, found, err := qtx.GetDiffHumanOp(ctx, taskID, path)
		if err != nil {
			return err
		}
		next, keep, err := fold(cur, found)
		if err != nil {
			return err
		}
		if !keep {
			if _, err := qtx.db.ExecContext(ctx,
				`DELETE FROM diff_human_ops WHERE task_id = ? AND path = ?`, taskID, path); err != nil {
				return fmt.Errorf("store: delete diff human op %s: %w", path, err)
			}
			return nil
		}
		next.TaskID, next.Path = taskID, path
		next.FirstAt = nowUnix()
		if found {
			next.FirstAt = cur.FirstAt
		}
		return upsertDiffHumanOp(ctx, qtx, next)
	})
}

// DeleteDiffHumanOps 清除待同步人类改动：paths 为空 = 清空全部任务记录。
func (q *Queries) DeleteDiffHumanOps(ctx context.Context, taskID string, paths []string) error {
	if len(paths) == 0 {
		if _, err := q.db.ExecContext(ctx, `DELETE FROM diff_human_ops WHERE task_id = ?`, taskID); err != nil {
			return fmt.Errorf("store: clear diff human ops for task %s: %w", taskID, err)
		}
		return nil
	}
	return withTxQueries(ctx, q.db, func(qtx *Queries) error {
		for _, p := range paths {
			if _, err := qtx.db.ExecContext(ctx,
				`DELETE FROM diff_human_ops WHERE task_id = ? AND path = ?`, taskID, p); err != nil {
				return fmt.Errorf("store: delete diff human op %s: %w", p, err)
			}
		}
		return nil
	})
}

// ListInFlightDiffReviewOps 返回任务在途（queued/sending）提交内的人类改动快照，
// 供组装 human_ops 时去重（契约 §5.4：同 (path, op_revision) 在途即跳过）。
func (q *Queries) ListInFlightDiffReviewOps(ctx context.Context, taskID string) (out []DiffReviewSubmissionOpRow, err error) {
	out = []DiffReviewSubmissionOpRow{}
	rows, err := q.db.QueryContext(ctx,
		`SELECT o.path, o.op_type, o.discard_mode, o.op_revision, o.diffstat
		   FROM diff_review_submission_ops o
		   JOIN diff_review_submissions s ON s.id = o.submission_id
		  WHERE s.task_id = ? AND s.status IN (?, ?)`,
		taskID, DiffReviewStatusQueued, DiffReviewStatusSending)
	if err != nil {
		return nil, fmt.Errorf("store: list in-flight diff review ops for task %s: %w", taskID, err)
	}
	defer func() {
		if cerr := rows.Close(); cerr != nil && err == nil {
			err = fmt.Errorf("store: close in-flight diff review op rows: %w", cerr)
		}
	}()
	for rows.Next() {
		var r DiffReviewSubmissionOpRow
		if err := rows.Scan(&r.Path, &r.OpType, &r.DiscardMode, &r.OpRevision, &r.Diffstat); err != nil {
			return nil, fmt.Errorf("store: scan in-flight diff review op: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: iterate in-flight diff review ops: %w", err)
	}
	return out, nil
}
