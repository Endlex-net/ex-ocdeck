// Package reviewignore 提供文件屏蔽规则（docs/review-centric-refactor-contract.md §2.5.2，gitignore 子集）：
// 纯字符串匹配器（零 git 调用）、逐行规范化校验，以及全局配置存储（store.go）。
//   - `*` 段内任意字符，`?` 段内单字符，`[abc]` 字符类，均不跨 `/`；`**` 整段出现时跨目录；
//   - 不含 `/` 的模式匹配任意层级目录下的 basename；含 `/` 的模式（可带前导 `/`）相对仓库根匹配。
//
// 注意 path.Match 不支持 `**`，故按段递归匹配。
package reviewignore

import (
	"errors"
	"fmt"
	"path"
	"strings"
)

const (
	MaxPatterns   = 200
	MaxPatternLen = 256
)

// rule 为单条已校验规则。basename=true 时 segs 仅一段，匹配文件 basename。
type rule struct {
	segs     []string
	basename bool
}

// Matcher 为规则集的编译结果；零值不屏蔽任何路径。
type Matcher struct {
	rules []rule
}

// Compile 校验规则行并编译。调用方负责去除首尾空白、空行与 # 注释行；
// 非法模式返回 error（写入路径映射为 invalid_input）。
func Compile(patterns []string) (Matcher, error) {
	rules := make([]rule, 0, len(patterns))
	for _, p := range patterns {
		r, err := parse(p)
		if err != nil {
			return Matcher{}, err
		}
		rules = append(rules, r)
	}
	return Matcher{rules: rules}, nil
}

func parse(p string) (rule, error) {
	if p == "" || len(p) > MaxPatternLen {
		return rule{}, fmt.Errorf("review-ignore pattern %q: must be 1..%d characters", p, MaxPatternLen)
	}
	// 根锚定以原始模式判定：前导 `/` 也算含斜杠，故 `/foo` 只匹配仓库根 foo。
	r := rule{basename: !strings.Contains(p, "/")}
	r.segs = strings.Split(strings.TrimPrefix(p, "/"), "/")
	for _, seg := range r.segs {
		if seg == "" {
			return rule{}, fmt.Errorf("review-ignore pattern %q: empty path segment", p)
		}
		if _, err := path.Match(seg, ""); err != nil {
			return rule{}, fmt.Errorf("review-ignore pattern %q: %w", p, err)
		}
	}
	return r, nil
}

// Normalize 将用户输入的逐行文本规范化：去首尾空白，丢弃空行与 # 注释行，
// 去重保序，并校验条数与单条语法。
func Normalize(lines []string) ([]string, error) {
	seenSet := make(map[string]struct{}, len(lines))
	out := make([]string, 0, len(lines))
	for _, raw := range lines {
		p := strings.TrimSpace(raw)
		if p == "" || strings.HasPrefix(p, "#") {
			continue
		}
		if _, dup := seenSet[p]; dup {
			continue
		}
		if _, err := parse(p); err != nil {
			return nil, err
		}
		seenSet[p] = struct{}{}
		out = append(out, p)
	}
	if len(out) > MaxPatterns {
		return nil, errors.New("review-ignore: too many patterns")
	}
	return out, nil
}

// Ignored 判定仓库相对路径 p（斜杠分隔）是否命中任一规则。
func (m Matcher) Ignored(p string) bool {
	if len(m.rules) == 0 {
		return false
	}
	segs := strings.Split(p, "/")
	base := segs[len(segs)-1]
	for _, r := range m.rules {
		if r.basename {
			// 模式语法已在编译期确认，path.Match 的 error 仅为 ErrBadPattern，此处不可达。
			if ok, err := path.Match(r.segs[0], base); err == nil && ok {
				return true
			}
			continue
		}
		if matchSegs(r.segs, segs) {
			return true
		}
	}
	return false
}

// matchSegs 按路径段递归匹配；`**` 段可吞掉零到多个路径段。
func matchSegs(pat, segs []string) bool {
	if len(pat) == 0 {
		return len(segs) == 0
	}
	if pat[0] == "**" {
		for i := 0; i <= len(segs); i++ {
			if matchSegs(pat[1:], segs[i:]) {
				return true
			}
		}
		return false
	}
	if len(segs) == 0 {
		return false
	}
	ok, err := path.Match(pat[0], segs[0])
	return err == nil && ok && matchSegs(pat[1:], segs[1:])
}
