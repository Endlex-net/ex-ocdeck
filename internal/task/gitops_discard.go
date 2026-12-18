// gitops_discard.go 实现单文件撤销（docs/review-centric-refactor-contract.md §4）。
package task

import (
	"context"
	"errors"
	"fmt"
	"ocdeck/internal/application"
	"ocdeck/internal/application/diffreview"
	"ocdeck/internal/infrastructure/git"
)

const (
	discardModeRestore  = "restore"
	discardModeDelete   = "delete"
	gitlinkWorktreeMode = "160000"
)

// GitDiscard 单文件撤销：基线侧（task=merge-base，working=HEAD）存在该路径则 restore 工作区，否则删除文件。
// 拒绝 unmerged 与 gitlink（invalid_state）。成功后原子记账：human_op(discard) + 清 reviewed + 清未提交批注。
// 撤销前工作区内容作为 baseline 快照。持任务锁；agentBusy 不拒绝（前端警告）。
func (m *Manager) GitDiscard(ctx context.Context, taskID, scope, path string) (application.GitDiscardDTO, error) {
	if err := git.ValidateDiffPath(path); err != nil {
		return application.GitDiscardDTO{}, newOpErr(codeInvalidInput, err)
	}
	if err := checkReviewedScope(scope); err != nil {
		return application.GitDiscardDTO{}, err
	}
	// master 视图为 two-dot 基线，restore 会销毁任务在 merge-base 之上的合法改动，故禁用（M1.3）。
	if scope == application.ReviewScopeMaster {
		return application.GitDiscardDTO{}, newOpErr(codeInvalidInput, errors.New("discard is not available in master view"))
	}

	unlock, err := m.tryLockTask(taskID)
	if err != nil {
		return application.GitDiscardDTO{}, err
	}
	defer unlock()

	row, err := m.store.GetTask(ctx, taskID)
	if err != nil {
		return application.GitDiscardDTO{}, newOpErr(codeNotFound, fmt.Errorf("task not found: %w", err))
	}
	if row.WorktreePath == "" {
		return application.GitDiscardDTO{}, newOpErr(codeInvalidState, fmt.Errorf("task %s has no worktree", taskID))
	}
	if _, err := m.assertGitRepoTask(ctx, row); err != nil {
		return application.GitDiscardDTO{}, err
	}
	treeish, _, err := viewBase(ctx, row.WorktreePath, row.BaseRef, scope)
	if err != nil {
		return application.GitDiscardDTO{}, err
	}

	statuses, err := git.Status(ctx, row.WorktreePath, treeish)
	if err != nil {
		return application.GitDiscardDTO{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
	}
	for _, st := range statuses {
		if st.Path == path && st.Kind == "u" {
			return application.GitDiscardDTO{}, newOpErr(codeInvalidState, fmt.Errorf("path %q is unmerged", path))
		}
	}

	// 撤销前读取工作区快照（baseline）；必须在任何写盘之前完成。
	cur, err := git.ReadWorktreeSideContent(ctx, row.WorktreePath, path)
	if err != nil {
		if errors.Is(err, git.ErrInvalidDiffPath) || errors.Is(err, git.ErrWorktreeEscape) {
			return application.GitDiscardDTO{}, newOpErr(codeInvalidInput, err)
		}
		if errors.Is(err, git.ErrSubmoduleDirtyProbe) {
			return application.GitDiscardDTO{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
		}
		return application.GitDiscardDTO{}, newOpErr(codeInternal, err)
	}
	if cur.Mode == gitlinkWorktreeMode {
		return application.GitDiscardDTO{}, newOpErr(codeInvalidState, fmt.Errorf("path %q is a submodule (gitlink)", path))
	}
	base, err := git.ReadRefSideContent(ctx, row.WorktreePath, treeish, path)
	if err != nil {
		return application.GitDiscardDTO{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
	}

	content := []byte(cur.Content)
	var baseline []byte
	beforeHash := ""
	if !cur.Truncated {
		baseline = diffreview.HumanOpBaseline(content)
		beforeHash = diffreview.SHA256Hex(content)
	}

	mode := discardModeDelete
	if base.Exists {
		mode = discardModeRestore
	}
	if mode == discardModeRestore {
		if err := git.RestoreWorktreeFile(ctx, row.WorktreePath, treeish, path); err != nil {
			return application.GitDiscardDTO{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
		}
	} else if err := git.RemoveWorktreeFile(row.WorktreePath, path); err != nil {
		return application.GitDiscardDTO{}, newOpErr(codeInternal, err)
	}

	var diffstat string
	if baseline != nil {
		diffstat = diffreview.HumanOpDiscardStat(content)
	}
	// 文件操作先于记录事务（修复 2：不可逆的用户数据是 reviewed/批注，文件操作可重入）。
	// 记录事务失败时文件已撤销：重试撤销是幂等的（restore 重写同内容、删除缺失视为成功），可完成清理。
	cleared, err := m.store.ApplyDiffDiscard(ctx, taskID, path, mode, baseline, beforeHash, diffstat)
	if err != nil {
		return application.GitDiscardDTO{}, newOpErr(codeInternal,
			fmt.Errorf("文件已撤销，但撤销记录与批注/已审清理失败，请重试撤销以完成清理: %w", err))
	}
	return application.GitDiscardDTO{Mode: mode, ClearedAnnotations: int(cleared)}, nil
}
