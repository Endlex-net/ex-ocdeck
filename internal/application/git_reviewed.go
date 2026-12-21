package application

// diff reviewed 三态（docs/review-mode-p0-contract.md §1.3 / §2）的跨边界类型。
// 派生与盖章逻辑在 internal/task；本文件只承载 api 与 task 之间共享的字面量与载荷。

// ReviewState 字面量（GET 响应 reviewState 字段）。
const (
	ReviewStateUnreviewed = "unreviewed"
	ReviewStateReviewed   = "reviewed"
	ReviewStateOutdated   = "outdated"
)

// ReviewScope 字面量（diff_reviewed_files.scope）：task=merge-base→工作区，working=HEAD→工作区，
// master=master 类基线 tip→工作区（docs/master-view-and-rename-contract.md §M1）。
const (
	ReviewScopeTask    = "task"
	ReviewScopeWorking = "working"
	ReviewScopeMaster  = "master"
)

// GitReviewedDTO PUT /git/reviewed 成功响应。
type GitReviewedDTO struct {
	ReviewState string `json:"reviewState"`
	Fingerprint string `json:"fingerprint"`
}

// GitReviewedConflictError PUT /git/reviewed 指纹不一致（409）的载荷：携带当前派生状态与指纹，
// 供前端刷新提示「文件已变更，请重审」（契约 §2.2）。经 OpError(CodeConflict) 包装返回。
type GitReviewedConflictError struct {
	ReviewState string
	Fingerprint string
}

func (e *GitReviewedConflictError) Error() string {
	return "diff changed since the reviewed fingerprint was issued"
}

// GitReviewedBatchItem 批量标记的逐路径结果。Result ∈ reviewed|skipped|failed。
type GitReviewedBatchItem struct {
	Path    string `json:"path"`
	Result  string `json:"result"`
	Message string `json:"message,omitempty"`
}

// GitReviewedBatchDTO POST /git/reviewed/batch 响应。
type GitReviewedBatchDTO struct {
	Results []GitReviewedBatchItem `json:"results"`
}
