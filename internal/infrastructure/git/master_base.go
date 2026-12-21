// master_base.go 解析 master 视图基线（docs/master-view-and-rename-contract.md §M1.2）。
package git

import (
	"context"
	"strings"
)

// masterBaseRefs 为 master 视图基线候选，按优先级排列。
var masterBaseRefs = []string{
	"refs/remotes/origin/master",
	"refs/heads/master",
	"refs/remotes/origin/main",
	"refs/heads/main",
}

// MasterBase 为 master 视图解析到的基线：完整 refname 与 commit OID（tip，不主动 fetch）。
type MasterBase struct {
	Ref string
	OID string
}

// ShortName 返回去掉 refs/remotes/ 或 refs/heads/ 前缀的 ref 名（如 origin/master）。
func (b MasterBase) ShortName() string {
	return strings.TrimPrefix(strings.TrimPrefix(b.Ref, "refs/remotes/"), "refs/heads/")
}

// ShortOID 返回 7 位短 OID。
func (b MasterBase) ShortOID() string {
	return b.OID[:7]
}

// ResolveMasterBase 按 masterBaseRefs 优先级解析基线。单次 git for-each-ref 取全部候选，
// 与候选数量无关（固定 fork 数）。全部候选不存在返回 ok=false（非错误）。
func ResolveMasterBase(ctx context.Context, dir string) (base MasterBase, ok bool, err error) {
	args := append([]string{"for-each-ref", "--format=%(refname) %(objectname)"}, masterBaseRefs...)
	out, _, err := run(ctx, dir, args...)
	if err != nil {
		return MasterBase{}, false, err
	}
	ref2OID := map[string]string{}
	for line := range strings.SplitSeq(out, "\n") {
		ref, oid, found := strings.Cut(strings.TrimSpace(line), " ")
		if found && oid != "" {
			ref2OID[ref] = oid
		}
	}
	for _, ref := range masterBaseRefs {
		if oid, hit := ref2OID[ref]; hit {
			return MasterBase{Ref: ref, OID: oid}, true, nil
		}
	}
	return MasterBase{}, false, nil
}
