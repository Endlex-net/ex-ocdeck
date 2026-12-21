package lsp

import (
	"go/ast"
	"go/parser"
	"go/token"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"
)

// usageKind 取值与 API 契约一致；库外或无法定位标识符时省略。
const (
	usageCall  = "call"
	usageWrite = "write"
	usageRead  = "read"
	usageImpl  = "impl"
	usageDecl  = "decl"
)

// symbolKind 取值，仅 references 结果携带。
const (
	symbolFunc      = "func"
	symbolMethod    = "method"
	symbolField     = "field"
	symbolVar       = "var"
	symbolConst     = "const"
	symbolType      = "type"
	symbolInterface = "interface"
)

// generatedHeadBytes 是生成文件头扫描上限，只看 package 子句之前的前 4KiB。
const generatedHeadBytes = 4 << 10

var generatedRx = regexp.MustCompile(`^// Code generated .* DO NOT EDIT\.$`)

// srcFile 是库内文件的一次性解析结果：lines 供预览，file 供用法分类。
// file 为 nil 表示解析出错；容错得到的 partial AST 不予信任，整文件按 read 处理。
type srcFile struct {
	lines     []string
	lineStart []int // 每行首字节偏移，用于 UTF-16 坐标换算
	generated bool
	file      *ast.File
	tf        *token.File
}

func parseSrcFile(rel, text string) *srcFile {
	sf := &srcFile{lines: strings.Split(text, "\n"), generated: isGeneratedHeader(text)}
	sf.lineStart = make([]int, len(sf.lines))
	off := 0
	for i, line := range sf.lines {
		sf.lineStart[i] = off
		off += len(line) + 1
	}
	fset := token.NewFileSet()
	if file, err := parser.ParseFile(fset, rel, text, 0); err == nil {
		sf.file = file
		sf.tf = fset.File(file.Pos())
	}
	return sf
}

// isGeneratedHeader 按 Go 官方约定：package 子句之前独占一行的 "// Code generated ... DO NOT EDIT." 即为生成文件。
func isGeneratedHeader(text string) bool {
	head := text
	if len(head) > generatedHeadBytes {
		head = head[:generatedHeadBytes]
	}
	for line := range strings.SplitSeq(head, "\n") {
		if strings.HasPrefix(line, "package") {
			return false
		}
		if generatedRx.MatchString(line) {
			return true
		}
	}
	return false
}

func (sf *srcFile) isGenerated() bool {
	return sf != nil && sf.generated
}

// byteOffset 把 LSP 0-based UTF-16 坐标换算为字节偏移；越界或落在代理对中间时返回 false。
func (sf *srcFile) byteOffset(line, char int) (int, bool) {
	if line < 0 || line >= len(sf.lines) || char < 0 {
		return 0, false
	}
	text := sf.lines[line]
	units := 0
	for i, r := range text {
		if units == char {
			return sf.lineStart[line] + i, true
		}
		units += utf16.RuneLen(r)
	}
	if units == char {
		return sf.lineStart[line] + len(text), true
	}
	return 0, false
}

// identAt 定位覆盖 (line,char) 的标识符；解析失败或无标识符时返回 false。
func (sf *srcFile) identAt(line, char int) (identSite, bool) {
	if sf == nil || sf.file == nil {
		return identSite{}, false
	}
	off, ok := sf.byteOffset(line, char)
	if !ok {
		return identSite{}, false
	}
	return findIdent(sf.file, sf.tf.Pos(off))
}

// identSite 是标识符及其祖先链（最内层在末尾）。
type identSite struct {
	id      *ast.Ident
	parents []ast.Node
}

func (s identSite) parent(k int) ast.Node {
	if i := len(s.parents) - k; i >= 0 {
		return s.parents[i]
	}
	return nil
}

