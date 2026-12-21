package lsp

import (
	"ocdeck/internal/application/diffreview"
	"strings"
)

// normalizeSource 复用 fileedit 读取规范化（去 UTF-8 BOM、CRLF→LF），再把裸 CR 归一为 LF、
// 非法 UTF-8 按 U+FFFD 替换，使 contentHash 与编辑器文档 toString() 一致。
func normalizeSource(raw []byte) string {
	text := diffreview.NormalizeContentForRead(diffreview.StripBOM(raw))
	return strings.ReplaceAll(strings.ToValidUTF8(text, "\uFFFD"), "\r", "\n")
}

// normalizeCategory 把 gopls (tokenType, modifiers) 映射到固定类别名。
// 已知类型的未知修饰组合归为 variable；legend 外或不在类别表内的类型（keyword/comment/string/...）返回 ""，即丢弃。
func normalizeCategory(tokenType string, has func(modifier string) bool) string {
	switch tokenType {
	case "namespace":
		return "namespace"
	case "type", "typeParameter":
		switch {
		case has("defaultLibrary"):
			return "builtinType"
		case has("interface"):
			return "interfaceType"
		}
		return "type"
	case "function":
		switch {
		case has("definition"):
			return "funcDecl"
		case has("defaultLibrary"):
			return "builtinType"
		}
		return "funcCall"
	case "method":
		if has("definition") {
			return "methodDecl"
		}
		return "methodCall"
	case "parameter":
		if has("definition") {
			return "paramDecl"
		}
		return "param"
	case "property":
		return "field"
	case "variable":
		switch {
		case has("readonly") && has("definition"):
			return "constDecl"
		case has("readonly"):
			return "const"
		}
		return "variable"
	}
	return ""
}

// normalizeTokens 把 gopls 的 LSP 5 元组（按 server legend 解码 type/modifiers）映射为
// 固定类别 4 元组 (deltaLine, deltaStart, length, categoryIndex) 扁平数组。
// 丢弃的 token 不输出，输出 delta 相对上一个输出 token 重算；坐标保持 UTF-16。
func normalizeTokens(legendTypes, legendMods []string, data []uint32) []uint32 {
	out := []uint32{}
	var line, col, prevLine, prevCol uint32
	for i := 0; i+5 <= len(data); i += 5 {
		if data[i] == 0 {
			col += data[i+1]
		} else {
			line += data[i]
			col = data[i+1]
		}
		ti := data[i+3]
		if int(ti) >= len(legendTypes) {
			continue
		}
		bits := data[i+4]
		has := func(name string) bool {
			for b, m := range legendMods {
				if m == name && bits&(1<<b) != 0 {
					return true
				}
			}
			return false
		}
		cat := normalizeCategory(legendTypes[ti], has)
		if cat == "" {
			continue
		}
		deltaStart := col
		if line == prevLine {
			deltaStart = col - prevCol
		}
		out = append(out, line-prevLine, deltaStart, data[i+2], categoryName2Index[cat])
		prevLine, prevCol = line, col
	}
	return out
}
