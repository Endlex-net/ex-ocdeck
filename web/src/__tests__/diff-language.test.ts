// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { extractExtension, loadLanguage } from '../components/editor/language';

/* ============================ 扩展名提取与语言加载（tasks 4.4，design D7） ============================ */

describe('extractExtension（design D7 伪码四锚点）', () => {
  it('大小写归一：a.GO → ".go"', () => {
    expect(extractExtension('a.GO')).toBe('.go');
  });

  it('dotfile：.gitignore → ""（不当作扩展名）', () => {
    expect(extractExtension('.gitignore')).toBe('');
  });

  it('目录名含点不影响：dir.with.dot/a.ts → ".ts"', () => {
    expect(extractExtension('dir.with.dot/a.ts')).toBe('.ts');
  });

  it('末尾点：name. → ""', () => {
    expect(extractExtension('name.')).toBe('');
  });

  it('补充边界：无后缀与多点文件名', () => {
    expect(extractExtension('makefile')).toBe('');
    expect(extractExtension('archive.tar.gz')).toBe('.gz');
    expect(extractExtension('src/README.md')).toBe('.md');
  });
});

describe('loadLanguage（映射表唯一清单，动态加载）', () => {
  it('映射表内扩展名全部可加载为非空 Extension', async () => {
    const paths = [
      'a.md',
      'a.markdown',
      'a.json',
      'a.yaml',
      'a.yml',
      'a.go',
      'a.js',
      'a.jsx',
      'a.ts',
      'a.tsx',
      'a.py',
      'a.html',
      'a.css',
    ];
    for (const p of paths) {
      expect(await loadLanguage(p), p).not.toBeNull();
    }
  });

  it('markdown 渲染产出结构化高亮 token（批注 2：tok-heading/strong/emphasis/link 等）', async () => {
    const { EditorView } = await import('@codemirror/view');
    const { syntaxHighlighting } = await import('@codemirror/language');
    const { classHighlighter } = await import('@lezer/highlight');
    const lang = await loadLanguage('a.md');
    expect(lang).not.toBeNull();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new EditorView({
      parent: host,
      doc: '# 标题\n\n普通 **加粗** *斜体* [链接](https://x)\n',
      extensions: [lang!, syntaxHighlighting(classHighlighter)],
    });
    await new Promise((r) => setTimeout(r, 200));
    const classes = new Set<string>();
    host.querySelectorAll('[class*="tok-"]').forEach((el) =>
      el.classList.forEach((c) => {
        if (c.startsWith('tok-')) classes.add(c);
      }),
    );
    expect(classes.has('tok-heading')).toBe(true);
    expect(classes.has('tok-strong')).toBe(true);
    expect(classes.has('tok-emphasis')).toBe(true);
    expect(classes.has('tok-link')).toBe(true);
    view.destroy();
    host.remove();
  });

  it('Go Darcula：函数、类型、参数与局部变量按词法语义分类', async () => {
    const { EditorView } = await import('@codemirror/view');
    const { readOnlyExtensions } = await import('../components/editor/extensions');
    const lang = await loadLanguage('review_ignore_config.go');
    expect(lang).not.toBeNull();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new EditorView({
      parent: host,
      doc: `package api

func (s *Server) SetReviewIgnoreStore(store *reviewignore.Store) {
	s.reviewIgnoreCfg = store
}
func (s *Server) handleGetReviewIgnoreConfig(w http.ResponseWriter, r *http.Request) {
	writeJSONBody(w, http.StatusOK, reviewIgnoreDTO{Patterns: s.reviewIgnoreCfg.Patterns()})
}
func (s *Server) handlePutReviewIgnoreConfig(w http.ResponseWriter, r *http.Request) {
	var req reviewIgnoreDTO
	if err := decodeJSON(r, &req); err != nil { return }
	patterns, err := s.reviewIgnoreCfg.Put(req.Patterns)
	if _, err := reviewignore.Normalize(req.Patterns); err != nil {
		NewError(CodeInvalidInput, err.Error())
	}
	fn := func() *Server { return nil }
	_, _ = patterns, fn
}
func caller(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/v1/config/review-ignore", s.handleGetReviewIgnoreConfig)
	writeJSONBody()
}
`,
      extensions: [...readOnlyExtensions, lang!],
    });
    await new Promise((r) => setTimeout(r, 200));

    const declarations = [...host.querySelectorAll('.tok-definition')].map((el) => el.textContent);
    expect(declarations).toEqual([
      'SetReviewIgnoreStore',
      'handleGetReviewIgnoreConfig',
      'handlePutReviewIgnoreConfig',
      'caller',
    ]);

    const variables = [...host.querySelectorAll('.tok-variableName')];
    for (const call of ['writeJSONBody', 'HandleFunc', 'decodeJSON', 'Normalize', 'NewError', 'Put', 'Patterns', 'Error']) {
      expect(
        variables.some((el) => el.textContent === call && el.classList.contains('tok-function')),
        `${call} 调用处使用函数色`,
      ).toBe(true);
    }
    expect(
      variables.some(
        (el) => el.textContent === 'handleGetReviewIgnoreConfig' && el.classList.contains('tok-function') && !el.classList.contains('tok-definition'),
      ),
      '已声明方法作为方法值引用时也使用函数色',
    ).toBe(true);

    const typeNames = [...host.querySelectorAll('.tok-typeName')];
    for (const type of ['Server', 'Store', 'ResponseWriter', 'Request', 'ServeMux', 'reviewIgnoreDTO']) {
      expect(
        typeNames.some((el) => el.textContent === type),
        `${type} 使用类型色`,
      ).toBe(true);
    }
    for (const local of ['s', 'store', 'w', 'r', 'req', 'err', 'patterns', 'fn', 'mux']) {
      expect(
        variables.some((el) => el.textContent === local && el.classList.contains('tok-local')),
        `${local} 参数/局部变量使用斜体局部变量类`,
      ).toBe(true);
    }
    expect(
      variables
        .filter((el) => el.textContent === 'Server')
        .every((el) => el.classList.contains('tok-typeName') && !el.classList.contains('tok-definition')),
      'receiver 与匿名函数返回类型均为类型，不标函数声明',
    ).toBe(true);
    for (const constant of ['StatusOK', 'CodeInvalidInput']) {
      expect(
        variables.some((el) => el.textContent === constant && !el.classList.contains('tok-typeName')),
        `${constant} 常量不因大写开头误标类型`,
      ).toBe(true);
    }
    expect(
      variables.some(
        (el) => el.textContent === 'Patterns' && !el.classList.contains('tok-function') && !el.classList.contains('tok-typeName'),
      ),
      '字段名不继承类型或函数色',
    ).toBe(true);

    view.destroy();
    host.remove();
  });

  it('未识别扩展名返回 null（纯文本降级，不报错）', async () => {
    expect(await loadLanguage('makefile')).toBeNull();
    expect(await loadLanguage('.gitignore')).toBeNull();
    expect(await loadLanguage('data.txt')).toBeNull();
  });
});
