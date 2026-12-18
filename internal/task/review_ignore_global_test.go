package task

import (
	"context"
	"testing"

	"ocdeck/internal/application"
)

// 生效规则 = 全局 ∪ 项目（契约 §2.5 扩展）：全局规则跨项目生效；项目规则只作用于本项目（不外溢）；
// 项目规则不能减去全局规则；未注入全局读取器时仅项目级生效。
func TestReviewIgnoreRulesGlobalUnionProject(t *testing.T) {
	ctx := context.Background()
	m, _ := setupReviewedRepo(t)
	if err := m.store.ReplaceReviewIgnorePatterns(ctx, "p1", []string{"/foo", "*.log"}); err != nil {
		t.Fatal(err)
	}
	m.reviewIgnoreGlobalFn = func() []string { return []string{"*.snap"} }

	p1, err := m.reviewIgnoreRules(ctx, "p1")
	if err != nil {
		t.Fatal(err)
	}
	p2, err := m.reviewIgnoreRules(ctx, "p2")
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name    string
		rules   func() bool
		wantHit bool
	}{
		{"p1 global hit", func() bool { return p1.Ignored("x.snap") }, true},
		{"p1 project basename hit", func() bool { return p1.Ignored("pkg/a.log") }, true},
		{"p1 project root-anchored hit", func() bool { return p1.Ignored("foo") }, true},
		{"p1 project root-anchored miss", func() bool { return p1.Ignored("pkg/foo") }, false},
		{"p2 global applies across projects", func() bool { return p2.Ignored("x.snap") }, true},
		{"p2 project rule does not leak", func() bool { return p2.Ignored("pkg/a.log") }, false},
		{"p2 project root rule does not leak", func() bool { return p2.Ignored("foo") }, false},
	}
	for _, c := range cases {
		if got := c.rules(); got != c.wantHit {
			t.Errorf("%s: ignored = %v, want %v", c.name, got, c.wantHit)
		}
	}

	// 未注入全局读取器：仅项目级生效。
	m.reviewIgnoreGlobalFn = nil
	p2Only, err := m.reviewIgnoreRules(ctx, "p2")
	if err != nil {
		t.Fatal(err)
	}
	if p2Only.Ignored("x.snap") {
		t.Fatal("without global reader, global rule must not apply")
	}
}

// 全局规则影响任务变更列表（服务端过滤，§2.5.4）：命中的未跟踪文件不出现在 status，且不影响 diff 端点。
func TestGitStatusHonorsGlobalReviewIgnore(t *testing.T) {
	ctx := context.Background()
	m, dir := setupReviewedRepo(t)
	writeReviewedFile(t, dir, "x.snap", "s\n")
	writeReviewedFile(t, dir, "n.txt", "new\n")

	paths := func() map[string]bool {
		st, err := m.GitStatus(ctx, reviewedTaskID, application.ReviewScopeWorking)
		if err != nil {
			t.Fatalf("GitStatus: %v", err)
		}
		got := map[string]bool{}
		for _, f := range st.Files {
			got[f.Path] = true
		}
		return got
	}

	m.reviewIgnoreGlobalFn = func() []string { return []string{"*.snap"} }
	if got := paths(); got["x.snap"] || !got["n.txt"] {
		t.Fatalf("with global *.snap: files = %v, want n.txt only", got)
	}

	m.reviewIgnoreGlobalFn = nil
	if got := paths(); !got["x.snap"] {
		t.Fatalf("without global rule: files = %v, want x.snap listed", got)
	}
}
