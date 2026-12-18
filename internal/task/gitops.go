package task

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"ocdeck/internal/application"
	"ocdeck/internal/infrastructure/git"
)

// GitFileDTO 单文件变更条目（docs/review-centric-refactor-contract.md §2.4.1）。
type GitFileDTO = application.GitFileDTO

// GitStatusDTO status 响应（含当前分支）。
type GitStatusDTO = application.GitStatusDTO

// GitDiffDTO diff 响应（单文件两侧版本内容八字段契约 + fingerprint/reviewState）。
type GitDiffDTO = application.GitDiffDTO

// assertGitRepoTask 解析任务有效模式，校验该任务可作为 git 操作目标（add-plain-dir-project D5
// + add-local-path-task-mode D8 修订：repo 项目 local-path 模式开放完整 git 能力）。
// 在执行任何 git 命令/文件读取/子仓库探测前调用：
//   - worktree 模式任务（repo 项目 worktree）→ 通过，返回 ProjectRow；
//   - local-path 模式任务（repo 项目 local-path）→ 通过，返回 ProjectRow（操作作用于项目目录
//     当前 checkout 的当前分支，row.WorktreePath 即项目路径，无 base_ref 依赖）；
//   - dir 项目任务 → codeInvalidInput（文案不变：「纯目录项目非 git 仓库」）；
//   - 非法 kind/mode 组合 → codeInternal fail-closed。
//
// 风险归属（design D8 显式契约）：repo local-path 任务的操作对象是用户主仓库当前分支，
// 改动就地生效、提交与推送直接作用于用户分支；dirty 混杂与直接提交/推送主仓库分支的风险
// 由用户自担（与 local-path 共享目录语义一致）。
func (m *Manager) assertGitRepoTask(ctx context.Context, row TaskRow) (ProjectRow, error) {
	proj, err := m.store.GetProject(ctx, row.ProjectID)
	if err != nil {
		return ProjectRow{}, newOpErr(codeNotFound, fmt.Errorf("project not found: %w", err))
	}
	effMode, rerr := resolveTaskMode(row, proj.Kind)
	if rerr != nil {
		// 非法持久化 kind/mode 组合（DB 损坏值）→ internal（D1/D2）。
		return ProjectRow{}, newOpErr(codeInternal, rerr)
	}
	switch effMode {
	case TaskModeWorktree, TaskModeLocalPath:
		// repo 项目两种模式均放行 git 能力；dir 项目恒为 local-path 但走下方 dir 拒绝分支。
		if proj.Kind == ProjectKindDir {
			return ProjectRow{}, newOpErr(codeInvalidInput, errors.New("project kind is dir (not a git repository)"))
		}
		return proj, nil
	default:
		return ProjectRow{}, newOpErr(codeInternal, fmt.Errorf("task %s: unknown effective mode %q", row.ID, effMode))
	}
}

// viewBase 解析视图的旧侧 treeish 与 HEAD OID（docs/review-centric-refactor-contract.md §2.1）。
//   - working 视图：旧侧 = HEAD；
//   - task 视图：旧侧 = merge-base(baseRef, HEAD)；无 baseRef 或无 merge-base 时降级为 HEAD；
//   - master 视图：旧侧 = master 类基线 tip（two-dot，docs/master-view-and-rename-contract.md §M1），
//     headOID 返回空串（master 视图无 committedAhead）；基线全部缺失 → invalid_state；
//   - unborn HEAD：旧侧为空树（HEAD 侧全空），headOID 返回空串表示无提交。
//
// baseRef 无法解析属于 git_error（不静默降级）。
func viewBase(ctx context.Context, worktree, baseRef, scope string) (treeish, headOID string, err error) {
	if scope == application.ReviewScopeMaster {
		mb, ok, rerr := git.ResolveMasterBase(ctx, worktree)
		if rerr != nil {
			return "", "", newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(rerr)))
		}
		if !ok {
			return "", "", masterUnavailableErr()
		}
		return mb.OID, "", nil
	}
	headOID, err = git.ResolveHeadOID(ctx, worktree)
	if errors.Is(err, git.ErrUnbornHead) {
		return git.EmptyTreeOID, "", nil
	}
	if err != nil {
		return "", "", newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
	}
	if scope == application.ReviewScopeWorking || baseRef == "" {
		return headOID, headOID, nil
	}
	baseOID, err := git.ResolveRefOID(ctx, worktree, baseRef)
	if err != nil {
		return "", "", newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
	}
	mbOID, err := git.MergeBase(ctx, worktree, baseOID, headOID)
	if errors.Is(err, git.ErrNoMergeBase) {
		return headOID, headOID, nil
	}
	if err != nil {
		return "", "", newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
	}
	return mbOID, headOID, nil
}

