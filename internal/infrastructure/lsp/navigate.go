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
	"sync"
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
// UsageKind 仅 references 的库内元素携带；Generated 为库内文件命中生成文件头。
type Location struct {
	Path         string
	Line         int
	Character    int
	External     bool
	ExternalPath string
	Preview      string
	UsageKind    string
	Generated    bool
}

// NavigateOptions 是 references 的库内过滤开关。点击源本身为测试/生成文件时，对应过滤不生效。
type NavigateOptions struct {
	KeepTests     bool
	KeepGenerated bool
}

// NavigateResult 在 Kind=definition 时 Target 为定义位置（无定义时为 nil）；Kind=references 时 Target 为声明自身，
// References 为用法，SymbolKind 为声明的 symbolKind。HoverText 为点击位置的 hover 正文原文，失败或无内容时为空串。
type NavigateResult struct {
	Status                 Status
	Kind                   string
	SymbolKind             string
	Target                 *Location
	References             []Location
	ExcludedTestCount      int
	ExcludedGeneratedCount int
	Truncated              bool
	InstallHint            string
	HoverText              string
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
// 库内文件的读取与 AST 分析均在 session 锁外完成；过滤先于截断。
func (s *Service) Navigate(ctx context.Context, taskID, root, rel string, line, character int, opt NavigateOptions) NavigateResult {
	srcs := newSrcCache(root)
	var clicked *srcFile
	var targetKind string
	if _, ok := specForPath(rel); ok {
		clicked = srcs.get(rel)
		targetKind = symbolAt(clicked, line, character)
	}
	filter := NavigateOptions{
		KeepTests:     opt.KeepTests || strings.HasSuffix(rel, "_test.go"),
		KeepGenerated: opt.KeepGenerated || clicked.isGenerated(),
	}
	withImpl := targetKind == symbolMethod || targetKind == symbolInterface

	var raw navigateRaw
	status, hint := s.withDoc(ctx, taskID, root, rel, navigateBudget, func(ctx context.Context, sess *session, doc *openDoc) error {
		var err error
		raw, err = navigateTargets(ctx, sess, doc, line, character, withImpl)
		if err != nil {
			return err
		}
		raw.hover = requestHoverText(ctx, sess, doc.uri, line, character)
		return nil
	})
	if status != StatusOK {
		return NavigateResult{Status: status, InstallHint: hint}
	}
	return assembleNavigate(srcs, raw, targetKind, filter)
}

// navigateRaw 是锁内收集的未分类 RPC 结果；用法分类、过滤与预览在锁外完成。
type navigateRaw struct {
	kind   string
	target *Location
	refs   []Location
	impls  []Location
	hover  string
}

// navigateTargets 判定点击位置：落在声明上收集用法（withImpl 时并发补齐 implementation），否则返回定义目标。
func navigateTargets(ctx context.Context, sess *session, doc *openDoc, line, character int, withImpl bool) (navigateRaw, error) {
	var raw navigateRaw
	defs, err := requestLocations(ctx, sess, "textDocument/definition", positionParams(doc.uri, line, character))
	if err != nil {
		return raw, err
	}
	raw.kind = KindDefinition
	if len(defs) == 0 {
		return raw, nil
	}
	defPath, err := absPath(defs[0].URI)
	if err != nil {
		return raw, err
	}
	target := locate(sess.key.root, defPath, defs[0].Range.Start)
	raw.target = &target
	if defPath != doc.path || !contains(defs[0].Range, line, character) {
		return raw, nil
	}
	raw.kind = KindReferences
	refs, impls, err := requestUsages(ctx, sess, doc.uri, line, character, withImpl)
	if err != nil {
		return raw, err
	}
	if raw.refs, err = toLocations(sess.key.root, refs); err != nil {
		return raw, err
	}
	// implementation 只用于补齐，转换失败与 RPC 失败一样 fail-open。
	if implLocs, err := toLocations(sess.key.root, impls); err == nil {
		raw.impls = implLocs
	}
	return raw, nil
}

// requestUsages 发送 references；withImpl 时在同一读锁内并发发送 implementation。
// implementation 失败时 fail-open 为空，不影响 references 主结果。
func requestUsages(ctx context.Context, sess *session, uri string, line, character int, withImpl bool) (refs, impls []wireLocation, err error) {
	var implFromGopls []wireLocation
	var wg sync.WaitGroup
	if withImpl {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if locs, implErr := requestLocations(ctx, sess, "textDocument/implementation", positionParams(uri, line, character)); implErr == nil {
				implFromGopls = locs
			}
		}()
	}
	params := positionParams(uri, line, character)
	params["context"] = map[string]bool{"includeDeclaration": false}
	refs, err = requestLocations(ctx, sess, "textDocument/references", params)
	wg.Wait()
	return refs, implFromGopls, err
}

