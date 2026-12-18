// gitops_files.go 实现浏览模式文件列表（docs/review-mode-p0-contract.md §2.3）。
package task

import (
	"context"
	"fmt"
	"ocdeck/internal/application"
	"ocdeck/internal/infrastructure/git"
	"ocdeck/internal/infrastructure/reviewignore"
)

// GitFiles 返回任务 worktree 的浏览模式路径列表。门禁链与 GitStatus 一致（持任务锁）；
// 只读路径列表，不读取文件内容，不携带审阅状态。
func (m *Manager) GitFiles(ctx context.Context, taskID string) (application.GitFilesDTO, error) {
	row, unlock, err := m.lockGitTask(ctx, taskID)
	if err != nil {
		return application.GitFilesDTO{}, err
	}
	defer unlock()

	paths, err := git.ListFiles(ctx, row.WorktreePath)
	if err != nil {
		return application.GitFilesDTO{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
	}
	ignore, err := m.reviewIgnoreRules(ctx, row.ProjectID)
	if err != nil {
		return application.GitFilesDTO{}, err
	}
	return application.GitFilesDTO{Files: browseEntries(paths, ignore)}, nil
}

// browseEntries 逐条按 git.ValidateDiffPath 过滤：空/绝对/`..` 逃逸/NUL 路径直接丢弃，不报错；
// 命中项目屏蔽规则的路径同样丢弃（§2.5.4 服务端过滤）。
func browseEntries(paths []string, ignore reviewignore.Matcher) []application.GitFileEntry {
	entries := make([]application.GitFileEntry, 0, len(paths))
	for _, p := range paths {
		if git.ValidateDiffPath(p) != nil || ignore.Ignored(p) {
			continue
		}
		entries = append(entries, application.GitFileEntry{Path: p})
	}
	return entries
}
