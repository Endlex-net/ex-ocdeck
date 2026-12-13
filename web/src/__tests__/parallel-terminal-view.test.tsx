// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { TerminalView } from '../terminal/TerminalView';
import { cancelTerminalFocusForTask, requestTerminalFocus } from '../terminal/focus-request';
import { MOBILE_CAPS_KEY, MOBILE_MODE_KEY } from '../terminal/preferences';
import { mount as mountRaw, rerender, stubMatchMedia } from './cm-test-env';
import { stubStorage } from './dom-test-utils';

/* ======== 并行栏 TerminalView 契约（parallel-orchestration-console tasks 2.4–2.6）========
 * 真实 TermSession + 真实 TerminalView，仅 mock 底层（xterm / WebSocket / 锁控制器 / 手势层）。
 * - connectionEpoch：AI→AI 重接替换 WS，xterm 身份不变，不额外聚焦/解锁；
 * - navigationFocusEnabled=false：不订阅/消费全局导航焦点请求，callback 身份变化不重建会话；
 * - suppressTakeoverOverlay：仅隐藏 replaced 内置覆盖层，其他覆盖层不变；
 * - auth_ok 回锁：锁能力启用时先 lock/blur 再 connected（既有契约，重接同样适用）。 */

const h = vi.hoisted(() => {
  const log: string[] = [];
  const terms: FakeTerm[] = [];
  const wsInstances: FakeWS[] = [];
  const lockCbs = new Set<(locked: boolean) => void>();
  const lockCtl = {
    locked: false,
    lock: vi.fn(() => {
      lockCtl.locked = true;
      log.push('lock');
      for (const cb of lockCbs) cb(true);
    }),
    unlock: vi.fn(() => {
      lockCtl.locked = false;
      for (const cb of lockCbs) cb(false);
    }),
    isLocked: vi.fn(() => lockCtl.locked),
    onChange: vi.fn((cb: (locked: boolean) => void) => {
      lockCbs.add(cb);
      return () => lockCbs.delete(cb);
    }),
    dispose: vi.fn(),
    overlay: {} as HTMLElement,
  };
  class FakeTerm {
    textarea: HTMLTextAreaElement | undefined;
    loadAddon = vi.fn();
    open = vi.fn((host: HTMLElement) => {
      const ta = document.createElement('textarea');
      host.appendChild(ta);
      this.textarea = ta;
    });
    onData = vi.fn();
    onBinary = vi.fn();
    write = vi.fn();
    dispose = vi.fn();
    input = vi.fn();
    refresh = vi.fn();
    focus = vi.fn();
    blur = vi.fn(() => {
      log.push('blur');
    });
    cols = 80;
    rows = 24;
    element = null;
    options: Record<string, unknown> = {};
    parser = { registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })) };
    attachCustomKeyEventHandler = vi.fn();
    constructor() {
      terms.push(this);
    }
  }
  class FakeWS {
    onopen: (() => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onclose: ((ev: CloseEvent) => void) | null = null;
    onerror: (() => void) | null = null;
    readyState = 1;
    binaryType = 'arraybuffer';
    send = vi.fn();
    close = vi.fn();
    constructor() {
      wsInstances.push(this);
    }
  }
  return { log, terms, wsInstances, lockCtl, FakeTerm, FakeWS };
});

vi.mock('@xterm/xterm', () => ({ Terminal: h.FakeTerm }));
// WebGL 在 jsdom 不可用：构造即抛 → 会话回退 DOM renderer（与既有 terminal-fonts-session 同款）
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    constructor() {
      throw new Error('WebGL unavailable');
    }
  },
}));
vi.mock('../terminal/lock', () => ({ createLockController: vi.fn(() => h.lockCtl) }));
vi.mock('../terminal/touch-gestures', () => ({
  attachTouchGestures: vi.fn(() => ({ rebind: vi.fn(), dispose: vi.fn() })),
}));

const { store } = stubStorage();
const CONN_ID = '0f1e2d3c-4b5a-4968-8778-6a5b4c3d2e1f';
const LOCK_ON_CAPS = JSON.stringify({ version: 1, lock: true, gestures: true, keyboardAvoid: true });

