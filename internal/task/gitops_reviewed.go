// gitops_reviewed.go 实现 diff reviewed 三态的派生与盖章（docs/review-centric-refactor-contract.md §2.2）。
//
// 单条目指纹 = DiffFingerprint(旧侧 blob 摘要, 工作区摘要)：旧侧为视图 treeish（task=merge-base，
// working=HEAD）上该路径的 blob（不存在则为空）。指纹字节格式见 infrastructure/git/fingerprint.go。
// 列表路径从 git diff --raw 直接取得旧侧 (mode, oid)（零 fork）；PUT/diff 路径读取 treeish，二者同源。
package task

import (
	"context"
	"errors"
	"fmt"
	"ocdeck/internal/application"
	"ocdeck/internal/infrastructure/git"
	"ocdeck/internal/infrastructure/reviewignore"
	"slices"
)

// DiffReviewedRow diff_reviewed_files 单条盖章记录（与 store 行一一对应，scope/task 由调用参数给出）。
type DiffReviewedRow struct {
	Path           string
	Fingerprint    string
	WorktreeStat   string
	WorktreeDigest string
}

// lockGitTask 持任务锁并完成 task 存在性、worktree、repo kind 门禁（与 GitStatus/GitDiff 门禁链一致）。
// 成功时由调用方 defer unlock。
func (m *Manager) lockGitTask(ctx context.Context, taskID string) (row TaskRow, unlock func(), err error) {
	unlock, err = m.tryLockTask(taskID)
	if err != nil {
		return TaskRow{}, nil, err
	}
	row, err = m.store.GetTask(ctx, taskID)
	if err != nil {
		unlock()
		return TaskRow{}, nil, newOpErr(codeNotFound, fmt.Errorf("task not found: %w", err))
	}
	if row.WorktreePath == "" {
		unlock()
		return TaskRow{}, nil, newOpErr(codeInvalidState, fmt.Errorf("task %s has no worktree", taskID))
	}
	if _, err := m.assertGitRepoTask(ctx, row); err != nil {
		unlock()
		return TaskRow{}, nil, err
	}
	return row, unlock, nil
}

// reviewedRows 读取任务 scope 下全部盖章记录（按 path 索引）。无记录时零 git 调用。
func (m *Manager) reviewedRows(ctx context.Context, taskID, scope string) (map[string]DiffReviewedRow, error) {
	recs, err := m.store.ListDiffReviewedFiles(ctx, taskID, scope)
	if err != nil {
		return nil, newOpErr(codeInternal, err)
	}
	path2Row := make(map[string]DiffReviewedRow, len(recs))
	for _, r := range recs {
		path2Row[r.Path] = r
	}
	return path2Row, nil
}

// reviewIgnoreRules 加载生效屏蔽规则并编译（§2.5.4 服务端过滤）：全局 ∪ 项目。
// 匹配为任一命中即屏蔽，项目规则只能增加、不能减去全局规则。规则已在写入时校验，编译失败属内部错误。
func (m *Manager) reviewIgnoreRules(ctx context.Context, projectID string) (reviewignore.Matcher, error) {
	patterns, err := m.store.ListReviewIgnorePatterns(ctx, projectID)
	if err != nil {
		return reviewignore.Matcher{}, newOpErr(codeInternal, err)
	}
	if m.reviewIgnoreGlobalFn != nil {
		patterns = slices.Concat(m.reviewIgnoreGlobalFn(), patterns)
	}
	rules, err := reviewignore.Compile(patterns)
	if err != nil {
		return reviewignore.Matcher{}, newOpErr(codeInternal, err)
	}
	return rules, nil
}

// deriveReviewState 派生三态（§1.3）：无记录 → unreviewed；记录指纹等于 fpNow → reviewed；否则 outdated。
func deriveReviewState(rec DiffReviewedRow, stamped bool, fpNow string) string {
	switch {
	case !stamped:
		return application.ReviewStateUnreviewed
	case rec.Fingerprint == fpNow:
		return application.ReviewStateReviewed
	default:
		return application.ReviewStateOutdated
	}
}

