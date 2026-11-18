// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { TerminalView } from '../terminal/TerminalView';
import { isTabFocusTargetAllowed, nextTabFocusIntent } from '../terminal/tab-focus-intent';
import { MOBILE_CAPS_KEY, MOBILE_MODE_KEY } from '../terminal/preferences';
import { mount as mountRaw, rerender, stubMatchMedia } from './cm-test-env';
import { stubStorage } from './dom-test-utils';

/* ======== 并行栏焦点契约（parallel-orchestration-console D8，tasks 2.5）========
 * - tab-local intent 带 scope：仅匹配 [data-terminal-focus-scope] 栏内 .tabstrip 焦点可消费；
 * - 旧调用（不传 scope）行为不变；
 * - data-terminal-input-focused 只在 .terminal-host 内真实 textarea 获得/失去焦点时维护，
 *   锁/剪贴板/文件/Shell/resize 等控件不得设置它。 */

const h = vi.hoisted(() => {
  const terms: FakeTerm[] = [];
  const wsInstances: FakeWS[] = [];
  const lockCbs = new Set<(locked: boolean) => void>();
  const lockCtl = {
    locked: false,
    lock: vi.fn(() => {
      lockCtl.locked = true;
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
    blur = vi.fn();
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
  return { terms, wsInstances, lockCtl, FakeTerm, FakeWS };
});

vi.mock('@xterm/xterm', () => ({ Terminal: h.FakeTerm }));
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

function connect(i: number) {
  act(() => h.wsInstances[i].onopen?.());
  act(() =>
    h.wsInstances[i].onmessage?.({ data: JSON.stringify({ type: 'auth_ok', connId: CONN_ID }) } as MessageEvent),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  stubMatchMedia(false);
  vi.stubGlobal('WebSocket', h.FakeWS);
  h.terms.length = 0;
  h.wsInstances.length = 0;
  h.lockCtl.locked = false;
  (document.activeElement as HTMLElement | null)?.blur?.();
});

afterEach(() => {
  while (mounted.length) mounted.pop()!();
  vi.unstubAllGlobals();
});

describe('tab-local intent scope 兼容参数（tab-focus-intent）', () => {
  it('不传 scope 的 intent 不含 scope 字段（旧调用形态不变）', () => {
    const intent = nextTabFocusIntent('tui');
    expect('scope' in intent).toBe(false);
    expect(intent.target).toBe('tui');
  });

  it('带 scope 的 intent 携带 scope；未传 scope 的 isTabFocusTargetAllowed 行为不变', () => {
    expect(nextTabFocusIntent('tui', 't1').scope).toBe('t1');
    expect(isTabFocusTargetAllowed(document.body)).toBe(true);
  });

  it('scope 校验：仅匹配栏内 .tabstrip 放行；body、输入元素、栏外或他栏 tabstrip 均不放行', () => {
    const col1 = document.createElement('div');
    col1.setAttribute('data-terminal-focus-scope', 't1');
    const tab1 = document.createElement('button');
    tab1.className = 'tabstrip-btn';
    const strip1 = document.createElement('div');
    strip1.className = 'tabstrip';
    strip1.appendChild(tab1);
    col1.appendChild(strip1);
    const input1 = document.createElement('input');
    col1.appendChild(input1);

    const col2 = document.createElement('div');
    col2.setAttribute('data-terminal-focus-scope', 't2');
    const tab2 = document.createElement('button');
    const strip2 = document.createElement('div');
    strip2.className = 'tabstrip';
    strip2.appendChild(tab2);
    col2.appendChild(strip2);

    const outside = document.createElement('button');
    const outsideStrip = document.createElement('div');
    outsideStrip.className = 'tabstrip';
    outsideStrip.appendChild(outside);

    document.body.append(col1, col2, outsideStrip);
    try {
      expect(isTabFocusTargetAllowed(tab1, 't1')).toBe(true);
      expect(isTabFocusTargetAllowed(tab1, 't2')).toBe(false); // 他栏 scope 不串扰
      expect(isTabFocusTargetAllowed(tab2, 't1')).toBe(false);
      expect(isTabFocusTargetAllowed(document.body, 't1')).toBe(false); // scoped 不接受 body
      expect(isTabFocusTargetAllowed(input1, 't1')).toBe(false); // 输入元素排除优先
      expect(isTabFocusTargetAllowed(outside, 't1')).toBe(false); // 不在任何 scope 内
      expect(isTabFocusTargetAllowed(null, 't1')).toBe(false);
    } finally {
      col1.remove();
      col2.remove();
      outsideStrip.remove();
    }
  });
});

describe('scoped intent 消费（两栏同时挂载；页面只向匹配栏下发该栏 intent）', () => {
  // 与并行页 D4/D8 一致：scoped intent 仅下发给所属栏（t1），t2 栏只拿到 null。
  function Columns({ t1Intent }: { t1Intent: ReturnType<typeof nextTabFocusIntent> | null }) {
    return (
      <>
        <div data-terminal-focus-scope="t1">
          <div className="tabstrip">
            <button id="tab-t1">终端</button>
          </div>
          <TerminalView wsPath="/ws/terminal/t1" active focusIntent={t1Intent} />
        </div>
        <div data-terminal-focus-scope="t2">
          <div className="tabstrip">
            <button id="tab-t2">终端</button>
          </div>
          <TerminalView wsPath="/ws/terminal/t2" active focusIntent={null} />
        </div>
      </>
    );
  }

  it('焦点在 t1 标签上：t1 消费聚焦，t2 不受影响', () => {
    const view = mount(<Columns t1Intent={null} />);
    connect(0);
    connect(1);
    const tab1 = view.container.querySelector<HTMLButtonElement>('#tab-t1')!;
    act(() => tab1.focus());
    rerender(view.root, <Columns t1Intent={nextTabFocusIntent('tui', 't1')} />);
    expect(h.terms[0].focus).toHaveBeenCalledTimes(1);
    expect(h.terms[1].focus).not.toHaveBeenCalled();
    view.unmount();
  });

  it('焦点在 t2 标签上：scope=t1 的 intent 不聚焦 t1（不跨栏抢焦点）', () => {
    const view = mount(<Columns t1Intent={null} />);
    connect(0);
    connect(1);
    const tab2 = view.container.querySelector<HTMLButtonElement>('#tab-t2')!;
    act(() => tab2.focus());
    rerender(view.root, <Columns t1Intent={nextTabFocusIntent('tui', 't1')} />);
    expect(h.terms[0].focus).not.toHaveBeenCalled();
    expect(h.terms[1].focus).not.toHaveBeenCalled();
    view.unmount();
  });

  it('焦点在 body 上：scoped intent 不聚焦任何栏', () => {
    const view = mount(<Columns t1Intent={null} />);
    connect(0);
    connect(1);
    rerender(view.root, <Columns t1Intent={nextTabFocusIntent('tui', 't1')} />);
    expect(h.terms[0].focus).not.toHaveBeenCalled();
    expect(h.terms[1].focus).not.toHaveBeenCalled();
    view.unmount();
  });
});

describe('.terminal-host 输入焦点标记（真实 textarea，非 wrapper :focus-within）', () => {
  function hostOf(container: HTMLElement): HTMLElement {
    return container.querySelector<HTMLElement>('.terminal-host')!;
  }

  it('xterm textarea 获得焦点 → 标记；失去焦点 → 清除', () => {
    const view = mount(<TerminalView wsPath="/ws/terminal/t1" active />);
    const ta = h.terms[0].textarea!;
    act(() => ta.focus());
    expect(hostOf(view.container).hasAttribute('data-terminal-input-focused')).toBe(true);
    act(() => ta.blur());
    expect(hostOf(view.container).hasAttribute('data-terminal-input-focused')).toBe(false);
    view.unmount();
  });

  it('wrapper 本身不设置标记（不使用 wrapper-wide 状态）', () => {
    const view = mount(<TerminalView wsPath="/ws/terminal/t1" active />);
    act(() => h.terms[0].textarea!.focus());
    expect(view.container.querySelector('.terminal-wrap')!.hasAttribute('data-terminal-input-focused')).toBe(false);
    view.unmount();
  });

  it('host 内非 textarea 控件获得焦点不设置标记', () => {
    const view = mount(<TerminalView wsPath="/ws/terminal/t1" active />);
    const btn = document.createElement('button');
    hostOf(view.container).appendChild(btn);
    act(() => btn.focus());
    expect(hostOf(view.container).hasAttribute('data-terminal-input-focused')).toBe(false);
    view.unmount();
  });

  it('锁定按钮（wrapper 内、host 外）获得焦点不设置标记', () => {
    store.set(MOBILE_MODE_KEY, 'on');
    store.set(MOBILE_CAPS_KEY, LOCK_ON_CAPS);
    const view = mount(<TerminalView wsPath="/ws/terminal/t1" active />);
    const lockBtn = view.container.querySelector<HTMLButtonElement>('.terminal-lock-button')!;
    expect(lockBtn).not.toBeNull();
    act(() => lockBtn.focus());
    expect(hostOf(view.container).hasAttribute('data-terminal-input-focused')).toBe(false);
    view.unmount();
  });

  it('实例替换（wsPath 变化）时清除残留标记', () => {
    const view = mount(<TerminalView wsPath="/ws/terminal/t1" active />);
    act(() => h.terms[0].textarea!.focus());
    expect(hostOf(view.container).hasAttribute('data-terminal-input-focused')).toBe(true);
    rerender(view.root, <TerminalView wsPath="/ws/terminal/shell/s1" active />);
    expect(hostOf(view.container).hasAttribute('data-terminal-input-focused')).toBe(false);
    view.unmount();
  });
});
