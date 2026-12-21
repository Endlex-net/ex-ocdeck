package task

import (
	"context"
	"fmt"
	"ocdeck/internal/infrastructure/reviewignore"
)

// GetReviewIgnorePatterns 返回项目级屏蔽规则（按 position）。项目不存在 → not_found。
// 生效规则为全局 ∪ 项目，见 reviewIgnoreRules。
func (m *Manager) GetReviewIgnorePatterns(ctx context.Context, projectID string) ([]string, error) {
	if _, err := m.store.GetProject(ctx, projectID); err != nil {
		return nil, newOpErr(codeNotFound, fmt.Errorf("project not found: %w", err))
	}
	patterns, err := m.store.ListReviewIgnorePatterns(ctx, projectID)
	if err != nil {
		return nil, newOpErr(codeInternal, err)
	}
	return patterns, nil
}

// SetReviewIgnorePatterns 整体替换项目级屏蔽规则（§2.5.3）。逐行规范化与校验，非法 → invalid_input；
// 空数组合法（清空）。返回规范化后实际落库的规则。
func (m *Manager) SetReviewIgnorePatterns(ctx context.Context, projectID string, lines []string) ([]string, error) {
	if _, err := m.store.GetProject(ctx, projectID); err != nil {
		return nil, newOpErr(codeNotFound, fmt.Errorf("project not found: %w", err))
	}
	patterns, err := reviewignore.Normalize(lines)
	if err != nil {
		return nil, newOpErr(codeInvalidInput, err)
	}
	if err := m.store.ReplaceReviewIgnorePatterns(ctx, projectID, patterns); err != nil {
		return nil, newOpErr(codeInternal, err)
	}
	return patterns, nil
}
