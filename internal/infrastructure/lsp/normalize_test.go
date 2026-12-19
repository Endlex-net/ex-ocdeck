package lsp

import (
	"testing"

	"ocdeck/internal/application/diffreview"
)

func TestNormalizeSourceMatchesFileEditPipeline(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"bom and crlf", "\xef\xbb\xbfa\r\nb\r\n", "a\nb\n"},
		{"lone cr", "a\rb", "a\nb"},
		{"invalid utf8 replaced", "a\xffb", "a\uFFFDb"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := normalizeSource([]byte(c.in)); got != c.want {
				t.Fatalf("normalizeSource(%q) = %q, want %q", c.in, got, c.want)
			}
		})
	}
	// contentHash 为 SHA-256 小写 hex（64 字符），输入为规范化后的 UTF-8 文本。
	if got, want := diffreview.SHA256Hex([]byte(normalizeSource([]byte("a\r\nb")))), diffreview.SHA256Hex([]byte("a\nb")); got != want {
		t.Fatalf("hash of CRLF source = %s, want hash of LF text %s", got, want)
	}
}

func TestNormalizeCategoryTable(t *testing.T) {
	cases := []struct {
		typ  string
		mods []string
		want string
	}{
		{"function", []string{"definition"}, "funcDecl"},
		{"function", nil, "funcCall"},
		{"function", []string{"defaultLibrary"}, "builtinType"},
		{"method", []string{"definition"}, "methodDecl"},
		{"method", nil, "methodCall"},
		{"parameter", []string{"definition"}, "paramDecl"},
		{"parameter", nil, "param"},
		{"type", []string{"defaultLibrary"}, "builtinType"},
		{"type", []string{"definition", "interface"}, "interfaceType"},
		{"type", []string{"definition"}, "type"},
		{"typeParameter", nil, "type"},
		{"property", []string{"definition"}, "field"},
		{"variable", []string{"readonly", "definition"}, "constDecl"},
		{"variable", []string{"readonly", "defaultLibrary"}, "const"},
		{"variable", []string{"static"}, "variable"},
		{"namespace", nil, "namespace"},
		{"keyword", nil, ""},
		{"comment", nil, ""},
	}
	for _, c := range cases {
		has := func(name string) bool {
			for _, m := range c.mods {
				if m == name {
					return true
				}
			}
			return false
		}
		if got := normalizeCategory(c.typ, has); got != c.want {
			t.Errorf("normalizeCategory(%s, %v) = %q, want %q", c.typ, c.mods, got, c.want)
		}
	}
}

func TestNormalizeTokensReencodesDeltasAfterDrop(t *testing.T) {
	types := []string{"type", "keyword", "variable"}
	mods := []string{"definition", "readonly"}
	data := []uint32{
		0, 2, 3, 0, 1, // type @0:2 保留
		0, 4, 2, 1, 0, // keyword @0:6 丢弃
		0, 4, 5, 2, 2, // readonly variable @0:10 保留，delta 相对 @0:2 重算为 8
	}
	got := normalizeTokens(types, mods, data)
	want := []uint32{
		0, 2, 3, categoryName2Index["type"],
		0, 8, 5, categoryName2Index["const"],
	}
	if !equalUint32(got, want) {
		t.Fatalf("normalizeTokens = %v, want %v", got, want)
	}
}

func TestNormalizeTokensEmptyIsNotNil(t *testing.T) {
	if got := normalizeTokens([]string{"keyword"}, nil, []uint32{0, 0, 1, 0, 0}); got == nil || len(got) != 0 {
		t.Fatalf("normalizeTokens(all dropped) = %#v, want empty non-nil", got)
	}
}
