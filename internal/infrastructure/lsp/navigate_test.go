package lsp

import (
	"context"
	"maps"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"ocdeck/internal/infrastructure/eventbus"
)

// 以下用例使用 fake gopls（见 fake_gopls_test.go 的模式表），结果确定、不依赖本机 gopls。
func TestNavigateUsageReturnsDefinition(t *testing.T) {
	f := newFakeFixture(t, "use")
	res := f.svc.Navigate(context.Background(), "t1", f.root, "a.go", 2, 10, NavigateOptions{})
	if res.Status != StatusOK || res.Kind != KindDefinition || res.Target == nil {
		t.Fatalf("result = %+v, want ok definition with target", res)
	}
	if want := (Location{Path: "a.go", Line: 0, Character: 5, Preview: "package m"}); *res.Target != want {
		t.Fatalf("target = %+v, want %+v", *res.Target, want)
	}
	if len(res.References) != 0 {
		t.Fatalf("definition kind must not carry references, got %d", len(res.References))
	}
}

func TestNavigateExternalTargetClassified(t *testing.T) {
	f := newFakeFixture(t, "ext")
	res := f.svc.Navigate(context.Background(), "t1", f.root, "a.go", 2, 10, NavigateOptions{})
	if res.Status != StatusOK || res.Target == nil {
		t.Fatalf("result = %+v, want ok with target", res)
	}
	want := Location{External: true, ExternalPath: "/usr/local/go/src/fmt/print.go", Line: 10, Character: 5}
	if *res.Target != want {
		t.Fatalf("target = %+v, want %+v", *res.Target, want)
	}
}

func TestNavigateDeclarationReturnsReferencesWithTestFilter(t *testing.T) {
	f := newFakeFixture(t, "decl")
	res := f.svc.Navigate(context.Background(), "t1", f.root, "a.go", 0, 3, NavigateOptions{})
	if res.Status != StatusOK || res.Kind != KindReferences || res.Target == nil || res.Target.Path != "a.go" {
		t.Fatalf("result = %+v, want ok references with declaration target", res)
	}
	// 先过滤后截断：5 处测试引用被排除后共 199 条，未超过上限，不 truncated。
	if len(res.References) != 199 || res.ExcludedTestCount != 5 || res.Truncated {
		t.Fatalf("refs = %d excluded = %d truncated = %v; want 199/5/false", len(res.References), res.ExcludedTestCount, res.Truncated)
	}
	if n := countExternal(res.References); n != 1 {
		t.Fatalf("external references = %d, want 1", n)
	}
	// 源文件为 "package m\n\nfunc F() {}\n"：第 0 行声明、第 1 行空行、第 2 行函数；第 4 行起越界。
	if res.Target.Preview != "package m" {
		t.Fatalf("target preview = %q, want %q", res.Target.Preview, "package m")
	}
	byLine := map[int]string{}
	for _, loc := range res.References {
		if loc.External {
			if loc.Preview != "" {
				t.Fatalf("external preview = %q, want empty", loc.Preview)
			}
			continue
		}
		byLine[loc.Line] = loc.Preview
	}
	if byLine[2] != "func F() {}" || byLine[1] != "" {
		t.Fatalf("line previews 1/2 = %q/%q, want empty/func F() {}", byLine[1], byLine[2])
	}
	if p, ok := byLine[4]; !ok || p != "" {
		t.Fatalf("out-of-range line 4 preview = %q (present %v), want present and empty", p, ok)
	}
}

func TestFillPreviewsReadsEachPathOnce(t *testing.T) {
	files := map[string][]string{
		"a.go": {"package m", "", "func F() {}"},
		"b.go": {"x := F()"},
	}
	reads := map[string]int{}
	readLines := func(p string) []string {
		reads[p]++
		return files[p]
	}
	target := &Location{Path: "a.go", Line: 2, Character: 5}
	refs := []Location{
		{Path: "a.go", Line: 0, Character: 0},
		{Path: "a.go", Line: 1, Character: 0},
		{Path: "b.go", Line: 0, Character: 2},
		{Path: "b.go", Line: 9, Character: 0},
		{Path: "gone.go", Line: 0, Character: 0},
		{External: true, ExternalPath: "/goroot/fmt/print.go", Line: 0},
	}
	locs := []*Location{target}
	for i := range refs {
		locs = append(locs, &refs[i])
	}
	fillPreviews(locs, readLines)

	if target.Preview != "func F() {}" {
		t.Fatalf("target preview = %q", target.Preview)
	}
	want := []string{"package m", "", "x := F()", "", ""}
	for i, got := range []string{refs[0].Preview, refs[1].Preview, refs[2].Preview, refs[3].Preview, refs[4].Preview} {
		if got != want[i] {
			t.Fatalf("refs[%d] preview = %q, want %q", i, got, want[i])
		}
	}
	if refs[5].Preview != "" {
		t.Fatalf("external preview = %q, want empty", refs[5].Preview)
	}
	if !maps.Equal(reads, map[string]int{"a.go": 1, "b.go": 1, "gone.go": 1}) {
		t.Fatalf("reads = %v, want each library path read exactly once and external never read", reads)
	}
}

