// human_ops.go 实现人类手动改动明细（docs/review-centric-refactor-contract.md §5.2/§5.3）：
// 写回/撤销时的折叠记账与 diffstat 物化（热路径，仅内存 LCS + 一次 DB 事务）、
// 待同步列表（纯 DB 读取）、提交组装时的逐行明细生成。
package diffreview

import (
	"bytes"
	"compress/zlib"
	"context"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"
)

const (
	humanOpBaselineMaxBytes = 512 << 10 // 基线原文上限，超出不存快照
	humanOpZlibMaxBytes     = 256 << 10 // 压缩后上限
	humanOpBinarySniffBytes = 8000
	humanOpDiffMaxLines     = 200
	humanOpLCSMaxCells      = 4_000_000 // 中段 LCS 表规模上限，超出 diffstat 留空
)

// DiffHumanOpRecord 待同步人类改动行（application 视图，store 行逐字映射）。
type DiffHumanOpRecord struct {
	Path         string
	OpType       string // edit|discard
	DiscardMode  string // ''|restore|delete
	BaselineZlib []byte // nil 表示无快照（超限/binary 降级）
	BeforeHash   string
	AfterHash    string
	Revision     int64
	UpdatedAt    int64
	Diffstat     string // 记账时物化的 "+x −y" / "−N"，无法计算为空串
}

// HumanOpView 待同步列表项（GET git/human-ops 响应源，纯 DB 读取）。
type HumanOpView struct {
	Path        string
	OpType      string
	DiscardMode string
	Diffstat    string
	UpdatedAt   int64
}

// 人类改动记账的提交期错误（契约 §5.4）与记账失败错误（文件已写入，记录失败）。
var (
	ErrNoHumanOps            = errors.New("diffreview: no pending human ops to sync")
	ErrHumanOpsInFlight      = errors.New("diffreview: human ops sync is already in progress; wait for the queued submission to finish")
	ErrHumanOpsChanged       = errors.New("diffreview: human ops changed while creating submission; retry")
	ErrInvalidSubmissionKind = errors.New("diffreview: unknown submission kind")
	ErrHumanOpRecordFailed   = errors.New("diffreview: human change record failed; file was not written, retry saving")
)

const humanOpsInstruction = "以工作区当前内容为准，勿覆盖或重新引入已被人类撤销/修改的内容"

const humanOpMixedWarning = "⚠ 此文件在人类编辑后又有其他改动，以下 diff 可能包含非人类修改的行"

// HumanOpBaseline 生成基线快照：原文 >512KiB、二进制或 zlib 后 >256KiB 返回 nil（降级）。
// 空内容返回合法 zlib 流（非 nil），与「无快照」区分。
func HumanOpBaseline(raw []byte) []byte {
	if len(raw) > humanOpBaselineMaxBytes || isBinaryContent(raw) {
		return nil
	}
	var buf bytes.Buffer
	w := zlib.NewWriter(&buf)
	if _, err := w.Write(raw); err != nil {
		return nil
	}
	if err := w.Close(); err != nil {
		return nil
	}
	if buf.Len() > humanOpZlibMaxBytes {
		return nil
	}
	return buf.Bytes()
}

func decodeHumanOpBaseline(z []byte) ([]byte, error) {
	if z == nil {
		return nil, nil
	}
	r, err := zlib.NewReader(bytes.NewReader(z))
	if err != nil {
		return nil, fmt.Errorf("diffreview: open human op baseline: %w", err)
	}
	out, err := io.ReadAll(r)
	if err != nil {
		return nil, fmt.Errorf("diffreview: read human op baseline: %w", err)
	}
	if err := r.Close(); err != nil {
		return nil, fmt.Errorf("diffreview: close human op baseline: %w", err)
	}
	return out, nil
}

func isBinaryContent(raw []byte) bool {
	return bytes.IndexByte(raw[:min(len(raw), humanOpBinarySniffBytes)], 0) >= 0
}

