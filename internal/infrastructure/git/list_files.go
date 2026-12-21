package git

import (
	"context"
	"sort"
	"strings"
)

// ListFiles 返回 dir worktree 的浏览模式路径列表（契约 §2.3）：已跟踪文件（--cached）与未跟踪
// 非忽略文件（--others --exclude-standard）由同一条 ls-files 调用给出。仅 --others 不含已跟踪文件，
// 故两个标志必须同时出现。unmerged 路径在 --cached 下按 stage 重复出现，此处去重；结果按路径排序。
func ListFiles(ctx context.Context, dir string) ([]string, error) {
	out, _, err := run(ctx, dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	if err != nil {
		return nil, err
	}
	pathSet := make(map[string]struct{})
	var paths []string
	for p := range strings.SplitSeq(out, "\x00") {
		if p == "" {
			continue
		}
		if _, dup := pathSet[p]; dup {
			continue
		}
		pathSet[p] = struct{}{}
		paths = append(paths, p)
	}
	sort.Strings(paths)
	return paths, nil
}