func TestPreviewText(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"trims surrounding whitespace", "\t  return x  \r", "return x"},
		{"blank line is empty", "   ", ""},
		{"limit kept as is", strings.Repeat("a", previewRunes), strings.Repeat("a", previewRunes)},
		{"over limit truncated with ellipsis", strings.Repeat("a", previewRunes+1), strings.Repeat("a", previewRunes-1) + "…"},
		{"counted by runes not bytes", strings.Repeat("字", previewRunes+5), strings.Repeat("字", previewRunes-1) + "…"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := previewText(c.in)
			if got != c.want {
				t.Fatalf("previewText = %q, want %q", got, c.want)
			}
			if n := utf8.RuneCountInString(got); n > previewRunes {
				t.Fatalf("rune count = %d, want <= %d", n, previewRunes)
			}
		})
	}
}

func TestNavigateTruncatesAfterTestFilter(t *testing.T) {
	f := newFakeFixture(t, "decl")
	res := f.svc.Navigate(context.Background(), "t1", f.root, "a.go", 0, 3, NavigateOptions{KeepTests: true})
	if len(res.References) != refsLimit || !res.Truncated || res.ExcludedTestCount != 0 {
		t.Fatalf("refs = %d truncated = %v excluded = %d; want %d/true/0", len(res.References), res.Truncated, res.ExcludedTestCount, refsLimit)
	}
}

// 点击源本身是 _test.go 时不过滤测试引用。
func TestNavigateTestSourceNotFiltered(t *testing.T) {
	f := newFakeFixture(t, "decl")
	writeSource(t, f.root, "a_test.go", "package m\n")
	res := f.svc.Navigate(context.Background(), "t1", f.root, "a_test.go", 0, 3, NavigateOptions{})
	if res.ExcludedTestCount != 0 || !res.Truncated || len(res.References) != refsLimit {
		t.Fatalf("refs = %d truncated = %v excluded = %d; test source must not filter", len(res.References), res.Truncated, res.ExcludedTestCount)
	}
}

// references 在途（延迟 1.5s）时，同 worktree 的语义 token 请求仍应即时返回，不被读写锁阻塞。
func TestNavigateReferencesDoNotBlockSemanticTokens(t *testing.T) {
	f := newFakeFixture(t, "decl")
	f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go")

	done := make(chan NavigateResult, 1)
	go func() {
		done <- f.svc.Navigate(context.Background(), "t1", f.root, "a.go", 0, 3, NavigateOptions{})
	}()
	time.Sleep(300 * time.Millisecond)

	began := time.Now()
	tok := f.svc.SemanticTokens(context.Background(), "t1", f.root, "a.go")
	if elapsed := time.Since(began); elapsed > time.Second {
		t.Fatalf("semantic tokens took %v while references in flight; shared lock must not serialize reads", elapsed)
	}
	if tok.Status != StatusOK {
		t.Fatalf("tokens status = %q, want ok", tok.Status)
	}
	if res := <-done; res.Status != StatusOK || res.Kind != KindReferences {
		t.Fatalf("navigate = %+v, want ok references", res)
	}
}

// hover 随 navigate 返回：库内与库外目标都填充点击位置的 hover 正文。
func TestNavigateHoverFilledForInternalAndExternalTargets(t *testing.T) {
	for _, mode := range []string{"use", "ext"} {
		t.Run(mode, func(t *testing.T) {
			f := newFakeFixture(t, mode)
			res := f.svc.Navigate(context.Background(), "t1", f.root, "a.go", 2, 10, NavigateOptions{})
			if res.Status != StatusOK || res.Target == nil {
				t.Fatalf("result = %+v, want ok definition", res)
			}
			if res.HoverText != "fake" {
				t.Fatalf("hover = %q, want fake", res.HoverText)
			}
		})
	}
}

// hover 失败只让 hover 缺省，不把已成功的 navigate 变成错误。
func TestNavigateHoverFailureKeepsResult(t *testing.T) {
	f := newFakeFixture(t, "hovererr")
	res := f.svc.Navigate(context.Background(), "t1", f.root, "a.go", 2, 10, NavigateOptions{})
	if res.Status != StatusOK || res.Target == nil || res.Target.Path != "a.go" {
		t.Fatalf("result = %+v, want ok definition despite hover error", res)
	}
	if res.HoverText != "" {
		t.Fatalf("hover = %q, want empty on hover error", res.HoverText)
	}
}

const navRealLib = `package m

func Helper() int { return 1 }

func Use() int { return Helper() }
`

const navRealCaller = `package m

import "fmt"

func Caller() int { return Helper() + 1 }

func Print() { fmt.Println("x") }
`

