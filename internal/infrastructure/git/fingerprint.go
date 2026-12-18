// fingerprint.go 实现 diff reviewed 三态的内容指纹（docs/review-mode-p0-contract.md §1.2）。
//
// fingerprint = hex(SHA256("ocdeck-diff-fp-v1" + "\x00" + sideFP(old) + "\x00" + sideFP(new)))
// sideFP(side) = existsFlag("0"|"1") + "\x00" + mode + "\x00" + digest
// blob 侧 digest 为 git blob OID（零额外读取）；工作区侧 digest 为原始字节的 SHA256。
// 不存在的侧 mode 与 digest 均为空串。
package git

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// diffFingerprintVersion 为指纹格式版本前缀；格式变更必须升版本。
const diffFingerprintVersion = "ocdeck-diff-fp-v1"

// racyStatWindow 为 racy-stat 兜底窗口：mtime 距今不足该时长的文件不走 stat 快路、不缓存 stat。
const racyStatWindow = 2 * time.Second

// nullMode 为 git 对缺失侧（HEAD 中不存在、index 中不存在等）使用的 mode 文本。
const nullMode = "000000"

// SideDigest 为指纹单侧投影。Exists=false 时 Mode 与 Digest 必须为空。
type SideDigest struct {
	Exists bool
	Mode   string
	Digest string
}

// WorktreeDigest 为工作区侧指纹投影。Stat 为 regular file 的 stat 快照
// （dev:ino:size:mtimeNs:mode）；非 regular、gitlink、symlink 或 racy 时为空，
// 调用方据此不缓存 stat。
type WorktreeDigest struct {
	SideDigest
	Stat string
}

// BlobSideDigest 由 git 记录的 (mode, blob OID) 构造 blob 侧指纹；mode 为 000000 或空即不存在。
func BlobSideDigest(mode, oid string) SideDigest {
	if mode == "" || mode == nullMode {
		return SideDigest{}
	}
	return SideDigest{Exists: true, Mode: mode, Digest: oid}
}

// SideContentDigest 由 ref/index 侧探测结果构造 blob（或 gitlink）侧指纹，digest 为对象 OID。
func SideContentDigest(sc SideContent) SideDigest {
	if !sc.Exists {
		return SideDigest{}
	}
	return SideDigest{Exists: true, Mode: sc.Mode, Digest: sc.OID}
}

// DiffFingerprint 计算单个条目视图的内容指纹（契约 §1.2）。
func DiffFingerprint(oldSide, newSide SideDigest) string {
	sum := sha256.Sum256([]byte(diffFingerprintVersion + "\x00" + sideFP(oldSide) + "\x00" + sideFP(newSide)))
	return hex.EncodeToString(sum[:])
}

func sideFP(s SideDigest) string {
	flag := "0"
	if s.Exists {
		flag = "1"
	}
	return flag + "\x00" + s.Mode + "\x00" + s.Digest
}

