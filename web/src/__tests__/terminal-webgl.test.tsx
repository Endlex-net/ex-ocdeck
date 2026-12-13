// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { TermSession, type TermConnState } from '../terminal/session';
import { stubMatchMedia } from './cm-test-env';
import { stubStorage } from './dom-test-utils';

/* ======== WebGL context-loss 回退（parallel-orchestration-console D9，tasks 2.6）========
 * 真实 TermSession，mock xterm / WebglAddon（暴露 onContextLoss 监听）/ WebSocket。
 * 验收：context loss 仅 dispose 该 addon 并回落默认 renderer；不重建 xterm、不替换 WS、
 * 不转移焦点、不改变锁与连接状态；清理路径不重复 dispose。 */

const h = vi.hoisted(() => {
  const terms: FakeTerm[] = [];
  const webgls: FakeWebgl[] = [];
  const wsInstances: FakeWS[] = [];
  const flags = { webglUnavailable: false };
  class FakeTerm {
    addons: unknown[] = [];
    loadAddon = vi.fn((addon: unknown) => {
      this.addons.push(addon);
    });
    open = vi.fn();
    onData = vi.fn();
    onBinary = vi.fn();
    write = vi.fn();
    dispose = vi.fn();
    blur = vi.fn();
    focus = vi.fn();
    input = vi.fn();
    refresh = vi.fn();
    cols = 80;
    rows = 24;
    element = null;
    textarea = undefined;
    options: Record<string, unknown> = {};
    parser = { registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })) };
    attachCustomKeyEventHandler = vi.fn();
    constructor() {
      terms.push(this);
    }
  }
  class FakeWebgl {
    contextLossListeners: Array<() => void> = [];
    dispose = vi.fn();
    clearTextureAtlas = vi.fn();
    onContextLoss = vi.fn((cb: () => void) => {
      this.contextLossListeners.push(cb);
      return { dispose: vi.fn() };
    });
    constructor() {
      if (flags.webglUnavailable) throw new Error('WebGL unavailable');
      webgls.push(this);
    }
    fireContextLoss(): void {
      for (const cb of this.contextLossListeners) cb();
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
  return { terms, webgls, wsInstances, flags, FakeTerm, FakeWebgl, FakeWS };
});

vi.mock('@xterm/xterm', () => ({ Terminal: h.FakeTerm }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: h.FakeWebgl }));

stubStorage();
const CONN_ID = '0f1e2d3c-4b5a-4968-8778-6a5b4c3d2e1f';

function makeSession(states: TermConnState[]) {
  const host = document.createElement('div');
  const wrap = document.createElement('div');
  document.body.append(host, wrap);
  const session = new TermSession(host, wrap, '/ws/terminal/t1', (s) => states.push(s));
  return { session, host, wrap };
}

beforeEach(() => {
  stubMatchMedia(false);
  vi.stubGlobal('WebSocket', h.FakeWS);
  h.terms.length = 0;
  h.webgls.length = 0;
  h.wsInstances.length = 0;
  h.flags.webglUnavailable = false;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('WebGL context loss 回退（TermSession）', () => {
  it('构造即挂载 WebGL addon 并注册 onContextLoss 监听', () => {
    const states: TermConnState[] = [];
    const { session } = makeSession(states);
    expect(h.webgls).toHaveLength(1);
    expect(h.webgls[0].onContextLoss).toHaveBeenCalledTimes(1);
    expect(h.terms[0].loadAddon).toHaveBeenCalledWith(h.webgls[0]);
    session.dispose();
  });

  it('context loss：仅 dispose 该 addon，不重建 xterm、不替换 WS、不转移焦点、不改连接状态', () => {
    const states: TermConnState[] = [];
    const { session } = makeSession(states);
    session.connect();
    h.wsInstances[0].onopen?.();
    h.wsInstances[0].onmessage?.({
      data: JSON.stringify({ type: 'auth_ok', connId: CONN_ID }),
    } as MessageEvent);
    expect(states).toEqual(['connecting', 'connected']);

    h.webgls[0].fireContextLoss();

    expect(h.webgls[0].dispose).toHaveBeenCalledTimes(1);
    expect(h.terms).toHaveLength(1); // xterm 未重建
    expect(h.terms[0].dispose).not.toHaveBeenCalled();
    expect(h.wsInstances).toHaveLength(1); // WS 未替换
    expect(h.wsInstances[0].close).not.toHaveBeenCalled();
    expect(h.terms[0].focus).not.toHaveBeenCalled();
    expect(h.terms[0].blur).not.toHaveBeenCalled();
    expect(states).toEqual(['connecting', 'connected']); // 无新状态迁移
    session.dispose();
  });

  it('context loss 后图标补渲染不再触达已释放 addon（webgl 回落为默认 renderer）', () => {
    const states: TermConnState[] = [];
    const { session } = makeSession(states);
    h.webgls[0].fireContextLoss();
    session.refreshGlyphs();
    expect(h.webgls[0].clearTextureAtlas).not.toHaveBeenCalled();
    expect(h.terms[0].refresh).toHaveBeenCalled();
    session.dispose();
  });

  it('重复 context loss 或 loss 后 dispose：addon 只释放一次，无重复释放', () => {
    const states: TermConnState[] = [];
    const { session } = makeSession(states);
    h.webgls[0].fireContextLoss();
    h.webgls[0].fireContextLoss();
    session.dispose();
    expect(h.webgls[0].dispose).toHaveBeenCalledTimes(1);
    expect(h.terms[0].dispose).toHaveBeenCalledTimes(1);
  });

  it('会话 dispose 之后迟到的 context loss 为空操作', () => {
    const states: TermConnState[] = [];
    const { session } = makeSession(states);
    session.dispose();
    h.webgls[0].fireContextLoss();
    expect(h.webgls[0].dispose).not.toHaveBeenCalled();
  });

  it('WebGL 构造失败：回退 DOM renderer，会话仍可用（不挂载 addon、不抛错）', () => {
    h.flags.webglUnavailable = true;
    const states: TermConnState[] = [];
    const { session } = makeSession(states);
    expect(h.webgls).toHaveLength(0);
    expect(() => session.refreshGlyphs()).not.toThrow();
    session.dispose();
  });
});