// masterUnavailableErr 为 master 基线全部候选缺失时的错误（view=master 的 invalid_state）。
func masterUnavailableErr() error {
	return newOpErr(codeInvalidState, errors.New("仓库无 master/main 分支"))
}

// GitStatus 返回任务 worktree 在视图 scope（task|working|master）下的每路径一行变更列表（§2.1/§2.4.1）。
// 持任务锁（与 Suspend/Delete 等生命周期操作互斥，冲突返回 409）。只读，不进 repo 写锁。
// 项目屏蔽规则在组装前按纯字符串匹配过滤（§2.5.4），被屏蔽路径不计入列表与指纹。
// master 基线可用性与解析结果随每次响应返回（masterAvailable/masterRef/masterShortOid，M1.2）。
func (m *Manager) GitStatus(ctx context.Context, taskID, scope string) (GitStatusDTO, error) {
	if err := checkReviewedScope(scope); err != nil {
		return GitStatusDTO{}, err
	}
	unlock, err := m.tryLockTask(taskID)
	if err != nil {
		return GitStatusDTO{}, err
	}
	defer unlock()

	row, err := m.store.GetTask(ctx, taskID)
	if err != nil {
		return GitStatusDTO{}, newOpErr(codeNotFound, fmt.Errorf("task not found: %w", err))
	}
	if row.WorktreePath == "" {
		return GitStatusDTO{}, newOpErr(codeInvalidState, fmt.Errorf("task %s has no worktree", taskID))
	}
	if _, err := m.assertGitRepoTask(ctx, row); err != nil {
		return GitStatusDTO{}, err
	}
	// detached HEAD 或 git 不可用：分支留空，不阻断 status（与 api/git.go 一致）。
	branch, berr := git.CurrentBranch(ctx, row.WorktreePath)
	if berr != nil {
		branch = ""
	}
	// master 基线只解析一次：既用于 master 视图旧侧，也用于所有视图的可用性字段。
	mb, mbOK, merr := git.ResolveMasterBase(ctx, row.WorktreePath)
	if merr != nil {
		return GitStatusDTO{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(merr)))
	}
	var treeish, headOID string
	if scope == application.ReviewScopeMaster {
		if !mbOK {
			return GitStatusDTO{}, masterUnavailableErr()
		}
		treeish = mb.OID
	} else {
		treeish, headOID, err = viewBase(ctx, row.WorktreePath, row.BaseRef, scope)
		if err != nil {
			return GitStatusDTO{}, err
		}
	}
	entries, serr := git.Status(ctx, row.WorktreePath, treeish)
	if serr != nil {
		return GitStatusDTO{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(serr)))
	}
	// committedAhead 仅 task 视图：merge-base 与 HEAD 之间内容不同的路径（唯一允许的额外 git 调用）。
	committedSet := map[string]struct{}{}
	if scope == application.ReviewScopeTask && headOID != "" && treeish != headOID {
		committedSet, serr = git.CommittedAheadPaths(ctx, row.WorktreePath, treeish, headOID)
		if serr != nil {
			return GitStatusDTO{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(serr)))
		}
	}
	ignore, err := m.reviewIgnoreRules(ctx, row.ProjectID)
	if err != nil {
		return GitStatusDTO{}, err
	}
	path2Row, err := m.reviewedRows(ctx, taskID, scope)
	if err != nil {
		return GitStatusDTO{}, err
	}
	files := make([]GitFileDTO, 0, len(entries))
	for _, e := range entries {
		if ignore.Ignored(e.Path) {
			continue
		}
		_, ahead := committedSet[e.Path]
		f := GitFileDTO{
			Path: e.Path, Additions: e.Additions, Deletions: e.Deletions, IsBinary: e.IsBinary,
			ReviewState: application.ReviewStateUnreviewed, CommittedAhead: ahead,
		}
		// 仅有盖章记录且非 unmerged 的路径计算指纹（契约 §7：无记录路径零指纹成本）。
		if rec, ok := path2Row[e.Path]; ok && e.Kind != "u" {
			fp, err := entryFingerprint(ctx, row.WorktreePath, treeish, e, rec)
			if err != nil {
				return GitStatusDTO{}, err
			}
			f.ReviewState = deriveReviewState(rec, true, fp)
		}
		files = append(files, f)
	}
	dto := GitStatusDTO{Branch: branch, Files: files, MasterAvailable: mbOK}
	if mbOK {
		dto.MasterRef = mb.ShortName()
		dto.MasterShortOID = mb.ShortOID()
	}
	return dto, nil
}

