// review_ignore.go 实现项目级文件屏蔽规则持久化（docs/review-centric-refactor-contract.md §2.5.3）。
// 规则为项目作用域的有序列表（position 即下标）；语法校验在 task 层完成，此处只做存取。
package store

import (
	"context"
	"fmt"
)

// ListReviewIgnorePatterns 按 position 升序返回项目屏蔽规则。
func (q *Queries) ListReviewIgnorePatterns(ctx context.Context, projectID string) (out []string, err error) {
	out = []string{}
	rows, err := q.db.QueryContext(ctx,
		`SELECT pattern FROM review_ignore_patterns WHERE project_id = ? ORDER BY position`, projectID)
	if err != nil {
		return nil, fmt.Errorf("store: list review ignore patterns for project %s: %w", projectID, err)
	}
	defer func() {
		if cerr := rows.Close(); cerr != nil && err == nil {
			err = fmt.Errorf("store: close review ignore rows: %w", cerr)
		}
	}()
	for rows.Next() {
		var p string
		if err := rows.Scan(&p); err != nil {
			return nil, fmt.Errorf("store: scan review ignore pattern: %w", err)
		}
		out = append(out, p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("store: iterate review ignore patterns: %w", err)
	}
	return out, nil
}

// ReplaceReviewIgnorePatterns 在单事务内整体替换项目屏蔽规则（先删后插，position 为下标）。
// 空切片合法，表示清空。
func (q *Queries) ReplaceReviewIgnorePatterns(ctx context.Context, projectID string, patterns []string) error {
	return withTxQueries(ctx, q.db, func(qtx *Queries) error {
		if _, err := qtx.db.ExecContext(ctx,
			`DELETE FROM review_ignore_patterns WHERE project_id = ?`, projectID); err != nil {
			return fmt.Errorf("store: clear review ignore patterns for project %s: %w", projectID, err)
		}
		for i, p := range patterns {
			if _, err := qtx.db.ExecContext(ctx,
				`INSERT INTO review_ignore_patterns (project_id, pattern, position) VALUES (?, ?, ?)`,
				projectID, p, i); err != nil {
				return fmt.Errorf("store: insert review ignore pattern %q: %w", p, err)
			}
		}
		return nil
	})
}
