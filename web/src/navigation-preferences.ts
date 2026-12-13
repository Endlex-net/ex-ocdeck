import { useSyncExternalStore } from 'react';

/* 导航菜单偏好：「并行工作区」入口是否露出（侧边栏 + 窄屏顶栏）。
 * 仅 '0' 视为隐藏，其余（缺省 / 非法值 / 读取异常）按可见处理，读取不改写存储。
 * 跨组件（AppShell、设置页）与跨标签页（storage 事件）经模块级订阅保持一致。 */

export const NAV_PARALLEL_VISIBLE_KEY = 'ocdeck:nav-parallel-visible';
export const NAVIGATION_PREFERENCES_CHANGED = 'ocdeck-navigation-preferences-changed';

export function loadNavigationParallelVisible(): boolean {
  try {
    return localStorage.getItem(NAV_PARALLEL_VISIBLE_KEY) !== '0';
  } catch {
    return true;
  }
}

/** 保存可见性：写 '1' / '0'；setItem 失败向上抛出、不派发事件。 */
export function saveNavigationParallelVisible(visible: boolean): void {
  localStorage.setItem(NAV_PARALLEL_VISIBLE_KEY, visible ? '1' : '0');
  window.dispatchEvent(new CustomEvent(NAVIGATION_PREFERENCES_CHANGED));
}

const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((l) => l());
}

export function subscribeNavigationPreferences(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

if (typeof window !== 'undefined') {
  window.addEventListener(NAVIGATION_PREFERENCES_CHANGED, notify);
  // key 为 null 表示 localStorage.clear()，同样需要重新读取。
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.key === NAV_PARALLEL_VISIBLE_KEY || e.key === null) notify();
  });
}

export function useNavigationParallelVisible(): boolean {
  return useSyncExternalStore(subscribeNavigationPreferences, loadNavigationParallelVisible);
}