// assembleNavigate 在锁外完成用法分类、生成/测试过滤、截断，并回填 Target 与结果的预览。
func assembleNavigate(srcs *srcCache, raw navigateRaw, targetKind string, f NavigateOptions) NavigateResult {
	res := NavigateResult{Status: StatusOK, Kind: raw.kind, Target: raw.target, HoverText: raw.hover}
	if raw.kind == KindReferences {
		res.SymbolKind = targetKind
		res.References, res.ExcludedTestCount, res.ExcludedGeneratedCount, res.Truncated = selectReferences(mergeUsages(srcs, raw, targetKind), f)
	}
	if res.Target != nil && !res.Target.External {
		res.Target.Generated = srcs.get(res.Target.Path).isGenerated()
	}
	ptrs := make([]*Location, 0, len(res.References)+1)
	if res.Target != nil {
		ptrs = append(ptrs, res.Target)
	}
	for i := range res.References {
		ptrs = append(ptrs, &res.References[i])
	}
	fillPreviews(ptrs, func(p string) []string {
		if sf := srcs.get(p); sf != nil {
			return sf.lines
		}
		return nil
	})
	return res
}

// mergeUsages 合并 references 与 implementation：剔除 Target 自身，按坐标去重（references 优先），
// 标注库内用法（implementation 项强制 impl），并回填生成文件标记。
func mergeUsages(srcs *srcCache, raw navigateRaw, targetKind string) []Location {
	seenSet := make(map[Location]bool, len(raw.refs)+len(raw.impls))
	locs := make([]Location, 0, len(raw.refs)+len(raw.impls))
	for _, loc := range raw.refs {
		if seenSet[loc] {
			continue
		}
		seenSet[loc] = true
		if !loc.External {
			loc.UsageKind = srcs.usageOf(loc, targetKind)
		}
		locs = append(locs, loc)
	}
	for _, loc := range raw.impls {
		if seenSet[loc] || (raw.target != nil && loc == *raw.target) {
			continue
		}
		seenSet[loc] = true
		if !loc.External {
			loc.UsageKind = usageImpl
		}
		locs = append(locs, loc)
	}
	for i := range locs {
		if !locs[i].External {
			locs[i].Generated = srcs.get(locs[i].Path).isGenerated()
		}
	}
	return locs
}

// selectReferences 排序后按过滤（先于截断）再截断到 refsLimit。生成文件只受 KeepGenerated 约束并计入
// excludedGenerated，不计入 excludedTest。
func selectReferences(locs []Location, f NavigateOptions) (refs []Location, excludedTest, excludedGenerated int, truncated bool) {
	slices.SortFunc(locs, compareLocation)
	refs = make([]Location, 0, len(locs))
	for _, loc := range locs {
		switch {
		case loc.Generated:
			if !f.KeepGenerated {
				excludedGenerated++
				continue
			}
		case isTestLocation(loc) && !f.KeepTests:
			excludedTest++
			continue
		}
		refs = append(refs, loc)
	}
	if len(refs) > refsLimit {
		return refs[:refsLimit], excludedTest, excludedGenerated, true
	}
	return refs, excludedTest, excludedGenerated, false
}

// srcCache 按库内相对路径缓存 loadSrcFile 结果：单次请求内每个文件只读取、解析一次。
type srcCache struct {
	root     string              // canonical root；空串表示不读取库内文件
	path2Src map[string]*srcFile // 值为 nil 表示不可读
}

func newSrcCache(root string) *srcCache {
	c := &srcCache{path2Src: map[string]*srcFile{}}
	if root != "" {
		if canon, err := filepath.EvalSymlinks(root); err == nil {
			c.root = canon
		}
	}
	return c
}

func (c *srcCache) get(rel string) *srcFile {
	key := filepath.ToSlash(filepath.Clean(rel))
	sf, ok := c.path2Src[key]
	if !ok {
		sf = loadSrcFile(c.root, key)
		c.path2Src[key] = sf
	}
	return sf
}

// usageOf 标注库内引用的用法。文件不可读或解析失败时整文件归 read；坐标落不到标识符时省略。
func (c *srcCache) usageOf(loc Location, targetKind string) string {
	sf := c.get(loc.Path)
	if sf == nil || sf.file == nil {
		return usageRead
	}
	site, ok := sf.identAt(loc.Line, loc.Character)
	if !ok {
		return ""
	}
	return usageOfIdent(site, targetKind)
}

// loadSrcFile 经 openSource 的禁锢路径读取库内文件一次，同时产出预览行、生成文件标记与 AST。
// 预览与分类均为辅助信息：越界、非 regular、过大或二进制等任何读取失败都返回 nil，不影响跳转结果。
func loadSrcFile(root, rel string) *srcFile {
	if root == "" {
		return nil
	}
	f, _, _, err := openSource(root, rel)
	if err != nil {
		return nil
	}
	defer func() {
		if err := f.Close(); err != nil {
			log.Printf("lsp: close source %s: %v", rel, err)
		}
	}()
	raw, err := readBounded(f, diffreview.FileEditMaxBytes)
	if err != nil || diffreview.IsBinaryBytes(raw) {
		return nil
	}
	return parseSrcFile(rel, normalizeSource(raw))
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

// requestLocations 发送 definition/references/implementation 请求，结果按 Location | Location[] | null 解码。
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

// previewText 取整行去首尾空白后的文本，超过 previewRunes 个字符时保留前 previewRunes-1 个并以省略号结尾。
func previewText(line string) string {
	text := strings.TrimSpace(line)
	if utf8.RuneCountInString(text) <= previewRunes {
		return text
	}
	return string([]rune(text)[:previewRunes-1]) + "…"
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
