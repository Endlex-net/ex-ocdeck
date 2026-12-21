package lsp

import (
	"path/filepath"
	"slices"
)

// serverSpec 是语言服务器静态注册表项。仅注册 go/gopls，不做插件抽象。
type serverSpec struct {
	Lang        string
	Extensions  []string
	Binary      string
	Args        []string
	InitOptions map[string]any
	InstallHint string
}

var serverSpecs = []serverSpec{{
	Lang:       "go",
	Extensions: []string{".go"},
	Binary:     "gopls",
	Args:       []string{"serve"},
	InitOptions: map[string]any{
		"semanticTokens": true,
		"staticcheck":    false,
		// 不排除 vendor：vendor 内声明仍参与 gopls 类型解析。
		"directoryFilters": []string{"-node_modules", "-.git"},
	},
	InstallHint: "go install golang.org/x/tools/gopls@latest",
}}

// clientTokenTypes / clientTokenModifiers 是 initialize 时声明的 semanticTokens legend 子集。
// gopls 不遵守客户端子集，实际解码以 initialize 响应中的 server legend 按名称映射。
var (
	clientTokenTypes     = []string{"namespace", "type", "typeParameter", "parameter", "variable", "property", "function", "method"}
	clientTokenModifiers = []string{"definition", "readonly", "defaultLibrary", "interface"}
)

// tokenCategories 是后端输出、前端消费的唯一契约（固定类别 ID 表）。
// data 中的类别下标即此表下标，顺序冻结；变更须同步前端消费映射（web/ 不在本包范围）。
var tokenCategories = []string{
	"funcDecl", "methodDecl", "funcCall", "methodCall", "type", "interfaceType", "builtinType",
	"field", "param", "paramDecl", "const", "constDecl", "namespace", "variable",
}

var categoryName2Index = func() map[string]uint32 {
	name2Index := make(map[string]uint32, len(tokenCategories))
	for i, name := range tokenCategories {
		name2Index[name] = uint32(i)
	}
	return name2Index
}()

// specForPath 按文件后缀选择语言服务器；不支持的后缀返回 ok=false。
func specForPath(rel string) (spec serverSpec, ok bool) {
	ext := filepath.Ext(rel)
	for _, s := range serverSpecs {
		if slices.Contains(s.Extensions, ext) {
			return s, true
		}
	}
	return serverSpec{}, false
}
