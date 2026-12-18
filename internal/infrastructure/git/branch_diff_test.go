package git

import (
	"context"
	"errors"
	"strings"
	"testing"
)

// newUnbornTestRepo 在 t.TempDir() 创建仅 init、零提交的 git 仓库（unborn HEAD fixture）。
func newUnbornTestRepo(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	runGit(t, dir, "init", "-q", "-b", "main")
	runGit(t, dir, "config", "user.email", "t@t.com")
	runGit(t, dir, "config", "user.name", "tester")
	return dir
}

// TestMergeBaseCommonAncestor 验证 exit 0 分支：有共同祖先时返回祖先 OID（与 CLI 输出一致）。
func TestMergeBaseCommonAncestor(t *testing.T) {
	repo := newTestRepo(t)
	baseOID, err := runCapture(t, repo, "rev-parse", "HEAD")
	if err != nil {
		t.Fatalf("rev-parse HEAD: %v", err)
	}
	// 两侧分叉：feature 提交后回 main 提交，共同祖先为初始提交。
	runGit(t, repo, "checkout", "-qb", "feature")
	writeFile(t, repo, "feature.txt", "f\n")
	runGit(t, repo, "add", "feature.txt")
	runGit(t, repo, "commit", "-qm", "feature")
	runGit(t, repo, "checkout", "-q", "main")
	writeFile(t, repo, "main.txt", "m\n")
	runGit(t, repo, "add", "main.txt")
	runGit(t, repo, "commit", "-qm", "main")
	featureOID, err := runCapture(t, repo, "rev-parse", "feature")
	if err != nil {
		t.Fatalf("rev-parse feature: %v", err)
	}

	mb, err := MergeBase(context.Background(), repo, baseOID, featureOID)
	if err != nil {
		t.Fatalf("MergeBase: %v", err)
	}
	if mb != baseOID {
		t.Errorf("want merge-base = initial commit %s, got %s", baseOID, mb)
	}
	// 有效性：与 git CLI 实际输出一致。
	want, err := runCapture(t, repo, "merge-base", baseOID, featureOID)
	if err != nil || mb != want {
		t.Errorf("want CLI merge-base %q (err %v), got %q", want, err, mb)
	}
}

// TestMergeBaseNoCommonAncestor 验证 exit 1 分支：无共同祖先产生 typed ErrNoMergeBase
// （fixture 实测：--orphan 分支两侧历史独立，git merge-base exit 1）。
func TestMergeBaseNoCommonAncestor(t *testing.T) {
	repo := newTestRepo(t)
	mainOID, err := runCapture(t, repo, "rev-parse", "HEAD")
	if err != nil {
		t.Fatalf("rev-parse HEAD: %v", err)
	}
	runGit(t, repo, "switch", "-q", "--orphan", "other")
	writeFile(t, repo, "other.txt", "o\n")
	runGit(t, repo, "add", "other.txt")
	runGit(t, repo, "commit", "-qm", "other")
	otherOID, err := runCapture(t, repo, "rev-parse", "other")
	if err != nil {
		t.Fatalf("rev-parse other: %v", err)
	}

	mb, err := MergeBase(context.Background(), repo, mainOID, otherOID)
	if !errors.Is(err, ErrNoMergeBase) {
		t.Fatalf("want ErrNoMergeBase, got mb=%q err=%v", mb, err)
	}
	// 有效性反证：同一函数对有共同祖先的输入不产生 sentinel。
	if _, err := MergeBase(context.Background(), repo, mainOID, mainOID); err != nil {
		t.Errorf("MergeBase(oid, oid) should succeed, got %v", err)
	}
}

// TestMergeBaseInvalidOIDPassthrough 验证 exit 128 分支：OID 不存在透传 stderr，
// MUST NOT 误判为 ErrNoMergeBase（fixture 实测：git merge-base 对无效 OID exit 128）。
func TestMergeBaseInvalidOIDPassthrough(t *testing.T) {
	repo := newTestRepo(t)
	headOID, err := runCapture(t, repo, "rev-parse", "HEAD")
	if err != nil {
		t.Fatalf("rev-parse HEAD: %v", err)
	}
	_, err = MergeBase(context.Background(), repo, headOID, "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef")
	if err == nil {
		t.Fatal("want error for invalid OID, got nil")
	}
	if errors.Is(err, ErrNoMergeBase) {
		t.Fatalf("exit 128 MUST NOT map to ErrNoMergeBase, got %v", err)
	}
	// 透传证据：错误信息携带 git 原始诊断（含无效 OID 文本）。
	if stderr := StderrOf(err); !strings.Contains(stderr, "deadbeef") {
		t.Errorf("want raw git stderr passthrough, got %q", stderr)
	}
}

// TestResolveHeadOID 验证 exit 0 分支：有提交仓库返回 HEAD OID（与 rev-parse 一致）。
func TestResolveHeadOID(t *testing.T) {
	repo := newTestRepo(t)
	oid, err := ResolveHeadOID(context.Background(), repo)
	if err != nil {
		t.Fatalf("ResolveHeadOID: %v", err)
	}
	want, err := runCapture(t, repo, "rev-parse", "HEAD")
	if err != nil || oid != want {
		t.Errorf("want HEAD OID %q (err %v), got %q", want, err, oid)
	}
}

// TestResolveHeadOIDUnborn 验证 exit 1 分支：仓库有效但零提交 → ErrUnbornHead
// （/tmp 实测：`rev-parse --verify --quiet --end-of-options HEAD` 对 unborn HEAD exit 1 无输出）。
func TestResolveHeadOIDUnborn(t *testing.T) {
	repo := newUnbornTestRepo(t)
	oid, err := ResolveHeadOID(context.Background(), repo)
	if !errors.Is(err, ErrUnbornHead) {
		t.Fatalf("want ErrUnbornHead, got oid=%q err=%v", oid, err)
	}
}

// TestResolveHeadOIDBrokenRepo 验证 exit 128 分支：损坏仓库（HEAD 内容非法 → git 视为
// 非仓库，/tmp 实测 exit 128 fatal）透传 stderr，MUST NOT 误判为 ErrUnbornHead。
func TestResolveHeadOIDBrokenRepo(t *testing.T) {
	repo := newTestRepo(t)
	writeFile(t, repo, ".git/HEAD", "garbage\n")
	_, err := ResolveHeadOID(context.Background(), repo)
	if err == nil {
		t.Fatal("want error for broken repo, got nil")
	}
	if errors.Is(err, ErrUnbornHead) {
		t.Fatalf("exit 128 MUST NOT map to ErrUnbornHead, got %v", err)
	}
	if stderr := StderrOf(err); stderr == "" {
		t.Errorf("want raw git stderr passthrough, got empty")
	}
}