// baseSideDigest 返回条目在视图 treeish 上的旧侧指纹投影。raw 已给出 (mode, oid) 时零 fork 派生；
// 未跟踪路径旧侧不存在；其余（仅子模块 dirty 改动，raw 不列出）回退 ReadRefSideContent。
func baseSideDigest(ctx context.Context, worktree, treeish string, e git.FileStatus) (git.SideDigest, error) {
	switch {
	case e.InBase:
		return git.BlobSideDigest(e.BaseMode, e.BaseOID), nil
	case e.Untracked:
		return git.SideDigest{}, nil
	}
	side, err := git.ReadRefSideContent(ctx, worktree, treeish, e.Path)
	if err != nil {
		return git.SideDigest{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
	}
	return git.SideContentDigest(side), nil
}

// entryFingerprint 派生列表条目的当前指纹：旧侧（baseSideDigest）与工作区摘要组合。
func entryFingerprint(ctx context.Context, worktree, treeish string, e git.FileStatus, rec DiffReviewedRow) (string, error) {
	base, err := baseSideDigest(ctx, worktree, treeish, e)
	if err != nil {
		return "", err
	}
	wtd, err := workingWorktreeDigest(ctx, worktree, e, rec)
	if err != nil {
		return "", worktreeDigestErr(err)
	}
	return git.DiffFingerprint(base, wtd.SideDigest), nil
}

// workingWorktreeDigest 取工作区条目摘要：gitlink 在 porcelain 记录可判定时零 fork 派生（契约 §1.4），
// 否则读取工作区（ReadWorktreeDigest）。普通文件始终走读取，不 fork。
func workingWorktreeDigest(ctx context.Context, worktree string, e git.FileStatus, rec DiffReviewedRow) (git.WorktreeDigest, error) {
	if sd, ok := git.GitlinkStatusDigest(worktree, e); ok {
		return git.WorktreeDigest{SideDigest: sd}, nil
	}
	return git.ReadWorktreeDigest(ctx, worktree, e.Path, rec.WorktreeStat, rec.WorktreeDigest)
}

// worktreeDigestErr 映射工作区摘要读取错误（口径同 gitDiffLocked 新侧读取）。
func worktreeDigestErr(err error) error {
	if errors.Is(err, git.ErrInvalidDiffPath) || errors.Is(err, git.ErrWorktreeEscape) {
		return newOpErr(codeInvalidInput, err)
	}
	if errors.Is(err, git.ErrSubmoduleDirtyProbe) {
		return newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
	}
	return newOpErr(codeInternal, err)
}

// checkReviewedScope 校验视图/盖章 scope（task|working|master）。
func checkReviewedScope(scope string) error {
	if scope != application.ReviewScopeTask && scope != application.ReviewScopeWorking && scope != application.ReviewScopeMaster {
		return newOpErr(codeInvalidInput, fmt.Errorf("unsupported review scope %q", scope))
	}
	return nil
}

// conflictErr 构造 409：携带当前派生状态与指纹（§2.2）。
func conflictErr(state, cur string) error {
	return newOpErr(codeConflict, &application.GitReviewedConflictError{ReviewState: state, Fingerprint: cur})
}

// MarkGitReviewed 盖章单文件（§2.2）。expectedFingerprint 须等于当前视图指纹，否则 409。
// 指纹读取与 GET git/diff 同源（视图旧侧 blob + 工作区摘要）。
func (m *Manager) MarkGitReviewed(ctx context.Context, taskID, scope, path, expectedFingerprint string) (application.GitReviewedDTO, error) {
	if err := checkReviewedScope(scope); err != nil {
		return application.GitReviewedDTO{}, err
	}
	if err := git.ValidateDiffPath(path); err != nil {
		return application.GitReviewedDTO{}, newOpErr(codeInvalidInput, err)
	}
	if expectedFingerprint == "" {
		return application.GitReviewedDTO{}, newOpErr(codeInvalidInput, errors.New("expectedFingerprint is required"))
	}
	row, unlock, err := m.lockGitTask(ctx, taskID)
	if err != nil {
		return application.GitReviewedDTO{}, err
	}
	defer unlock()

	treeish, _, err := viewBase(ctx, row.WorktreePath, row.BaseRef, scope)
	if err != nil {
		return application.GitReviewedDTO{}, err
	}
	oldSide, err := git.ReadRefSideContent(ctx, row.WorktreePath, treeish, path)
	if err != nil {
		return application.GitReviewedDTO{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(err)))
	}
	path2Row, err := m.reviewedRows(ctx, taskID, scope)
	if err != nil {
		return application.GitReviewedDTO{}, err
	}
	rec, stamped := path2Row[path]
	wtd, err := git.ReadWorktreeDigest(ctx, row.WorktreePath, path, rec.WorktreeStat, rec.WorktreeDigest)
	if err != nil {
		return application.GitReviewedDTO{}, worktreeDigestErr(err)
	}
	cur := git.DiffFingerprint(git.SideContentDigest(oldSide), wtd.SideDigest)
	if expectedFingerprint != cur {
		return application.GitReviewedDTO{}, conflictErr(deriveReviewState(rec, stamped, cur), cur)
	}
	if err := m.store.UpsertDiffReviewedFile(ctx, taskID, scope, DiffReviewedRow{
		Path: path, Fingerprint: cur, WorktreeStat: wtd.Stat, WorktreeDigest: wtd.Digest,
	}); err != nil {
		return application.GitReviewedDTO{}, newOpErr(codeInternal, err)
	}
	return application.GitReviewedDTO{ReviewState: application.ReviewStateReviewed, Fingerprint: cur}, nil
}