// HumanOpDiscardStat 撤销记账的 diffstat（撤销了多少原有行，契约 §5.3 摘要）。调用方保证内容可用。
func HumanOpDiscardStat(content []byte) string {
	return "−" + strconv.Itoa(countLines(content))
}

// humanOpStat 计算 baseline 与当前内容的 "+x −y"；中段超表上限返回空串。
func humanOpStat(baseline, current []byte) string {
	added, removed, _, ok := humanOpLineDiff(baseline, current)
	if !ok {
		return ""
	}
	return fmt.Sprintf("+%d −%d", added, removed)
}

// foldHumanEdit 按契约 §5.2 折叠一次真实写回（hash 变化）：
//   - 无行 → edit，以本次写前内容为基线（baseline=pre，before_hash=baseHash，rev 1）；
//   - edit 行且 before_hash == newHash → 自抵消，删除行；
//   - edit 行 → 保留基线，更新 after_hash、rev+1，diffstat 按基线 vs 写后内容重算；
//   - discard 行 → 转 edit，以本次写前内容重建基线（rebaseline，使明细语义为「在撤销后的内容上改了什么」）。
//
// keep=false 表示删除行。diffstat 仅在基线可用时计算（超限/binary 为空串）。
func foldHumanEdit(cur DiffHumanOpRecord, found bool, pre, post []byte, baseHash, newHash string, now int64) (out DiffHumanOpRecord, keep bool, err error) {
	if found && cur.OpType == "edit" && cur.BeforeHash == newHash {
		return DiffHumanOpRecord{}, false, nil
	}
	if found && cur.OpType == "edit" {
		base, err := decodeHumanOpBaseline(cur.BaselineZlib)
		if err != nil {
			return DiffHumanOpRecord{}, false, err
		}
		next := cur
		next.AfterHash = newHash
		next.Revision++
		next.UpdatedAt = now
		next.Diffstat = ""
		if base != nil {
			next.Diffstat = humanOpStat(base, post)
		}
		return next, true, nil
	}
	next := DiffHumanOpRecord{
		OpType:       "edit",
		BaselineZlib: HumanOpBaseline(pre),
		BeforeHash:   baseHash,
		AfterHash:    newHash,
		Revision:     1,
		UpdatedAt:    now,
	}
	if found {
		next.Revision = cur.Revision + 1
	}
	if next.BaselineZlib != nil {
		next.Diffstat = humanOpStat(pre, post)
	}
	return next, true, nil
}

// humanEditRecorder 返回 adapter 在 rename 之前调用的记账函数（先记账后写文件）。
// 内容未变（newHash == baseHash）不记账。失败重试一次；仍失败返回 ErrHumanOpRecordFailed，
// 此时文件未写入、记录未变，客户端可直接重试保存（baseHash 未变，不会 409）。
// rollback 在 rename 失败时恢复记账前状态：记账前已有行则还原原值，否则删除本次新建的行。
func (s *Service) humanEditRecorder(taskID, path, baseHash string) HumanEditRecorder {
	return func(ctx context.Context, pre, post []byte, newHash string) (func() error, error) {
		if newHash == baseHash {
			return func() error { return nil }, nil
		}
		var prior DiffHumanOpRecord
		var priorFound bool
		now := time.Now().Unix()
		fold := func(cur DiffHumanOpRecord, found bool) (DiffHumanOpRecord, bool, error) {
			prior, priorFound = cur, found
			return foldHumanEdit(cur, found, pre, post, baseHash, newHash, now)
		}
		var err error
		for range 2 {
			if err = s.repo.FoldDiffHumanEdit(ctx, taskID, path, fold); err == nil {
				break
			}
		}
		if err != nil {
			return nil, fmt.Errorf("%w: %w", ErrHumanOpRecordFailed, err)
		}
		rollback := func() error {
			restore := func(DiffHumanOpRecord, bool) (DiffHumanOpRecord, bool, error) {
				return prior, priorFound, nil
			}
			return s.repo.FoldDiffHumanEdit(context.WithoutCancel(ctx), taskID, path, restore)
		}
		return rollback, nil
	}
}

