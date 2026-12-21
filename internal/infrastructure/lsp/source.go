package lsp

import (
	"errors"
	"io"
	"ocdeck/internal/application/diffreview"
	"os"
	"path/filepath"
	"strings"
)

// openSource 在 canonical root 内打开源文件。EvalSymlinks 后的真实路径必须仍位于 root 之下（拒绝叶子与中间目录
// symlink 逃逸）；只接受 regular 且不超过 FileEditMaxBytes 的文件。返回的 FD 同时用于 fstat 与有界读取。
// 残余风险：EvalSymlinks 与 open 之间的路径替换（TOCTOU）无法通过纯用户态完全消除，仅由本检查收窄。
func openSource(root, rel string) (f *os.File, resolved string, fi os.FileInfo, err error) {
	resolved, err = filepath.EvalSymlinks(filepath.Join(root, rel))
	if err != nil {
		return nil, "", nil, errUnsupported
	}
	if _, ok := relWithin(root, resolved); !ok {
		return nil, "", nil, errUnsupported
	}
	f, err = os.Open(resolved)
	if err != nil {
		return nil, "", nil, errUnsupported
	}
	fi, err = f.Stat()
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > diffreview.FileEditMaxBytes {
		return nil, "", nil, errors.Join(errUnsupported, f.Close())
	}
	return f, resolved, fi, nil
}

// relWithin 返回 p 相对 root 的路径；p 不在 root 之下（含越界 ..）时 ok=false。
func relWithin(root, p string) (string, bool) {
	rel, err := filepath.Rel(root, p)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", false
	}
	return rel, true
}

// readBounded 从 FD 读取至多 limit 字节；内容超过 limit（包括 Stat 之后文件增长）即 unsupported。
func readBounded(f *os.File, limit int64) ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > limit {
		return nil, errUnsupported
	}
	return raw, nil
}
