// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { DEFAULT_PALETTE_CONFIG } from '../components/PaletteConfigPanel';
import { SettingsPage } from '../pages/SettingsPage';
import { NAV_PARALLEL_VISIBLE_KEY, NAVIGATION_PREFERENCES_CHANGED } from '../navigation-preferences';
import { resolveRoute } from '../router';
import { mount, stubMatchMedia } from './cm-test-env';

/* ============================ 设置「菜单管理」子标签（导航菜单开关） ============================
 * 真实经过 SettingsPage(menu) 渲染路径；api mock。 */

vi.mock('../api', () => ({
  api: {},
  ApiError: class ApiError extends Error {},
}));

const store = new Map<string, string>();
let savedStorage: Storage | undefined;
let changed = 0;
const countChanged = () => {
  changed++;
};
const cleanups: Array<() => void> = [];

function mountSettings(tab: 'menu' | 'appearance' | 'env' = 'menu') {
  const utils = mount(
    <SettingsPage
      tab={tab}
      paletteConfig={DEFAULT_PALETTE_CONFIG}
      paletteLoadState="ready"
      paletteLoadError=""
    />,
  );
  cleanups.push(utils.unmount);
  return utils;
}

function toggle(container: HTMLElement): HTMLInputElement {
  return container.querySelector<HTMLInputElement>('#nav-parallel-visible')!;
}

beforeEach(() => {
  store.clear();
  changed = 0;
  window.location.hash = '';
  savedStorage = globalThis.localStorage;
  (globalThis as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
  } as Storage;
  stubMatchMedia(false);
  window.addEventListener(NAVIGATION_PREFERENCES_CHANGED, countChanged);
});

afterEach(async () => {
  while (cleanups.length) {
    const unmount = cleanups.pop()!;
    await act(async () => {
      unmount();
    });
  }
  window.removeEventListener(NAVIGATION_PREFERENCES_CHANGED, countChanged);
  vi.restoreAllMocks();
  (globalThis as { localStorage: Storage }).localStorage = savedStorage!;
});

describe('设置页「菜单管理」子标签', () => {
  it('标签位于「终端外观」之后、「环境变量」之前，深链 #/configs#menu 直达', () => {
    const { container } = mountSettings();
    const labels = Array.from(container.querySelectorAll('[role="tab"]')).map((b) => b.textContent);
    expect(labels.slice(0, 3)).toEqual(['终端外观', '菜单管理', '环境变量']);
    expect(container.querySelector('#tab-menu')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('#panel-menu')).not.toBeNull();
    expect(resolveRoute('/configs#menu')).toEqual({ kind: 'page', page: 'configs', fragment: 'menu' });
  });

  it('默认（无记录）复选框勾选，label 与说明文案正确关联', () => {
    const { container } = mountSettings();
    expect(container.querySelector('h2')?.textContent).toBe('导航菜单');
    const box = toggle(container);
    expect(box.checked).toBe(true);
    const label = container.querySelector<HTMLLabelElement>('label[for="nav-parallel-visible"]');
    expect(label?.textContent).toContain('显示『并行工作区』');
    const hint = container.querySelector('#nav-parallel-visible-hint');
    expect(box.getAttribute('aria-describedby')).toBe('nav-parallel-visible-hint');
    expect(hint?.textContent).toBe(
      '仅隐藏侧边栏和窄屏顶栏中的入口；不会清除工作区布局或停止任务，仍可通过链接访问。',
    );
    expect(container.querySelector('button[type="submit"]')).toBeNull();
  });

  it('存储为 0 时复选框未勾选', () => {
    store.set(NAV_PARALLEL_VISIBLE_KEY, '0');
    const { container } = mountSettings();
    expect(toggle(container).checked).toBe(false);
  });

  it('切换写入 0/1、各派发一次事件，且不弹出错误提示', async () => {
    const { container } = mountSettings();
    await act(async () => {
      toggle(container).click();
    });
    expect(store.get(NAV_PARALLEL_VISIBLE_KEY)).toBe('0');
    expect(toggle(container).checked).toBe(false);
    expect(changed).toBe(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(async () => {
      toggle(container).click();
    });
    expect(store.get(NAV_PARALLEL_VISIBLE_KEY)).toBe('1');
    expect(toggle(container).checked).toBe(true);
    expect(changed).toBe(2);
  });

  it('写入失败：复选框不翻转、不派发事件，并显示 role=alert 错误', async () => {
    const { container } = mountSettings();
    // localStorage 为 Map 桩（beforeEach 注入），写失败直接替换其 setItem
    (globalThis.localStorage as Storage).setItem = () => {
      throw new Error('quota');
    };
    await act(async () => {
      toggle(container).click();
    });
    expect(toggle(container).checked).toBe(true);
    expect(changed).toBe(0);
    expect(store.has(NAV_PARALLEL_VISIBLE_KEY)).toBe(false);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('保存失败');
  });

  it('ArrowRight 从菜单管理切换到下一标签（环境变量），更新 hash 深链', async () => {
    const { container } = mountSettings('menu');
    const tablist = container.querySelector('[role="tablist"]')!;
    await act(async () => {
      tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(window.location.hash).toBe('#/configs#env');
  });
});