// renderHumanOp 渲染单条明细正文（提交组装时调用，§5.3）。
// edit：baseline 与当前工作区逐行 diff（变更行，超 200 行截断）；discard：只给撤销行数摘要。
func renderHumanOp(op DiffHumanOpRecord, current []byte, currentExists bool) (string, error) {
	baseline, err := decodeHumanOpBaseline(op.BaselineZlib)
	if err != nil {
		return "", err
	}
	if op.OpType == "discard" {
		if baseline == nil {
			return fmt.Sprintf("撤销（%s）：撤销前内容超出快照上限，未展示行数。", op.DiscardMode), nil
		}
		return fmt.Sprintf("撤销（%s）：撤销了 %d 行原有内容。", op.DiscardMode, countLines(baseline)), nil
	}
	if baseline == nil {
		return "基线超出快照上限或为二进制，无法展示逐行明细。", nil
	}
	if !currentExists {
		current = nil
	}
	_, _, lines, ok := humanOpLineDiff(baseline, current)
	if !ok {
		return "文件变更规模超出逐行比对上限，无法展示逐行明细。", nil
	}
	if len(lines) > humanOpDiffMaxLines {
		return strings.Join(lines[:humanOpDiffMaxLines], "\n") +
			fmt.Sprintf("\n… 已截断，共 %d 行变更", len(lines)), nil
	}
	return strings.Join(lines, "\n"), nil
}

func countLines(b []byte) int {
	return len(splitTextLines(b))
}

func splitTextLines(b []byte) []string {
	if len(b) == 0 {
		return nil
	}
	s := strings.TrimSuffix(string(b), "\n")
	return strings.Split(s, "\n")
}

// humanOpLineDiff 对两段文本做逐行 LCS 差异（先裁剪公共前后缀，中段超表上限 ok=false）。
// lines 仅含变更行，'-' 为删除、'+' 为新增，按原始顺序输出。
func humanOpLineDiff(oldText, newText []byte) (added, removed int, lines []string, ok bool) {
	a := splitTextLines(oldText)
	b := splitTextLines(newText)
	p := 0
	for p < len(a) && p < len(b) && a[p] == b[p] {
		p++
	}
	sa, sb := len(a), len(b)
	for sa > p && sb > p && a[sa-1] == b[sb-1] {
		sa--
		sb--
	}
	am, bm := a[p:sa], b[p:sb]
	n, m := len(am), len(bm)
	if n*m > humanOpLCSMaxCells {
		return 0, 0, nil, false
	}
	dp := make([][]int32, n+1)
	for i := range dp {
		dp[i] = make([]int32, m+1)
	}
	for i := n - 1; i >= 0; i-- {
		for j := m - 1; j >= 0; j-- {
			switch {
			case am[i] == bm[j]:
				dp[i][j] = dp[i+1][j+1] + 1
			case dp[i+1][j] >= dp[i][j+1]:
				dp[i][j] = dp[i+1][j]
			default:
				dp[i][j] = dp[i][j+1]
			}
		}
	}
	i, j := 0, 0
	for i < n || j < m {
		switch {
		case i < n && j < m && am[i] == bm[j]:
			i++
			j++
		case j < m && (i == n || dp[i][j+1] >= dp[i+1][j]):
			lines = append(lines, "+"+bm[j])
			added++
			j++
		default:
			lines = append(lines, "-"+am[i])
			removed++
			i++
		}
	}
	return added, removed, lines, true
}

