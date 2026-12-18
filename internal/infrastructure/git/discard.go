// discard.go 实现单文件撤销的工作区操作（docs/review-centric-refactor-contract.md §4）。
// 仅改工作区：restore 用 git restore --source --worktree（不动 index）；delete 只删链接本身。
package git

import (
	"context"
	"os"
	"path/filepath"
)

// RestoreWorktreeFile 将工作区 path 还原为 treeish 中的版本（基线侧存在该路径时使用）。
func RestoreWorktreeFile(ctx context.Context, dir, treeish, path string) error {
	_, _, err := run(ctx, dir, "restore", "--source="+treeish, "--worktree", "--", literalPathspec(path))
	return err
}

// RemoveWorktreeFile 删除工作区 path（基线侧无该路径或为未跟踪文件）。
// 仅父目录经禁锢校验解析真实路径；最终组件按链接本身删除（symlink 不跟随删除目标）。缺失视为已删除。
func RemoveWorktreeFile(worktree, path string) error {
	full := filepath.Join(worktree, path)
	realDir, notExist, err := resolveInWorktree(worktree, filepath.Dir(full), path)
	if err != nil {
		return err
	}
	if notExist {
		return nil
	}
	if err := os.Remove(filepath.Join(realDir, filepath.Base(full))); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}
