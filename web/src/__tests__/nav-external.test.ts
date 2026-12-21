// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildEditorUri, DEFAULT_KEY, GOLAND_KEY, VSCODE_KEY, CUSTOM_TOOLS_KEY } from '../editor-tools';
import { resolveExternalOpenUri } from '../components/nav/nav-external';

const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  key: () => null,
  get length() {
    return store.size;
  },
});
beforeEach(() => store.clear());

describe('buildEditorUri 行号参数（nav 外部 IDE 打开）', () => {
  it('vscode 带行号：去尾部 / 后追加 :N', () => {
    expect(buildEditorUri('vscode', '/Users/me/proj/a.go', null, 12)).toBe('vscode://file/Users/me/proj/a.go:12');
  });

  it('cursor 与 vscode 同构', () => {
    expect(buildEditorUri('cursor', '/Users/me/a.go', null, 3)).toBe('cursor://file/Users/me/a.go:3');
  });

  it('goland 带行号：追加 &line=N', () => {
    expect(buildEditorUri('goland', '/Users/me/a b.go', null, 7)).toBe(
      'goland://open?file=%2FUsers%2Fme%2Fa%20b.go&line=7',
    );
  });

  it('无行号或非法行号保持原行为', () => {
    expect(buildEditorUri('vscode', '/Users/me/proj/')).toBe('vscode://file/Users/me/proj/');
    expect(buildEditorUri('vscode', '/Users/me/a.go', null, 0)).toBe('vscode://file/Users/me/a.go/');
    expect(buildEditorUri('vscode', '/Users/me/a.go', null, 1.5)).toBe('vscode://file/Users/me/a.go/');
    expect(buildEditorUri('goland', '/Users/me/a.go')).toBe('goland://open?file=%2FUsers%2Fme%2Fa.go');
  });

  it('自定义模板合法时不注入行号', () => {
    expect(buildEditorUri('vscode', '/a/b.go', 'vscode://file{path}', 9)).toBe('vscode://file/a/b.go');
  });
});

describe('resolveExternalOpenUri', () => {
  it('无任何可用工具返回 null', () => {
    expect(resolveExternalOpenUri('/opt/lib/x.go', 5)).toBeNull();
  });

  it('默认内置工具带行号', () => {
    store.set(VSCODE_KEY, '1');
    store.set(DEFAULT_KEY, 'vscode');
    expect(resolveExternalOpenUri('/opt/lib/x.go', 5)).toBe('vscode://file/opt/lib/x.go:5');
  });

  it('默认为 goland 时使用 goland 形态', () => {
    store.set(GOLAND_KEY, '1');
    expect(resolveExternalOpenUri('/opt/lib/x.go', 2)).toBe('goland://open?file=%2Fopt%2Flib%2Fx.go&line=2');
  });

  it('默认为自定义工具时仅打开文件（无行号占位）', () => {
    store.set(
      CUSTOM_TOOLS_KEY,
      JSON.stringify([{ id: 'z', name: 'Zed', template: 'zed://file{path}' }]),
    );
    store.set(DEFAULT_KEY, 'custom:z');
    expect(resolveExternalOpenUri('/opt/lib/x.go', 5)).toBe('zed://file/opt/lib/x.go');
  });
});