// exprRoot 返回标识符作为表达式的外层形态（标识符本身，或以其为 Sel 的 SelectorExpr）及其上层节点。
func (s identSite) exprRoot() (ast.Expr, ast.Node) {
	if sel, ok := s.parent(1).(*ast.SelectorExpr); ok && sel.Sel == s.id {
		return sel, s.parent(2)
	}
	return s.id, s.parent(1)
}

// findIdent 定位覆盖 pos 的标识符并记录祖先链。范围外子树剪枝，避免整棵 AST 线性扫描。
func findIdent(file *ast.File, pos token.Pos) (identSite, bool) {
	var site identSite
	var found bool
	var stack []ast.Node
	ast.Inspect(file, func(n ast.Node) bool {
		if n == nil {
			stack = stack[:len(stack)-1]
			return false
		}
		if found || pos < n.Pos() || pos >= n.End() {
			return false
		}
		if id, ok := n.(*ast.Ident); ok {
			site, found = identSite{id: id, parents: slices.Clone(stack)}, true
			return false
		}
		stack = append(stack, n)
		return true
	})
	return site, found
}

// symbolAt 判定点击位置的声明 symbolKind。非声明形态（:=、range 变量等）按 var 兜底；
// 仅 references 分支使用，而 references 只会在点击位置是声明时出现。
func symbolAt(sf *srcFile, line, character int) string {
	site, ok := sf.identAt(line, character)
	if !ok {
		return ""
	}
	if kind, ok := symbolOfDecl(site); ok {
		return kind
	}
	return symbolVar
}

// symbolOfDecl 判定声明位置标识符的 symbolKind；非声明位置返回 false。
func symbolOfDecl(s identSite) (string, bool) {
	switch d := s.parent(1).(type) {
	case *ast.FuncDecl:
		if d.Name == s.id {
			if d.Recv != nil {
				return symbolMethod, true
			}
			return symbolFunc, true
		}
	case *ast.TypeSpec:
		if d.Name == s.id {
			if _, ok := d.Type.(*ast.InterfaceType); ok {
				return symbolInterface, true
			}
			return symbolType, true
		}
	case *ast.ValueSpec:
		if slices.Contains(d.Names, s.id) {
			if gd, ok := s.parent(2).(*ast.GenDecl); ok && gd.Tok == token.CONST {
				return symbolConst, true
			}
			return symbolVar, true
		}
	case *ast.Field:
		if slices.Contains(d.Names, s.id) {
			switch s.parent(3).(type) {
			case *ast.StructType:
				return symbolField, true
			case *ast.InterfaceType:
				return symbolMethod, true
			}
			return symbolVar, true
		}
	}
	return "", false
}

// usageOfIdent 对 references 命中的标识符分类。targetKind 为声明侧 symbolKind，"" 视为既非 type 也非字段。
func usageOfIdent(s identSite, targetKind string) string {
	switch d := s.parent(1).(type) {
	case *ast.FuncDecl:
		if d.Name == s.id {
			if d.Recv != nil {
				return usageImpl
			}
			return usageDecl
		}
	case *ast.Field:
		if _, ok := s.parent(3).(*ast.InterfaceType); ok && slices.Contains(d.Names, s.id) {
			return usageDecl
		}
	}
	e, up := s.exprRoot()
	switch u := up.(type) {
	case *ast.CallExpr:
		// 类型转换 T(x) 归 read，不算调用。
		if u.Fun == e && targetKind != symbolType && targetKind != symbolInterface {
			return usageCall
		}
	case *ast.AssignStmt:
		if slices.Contains(u.Lhs, e) {
			return usageWrite
		}
	case *ast.IncDecStmt:
		if u.X == e {
			return usageWrite
		}
	case *ast.RangeStmt:
		if u.Key == e || u.Value == e {
			return usageWrite
		}
	case *ast.SendStmt:
		if u.Chan == e {
			return usageWrite
		}
	case *ast.KeyValueExpr:
		// 仅结构体字面量的字段键是写；map 字面量键（m[k] 同理）是读。
		if u.Key == e && targetKind == symbolField {
			return usageWrite
		}
	}
	return usageRead
}
