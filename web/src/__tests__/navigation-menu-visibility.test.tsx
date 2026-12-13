// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { App } from '../App';
import { DEFAULT_PALETTE_CONFIG } from '../components/PaletteConfigPanel';
import {
  NAV_PARALLEL_VISIBLE_KEY,
  saveNavigationParallelVisible,
} from '../navigation-preferences';
import { mount, flushUI, stubMatchMedia } from './cm-test-env';

/* ============================ 导航「并行工作区」入口可见性（AppShell 接线） ============================
 * 页面以探针替换，本测试只覆盖：入口的渲染/隐藏、直达 /parallel 仍渲染、焦点回落、无布局存储写入。 */

const env = vi.hoisted(() => ({
  narrow: false,
  parallelMounts: 0,
}));

vi.mock('../pages/ParallelWorkspacePage', async () => {
  const { useEffect } = await import('react');
  return {
    ParallelWorkspacePage: () => {
      useEffect(() => {
        env.parallelMounts += 1;
      }, []);
      return <div data-testid="parallel-page" />;
    },
  };
});

vi.mock('../pages/TaskWorkbenchPage', () => ({ TaskWorkbenchPage: () => null }));
vi.mock('../pages/CommandCenterPage', () => ({
  CommandCenterPage: () => <div data-testid="cc-page" />,
}));
vi.mock('../pages/ProjectsManagePage', () => ({ ProjectsManagePage: () => null }));
vi.mock('../components/CommandPalette', () => ({ CommandPalette: () => null }));
vi.mock('../components/ServerStatusBanner', () => ({ ServerStatusBanner: () => null }));

vi.mock('../api', () => ({
  api: {
    getNotificationConfig: vi.fn(() => Promise.reject(new Error('not configured'))),
    getPaletteConfig: vi.fn(() => Promise.resolve(DEFAULT_PALETTE_CONFIG)),
  },
  getToken: vi.fn(() => 'fake-token'),
  setToken: vi.fn(),
  UNAUTHORIZED_EVENT: 'ocdeck:unauthorized',
  ApiError: class ApiError extends Error {},
}));

vi.mock('../hooks', () => ({
  useTheme: () => ({ preference: 'system' as const, setPreference: () => {} }),
  useDiffStyle: () => ({ preference: 'github' as const, setPreference: () => {} }),
  useProjects: () => ({ projects: [], initialized: true, error: '' }),
  useMediaQuery: (q: string) => (q === '(max-width: 767px)' ? env.narrow : false),
}));

const unmounts: Array<() => void> = [];
const store = new Map<string, string>();
let savedLocalStorage: Storage | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  stubMatchMedia(false);
  env.narrow = false;
  env.parallelMounts = 0;
  window.location.hash = '#/';
  store.clear();
  savedLocalStorage = globalThis.localStorage;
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
});

afterEach(() => {
  while (unmounts.length) unmounts.pop()!();
  document.body.classList.remove('od-side-collapsed', 'od-workbench-zen');
  (globalThis as { localStorage: Storage }).localStorage = savedLocalStorage!;
});

async function renderApp(hash: string) {
  window.location.hash = hash;
  const utils = mount(<App />);
  unmounts.push(utils.unmount);
  await flushUI();
  return utils;
}

/** 模拟另一标签页写入：更新存储并派发 storage 事件。 */
function crossTabSet(value: string) {
  store.set(NAV_PARALLEL_VISIBLE_KEY, value);
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: NAV_PARALLEL_VISIBLE_KEY, newValue: value }));
  });
}

const navLinks = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLAnchorElement>('[data-od-id="global-nav"] > a.od-nav-item'));
const parallelLink = (container: HTMLElement) =>
  container.querySelector<HTMLAnchorElement>('[data-od-id="global-nav"] a[href="#/parallel"]');

describe('导航并行工作区入口：默认可见', () => {
  it('桌面与窄屏均渲染入口，位于指挥中心之后', async () => {
    const { container } = await renderApp('#/');
    const links = navLinks(container);
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['#/', '#/parallel', '#/projects', '#/configs']);

    env.narrow = true;
    const narrow = await renderApp('#/');
    expect(parallelLink(narrow.container)).not.toBeNull();
  });
});

describe('导航并行工作区入口：隐藏', () => {
  it('存储为 0 时桌面与窄屏均不渲染入口，指挥中心保留', async () => {
    store.set(NAV_PARALLEL_VISIBLE_KEY, '0');
    const { container } = await renderApp('#/');
    expect(parallelLink(container)).toBeNull();
    expect(navLinks(container)[0].getAttribute('href')).toBe('#/');

    env.narrow = true;
    const narrow = await renderApp('#/projects');
    expect(parallelLink(narrow.container)).toBeNull();
  });

  it('直达 #/parallel 仍渲染并行页，但不出现在导航中且不写入布局存储', async () => {
    store.set(NAV_PARALLEL_VISIBLE_KEY, '0');
    const setSpy = vi.spyOn(globalThis.localStorage, 'setItem');
    const { container } = await renderApp('#/parallel');
    expect(container.querySelector('[data-testid="parallel-page"]')).not.toBeNull();
    expect(parallelLink(container)).toBeNull();
    expect(env.parallelMounts).toBe(1);
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('跨标签页变更即时生效：隐藏后移除入口，恢复后回到指挥中心之后', async () => {
    const { container } = await renderApp('#/');
    expect(parallelLink(container)).not.toBeNull();
    crossTabSet('0');
    await flushUI();
    expect(parallelLink(container)).toBeNull();
    crossTabSet('1');
    await flushUI();
    const links = navLinks(container);
    expect(links[1].getAttribute('href')).toBe('#/parallel');
  });

  it('同页保存（设置开关）即时更新导航', async () => {
    const { container } = await renderApp('#/');
    act(() => saveNavigationParallelVisible(false));
    await flushUI();
    expect(parallelLink(container)).toBeNull();
    act(() => saveNavigationParallelVisible(true));
    await flushUI();
    expect(parallelLink(container)).not.toBeNull();
  });

  it('入口获得焦点时被跨标签页隐藏，焦点移到指挥中心', async () => {
    const { container } = await renderApp('#/parallel');
    const link = parallelLink(container)!;
    act(() => link.focus());
    expect(document.activeElement).toBe(link);
    crossTabSet('0');
    await flushUI();
    expect(parallelLink(container)).toBeNull();
    expect(document.activeElement).toBe(navLinks(container)[0]);
  });
});