// 失败用例不会走到末尾的 unmount：挂载即登记，afterEach 兜底卸载，避免残留订阅污染后续用例。
const mounted: Array<() => void> = [];
function mount(ui: ReactNode) {
  const v = mountRaw(ui);
  let done = false;
  const unmount = () => {
    if (done) return;
    done = true;
    v.unmount();
  };
  mounted.push(unmount);
  return { ...v, unmount };
}

function open(i: number) {
  act(() => h.wsInstances[i].onopen?.());
}
function authOk(i: number) {
  act(() => h.wsInstances[i].onmessage?.({ data: JSON.stringify({ type: 'auth_ok', connId: CONN_ID }) } as MessageEvent));
}
function closeWs(i: number, code: number) {
  act(() => h.wsInstances[i].onclose?.(new CloseEvent('close', { code })));
}
function buttonByText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === text);
}

beforeEach(() => {
  vi.clearAllMocks();
  stubMatchMedia(false);
  vi.stubGlobal('WebSocket', h.FakeWS);
  h.log.length = 0;
  h.terms.length = 0;
  h.wsInstances.length = 0;
  h.lockCtl.locked = false;
});

afterEach(() => {
  while (mounted.length) mounted.pop()!();
  vi.unstubAllGlobals();
  cancelTerminalFocusForTask('t1');
});

describe('connectionEpoch：AI→AI 重接（同一 xterm，替换 WS）', () => {
  it('active 会话 epoch 变化：替换 WS/连接，xterm 身份保持，不额外聚焦', () => {
    const v = mount(<TerminalView wsPath="/ws/terminal/t1" active />);
    open(0);
    authOk(0);
    expect(h.terms).toHaveLength(1);
    expect(h.wsInstances).toHaveLength(1);

    rerender(v.root, <TerminalView wsPath="/ws/terminal/t1" active connectionEpoch={1} />);
    expect(h.terms).toHaveLength(1); // xterm 实例不重建
    expect(h.wsInstances).toHaveLength(2); // 替换为新 WS（新 connId 来源）
    expect(h.wsInstances[0].close).toHaveBeenCalled();

    open(1);
    expect(h.wsInstances[1].send).toHaveBeenCalledWith(expect.stringContaining('"type":"auth"'));
    authOk(1);
    expect(h.terms[0].focus).not.toHaveBeenCalled();
    expect(h.lockCtl.unlock).not.toHaveBeenCalled();
    v.unmount();
  });

  it('inactive 会话 epoch 变化：不建立新连接', () => {
    const v = mount(<TerminalView wsPath="/ws/terminal/t1" active />);
    open(0);
    authOk(0);
    rerender(v.root, <TerminalView wsPath="/ws/terminal/t1" active={false} connectionEpoch={0} />);
    rerender(v.root, <TerminalView wsPath="/ws/terminal/t1" active={false} connectionEpoch={1} />);
    expect(h.terms).toHaveLength(1);
    expect(h.wsInstances).toHaveLength(1);
    v.unmount();
  });

  it('callback 身份与 navigationFocusEnabled 变化不重建 TermSession', () => {
    const v = mount(<TerminalView wsPath="/ws/terminal/t1" active onState={() => {}} />);
    rerender(
      v.root,
      <TerminalView
        wsPath="/ws/terminal/t1"
        active
        connectionEpoch={0}
        navigationFocusEnabled={false}
        onState={() => {}}
      />,
    );
    expect(h.terms).toHaveLength(1);
    expect(h.terms[0].dispose).not.toHaveBeenCalled();
    v.unmount();
  });
});

