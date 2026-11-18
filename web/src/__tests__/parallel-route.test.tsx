// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { resolveRoute } from '../router';
import { App } from '../App';
import { DEFAULT_PALETTE_CONFIG } from '../components/PaletteConfigPanel';
import { PALETTE_CONFIG_CHANGED_EVENT } from '../palette-focus';
import { mount, flushUI, stubMatchMedia } from './cm-test-env';

/* ============================ 并行工作区路由 / 壳层接线 ============================
 * ParallelWorkspacePage 与任务工作台以探针替换，本测试只覆盖路由分发、导航入口、
 * fullbleed 判定与离页生命周期，不依赖并行页自身实现。 */

const env = vi.hoisted(() => ({
  narrow: false,
  parallelMounts: 0,
  workbenchMounts: 0,
  workbenchUnmounts: 0,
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

vi.mock('../pages/TaskWorkbenchPage', async () => {
  const { useEffect } = await import('react');
  return {
    TaskWorkbenchPage: () => {
      useEffect(() => {
        env.workbenchMounts += 1;
        return () => {
          env.workbenchUnmounts += 1;
        };
      }, []);
      return <div data-testid="workbench-page" />;
    },
  };
});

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
let savedLocalStorage: Storage | undefined;
const store = new Map<string, string>();

beforeEach(() => {
  vi.clearAllMocks();
  stubMatchMedia(false);
  env.narrow = false;
  env.parallelMounts = 0;
  env.workbenchMounts = 0;
  env.workbenchUnmounts = 0;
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
  if (savedLocalStorage === undefined) {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  } else {
    (globalThis as { localStorage: Storage }).localStorage = savedLocalStorage;
  }
});

async function renderApp(hash: string) {
  window.location.hash = hash;
  const utils = mount(<App />);
  unmounts.push(utils.unmount);
  await flushUI();
  return utils;
}

function go(hash: string) {
  act(() => {
    window.location.hash = hash;
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });
}

describe('路由解析：#/parallel 与既有分支', () => {
  it('#/parallel 返回独立 parallel 页面，不回退 home', () => {
    expect(resolveRoute('/parallel')).toEqual({ kind: 'page', page: 'parallel', fragment: undefined });
  });

  it('旧路由重定向顺序不变', () => {
    expect(resolveRoute('/active')).toEqual({ kind: 'redirect', target: '/' });
    expect(resolveRoute('/ai-config')).toEqual({ kind: 'redirect', target: '/configs#ai' });
    expect(resolveRoute('/project/abc')).toEqual({ kind: 'redirect', target: '/projects#abc' });
  });

  it('设置 branch-prefix 子标签仍被识别，未知 tab 回退 appearance', () => {
    expect(resolveRoute('/configs#branch-prefix')).toEqual({
      kind: 'page',
      page: 'configs',
      fragment: 'branch-prefix',
    });
    expect(resolveRoute('/configs#foobar')).toEqual({ kind: 'page', page: 'configs', fragment: 'appearance' });
  });

  it('未知路径仍回退 home', () => {
    expect(resolveRoute('/no-such-page')).toEqual({ kind: 'page', page: 'home', fragment: undefined });
  });
});

describe('App 页面分发', () => {
  it('#/parallel 渲染并行工作区而非指挥中心', async () => {
    const { container } = await renderApp('#/parallel');
    expect(container.querySelector('[data-testid="parallel-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="cc-page"]')).toBeNull();
    expect(env.parallelMounts).toBe(1);
  });

  it('旧 #/active 重定向到指挥中心，不进入并行页', async () => {
    const { container } = await renderApp('#/active');
    expect(window.location.hash).toBe('#/');
    expect(container.querySelector('[data-testid="cc-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="parallel-page"]')).toBeNull();
  });

  it('无任务式 remount key：同一并行页内 App 重渲染不重挂载', async () => {
    const { container } = await renderApp('#/parallel');
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PALETTE_CONFIG_CHANGED_EVENT, {
          detail: { ...DEFAULT_PALETTE_CONFIG, matchMode: 'exact' },
        }),
      );
    });
    await flushUI();
    expect(container.querySelector('[data-testid="parallel-page"]')).not.toBeNull();
    expect(env.parallelMounts).toBe(1);
  });

  it('并行页与指挥中心互切时各自重新挂载，不残留', async () => {
    const { container } = await renderApp('#/parallel');
    go('#/');
    await flushUI();
    expect(container.querySelector('[data-testid="parallel-page"]')).toBeNull();
    expect(container.querySelector('[data-testid="cc-page"]')).not.toBeNull();
    go('#/parallel');
    await flushUI();
    expect(env.parallelMounts).toBe(2);
  });

  it('任务工作台离开到并行页即卸载，返回任务页为全新挂载（Zen 不继承）', async () => {
    await renderApp('#/task/t1');
    expect(env.workbenchMounts).toBe(1);
    go('#/parallel');
    await flushUI();
    expect(env.workbenchUnmounts).toBe(1);
    expect(document.body.classList.contains('od-workbench-zen')).toBe(false);
    go('#/task/t1');
    await flushUI();
    expect(env.workbenchMounts).toBe(2);
  });
});

