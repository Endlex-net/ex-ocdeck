import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { FileTypeIcon, fileIconKind, FolderTreeIcon } from '../file-icons';

describe('Review 文件类型图标', () => {
  it('按特殊文件名、Go 测试后缀和扩展名映射', () => {
    expect(fileIconKind('main.go')).toBe('go');
    expect(fileIconKind('internal/api/main_test.go')).toBe('go-test');
    expect(fileIconKind('go.mod')).toBe('go-mod');
    expect(fileIconKind('go.sum')).toBe('go-sum');
    expect(fileIconKind('README.md')).toBe('markdown');
    expect(fileIconKind('package.json')).toBe('json');
    expect(fileIconKind('a.yaml')).toBe('yaml');
    expect(fileIconKind('a.yml')).toBe('yaml');
    expect(fileIconKind('query.sql')).toBe('sql');
    expect(fileIconKind('a.ts')).toBe('typescript');
    expect(fileIconKind('A.TSX')).toBe('typescript');
    expect(fileIconKind('a.css')).toBe('css');
    expect(fileIconKind('index.html')).toBe('html');
    expect(fileIconKind('Cargo.toml')).toBe('toml');
    expect(fileIconKind('Makefile')).toBe('file');
  });

  it('Go 测试图标带红色角标，所有图标均装饰性隐藏', () => {
    const go = renderToStaticMarkup(<FileTypeIcon path="main.go" />);
    const test = renderToStaticMarkup(<FileTypeIcon path="main_test.go" />);
    expect(go).toContain('data-file-icon="go"');
    expect(go).not.toContain('#E5534B');
    expect(test).toContain('data-file-icon="go-test"');
    expect(test).toContain('#E5534B');
    expect(test).toContain('aria-hidden="true"');
  });

  it('文件夹使用同一装饰性图标组件', () => {
    const folder = renderToStaticMarkup(<FolderTreeIcon />);
    expect(folder).toContain('data-file-icon="folder"');
    expect(folder).toContain('aria-hidden="true"');
  });
});