describe('auth_ok 回锁（锁能力启用时先 lock/blur 再 connected）', () => {
  it('首次连接与 epoch 重接均先回锁再暴露 connected；未解锁前不得泄漏 connected', () => {
    store.set(MOBILE_MODE_KEY, 'on');
    store.set(MOBILE_CAPS_KEY, LOCK_ON_CAPS);
    const v = mount(
      <TerminalView wsPath="/ws/terminal/t1" active onState={(s) => h.log.push(`state:${s}`)} />,
    );
    // 构造首调按能力落地锁定（既有行为），随后进入 connecting
    expect(h.log).toEqual(['lock', 'blur', 'state:connecting']);

    h.log.length = 0;
    open(0);
    authOk(0);
    expect(h.log).toEqual(['lock', 'blur', 'state:connected']);

    // 用户手动解锁（可信手势）后 epoch 重接：新 auth_ok 必须再次回锁
    const unlockBtn = v.container.querySelector<HTMLButtonElement>('.terminal-lock-button');
    expect(unlockBtn?.textContent).toContain('锁定中');
    act(() => unlockBtn!.click());
    expect(h.lockCtl.locked).toBe(false);
    const focusBefore = h.terms[0].focus.mock.calls.length;

    rerender(
      v.root,
      <TerminalView wsPath="/ws/terminal/t1" active connectionEpoch={1} onState={(s) => h.log.push(`state:${s}`)} />,
    );
    h.log.length = 0;
    open(1);
    authOk(1);
    expect(h.log).toEqual(['lock', 'blur', 'state:connected']);
    expect(h.lockCtl.locked).toBe(true);
    // 重接本身不增加焦点调用（解锁按钮手势那一次不计）
    expect(h.terms[0].focus.mock.calls.length).toBe(focusBefore);
    v.unmount();
  });

  it('锁能力关闭（auto/非粗指针）时重接不新增锁定或 blur', () => {
    const v = mount(
      <TerminalView wsPath="/ws/terminal/t1" active onState={(s) => h.log.push(`state:${s}`)} />,
    );
    h.log.length = 0;
    open(0);
    authOk(0);
    rerender(
      v.root,
      <TerminalView wsPath="/ws/terminal/t1" active connectionEpoch={1} onState={(s) => h.log.push(`state:${s}`)} />,
    );
    h.log.length = 0;
    open(1);
    authOk(1);
    expect(h.log).toEqual(['state:connected']);
    expect(h.lockCtl.lock).not.toHaveBeenCalled();
    v.unmount();
  });
});

describe('navigationFocusEnabled：并行栏不消费全局导航焦点请求', () => {
  it('navigationFocusEnabled=false：待消费的全局请求连接后不聚焦', () => {
    const v = mount(<TerminalView wsPath="/ws/terminal/t1" active navigationFocusEnabled={false} />);
    requestTerminalFocus('t1');
    open(0);
    authOk(0);
    expect(h.terms[0].focus).not.toHaveBeenCalled();
    v.unmount();
  });

  it('默认（true）保持既有导航焦点：同一请求连接后聚焦一次（对照组）', () => {
    const v = mount(<TerminalView wsPath="/ws/terminal/t1" active />);
    requestTerminalFocus('t1');
    open(0);
    authOk(0);
    expect(h.terms[0].focus).toHaveBeenCalledTimes(1);
    v.unmount();
  });
});

describe('suppressTakeoverOverlay：仅隐藏 replaced 内置覆盖层', () => {
  it('默认 replaced 显示内置覆盖层与「接管」按钮', () => {
    const v = mount(<TerminalView wsPath="/ws/terminal/t1" active />);
    open(0);
    authOk(0);
    closeWs(0, 4009);
    expect(v.container.querySelector('.terminal-overlay')).not.toBeNull();
    expect(buttonByText(v.container, '接管')).toBeDefined();
    v.unmount();
  });

  it('suppressTakeoverOverlay=true：replaced 不渲染内置覆盖层与接管按钮', () => {
    const v = mount(<TerminalView wsPath="/ws/terminal/t1" active suppressTakeoverOverlay />);
    open(0);
    authOk(0);
    closeWs(0, 4009);
    expect(v.container.querySelector('.terminal-overlay')).toBeNull();
    expect(buttonByText(v.container, '接管')).toBeUndefined();
    v.unmount();
  });

  it('suppressTakeoverOverlay=true：其他覆盖层（closed 重新连接）不受影响', () => {
    const v = mount(<TerminalView wsPath="/ws/terminal/t1" active suppressTakeoverOverlay />);
    open(0);
    authOk(0);
    closeWs(0, 1000);
    expect(v.container.querySelector('.terminal-overlay')).not.toBeNull();
    expect(buttonByText(v.container, '重新连接')).toBeDefined();
    v.unmount();
  });
});