describe('AppShell 导航与布局', () => {
  it('全局导航在指挥中心之后提供并行工作区入口，aria-current 随路由切换', async () => {
    const { container } = await renderApp('#/parallel');
    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('[data-od-id="global-nav"] > a.od-nav-item'));
    expect(links[0].getAttribute('href')).toBe('#/');
    expect(links[1].getAttribute('href')).toBe('#/parallel');
    expect(links[1].textContent).toContain('并行工作区');
    expect(links[1].getAttribute('aria-current')).toBe('page');
    expect(links[0].getAttribute('aria-current')).toBeNull();

    go('#/');
    await flushUI();
    expect(links[1].getAttribute('aria-current')).toBeNull();
    expect(links[0].getAttribute('aria-current')).toBe('page');
  });

  it('窄屏（≤767px）顶栏导航同样包含并行工作区入口', async () => {
    env.narrow = true;
    const { container } = await renderApp('#/');
    const entry = container.querySelector<HTMLAnchorElement>('[data-od-id="global-nav"] a[href="#/parallel"]');
    expect(entry).not.toBeNull();
    expect(entry!.textContent).toContain('并行工作区');
  });

  it('fullbleed 仅对 task 与 parallel 生效', async () => {
    const { container } = await renderApp('#/');
    const content = () => container.querySelector('.od-content');
    expect(content()!.classList.contains('od-content-fullbleed')).toBe(false);
    go('#/parallel');
    await flushUI();
    expect(content()!.classList.contains('od-content-fullbleed')).toBe(true);
    go('#/projects');
    await flushUI();
    expect(content()!.classList.contains('od-content-fullbleed')).toBe(false);
    go('#/task/t1');
    await flushUI();
    expect(content()!.classList.contains('od-content-fullbleed')).toBe(true);
  });

  it('进入并行页不修改侧栏折叠与宽度偏好，且无 Zen 状态', async () => {
    localStorage.setItem('ocdeck:side-collapsed', '1');
    localStorage.setItem('ocdeck:sidebar-width', '300');
    const { container } = await renderApp('#/');
    go('#/parallel');
    await flushUI();
    expect(document.body.classList.contains('od-side-collapsed')).toBe(true);
    expect(document.body.classList.contains('od-workbench-zen')).toBe(false);
    expect((container.querySelector('.od-shell') as HTMLElement).style.getPropertyValue('--sidebar-w')).toBe('300px');
    expect(localStorage.getItem('ocdeck:side-collapsed')).toBe('1');
    expect(localStorage.getItem('ocdeck:sidebar-width')).toBe('300');
  });
});