// GitDiff 返回任务 worktree 中单文件 path 在视图 scope 下的两侧内容（§2.3）。持任务锁。
// 新侧永远为工作区；旧侧为视图的 treeish（task=merge-base，working=HEAD，unborn 为空树）。
// 未跟踪文件旧侧天然不存在。词法校验先于任务锁与任何 git 命令。
func (m *Manager) GitDiff(ctx context.Context, taskID, scope, path string) (GitDiffDTO, error) {
	if err := git.ValidateDiffPath(path); err != nil {
		return GitDiffDTO{}, newOpErr(codeInvalidInput, err)
	}
	if err := checkReviewedScope(scope); err != nil {
		return GitDiffDTO{}, err
	}

	unlock, err := m.tryLockTask(taskID)
	if err != nil {
		return GitDiffDTO{}, err
	}
	defer unlock()

	row, err := m.store.GetTask(ctx, taskID)
	if err != nil {
		return GitDiffDTO{}, newOpErr(codeNotFound, fmt.Errorf("task not found: %w", err))
	}
	if row.WorktreePath == "" {
		return GitDiffDTO{}, newOpErr(codeInvalidState, fmt.Errorf("task %s has no worktree", taskID))
	}
	if _, err := m.assertGitRepoTask(ctx, row); err != nil {
		return GitDiffDTO{}, err
	}
	return m.gitDiffLocked(ctx, row, scope, path)
}

