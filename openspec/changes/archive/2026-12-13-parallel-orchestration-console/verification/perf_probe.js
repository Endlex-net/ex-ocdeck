// Observation-only init script for chrome_performance.py (task4.5, preflight rev. 2).
//
// Installed with Page.addScriptToEvaluateOnNewDocument before any product script.
// It wraps browser APIs with pass-through functions (same arguments, same return
// values) and never calls focus(), blur(), or any product method. No product source is
// read or changed.
//
// Authoritative render signal (AUTHORITATIVE):
//   - kind 'onRender': xterm's own term.onRender event. The harness attaches one listener
//     per TermSession (found by heap snapshot; see chrome_performance.py) with
//     Runtime.callFunctionOn, and keeps the IDisposable in renderDisposers.
//   - echo arrival: WS binary message on the target path containing the marker text.
//   - paint: first requestAnimationFrame after the onRender event (paintT).
// Secondary diagnostics (NOT authoritative): WebGL draw calls, 2D draws after loss, and
// DOM mutations, recorded with their own kinds so they cannot stand in for onRender.
(() => {
  if (window.__perf) return;
  const P = {
    keys: [],
    marker: null,
    draws: [],
    unpainted: [],
    pendingByKey: new Map(),
    rafScheduled: false,
    rafTimes: null,
    rafActive: false,
    rafGen: 0,
    timers: new Map(),
    timerCreated: 0,
    sockets: new Map(),
    socketsCreated: 0,
    gl: new Map(),
    glLost: [],
    canvasIds: new WeakMap(),
    canvasTid: new WeakMap(),
    nextCanvasId: 1,
    domObserver: null,
    count2d: false,
    timeline: [],
    longtasks: [],
    renders: [],
    renderDisposers: [],
    phase: 'init',
  };
  window.__perf = P;
  const nRAF = window.requestAnimationFrame.bind(window);
  const now = () => performance.now();

  P.mark = (kind, data) => {
    if (P.timeline.length < 60000) P.timeline.push({ t: now(), kind, phase: P.phase, ...(data || {}) });
  };
  P.setPhase = (name) => {
    P.phase = name;
    P.mark('phase', { name });
  };

  const tidOf = (el) => {
    const sec = el && el.closest ? el.closest('section.parallel-column') : null;
    return sec ? sec.dataset.terminalFocusScope || null : null;
  };
  P.tidOf = tidOf;
  const canvasId = (c) => {
    let id = P.canvasIds.get(c);
    if (!id) {
      id = P.nextCanvasId++;
      P.canvasIds.set(c, id);
    }
    return id;
  };
  P.canvasId = canvasId;
  const isXtermTextarea = (el) => !!(el && el.classList && el.classList.contains('xterm-helper-textarea'));
  const activeInfo = () => {
    const a = document.activeElement;
    return { activeTag: a ? a.tagName : null, activeTid: tidOf(a), activeIsXtermTextarea: isXtermTextarea(a) };
  };
  P.snapshot = () => ({ t: now(), hasFocus: document.hasFocus(), visibility: document.visibilityState, phase: P.phase, ...activeInfo() });

  window.addEventListener('focus', () => P.mark('window-focus', { hasFocus: document.hasFocus(), ...activeInfo() }), true);
  window.addEventListener('blur', () => P.mark('window-blur', { hasFocus: document.hasFocus(), ...activeInfo() }), true);
  document.addEventListener('visibilitychange', () => P.mark('visibility', { visibility: document.visibilityState }));
  document.addEventListener('focusin', (e) => P.mark('focusin', { tid: tidOf(e.target), xtermTextarea: isXtermTextarea(e.target) }), true);
  document.addEventListener('focusout', (e) => P.mark('focusout', { tid: tidOf(e.target), xtermTextarea: isXtermTextarea(e.target) }), true);

  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (P.longtasks.length < 5000) P.longtasks.push({ t: e.startTime, dur: e.duration, name: e.name });
      }
    }).observe({ entryTypes: ['longtask'] });
  } catch (e) {
    P.longtaskObserverError = String(e);
  }

  const schedulePaint = () => {
    if (P.rafScheduled) return;
    P.rafScheduled = true;
    nRAF(() => {
      P.rafScheduled = false;
      const t = now();
      for (const d of P.unpainted) d.paintT = t;
      P.unpainted.length = 0;
      P.pendingByKey.clear();
    });
  };

  // One pending record per (column, kind) per frame; an arrival after a pending record
  // starts a new record so the echo is never attributed to an earlier render.
  const recordDraw = (tid, kind) => {
    if (!tid) return;
    const key = tid + '|' + kind;
    const pend = P.pendingByKey.get(key);
    if (pend && !(P.marker && P.marker.arrivalT !== null && pend.t < P.marker.arrivalT)) return;
    const d = { t: now(), tid, kind, paintT: null };
    P.draws.push(d);
    if (P.draws.length > 60000) P.draws.splice(0, 30000);
    P.unpainted.push(d);
    P.pendingByKey.set(key, d);
    schedulePaint();
  };

  // Called from the onRender listener attached by the harness (per TermSession).
  P.recordRender = (tid, e) => {
    if (P.renders.length < 60000) P.renders.push({ t: now(), tid, start: e && e.start, end: e && e.end });
    recordDraw(tid, 'onRender');
  };

  P.disposeRender = () => {
    let n = 0;
    for (const d of P.renderDisposers) {
      try {
        d.dispose();
        n += 1;
      } catch (e) {
        // already disposed
      }
    }
    P.renderDisposers = [];
    P.mark('render-dispose', { count: n });
    return n;
  };

  // Secondary diagnostics. Each draw is tagged with its kind; none of these is authoritative.
  const onGLDraw = (gl) => {
    if (!gl || gl.isContextLost()) return;
    const canvas = gl.canvas;
    const term = canvas && canvas.closest ? canvas.closest('.xterm') : null;
    if (!term) return;
    const tid = tidOf(term);
    P.canvasTid.set(canvas, tid);
    recordDraw(tid, 'webgl-draw');
  };
  for (const ctor of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!ctor) continue;
    for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) {
      const orig = ctor.prototype[name];
      if (typeof orig !== 'function') continue;
      ctor.prototype[name] = function (...args) {
        onGLDraw(this);
        return orig.apply(this, args);
      };
    }
  }

  P.count2d = false;
  const onCanvas2DDraw = (ctx) => {
    if (!P.count2d) return;
    const canvas = ctx && ctx.canvas;
    const term = canvas && canvas.closest ? canvas.closest('.xterm') : null;
    if (term) recordDraw(tidOf(term), '2d-draw');
  };
  if (window.CanvasRenderingContext2D) {
    for (const name of ['fillText', 'fillRect', 'drawImage', 'putImageData', 'clearRect']) {
      const orig = CanvasRenderingContext2D.prototype[name];
      if (typeof orig !== 'function') continue;
      CanvasRenderingContext2D.prototype[name] = function (...args) {
        onCanvas2DDraw(this);
        return orig.apply(this, args);
      };
    }
  }

  const nGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
    const ctx = nGetContext.call(this, type, ...rest);
    if (ctx && /webgl/.test(String(type)) && !P.gl.has(this)) {
      const cid = canvasId(this);
      P.gl.set(this, ctx);
      P.mark('gl-create', { canvas: cid, type: String(type), tid: tidOf(this) });
      this.addEventListener('webglcontextlost', () => {
        const tid = tidOf(this) || P.canvasTid.get(this) || null;
        P.glLost.push({ t: now(), canvas: cid, tid });
        P.mark('gl-lost', { canvas: cid, tid });
      });
    }
    return ctx;
  };

  // Disposal: a canvas that leaves the DOM is recorded once, with its last known column.
  try {
    new MutationObserver((muts) => {
      for (const m of muts) {
        for (const node of m.removedNodes) {
          if (!node || node.nodeType !== 1) continue;
          const canvases = node.tagName === 'CANVAS' ? [node] : [...node.querySelectorAll('canvas')];
          for (const c of canvases) {
            if (P.gl.has(c)) {
              const cid = canvasId(c);
              P.mark('gl-disconnect', { canvas: cid, tid: P.canvasTid.get(c) || null, contextLost: P.gl.get(c).isContextLost() });
              P.gl.delete(c);
            }
          }
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {
    P.disconnectObserverError = String(e);
  }

  P.liveGL = () => {
    let n = 0;
    for (const [canvas, ctx] of [...P.gl]) {
      if (!canvas.isConnected) continue;
      if (canvas.closest('.xterm') && !ctx.isContextLost()) n += 1;
    }
    return n;
  };
  // Per-column view for the timeline (all four columns, not just the forced target).
  P.glByColumn = () => {
    const out = {};
    for (const [canvas, ctx] of [...P.gl]) {
      if (!canvas.isConnected) continue;
      const tid = tidOf(canvas) || 'none';
      out[tid] = (out[tid] || 0) + (ctx.isContextLost() ? 0 : 1);
    }
    return out;
  };

  P.enableDom = () => {
    if (P.domObserver) return;
    P.domObserver = new MutationObserver((muts) => {
      const seen = new Set();
      for (const m of muts) {
        const el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
        const rows = el && el.closest ? el.closest('.xterm-rows') : null;
        const tid = rows ? tidOf(rows) : null;
        if (tid && !seen.has(tid)) {
          seen.add(tid);
          recordDraw(tid, 'dom-mutation');
        }
      }
    });
    P.domObserver.observe(document.body, { subtree: true, childList: true, characterData: true });
  };

  P.setMarker = (text, path) => {
    P.marker = text ? { text, path, arrivalT: null } : null;
  };

  // kind: 'onRender' for the authoritative echo path; undefined only for diagnostics.
  P.echoResult = (tid, kind) => {
    const m = P.marker;
    if (!m || m.arrivalT === null) return null;
    const d = P.draws.find((x) => x.tid === tid && x.t >= m.arrivalT && (!kind || x.kind === kind)) || null;
    return { arrivalT: m.arrivalT, drawT: d ? d.t : null, drawKind: d ? d.kind : null, paintT: d ? d.paintT : null };
  };

  // Secondary diagnostic only: first non-onRender draw after the marker arrival (not authoritative).
  P.echoDiag = (tid) => {
    const m = P.marker;
    if (!m || m.arrivalT === null) return null;
    const d = P.draws.find((x) => x.tid === tid && x.t >= m.arrivalT && x.kind !== 'onRender') || null;
    return d ? { drawKind: d.kind, drawT: d.t, paintT: d.paintT } : null;
  };

  document.addEventListener('keydown', (e) => P.keys.push({ t: now(), key: e.key }), true);

  const NativeWS = window.WebSocket;
  const decoder = new TextDecoder();
  window.WebSocket = new Proxy(NativeWS, {
    construct(target, args, nt) {
      const ws = Reflect.construct(target, args, nt);
      let path = '';
      try {
        path = new URL(String(ws.url)).pathname;
      } catch (e) {
        path = '';
      }
      const rec = { path, tail: '' };
      P.sockets.set(ws, rec);
      P.socketsCreated += 1;
      ws.addEventListener('message', (ev) => {
        const m = P.marker;
        if (!m || m.arrivalT !== null || m.path !== path || typeof ev.data === 'string') return;
        const text = rec.tail + decoder.decode(new Uint8Array(ev.data));
        if (text.includes(m.text)) {
          m.arrivalT = now();
          rec.tail = '';
          P.mark('echo-arrival', { path });
          return;
        }
        rec.tail = text.slice(-(m.text.length));
      });
      ws.addEventListener('close', () => P.sockets.delete(ws));
      return ws;
    },
  });

  P.openSockets = (prefix) =>
    [...P.sockets.entries()].filter(([ws, r]) => ws.readyState <= 1 && r.path.startsWith(prefix)).length;

  const nST = window.setTimeout;
  const nSI = window.setInterval;
  const nCT = window.clearTimeout;
  const nCI = window.clearInterval;
  window.setTimeout = function (fn, ms, ...rest) {
    let id = 0;
    const cb = typeof fn === 'function' ? function (...a) { P.timers.delete(id); return fn.apply(this, a); } : fn;
    id = nST.call(window, cb, ms, ...rest);
    P.timers.set(id, 'timeout');
    P.timerCreated += 1;
    return id;
  };
  window.setInterval = function (fn, ms, ...rest) {
    const id = nSI.call(window, fn, ms, ...rest);
    P.timers.set(id, 'interval');
    P.timerCreated += 1;
    return id;
  };
  window.clearTimeout = function (id) {
    P.timers.delete(id);
    return nCT.call(window, id);
  };
  window.clearInterval = function (id) {
    P.timers.delete(id);
    return nCI.call(window, id);
  };

  P.inventory = () => {
    let timeouts = 0;
    let intervals = 0;
    for (const kind of P.timers.values()) {
      if (kind === 'timeout') timeouts += 1;
      else intervals += 1;
    }
    return {
      pageTimeouts: timeouts,
      pageIntervals: intervals,
      openSockets: [...P.sockets.entries()].filter(([ws]) => ws.readyState <= 1).length,
      liveWebGL: P.liveGL(),
      rafLoopActive: P.rafActive,
      onRenderListeners: P.renderDisposers.length,
    };
  };

  // Generation token: a stale step from an earlier start/stop pair returns without
  // re-requesting a frame, so two loops can never be active at once.
  P.startRaf = () => {
    P.rafGen += 1;
    const gen = P.rafGen;
    P.rafTimes = [];
    P.rafActive = true;
    const step = () => {
      if (gen !== P.rafGen || !P.rafActive) return;
      P.rafTimes.push(now());
      nRAF(step);
    };
    nRAF(step);
  };
  P.stopRaf = () => {
    P.rafActive = false;
    P.rafGen += 1;
    const t = P.rafTimes || [];
    P.rafTimes = null;
    return t;
  };
})();
