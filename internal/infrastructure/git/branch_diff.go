package git

import (
	"context"
	"errors"
	"fmt"
	"strings"
)

// EmptyTreeOID 为 git 内置空 tree。unborn HEAD / 无 merge-base 时作为旧侧 treeish，
// 使全部路径按新增计（docs/review-centric-refactor-contract.md §2.1 降级链）。
const EmptyTreeOID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

// MergeBase 计算两个 OID 的最近共同祖先（git merge-base <baseOID> <headOID>）。
//
// exit 0 → 共同祖先 OID；exit 1（经 gitExitCode 判定）→ ErrNoMergeBase（无共同祖先）；
// 其他非零 exit（如 OID 不存在的 exit 128）透传原错误（StderrOf 可提取 stderr）。
// 仅以 exit code 判定，MUST NOT 匹配 stderr 文案。
//
// 只读操作，不进 repo 写锁。argv 数组、context 取消、有界读取复用 run()（exec.go）。
func MergeBase(ctx context.Context, dir, baseOID, headOID string) (string, error) {
	out, _, err := run(ctx, dir, "merge-base", baseOID, headOID)
	if err != nil {
		if code, ok := gitExitCode(err); ok && code == 1 {
			return "", ErrNoMergeBase
		}
		return "", err
	}
	return strings.TrimSpace(out), nil
}

// ResolveHeadOID 解析当前 HEAD 的 OID（git rev-parse --verify --quiet --end-of-options HEAD）。
// --end-of-options 与 ResolveBaseRef/ResolveRefOID 防护一致；--quiet 使失败时无输出，
// unborn 判定仅依赖 exit code。
//
// exit 0 → HEAD OID；exit 1（经 gitExitCode 判定）→ ErrUnbornHead；exit 128 等致命失败
// 透传原错误（StderrOf 可提取 stderr），MUST NOT 匹配 stderr 文案。
//
// 只读操作，不进 repo 写锁。argv 数组、context 取消、有界读取复用 run()（exec.go）。
func ResolveHeadOID(ctx context.Context, dir string) (string, error) {
	out, _, err := run(ctx, dir, "rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD")
	if err != nil {
		if code, ok := gitExitCode(err); ok && code == 1 {
			return "", ErrUnbornHead
		}
		return "", err
	}
	return strings.TrimSpace(out), nil
}

// HeadTreeish 返回「HEAD → 工作区」比较所用的旧侧 treeish：HEAD OID；仅当 HEAD unborn 时为
// EmptyTreeOID（HEAD 侧全空 = 全部按新增）。仅用于 HEAD 侧，不用于「无 merge-base」降级——后者必须落到 HEAD。
func HeadTreeish(ctx context.Context, dir string) (string, error) {
	oid, err := ResolveHeadOID(ctx, dir)
	if errors.Is(err, ErrUnbornHead) {
		return EmptyTreeOID, nil
	}
	return oid, err
}

// rawSide 为 git diff --raw 单条目的旧侧（srcMode 与 srcOID，--no-abbrev 全长）。
type rawSide struct {
	Mode string
	OID  string
}

// parseDiffRawZ 解析 git diff --raw -z 输出，返回 path → 旧侧（srcMode/srcOID）。
// 每条目为 ":srcMode dstMode srcOID dstOID status" NUL path NUL。
func parseDiffRawZ(out string) (map[string]rawSide, error) {
	fields := strings.Split(out, "\x00")
	path2Raw := make(map[string]rawSide)
	for i := 0; i+1 < len(fields); i += 2 {
		meta := strings.Fields(fields[i])
		if !strings.HasPrefix(fields[i], ":") || len(meta) != 5 {
			return nil, fmt.Errorf("git: malformed diff raw entry %q", fields[i])
		}
		path2Raw[fields[i+1]] = rawSide{Mode: meta[0][1:], OID: meta[2]}
	}
	return path2Raw, nil
}

// CommittedAheadPaths 返回 mbOID→headOID 之间内容不同的路径集合（HEAD blob 与 merge-base blob 不同）。
// 单次 git diff --raw 调用，与 treeish 视图列表解耦，仅供 task 视图 committedAhead 标注使用。
func CommittedAheadPaths(ctx context.Context, dir, mbOID, headOID string) (map[string]struct{}, error) {
	out, _, err := run(ctx, dir, "diff", "--raw", "--no-renames", "--no-abbrev", "-z", mbOID, headOID)
	if err != nil {
		return nil, fmt.Errorf("git: committed-ahead diff failed: %w", err)
	}
	path2Raw, err := parseDiffRawZ(out)
	if err != nil {
		return nil, err
	}
	pathSet := make(map[string]struct{}, len(path2Raw))
	for p := range path2Raw {
		pathSet[p] = struct{}{}
	}
	return pathSet, nil
}