// gitDiffLocked 为已持锁核心 helper：视图旧侧读取 → 工作区新侧读取 → UTF-8 规范化 → DTO 组装。
// 调用方 MUST 已持任务锁并完成词法与 kind 校验。
func (m *Manager) gitDiffLocked(ctx context.Context, row TaskRow, scope, path string) (GitDiffDTO, error) {
	treeish, _, err := viewBase(ctx, row.WorktreePath, row.BaseRef, scope)
	if err != nil {
		return GitDiffDTO{}, err
	}
	oldSide, err := git.ReadRefSideContent(ctx, row.WorktreePath, treeish, path)
	if err != nil {
		return GitDiffDTO{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
	}
	newSide, err := git.ReadWorktreeSideContent(ctx, row.WorktreePath, path)
	if err != nil {
		if errors.Is(err, git.ErrInvalidDiffPath) || errors.Is(err, git.ErrWorktreeEscape) {
			return GitDiffDTO{}, newOpErr(codeInvalidInput, err)
		}
		if errors.Is(err, git.ErrSubmoduleDirtyProbe) {
			return GitDiffDTO{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
		}
		return GitDiffDTO{}, newOpErr(codeInternal, err)
	}

	// UTF-8 规范化管线（raw bytes → NUL 嗅探 → ToValidUTF8 → rune 边界 FileContentMaxBytes 截断）。
	oldNorm, oldTrunc := normalizeDiffSideContent(oldSide.Content, oldSide.Truncated)
	newNorm, newTrunc := normalizeDiffSideContent(newSide.Content, newSide.Truncated)

	dto := GitDiffDTO{
		OldContent:   oldNorm,
		NewContent:   newNorm,
		OldExists:    oldSide.Exists,
		NewExists:    newSide.Exists,
		OldMode:      oldSide.Mode,
		NewMode:      newSide.Mode,
		IsBinary:     oldSide.IsBinary || newSide.IsBinary,
		Truncated:    oldTrunc || newTrunc,
		OldTruncated: oldTrunc,
		NewTruncated: newTrunc,
	}
	if dto.IsBinary {
		dto.OldContent = ""
		dto.NewContent = ""
	}

	path2Row, err := m.reviewedRows(ctx, row.ID, scope)
	if err != nil {
		return GitDiffDTO{}, err
	}
	rec, stamped := path2Row[path]
	wtd, err := git.ReadWorktreeDigest(ctx, row.WorktreePath, path, rec.WorktreeStat, rec.WorktreeDigest)
	if err != nil {
		return GitDiffDTO{}, worktreeDigestErr(err)
	}
	dto.Fingerprint = git.DiffFingerprint(git.SideContentDigest(oldSide), wtd.SideDigest)
	dto.ReviewState = deriveReviewState(rec, stamped, dto.Fingerprint)
	return dto, nil
}

// normalizeDiffSideContent 对单侧内容施加 UTF-8 规范化与 rune 边界 FileContentMaxBytes 上限。
// rawTruncated 为 git 包 finalizeSideContent 已判定的原始读取超限标志。
// 返回 (normalized, truncated)：truncated=true iff rawTruncated 或规范化结果因 rune 边界裁短。
func normalizeDiffSideContent(content string, rawTruncated bool) (string, bool) {
	// ToValidUTF8 把非法字节序列替换为 U+FFFD。非空内容时规范化；空串透传避免无谓分配。
	normalized := content
	if content != "" {
		normalized = strings.ToValidUTF8(content, "\uFFFD")
	}
	truncated := rawTruncated
	if len(normalized) > git.FileContentMaxBytes {
		normalized = truncateAtRuneBoundary(normalized, git.FileContentMaxBytes)
		truncated = true
	}
	return normalized, truncated
}

// truncateAtRuneBoundary 将 s 截到不超过 maxBytes 的最长 UTF-8 rune 边界前缀。
// 不会在多字节 rune 中间截断（避免产生新的非法字节）。
func truncateAtRuneBoundary(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	// 回退到不超过 maxBytes 的最后一个 rune 起始字节。
	end := maxBytes
	for end > 0 {
		// utf8.RuneStart: 该字节是 rune 的首字节（非 continuation byte 10xxxxxx）。
		if (s[end] & 0xC0) != 0x80 {
			break
		}
		end--
	}
	return s[:end]
}

// GitCommit 在任务 worktree 中暂存 paths（非空时）并以 message 提交。持任务锁。
// 保留 hooks/签名行为，错误原样透传 git stderr。message 为空返回 invalid_input；
// paths 为空表示提交全部改动（git.Commit 语义）。后端保留，前端不暴露（契约 §2.4）。
func (m *Manager) GitCommit(ctx context.Context, taskID, message string, paths []string) error {
	unlock, err := m.tryLockTask(taskID)
	if err != nil {
		return err
	}
	defer unlock()

	row, err := m.store.GetTask(ctx, taskID)
	if err != nil {
		return newOpErr(codeNotFound, fmt.Errorf("task not found: %w", err))
	}
	if row.WorktreePath == "" {
		return newOpErr(codeInvalidState, fmt.Errorf("task %s has no worktree", taskID))
	}
	if message == "" {
		return newOpErr(codeInvalidInput, fmt.Errorf("commit message is required"))
	}
	if _, err := m.assertGitRepoTask(ctx, row); err != nil {
		return err
	}
	if cerr := git.Commit(ctx, row.WorktreePath, message, paths); cerr != nil {
		return newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(cerr)))
	}
	return nil
}

// GitPush 推送任务 worktree 所在分支到 origin。持任务锁。git push -u origin <branch>，MUST NOT force-push。
func (m *Manager) GitPush(ctx context.Context, taskID string) error {
	unlock, err := m.tryLockTask(taskID)
	if err != nil {
		return err
	}
	defer unlock()

	row, err := m.store.GetTask(ctx, taskID)
	if err != nil {
		return newOpErr(codeNotFound, fmt.Errorf("task not found: %w", err))
	}
	if row.WorktreePath == "" {
		return newOpErr(codeInvalidState, fmt.Errorf("task %s has no worktree", taskID))
	}
	if _, err := m.assertGitRepoTask(ctx, row); err != nil {
		return err
	}
	branch, berr := git.CurrentBranch(ctx, row.WorktreePath)
	if berr != nil {
		return newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(berr)))
	}
	if perr := git.Push(ctx, row.WorktreePath, branch); perr != nil {
		return newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(perr)))
	}
	return nil
}
