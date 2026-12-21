package lsp

import (
	"cmp"
	"context"
	"encoding/json"
	"log"
	"net/url"
	"ocdeck/internal/application/diffreview"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

// navigateBudget 是跳转的整体热态预算：definition 很快，references 跨包查询可达 3 秒级。
const navigateBudget = 8 * time.Second

// refsLimit 是单次跳转返回的引用上限，超出置 truncated。
const refsLimit = 200

// previewRunes 是 Location.Preview 的字符上限（含结尾省略号）。
const previewRunes = 120

// 跳转结果类别。
const (
	KindDefinition = "definition"
	KindReferences = "references"
)

// Location 是后端表达的源码位置（0-based UTF-16）：worktree 内为相对路径；库外只给绝对路径并标记 External。
// Preview 是该行去首尾空白后的文本（超长以省略号截断）；库外、读取失败或行号越界时为空串。
type Location struct {
	Path         string
	Line         int
	Character    int
	External     bool
	ExternalPath string
	Preview      string
}

// NavigateResult 在 Kind=definition 时 Target 为定义位置（无定义时为 nil）；Kind=references 时 Target 为声明自身，References 为用法。
// HoverText 为点击位置的 hover 正文原文（markdown/plaintext），失败或无内容时为空串。
type NavigateResult struct {
	Status            Status
	Kind              string
	Target            *Location
	References        []Location
	ExcludedTestCount int
	Truncated         bool
	InstallHint       string
	HoverText         string
}

// wireLocation 是 gopls Location 线上结构。
type wireLocation struct {
	URI   string    `json:"uri"`
	Range wireRange `json:"range"`
}

type wireRange struct {
	Start wirePos `json:"start"`
	End   wirePos `json:"end"`
}

type wirePos struct {
	Line      int `json:"line"`
	Character int `json:"character"`
}

// Navigate 解析 rel 中 (line,character) 处的符号。点击落在声明上时返回用法（不含声明），否则返回定义目标。
// 点击源非 _test.go 且未要求 includeTests 时过滤测试引用，过滤先于截断。
func (s *Service) Navigate(ctx context.Context, taskID, root, rel string, line, character int, includeTests bool) NavigateResult {
	keepTests := includeTests || strings.HasSuffix(rel, "_test.go")
	var res NavigateResult
	var canon string
	status, hint := s.withDoc(ctx, taskID, root, rel, navigateBudget, func(ctx context.Context, sess *session, doc *openDoc) error {
		canon = sess.key.root
		var err error
		res, err = navigateTargets(ctx, sess, doc, line, character, keepTests)
		if err != nil {
			return err
		}
		res.HoverText = requestHoverText(ctx, sess, doc.uri, line, character)
		return nil
	})
	if status != StatusOK {
		return NavigateResult{Status: status, InstallHint: hint}
	}
	res.Status = StatusOK
	locs := make([]*Location, 0, len(res.References)+1)
	if res.Target != nil {
		locs = append(locs, res.Target)
	}
	for i := range res.References {
		locs = append(locs, &res.References[i])
	}
	fillPreviews(locs, func(p string) []string { return readSourceLines(canon, p) })
	return res
}

// navigateTargets 判定点击位置：落在声明上返回用法（不含声明），否则返回定义目标。
func navigateTargets(ctx context.Context, sess *session, doc *openDoc, line, character int, keepTests bool) (NavigateResult, error) {
	var res NavigateResult
	defs, err := requestLocations(ctx, sess, "textDocument/definition", positionParams(doc.uri, line, character))
	if err != nil {
		return res, err
	}
	res.Kind = KindDefinition
	if len(defs) == 0 {
		return res, nil
	}
	defPath, err := absPath(defs[0].URI)
	if err != nil {
		return res, err
	}
	target := locate(sess.key.root, defPath, defs[0].Range.Start)
	res.Target = &target
	if defPath != doc.path || !contains(defs[0].Range, line, character) {
		return res, nil
	}
	params := positionParams(doc.uri, line, character)
	params["context"] = map[string]bool{"includeDeclaration": false}
	refs, err := requestLocations(ctx, sess, "textDocument/references", params)
	if err != nil {
		return res, err
	}
	locs, err := toLocations(sess.key.root, refs)
	if err != nil {
		return res, err
	}
	res.Kind = KindReferences
	res.References, res.ExcludedTestCount, res.Truncated = selectReferences(locs, keepTests)
	return res, nil
}

// requestHoverText 取点击位置的 hover 正文（MarkupContent.value 原文）。hover 只是跳转的附加信息：
// 失败、超时或无内容均返回空串，不影响 navigate 主结果。
func requestHoverText(ctx context.Context, sess *session, uri string, line, character int) string {
	var hov struct {
		Contents struct {
			Value string `json:"value"`
		} `json:"contents"`
	}
	if err := sess.client.call(ctx, "textDocument/hover", positionParams(uri, line, character), &hov); err != nil {
		return ""
	}
	return hov.Contents.Value
}

// requestLocations 发送 definition/references 请求，结果按 Location | Location[] | null 解码。
func requestLocations(ctx context.Context, sess *session, method string, params map[string]any) ([]wireLocation, error) {
	var raw json.RawMessage
	if err := sess.client.call(ctx, method, params, &raw); err != nil {
		return nil, err
	}
	return decodeLocations(raw)
}

func decodeLocations(raw json.RawMessage) ([]wireLocation, error) {
	switch {
	case len(raw) == 0 || string(raw) == "null":
		return nil, nil
	case raw[0] == '[':
		var locs []wireLocation
		err := json.Unmarshal(raw, &locs)
		return locs, err
	}
	var loc wireLocation
	err := json.Unmarshal(raw, &loc)
	return []wireLocation{loc}, err
}

func positionParams(uri string, line, character int) map[string]any {
	return map[string]any{
		"textDocument": map[string]any{"uri": uri},
		"position":     map[string]int{"line": line, "character": character},
	}
}

// absPath 解析 gopls 返回的 file URI；非 file scheme 视为不支持。
func absPath(uri string) (string, error) {
	u, err := url.Parse(uri)
	if err != nil {
		return "", err
	}
	if u.Scheme != "file" {
		return "", errUnsupported
	}
	return filepath.Clean(u.Path), nil
}

// locate 把绝对路径分类为 worktree 内相对路径或库外绝对路径（分类标记，不做读取）。
func locate(root, abs string, p wirePos) Location {
	rel, ok := relWithin(root, abs)
	if !ok {
		return Location{Line: p.Line, Character: p.Character, External: true, ExternalPath: abs}
	}
	return Location{Path: filepath.ToSlash(rel), Line: p.Line, Character: p.Character}
}

func toLocations(root string, locs []wireLocation) ([]Location, error) {
	out := make([]Location, 0, len(locs))
	for _, wl := range locs {
		abs, err := absPath(wl.URI)
		if err != nil {
			return nil, err
		}
		out = append(out, locate(root, abs, wl.Range.Start))
	}
	return out, nil
}

// fillPreviews 为库内位置回填所在行的预览。同一 path 只读一次；外部位置不读取。
func fillPreviews(locs []*Location, readLines func(rel string) []string) {
	path2Lines := map[string][]string{}
	for _, loc := range locs {
		if loc.External {
			continue
		}
		lines, ok := path2Lines[loc.Path]
		if !ok {
			lines = readLines(loc.Path)
			path2Lines[loc.Path] = lines
		}
		if loc.Line >= 0 && loc.Line < len(lines) {
			loc.Preview = previewText(lines[loc.Line])
		}
	}
}

// readSourceLines 经 openSource 的禁锢路径读取库内文件，规范化后按行切分，行号与 gopls 文档一致。
// 预览仅为辅助信息：越界、非 regular、过大或二进制等任何失败都返回 nil，不影响跳转结果。
func readSourceLines(root, rel string) []string {
	f, _, _, err := openSource(root, rel)
	if err != nil {
		return nil
	}
	defer func() {
		if err := f.Close(); err != nil {
			log.Printf("lsp: close preview source %s: %v", rel, err)
		}
	}()
	raw, err := readBounded(f, diffreview.FileEditMaxBytes)
	if err != nil || diffreview.IsBinaryBytes(raw) {
		return nil
	}
	return strings.Split(normalizeSource(raw), "\n")
}

// previewText 取整行去首尾空白后的文本，超过 previewRunes 个字符时保留前 previewRunes-1 个并以省略号结尾。
func previewText(line string) string {
	text := strings.TrimSpace(line)
	if utf8.RuneCountInString(text) <= previewRunes {
		return text
	}
	return string([]rune(text)[:previewRunes-1]) + "…"
}

// selectReferences 排序后按测试过滤（先于截断），再截断到 refsLimit。
func selectReferences(locs []Location, keepTests bool) (refs []Location, excluded int, truncated bool) {
	slices.SortFunc(locs, compareLocation)
	refs = make([]Location, 0, len(locs))
	for _, loc := range locs {
		if !keepTests && isTestLocation(loc) {
			excluded++
			continue
		}
		refs = append(refs, loc)
	}
	if len(refs) > refsLimit {
		return refs[:refsLimit], excluded, true
	}
	return refs, excluded, false
}

func isTestLocation(loc Location) bool {
	name := loc.Path
	if loc.External {
		name = loc.ExternalPath
	}
	return strings.HasSuffix(name, "_test.go")
}

func compareLocation(a, b Location) int {
	return cmp.Or(
		strings.Compare(a.Path, b.Path),
		strings.Compare(a.ExternalPath, b.ExternalPath),
		cmp.Compare(a.Line, b.Line),
		cmp.Compare(a.Character, b.Character),
	)
}

// contains 判断 (line,character) 是否落在 r 内（端点含），用于识别点击位置即声明自身。
func contains(r wireRange, line, character int) bool {
	pos := wirePos{Line: line, Character: character}
	return comparePos(r.Start, pos) <= 0 && comparePos(pos, r.End) <= 0
}

func comparePos(a, b wirePos) int {
	return cmp.Or(cmp.Compare(a.Line, b.Line), cmp.Compare(a.Character, b.Character))
}