// ListHumanOps 返回任务待同步人类改动（契约 §2.4.1）。纯 DB 读取：diffstat 已在记账时物化，不触达工作区/git。
func (s *Service) ListHumanOps(ctx context.Context, taskID string) ([]HumanOpView, error) {
	ops, err := s.repo.ListDiffHumanOps(ctx, taskID)
	if err != nil {
		return nil, err
	}
	out := make([]HumanOpView, 0, len(ops))
	for _, op := range ops {
		out = append(out, HumanOpView{
			Path:        op.Path,
			OpType:      op.OpType,
			DiscardMode: op.DiscardMode,
			Diffstat:    op.Diffstat,
			UpdatedAt:   op.UpdatedAt,
		})
	}
	return out, nil
}

// ClearHumanOps 清除待同步人类改动（忽略，不推送 AI）；paths 为空 = 清空全部。
func (s *Service) ClearHumanOps(ctx context.Context, taskID string, paths []string) error {
	return s.repo.DeleteDiffHumanOps(ctx, taskID, paths)
}

// collectHumanOps 组装提交时刻的待同步人类改动（契约 §5.3/§5.4）：
// 返回入队快照与 payload 的「期间人类手动改动」节。待同步集合已排除在途 claim（store 侧规则），
// 事务内 claim 复核兜底并发。逐行明细只在此组装时生成（§7）。
func (s *Service) collectHumanOps(ctx context.Context, taskID string) (ops []DiffReviewSubmissionOpRecord, section string, err error) {
	rows, err := s.repo.ListDiffHumanOps(ctx, taskID)
	if err != nil {
		return nil, "", err
	}
	var blocks []string
	for _, op := range rows {
		current, exists, err := s.readCurrentForHumanOp(ctx, taskID, op.Path)
		if err != nil {
			return nil, "", err
		}
		detail, err := renderHumanOp(op, current, exists)
		if err != nil {
			return nil, "", err
		}
		mixed := op.OpType == "edit" && SHA256Hex(current) != op.AfterHash
		ops = append(ops, DiffReviewSubmissionOpRecord{
			Path:        op.Path,
			OpType:      op.OpType,
			DiscardMode: op.DiscardMode,
			OpRevision:  op.Revision,
			Diffstat:    op.Diffstat,
		})
		blocks = append(blocks, renderHumanOpBlock(op, detail, mixed))
	}
	if len(ops) == 0 {
		return nil, "", nil
	}
	section = "## 期间人类手动改动\n\n" + humanOpsInstruction + "\n\n" + strings.Join(blocks, "\n\n")
	return ops, section, nil
}

// renderHumanOpBlock 渲染单文件明细块。edit 的 diff 正文放入代码围栏（围栏长度避开正文内反引号）。
func renderHumanOpBlock(op DiffHumanOpRecord, detail string, mixed bool) string {
	var b strings.Builder
	b.WriteString("### " + op.Path + " · ")
	if op.OpType == "discard" {
		b.WriteString("人类撤销（" + op.DiscardMode + "）")
	} else {
		b.WriteString("人类编辑 " + op.Diffstat)
	}
	if mixed {
		b.WriteString("\n" + humanOpMixedWarning)
	}
	if detail == "" {
		return b.String()
	}
	if op.OpType == "discard" {
		b.WriteString("\n" + detail)
		return b.String()
	}
	fence := strings.Repeat("`", max(3, longestBacktickRun(detail)+1))
	b.WriteString("\n" + fence + "diff\n" + detail + "\n" + fence)
	return b.String()
}

func longestBacktickRun(s string) int {
	longest, run := 0, 0
	for _, r := range s {
		if r == '`' {
			run++
			longest = max(longest, run)
			continue
		}
		run = 0
	}
	return longest
}

// readCurrentForHumanOp 读取工作区当前内容；缺失或非 regular 视为不存在（明细按空基准处理）。
func (s *Service) readCurrentForHumanOp(ctx context.Context, taskID, path string) (content []byte, exists bool, err error) {
	raw, err := s.fileEdit.ReadRaw(ctx, taskID, path)
	if err != nil {
		var nr *FileEditReadRawError
		if errors.As(err, &nr) {
			return nil, false, nil
		}
		return nil, false, err
	}
	return raw.Bytes, raw.Exists, nil
}