// UnmarkGitReviewed 取消盖章（§2.2，不需要指纹；不存在时幂等成功）。
func (m *Manager) UnmarkGitReviewed(ctx context.Context, taskID, scope, path string) error {
	if err := checkReviewedScope(scope); err != nil {
		return err
	}
	if err := git.ValidateDiffPath(path); err != nil {
		return newOpErr(codeInvalidInput, err)
	}
	_, unlock, err := m.lockGitTask(ctx, taskID)
	if err != nil {
		return err
	}
	defer unlock()
	if err := m.store.DeleteDiffReviewedFile(ctx, taskID, scope, path); err != nil {
		return newOpErr(codeInternal, err)
	}
	return nil
}

// BatchMarkGitReviewed 逐路径盖章（§2.2）：路径级问题记为 failed，skipOutdated 为真时已变更路径记为 skipped，
// 其余覆盖为当前指纹并记为 reviewed。仅一次 git.Status（treeish 视图）。被屏蔽路径不在列表中，记为 failed。
func (m *Manager) BatchMarkGitReviewed(ctx context.Context, taskID, scope string, paths []string, skipOutdated bool) (application.GitReviewedBatchDTO, error) {
	if err := checkReviewedScope(scope); err != nil {
		return application.GitReviewedBatchDTO{}, err
	}
	row, unlock, err := m.lockGitTask(ctx, taskID)
	if err != nil {
		return application.GitReviewedBatchDTO{}, err
	}
	defer unlock()

	treeish, _, err := viewBase(ctx, row.WorktreePath, row.BaseRef, scope)
	if err != nil {
		return application.GitReviewedBatchDTO{}, err
	}
	entries, serr := git.Status(ctx, row.WorktreePath, treeish)
	if serr != nil {
		return application.GitReviewedBatchDTO{}, newOpErr(codeGitError, fmt.Errorf("%s", git.StderrOf(serr)))
	}
	ignore, err := m.reviewIgnoreRules(ctx, row.ProjectID)
	if err != nil {
		return application.GitReviewedBatchDTO{}, err
	}
	path2Status := make(map[string]git.FileStatus, len(entries))
	for _, e := range entries {
		if !ignore.Ignored(e.Path) {
			path2Status[e.Path] = e
		}
	}
	path2Row, err := m.reviewedRows(ctx, taskID, scope)
	if err != nil {
		return application.GitReviewedBatchDTO{}, err
	}
	results := make([]application.GitReviewedBatchItem, 0, len(paths))
	for _, p := range paths {
		item, err := m.batchMarkPath(ctx, row.WorktreePath, treeish, taskID, scope, p, path2Status, path2Row, skipOutdated)
		if err != nil {
			return application.GitReviewedBatchDTO{}, err
		}
		results = append(results, item)
	}
	return application.GitReviewedBatchDTO{Results: results}, nil
}

// batchMarkPath 处理批量中的单路径。
func (m *Manager) batchMarkPath(ctx context.Context, worktree, treeish, taskID, scope, p string,
	path2Status map[string]git.FileStatus, path2Row map[string]DiffReviewedRow, skipOutdated bool,
) (application.GitReviewedBatchItem, error) {
	if err := git.ValidateDiffPath(p); err != nil {
		return batchFailed(p, err.Error()), nil
	}
	e, ok := path2Status[p]
	if !ok {
		return batchFailed(p, "path is not in changes"), nil
	}
	if e.Kind == "u" {
		return batchFailed(p, git.ErrUnmergedPath.Error()), nil
	}
	rec, stamped := path2Row[p]
	wtd, err := workingWorktreeDigest(ctx, worktree, e, rec)
	if err != nil {
		return batchFailed(p, worktreeDigestErr(err).Error()), nil
	}
	base, err := baseSideDigest(ctx, worktree, treeish, e)
	if err != nil {
		return batchFailed(p, err.Error()), nil
	}
	cur := git.DiffFingerprint(base, wtd.SideDigest)
	next := DiffReviewedRow{Path: p, Fingerprint: cur, WorktreeStat: wtd.Stat, WorktreeDigest: wtd.Digest}
	return m.applyBatchMark(ctx, taskID, scope, deriveReviewState(rec, stamped, cur), skipOutdated, next)
}

// applyBatchMark 批量决策公共口径：outdated 且 skipOutdated → skipped；否则覆盖写入 next 并记为 reviewed。
func (m *Manager) applyBatchMark(ctx context.Context, taskID, scope, state string, skipOutdated bool,
	next DiffReviewedRow,
) (application.GitReviewedBatchItem, error) {
	if skipOutdated && state == application.ReviewStateOutdated {
		return application.GitReviewedBatchItem{Path: next.Path, Result: "skipped"}, nil
	}
	if err := m.store.UpsertDiffReviewedFile(ctx, taskID, scope, next); err != nil {
		return application.GitReviewedBatchItem{}, newOpErr(codeInternal, err)
	}
	return application.GitReviewedBatchItem{Path: next.Path, Result: "reviewed"}, nil
}

// batchFailed 构造批量逐路径失败结果。
func batchFailed(p, msg string) application.GitReviewedBatchItem {
	return application.GitReviewedBatchItem{Path: p, Result: "failed", Message: msg}
}