// ReadWorktreeDigest 计算工作区侧 path 的指纹投影（契约 §1.2 / §1.4）。
// cachedStat/cachedDigest 为盖章时保存的快照：当前 regular file 的 stat 与 cachedStat 完全一致
// 且 mtime 距今不少于 racyStatWindow 时直接复用 cachedDigest，否则对原始字节流式 SHA256
// （不做 UTF-8/CRLF 规范化，不受 FileContentMaxBytes 截断）。
// 存在性与类型判定同 ReadWorktreeSideContent：symlink → 链接目标字节；目录 → gitlink
// （OID + "\x00" + dirty 字节）；其他非 regular 类型 → 不存在。
func ReadWorktreeDigest(ctx context.Context, worktree, path, cachedStat, cachedDigest string) (wd WorktreeDigest, err error) {
	if err := ValidateDiffPath(path); err != nil {
		return WorktreeDigest{}, err
	}
	target := filepath.Join(worktree, path)

	info, err := os.Lstat(target)
	if err != nil {
		if os.IsNotExist(err) {
			return WorktreeDigest{}, nil
		}
		return WorktreeDigest{}, fmt.Errorf("stat %q: %w", path, err)
	}

	if info.Mode()&os.ModeSymlink != 0 {
		_, notExist, cerr := resolveInWorktree(worktree, filepath.Dir(target), path)
		if cerr != nil {
			return WorktreeDigest{}, cerr
		}
		if notExist {
			return WorktreeDigest{}, nil
		}
		link, lerr := os.Readlink(target)
		if lerr != nil {
			return WorktreeDigest{}, fmt.Errorf("readlink %q: %w", path, lerr)
		}
		return WorktreeDigest{SideDigest: SideDigest{Exists: true, Mode: modeSymlink, Digest: sha256Hex([]byte(link))}}, nil
	}

	if info.IsDir() {
		dirReal, notExist, cerr := resolveInWorktree(worktree, target, path)
		if cerr != nil {
			return WorktreeDigest{}, cerr
		}
		if notExist {
			return WorktreeDigest{}, nil
		}
		sc, gerr := readGitlinkSide(ctx, dirReal)
		if gerr != nil {
			return WorktreeDigest{}, gerr
		}
		oid := strings.TrimSuffix(sc.Content, "-dirty")
		return WorktreeDigest{SideDigest: GitlinkSideDigest(oid, oid != sc.Content)}, nil
	}

	if !info.Mode().IsRegular() {
		return WorktreeDigest{}, nil
	}

	targetReal, notExist, cerr := resolveInWorktree(worktree, target, path)
	if cerr != nil {
		return WorktreeDigest{}, cerr
	}
	if notExist {
		return WorktreeDigest{}, nil
	}
	f, err := os.Open(targetReal)
	if err != nil {
		if os.IsNotExist(err) {
			return WorktreeDigest{}, nil
		}
		return WorktreeDigest{}, fmt.Errorf("open %q: %w", path, err)
	}
	defer func() {
		if cerr := f.Close(); cerr != nil && err == nil {
			err = fmt.Errorf("close %q: %w", path, cerr)
		}
	}()

	fi, err := f.Stat()
	if err != nil {
		return WorktreeDigest{}, fmt.Errorf("stat %q: %w", path, err)
	}
	stat := statSnapshot(fi)
	racy := time.Since(fi.ModTime()) < racyStatWindow
	mode := regularFileMode(fi.Mode())

	if !racy && stat != "" && stat == cachedStat {
		return WorktreeDigest{SideDigest: SideDigest{Exists: true, Mode: mode, Digest: cachedDigest}, Stat: stat}, nil
	}

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return WorktreeDigest{}, fmt.Errorf("read %q: %w", path, err)
	}
	digest := hex.EncodeToString(h.Sum(nil))
	if racy {
		stat = ""
	}
	return WorktreeDigest{SideDigest: SideDigest{Exists: true, Mode: mode, Digest: digest}, Stat: stat}, nil
}

// statSnapshot 返回 (dev, ino, size, mtimeNs, mode) 快照文本；平台不提供 Stat_t 时返回空串。
// GitlinkSideDigest 为 gitlink 工作区侧摘要（契约 §1.2）：OID 文本 + "\x00" + dirty 位（"0"/"1"）的 SHA256。
func GitlinkSideDigest(oid string, dirty bool) SideDigest {
	flag := "0"
	if dirty {
		flag = "1"
	}
	return SideDigest{Exists: true, Mode: modeGitlink, Digest: sha256Hex([]byte(oid + "\x00" + flag))}
}

// GitlinkStatusDigest 由 porcelain v2 记录零 fork 派生 gitlink 工作区侧摘要（契约 §1.4）。
// 依据（实测见 gitlink_status_test.go）：sub 的 m/u 位任一置位 ⇔ readGitlinkSide 判定 dirty；
// c 位相对索引记录（iO）置位时子模块 HEAD 不在记录中，返回 ok=false；工作区无 .git（未初始化）时
// readGitlinkSide 报告空 OID 而 porcelain 仍为 S...，同样返回 ok=false。调用方对 ok=false 回退 ReadWorktreeDigest。
func GitlinkStatusDigest(worktree string, e FileStatus) (sd SideDigest, ok bool) {
	if len(e.Submodule) != 4 || e.Submodule[0] != 'S' || e.WorktreeMode != modeGitlink || e.IndexOID == "" {
		return SideDigest{}, false
	}
	if e.Submodule[1] == 'C' {
		return SideDigest{}, false
	}
	if _, err := os.Stat(filepath.Join(worktree, e.Path, ".git")); err != nil {
		return SideDigest{}, false
	}
	dirty := e.Submodule[2] == 'M' || e.Submodule[3] == 'U'
	return GitlinkSideDigest(e.IndexOID, dirty), true
}

func statSnapshot(fi os.FileInfo) string {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return ""
	}
	return fmt.Sprintf("%d:%d:%d:%d:%d", st.Dev, st.Ino, fi.Size(), fi.ModTime().UnixNano(), uint32(fi.Mode()))
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}
