package lsp

import (
	"context"
	"os/exec"
	"strings"
	"testing"
	"time"

	"ocdeck/internal/application/diffreview"
	"ocdeck/internal/infrastructure/eventbus"
)

const realGoplsSource = `package m

type Shape interface{ Area() float64 }

type Rect struct{ W, H float64 }

func (r Rect) Area() float64 { return r.W * r.H }

func Sum(xs []int) int {
	total := 0
	for _, x := range xs {
		total += x
	}
	return total + len(xs)
}
`

// TestSemanticTokensRealGopls 用真实 gopls + 临时 module 做端到端：initialize、semtok、hover、磁盘变更 didChange。
func TestSemanticTokensRealGopls(t *testing.T) {
	if _, err := exec.LookPath("gopls"); err != nil {
		t.Skip("gopls not installed")
	}
	root := t.TempDir()
	writeSource(t, root, "go.mod", "module m\n\ngo 1.24\n")
	writeSource(t, root, "a.go", realGoplsSource)
	svc := New()
	svc.Start(context.Background(), eventbus.New())
	t.Cleanup(func() { svc.Stop(context.Background()) })

	began := time.Now()
	res := svc.SemanticTokens(context.Background(), "t1", root, "a.go")
	t.Logf("cold semantic-tokens (spawn+initialize+semtok): %v", time.Since(began))
	if res.Status != StatusOK {
		t.Fatalf("status = %q (hint %q), want ok", res.Status, res.InstallHint)
	}
	if res.ContentHash != diffreview.SHA256Hex([]byte(realGoplsSource)) {
		t.Fatalf("contentHash = %s, does not match normalized source", res.ContentHash)
	}
	seen := map[string]bool{}
	for i := 0; i+4 <= len(res.Data); i += 4 {
		seen[tokenCategories[res.Data[i+3]]] = true
	}
	t.Logf("categories seen: %v", seen)
	for _, want := range []string{"interfaceType", "type", "funcDecl", "paramDecl", "field", "builtinType", "variable", "param"} {
		if !seen[want] {
			t.Errorf("category %q missing from real gopls tokens", want)
		}
	}
	for _, c := range []string{"methodDecl", "methodCall"} {
		if !seen[c] {
			t.Logf("method category %q not emitted; method decl modifiers to verify", c)
		}
	}

	began = time.Now()
	hov := svc.Hover(context.Background(), "t1", root, "a.go", lineOf(realGoplsSource, "Sum(")-1, strings.Index(lineText(realGoplsSource, "Sum("), "Sum"))
	t.Logf("hot hover: %v", time.Since(began))
	if hov.Status != StatusOK || !strings.Contains(string(hov.Contents), "Sum") {
		t.Fatalf("hover status = %q contents = %s", hov.Status, hov.Contents)
	}

	edited := realGoplsSource + "\n// edited\n"
	writeSource(t, root, "a.go", edited)
	res2 := svc.SemanticTokens(context.Background(), "t1", root, "a.go")
	if res2.Status != StatusOK || res2.ContentHash != diffreview.SHA256Hex([]byte(edited)) {
		t.Fatalf("after disk edit: status = %q hash = %s; didChange sync failed", res2.Status, res2.ContentHash)
	}
}

// lineOf 返回包含 substr 的 1 起始行号。
func lineOf(src, substr string) int {
	for i, l := range strings.Split(src, "\n") {
		if strings.Contains(l, substr) {
			return i + 1
		}
	}
	return 0
}

func lineText(src, substr string) string {
	for _, l := range strings.Split(src, "\n") {
		if strings.Contains(l, substr) {
			return l
		}
	}
	return ""
}