const navRealLibTest = `package m

import "testing"

func testSeed() int { return 2 }

func TestUse(t *testing.T) { _ = Helper() + testSeed() }
`

// TestNavigateRealGopls 用真实 gopls 验证调用点、声明点、测试过滤、测试源不过滤与库外分类。
func TestNavigateRealGopls(t *testing.T) {
	if _, err := exec.LookPath("gopls"); err != nil {
		t.Skip("gopls not installed")
	}
	root := t.TempDir()
	writeSource(t, root, "go.mod", "module m\n\ngo 1.24\n")
	writeSource(t, root, "lib.go", navRealLib)
	writeSource(t, root, "b.go", navRealCaller)
	writeSource(t, root, "lib_test.go", navRealLibTest)
	svc := New()
	svc.Start(context.Background(), eventbus.New())
	t.Cleanup(func() { svc.Stop(context.Background()) })
	ctx := context.Background()

	// 调用点 Helper() → definition 指向 lib.go 的声明名。
	use := svc.Navigate(ctx, "t1", root, "lib.go", 4, 25, NavigateOptions{})
	if use.Status != StatusOK || use.Kind != KindDefinition || use.Target == nil {
		t.Fatalf("usage click = %+v, want ok definition", use)
	}
	if want := (Location{Path: "lib.go", Line: 2, Character: 5, Preview: "func Helper() int { return 1 }"}); *use.Target != want {
		t.Fatalf("definition target = %+v, want %+v", *use.Target, want)
	}

	// 声明名 Helper → references（不含声明），默认过滤 lib_test.go 的引用。
	decl := svc.Navigate(ctx, "t1", root, "lib.go", 2, 6, NavigateOptions{})
	if decl.Status != StatusOK || decl.Kind != KindReferences || decl.Target == nil {
		t.Fatalf("declaration click = %+v, want ok references", decl)
	}
	wantRefs := []Location{
		{Path: "b.go", Line: 4, Character: 27, Preview: "func Caller() int { return Helper() + 1 }", UsageKind: usageCall},
		{Path: "lib.go", Line: 4, Character: 24, Preview: "func Use() int { return Helper() }", UsageKind: usageCall},
	}
	if !slices.Equal(decl.References, wantRefs) || decl.ExcludedTestCount != 1 {
		t.Fatalf("refs = %+v excluded = %d; want %+v excluded 1", decl.References, decl.ExcludedTestCount, wantRefs)
	}

	// includeTests=1 不过滤：三处引用全部返回。
	const testUsePreview = "func TestUse(t *testing.T) { _ = Helper() + testSeed() }"
	all := svc.Navigate(ctx, "t1", root, "lib.go", 2, 6, NavigateOptions{KeepTests: true})
	if len(all.References) != 3 || all.ExcludedTestCount != 0 || !slices.Contains(all.References, Location{Path: "lib_test.go", Line: 6, Character: 33, Preview: testUsePreview, UsageKind: usageCall}) {
		t.Fatalf("includeTests refs = %+v excluded = %d; want 3 incl. lib_test.go:6", all.References, all.ExcludedTestCount)
	}

	// 测试源中的声明 testSeed：点击源是 _test.go，不过滤。
	seed := svc.Navigate(ctx, "t1", root, "lib_test.go", 4, 6, NavigateOptions{})
	if seed.Kind != KindReferences || seed.ExcludedTestCount != 0 || !slices.Equal(seed.References, []Location{{Path: "lib_test.go", Line: 6, Character: 44, Preview: testUsePreview, UsageKind: usageCall}}) {
		t.Fatalf("test source click = %+v, want unfiltered reference lib_test.go:6", seed)
	}

	// 库外 fmt.Println → external，externalPath 为绝对路径。
	ext := svc.Navigate(ctx, "t1", root, "b.go", 6, 21, NavigateOptions{})
	if ext.Status != StatusOK || ext.Kind != KindDefinition || ext.Target == nil {
		t.Fatalf("stdlib click = %+v, want ok definition", ext)
	}
	if !ext.Target.External || ext.Target.Path != "" || ext.Target.Preview != "" || !filepath.IsAbs(ext.Target.ExternalPath) || !strings.Contains(ext.Target.ExternalPath, "fmt") {
		t.Fatalf("stdlib target = %+v, want external absolute path under fmt", *ext.Target)
	}
	// 库外 hover 需含签名与文档：真实 gopls 签名带包名限定（func fmt.Println(...)），文档段落紧随其后。
	if !strings.Contains(ext.HoverText, "func fmt.Println(") || !strings.Contains(ext.HoverText, "Println formats") {
		t.Fatalf("stdlib hover = %q, want signature func fmt.Println( and doc text", ext.HoverText)
	}
}

func countExternal(locs []Location) int {
	n := 0
	for _, loc := range locs {
		if loc.External {
			n++
		}
	}
	return n
}
