// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  NAV_PARALLEL_VISIBLE_KEY,
  NAVIGATION_PREFERENCES_CHANGED,
  loadNavigationParallelVisible,
  saveNavigationParallelVisible,
  subscribeNavigationPreferences,
} from '../navigation-preferences';

/* ============================ 导航菜单偏好（并行工作区入口可见性） ============================
 * 存储键 ocdeck:nav-parallel-visible：'1' 可见 / '0' 隐藏；缺省、非法值、读取异常均按可见，且不改写存储。
 * localStorage 为 Map 桩（与同目录其他设置测试一致）。 */

const store = new Map<string, string>();
let savedStorage: Storage | undefined;
let changed = 0;
const countChanged = () => {
  changed++;
};

function stubStorage(over: Partial<Storage> = {}) {
  (globalThis as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
    ...over,
  } as Storage;
}

beforeEach(() => {
  store.clear();
  changed = 0;
  savedStorage = globalThis.localStorage;
  stubStorage();
  window.addEventListener(NAVIGATION_PREFERENCES_CHANGED, countChanged);
});

afterEach(() => {
  window.removeEventListener(NAVIGATION_PREFERENCES_CHANGED, countChanged);
  vi.restoreAllMocks();
  (globalThis as { localStorage: Storage }).localStorage = savedStorage!;
});

describe('导航菜单偏好读取', () => {
  it('缺省（无记录）默认可见，且不写入存储', () => {
    const setItem = vi.fn();
    stubStorage({ setItem });
    expect(loadNavigationParallelVisible()).toBe(true);
    expect(setItem).not.toHaveBeenCalled();
    expect(store.has(NAV_PARALLEL_VISIBLE_KEY)).toBe(false);
  });

  it("'1' 为可见，'0' 为隐藏", () => {
    store.set(NAV_PARALLEL_VISIBLE_KEY, '1');
    expect(loadNavigationParallelVisible()).toBe(true);
    store.set(NAV_PARALLEL_VISIBLE_KEY, '0');
    expect(loadNavigationParallelVisible()).toBe(false);
  });

  it('非法值按可见处理，且读取不改写存储', () => {
    const setItem = vi.fn();
    stubStorage({ setItem });
    for (const raw of ['', 'false', 'yes', ' 0']) {
      store.set(NAV_PARALLEL_VISIBLE_KEY, raw);
      expect(loadNavigationParallelVisible()).toBe(true);
      expect(store.get(NAV_PARALLEL_VISIBLE_KEY)).toBe(raw);
    }
    expect(setItem).not.toHaveBeenCalled();
  });

  it('读取异常按可见处理，且不写入存储', () => {
    const setItem = vi.fn();
    stubStorage({
      getItem: () => {
        throw new Error('denied');
      },
      setItem,
    });
    expect(loadNavigationParallelVisible()).toBe(true);
    expect(setItem).not.toHaveBeenCalled();
  });
});

describe('导航菜单偏好保存', () => {
  it('隐藏写 0、显示写 1，并各派发恰好一次变更事件', () => {
    saveNavigationParallelVisible(false);
    expect(store.get(NAV_PARALLEL_VISIBLE_KEY)).toBe('0');
    expect(changed).toBe(1);
    saveNavigationParallelVisible(true);
    expect(store.get(NAV_PARALLEL_VISIBLE_KEY)).toBe('1');
    expect(changed).toBe(2);
  });

  it('写入失败向上抛出，不派发事件，存储不变', () => {
    store.set(NAV_PARALLEL_VISIBLE_KEY, '1');
    stubStorage({
      setItem: () => {
        throw new Error('quota');
      },
    });
    expect(() => saveNavigationParallelVisible(false)).toThrow('quota');
    expect(changed).toBe(0);
    expect(store.get(NAV_PARALLEL_VISIBLE_KEY)).toBe('1');
  });
});

describe('导航菜单偏好订阅（同页 + 跨标签页）', () => {
  it('同页保存后订阅者被通知，取消订阅后不再通知', () => {
    const cb = vi.fn();
    const unsub = subscribeNavigationPreferences(cb);
    saveNavigationParallelVisible(false);
    expect(cb).toHaveBeenCalledTimes(1);
    unsub();
    saveNavigationParallelVisible(true);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('storage 事件：本键与 clear（key 为 null）通知；其他键不通知', () => {
    const cb = vi.fn();
    const unsub = subscribeNavigationPreferences(cb);
    window.dispatchEvent(new StorageEvent('storage', { key: NAV_PARALLEL_VISIBLE_KEY, newValue: '0' }));
    expect(cb).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new StorageEvent('storage', { key: 'ocdeck:side-collapsed', newValue: '1' }));
    expect(cb).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(cb).toHaveBeenCalledTimes(2);
    unsub();
  });
});
