#!/usr/bin/env python3
"""task4.5 performance acceptance harness (raw CDP, system Chrome 157).

PREPARED, NOT YET RUN AT FULL SCALE. The full run (2 min warmup + 10 min
measure + scroll/nav/loss/unmount) must be started deliberately, only when no
other browser lane is active. `--smoke` exercises every mechanic briefly.

Protocol (see performance-harness.md for semantics and limitations):
  - one fresh Chrome profile per run, 1440x900 CSS viewport at DPR 2
  - empty parallel page baseline -> warmup -> post-GC heap + memory-infra dump + RSS
  - reload into four shell columns (shell-2 generators) -> warmup -> 10 min measure
    with post-GC samples once per minute, echo probes, and rAF collection
  - scroll 60 s, offscreen returns, instance bound, 50 nav/tab cycles,
    forced WebGL context loss, unmount to home with leak checks

Writes chrome-performance.json (full) or chrome-performance-smoke.json (smoke).
Never writes performance.md; that is a manual step after a passing full run.
The bearer token is read from session.json and never printed or written.

Usage:
  python3 chrome_performance.py --selftest
  python3 chrome_performance.py --smoke          # only when no designer browser is active
  python3 chrome_performance.py                  # full run (gated)
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import random
import re
import shutil
import subprocess
import sys
import time
import uuid
from typing import Any, Optional

VERIFY_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, VERIFY_DIR)
from cdp import CDP, CDPError, launch_chrome, page_ws_url, stop_chrome, wait_devtools  # noqa: E402
from chrome_functional import (  # noqa: E402
    DEFAULT_CHROME,
    DEFAULT_SESSION,
    Ev,
    HarnessError,
    Recorder,
    api_get,
    click_el,
    col_expr,
    column_visual,
    load_session,
    max_visible_seq,
    nav_item_expr,
    settle_scroll,
    snap,
    tab_ai_expr,
    tab_shell_expr,
    until,
    until_js,
)
from perf_helpers import (  # noqa: E402
    classify_chrome_processes,
    echo_stats,
    frame_stats,
    growth_pct,
    least_squares_slope,
    parse_memory_dump,
)
from perf_memory import MemoryTracker, parse_role_procs  # noqa: E402
from perf_gate import build_fingerprint, check_preflight_gate, fetch_page_sha, product_head  # noqa: E402
from perf_helpers_preflight import (  # noqa: E402
    find_term_session_nodes,
    gap_summary,
    hex_int,
    process_totals_by_pid,
    ps_by_pid,
    term_session_diagnostics,
)

SHELL_ORDER = ["p2-alpha", "p2-beta", "p2-gamma", "p2-delta"]
PERF_WINDOW = (1440, 900)
PERF_DPR = 2
COLUMN_WIDTH = 560
FULL_OUT = os.path.join(VERIFY_DIR, "rerun-full.json")
FULL_ARTIFACTS = os.path.join(VERIFY_DIR, "rerun-full-artifacts")
# First-run and earlier evidence: a full rerun must never write to these names.
FIRST_RUN_PROTECTED = {
    "chrome-performance-headed.json",
    "chrome-performance-smoke.json",
    "chrome-performance-smoke-headed.json",
    "chrome-functional.json",
    "performance.md",
}
# Checks whose failure means the measurement is not valid (BLOCKED), not a budget FAIL.
VALIDITY_CHECK_IDS = (
    "M.V", "V.1", "V.2", "R.1", "R.2", "R.3", "E.0", "E.4", "E.6", "T.1",
    "W.0", "G.0", "G.1", "G.3", "G.4", "G.5", "MEM.A", "MEM.C",
)
SMOKE_OUT = os.path.join(VERIFY_DIR, "chrome-performance-smoke.json")
SMOKE_HEADED_OUT = os.path.join(VERIFY_DIR, "chrome-performance-smoke-headed.json")
PREFLIGHT_OUT = os.path.join(VERIFY_DIR, "rerun-preflight.json")
PREFLIGHT_ARTIFACTS = os.path.join(VERIFY_DIR, "rerun-preflight-artifacts")

# Short preflight windows for harness validation only. Never a budget verdict.
PREFLIGHT_CFG = {
    "warm_s": 10,
    "measure_s": 40,
    "sample_s": 10,
    "final_window_s": 20,
    "echo_interval_s": 1.0,
    "echo_min_samples": 1,
    "scroll_s": 15,
    "offscreen_cycles": 2,
    "nav_cycles": 4,
    "unmount_settle_s": 2.0,
}

FULL_CFG = {
    "warm_s": 120,
    "measure_s": 600,
    "sample_s": 60,
    "final_window_s": 300,
    "echo_interval_s": 2.0,
    "echo_min_samples": 100,
    "scroll_s": 60,
    "offscreen_cycles": 5,
    "nav_cycles": 50,
    "unmount_settle_s": 3.0,
}
SMOKE_CFG = {
    "warm_s": 3,
    "measure_s": 25,
    "sample_s": 5,
    "final_window_s": 10,
    "echo_interval_s": 1.0,
    "echo_min_samples": 1,
    "scroll_s": 6,
    "offscreen_cycles": 2,
    "nav_cycles": 4,
    "unmount_settle_s": 2.0,
}

# Thresholds (task4.5 acceptance).
ECHO_P95_MS = 100.0
ECHO_P99_MS = 200.0
FRAME_P95_MS = 33.0
FREEZE_MS = 200.0
OFFSCREEN_MS = 250.0
HEAP_GROWTH_PCT = 10.0
UNMOUNT_HEAP_SLACK_BYTES = 20 * 1024 * 1024
INSTANCE_MAX = 4
MIB = 1024 * 1024

SCROLL_JS = """(async () => {
  const c = document.querySelector('.parallel-columns');
  if (!c) return null;
  const max = Math.max(0, c.scrollWidth - c.clientWidth);
  const end = performance.now() + __MS__;
  let i = 0;
  while (performance.now() < end) {
    c.scrollTo({ left: i % 2 ? max : 0, behavior: 'instant' });
    i += 1;
    await new Promise((r) => setTimeout(r, 400));
  }
  return { steps: i, max };
})()"""


def scroll_to_col_js(index: int) -> str:
    return (
        "(() => { const c = document.querySelector('.parallel-columns');"
        f" const col = c.querySelectorAll('section.parallel-column')[{index}];"
        " const left = col.getBoundingClientRect().left - c.getBoundingClientRect().left + c.scrollLeft;"
        " c.scrollTo({ left, behavior: 'instant' }); return true; })()"
    )


def scroll_to_target_js(index: int) -> str:
    """scrollTo the target column, then sample its geometry against the container's visible rect.

    Instant scroll plus a forced layout read gives the visibility time tVis. Only draws at
    or after tVis count as the target's render after scroll-in.
    """
    return (
        "(() => { const c = document.querySelector('.parallel-columns');"
        f" const col = c.querySelectorAll('section.parallel-column')[{index}];"
        " const t0 = performance.now();"
        " const left = col.getBoundingClientRect().left - c.getBoundingClientRect().left + c.scrollLeft;"
        " c.scrollTo({ left, behavior: 'instant' });"
        " const r = col.getBoundingClientRect(); const v = c.getBoundingClientRect(); const tVis = performance.now();"
        " return { t0, tVis, fullyVisible: r.left >= v.left - 0.5 && r.right <= v.right + 0.5,"
        " intersects: r.right > v.left && r.left < v.right }; })()"
    )


def target_offscreen_js(index: int) -> str:
    return (
        "(() => { const c = document.querySelector('.parallel-columns'); const cr = c.getBoundingClientRect();"
        f" const col = c.querySelectorAll('section.parallel-column')[{index}]; const r = col.getBoundingClientRect();"
        " return r.right - cr.left <= 0 || r.left - cr.left >= c.clientWidth; })()"
    )


FOCUSED_TID_JS = (
    "(() => { const a = document.activeElement; const sec = a && a.closest ? a.closest('section.parallel-column') : null;"
    " return sec ? sec.dataset.terminalFocusScope : null; })()"
)

def loss_gate_js(tid: str) -> str:
    """Gate: exactly one connected terminal canvas in the column holds a live WebGL context."""
    return (
        "(() => { const col = [...document.querySelectorAll('section.parallel-column')]"
        f".find((s) => s.dataset.terminalFocusScope === {json.dumps(tid)}); if (!col) return {{ ok: false, reason: 'column missing' }};"
        " const hits = [...window.__perf.gl].filter(([c]) => col.contains(c) && c.isConnected && c.closest('.xterm'));"
        " const live = hits.filter(([, ctx]) => !ctx.isContextLost());"
        " return { ok: live.length === 1, canvases: hits.length, liveCanvasIds: live.map(([c]) => window.__perf.canvasId(c)),"
        " lostCanvasIds: hits.filter(([, ctx]) => ctx.isContextLost()).map(([c]) => window.__perf.canvasId(c)) }; })()"
    )


def lose_context_js(canvas_id: int) -> str:
    """Inject WEBGL_lose_context on exactly the gated canvas id; fails if it is no longer live."""
    return (
        "(() => { const id = " + str(int(canvas_id)) + ";"
        " const entry = [...window.__perf.gl].find(([c, ctx]) => window.__perf.canvasId(c) === id && c.isConnected && !ctx.isContextLost());"
        " if (!entry) return { ok: false, error: 'target canvas has no live webgl context at injection' };"
        " const ext = entry[1].getExtension('WEBGL_lose_context');"
        " if (!ext) return { ok: false, error: 'WEBGL_lose_context unavailable' };"
        " ext.loseContext();"
        " return { ok: true, canvas: id, contextType: entry[1] instanceof WebGL2RenderingContext ? 'webgl2' : 'webgl' }; })()"
    )


def rows_text_js(tid: str) -> str:
    return (
        f"(() => {{ const rows = ({col_expr(tid)}) && ({col_expr(tid)}).querySelector('.xterm-rows');"
        " return rows ? (rows.textContent || '').slice(-6000) : null; })()"
    )


def perf_seed(token: str, layout_json: str) -> str:
    return (
        "(() => { try {\n"
        "  if (localStorage.getItem('ocdeck.harness.perf.seed') !== '1') {\n"
        f"    localStorage.setItem('ocdeck.token', {json.dumps(token)});\n"
        f"    localStorage.setItem('ocdeck:parallel-workspace', {json.dumps(layout_json)});\n"
        "    localStorage.setItem('ocdeck.harness.perf.seed', '1');\n"
        "  }\n"
        "} catch (e) {} })();"
    )


class ChunkSink:
    """Collects HeapProfiler.addHeapSnapshotChunk payloads during one takeHeapSnapshot."""

    def __init__(self) -> None:
        self.active = False
        self.chunks: list = []

    def on_event(self, method: str, p: dict) -> None:
        if self.active and method == "HeapProfiler.addHeapSnapshotChunk":
            self.chunks.append(p.get("chunk", ""))


class ScrollTrace:
    """Collects Tracing.dataCollected payloads for the scroll window only."""

    def __init__(self) -> None:
        self.active = False
        self.events: list = []

    def on_event(self, method: str, p: dict) -> None:
        if self.active and method == "Tracing.dataCollected":
            self.events.extend(p.get("value", []))


SCROLL_TRACE_CATEGORIES = [
    "devtools.timeline",
    "disabled-by-default-devtools.timeline",
    "disabled-by-default-devtools.timeline.frame",
    "v8.gc",
    "blink.user_timing",
    "gpu",
    "viz",
    "toplevel",
]

# Runs on a TermSession object (this = session). Only the public xterm onRender event is used.
# The closure captures tid and the disposable, never the session.
ATTACH_FN = """function () {
  const sec = this.host && this.host.closest ? this.host.closest('section.parallel-column') : null;
  const tid = sec ? sec.dataset.terminalFocusScope : null;
  if (!tid) return { ok: false, reason: 'host not inside a parallel column' };
  if (typeof this.wsPath !== 'string' || !this.wsPath.startsWith('/ws/terminal/')) return { ok: false, reason: 'wsPath is not a terminal path' };
  if (!this.term || typeof this.term.onRender !== 'function') return { ok: false, reason: 'term.onRender missing' };
  const d = this.term.onRender((e) => window.__perf.recordRender(tid, e));
  window.__perf.renderDisposers.push({ tid, dispose: () => d.dispose() });
  return { ok: true, tid };
}"""


async def heap_term_session_nodes(cdp: CDP, sink: ChunkSink) -> tuple:
    """TermSession-like heap objects (property edges term/host/wsPath) from one fresh snapshot."""
    sink.chunks, sink.active = [], True
    try:
        await cdp.send("HeapProfiler.takeHeapSnapshot", {"reportProgress": False, "captureNumericValue": False}, timeout=300)
    finally:
        sink.active = False
    snap_doc = json.loads("".join(sink.chunks))
    sink.chunks = []
    return find_term_session_nodes(snap_doc), term_session_diagnostics(snap_doc)


def scroll_gap_attribution(raf_ms: list, anchor_ms: Optional[float], trace_events: list) -> dict:
    """Preserve every rAF gap > 50 ms; attribute gaps > FREEZE_MS to trace events via the scroll anchor."""
    anchor = next((e for e in trace_events if e.get("name") == "scroll-anchor" and "user_timing" in str(e.get("cat", ""))), None)
    out: dict = {"anchorFound": anchor is not None, "gaps": [], "longGaps": []}
    if anchor is None or anchor_ms is None:
        return out
    offset_us = anchor["ts"] - anchor_ms * 1000.0
    for a, b in zip(raf_ms, raf_ms[1:]):
        dur = b - a
        if dur < 50.0:
            continue
        gap = {"startMs": round(a, 3), "endMs": round(b, 3), "durMs": round(dur, 2)}
        if dur > FREEZE_MS:
            gap["attribution"] = gap_summary(a * 1000.0 + offset_us, b * 1000.0 + offset_us, trace_events)
            out["longGaps"].append(gap)
        out["gaps"].append(gap)
    return out


def memory_method_rows(sample: dict) -> list:
    """Per-PID rows of one memory-infra dump with raw process_totals fields and ps RSS. No allocator sums."""
    pt = (sample.get("memoryInfra") or {}).get("processTotals") or {}
    by_pid = (sample.get("rss") or {}).get("byPid") or {}
    rows = []
    for pid, info in sorted(pt.items()):
        t = info.get("totals") or {}
        ps = by_pid.get(pid) or {}
        res = t.get("resident_set_bytes")
        priv = t.get("private_footprint_bytes")
        rows.append(
            {
                "pid": pid,
                "dumpProcessName": info.get("type") or "",
                "processType": ps.get("type"),
                "residentBytes": hex_int(res),
                "privateFootprintBytes": hex_int(priv),
                "psRssKiB": ps.get("rssKiB"),
                "totalFields": sorted(t),
            }
        )
    return rows


class TraceSink:
    """Collects Tracing.dataCollected payloads while a memory dump is in progress."""

    def __init__(self) -> None:
        self.buf: Optional[list] = None

    def on_event(self, method: str, p: dict) -> None:
        if self.buf is not None and method == "Tracing.dataCollected":
            self.buf.extend(p.get("value", []))


async def gc_metrics(cdp: CDP) -> dict:
    await cdp.send("HeapProfiler.collectGarbage", timeout=120)
    res = await cdp.send("Performance.getMetrics", timeout=60)
    return {m["name"]: m["value"] for m in res.get("metrics", [])}


async def memory_dump(cdp: CDP, sink: TraceSink) -> dict:
    sink.buf = []
    done = cdp.wait_event("Tracing.tracingComplete")
    await cdp.send(
        "Tracing.start",
        {
            "transferMode": "ReportEvents",
            "traceConfig": {
                "recordMode": "recordAsMuchAsPossible",
                "includedCategories": ["disabled-by-default-memory-infra"],
            },
        },
        timeout=60,
    )
    await asyncio.sleep(0.5)
    dump = await cdp.send("Tracing.requestMemoryDump", {"deterministic": True}, timeout=120)
    await cdp.send("Tracing.end", timeout=60)
    await asyncio.wait_for(done, 120)
    events = sink.buf or []
    sink.buf = None
    parsed = parse_memory_dump(events)
    parsed["dumpSuccess"] = dump.get("success")
    parsed["dumpGuid"] = dump.get("dumpGuid")
    parsed["processTotals"] = process_totals_by_pid(events)
    return parsed


def process_rss(profile: str) -> dict:
    ps = subprocess.run(["ps", "-axo", "pid=,rss=,command="], capture_output=True, text=True).stdout
    out = classify_chrome_processes(ps, profile)
    out["byPid"] = ps_by_pid(ps, profile)
    return out


class PerfRun:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.smoke = bool(args.smoke)
        self.preflight = bool(getattr(args, "preflight", False))
        if self.preflight:
            self.mode = "preflight"
            self.cfg = PREFLIGHT_CFG
        else:
            self.mode = "smoke" if self.smoke else "full"
            self.cfg = SMOKE_CFG if self.smoke else FULL_CFG
        self.headed = bool(args.headed)
        if args.out:
            self.out = args.out
        elif self.preflight:
            self.out = PREFLIGHT_OUT
        elif self.smoke:
            self.out = SMOKE_HEADED_OUT if self.headed else SMOKE_OUT
        else:
            self.out = FULL_OUT
        self.session = load_session(args.session)
        self.base = self.session["baseUrl"]
        self.token = self.session["token"]
        self.ws_base = self.base.replace("http://", "ws://", 1)
        iso = os.path.dirname(os.path.abspath(args.session))
        self.profile = os.path.join(iso, "chrome-performance-profile")
        self.chrome_log = os.path.join(iso, "chrome-performance-chrome.log")
        if self.preflight:
            self.artifacts = PREFLIGHT_ARTIFACTS
        elif self.mode == "full":
            self.artifacts = FULL_ARTIFACTS
        else:
            self.artifacts = os.path.join(VERIFY_DIR, "chrome-performance-artifacts")
        os.makedirs(self.artifacts, exist_ok=True)
        self.terms = []
        for name in SHELL_ORDER:
            s = self.session["shells"][name]
            self.terms.append(
                {
                    "name": name,
                    "taskID": s["taskId"],
                    "shellID": s["terminalId"],
                    "shellPath": "/ws/terminal/shell/" + s["terminalId"],
                    "tuiPath": "/ws/terminal/" + s["taskId"],
                }
            )
        self.tids = [t["taskID"] for t in self.terms]
        self.ev = Ev()
        self.rng = random.Random(4501)
        self.t0 = time.monotonic()
        self.phase_log: list = []
        self.doc: dict = {
            "harness": "chrome-performance",
            "task": "task4.5",
            "mode": self.mode,
            "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            "config": dict(self.cfg),
            "thresholds": {
                "echoP95Ms": ECHO_P95_MS,
                "echoP99Ms": ECHO_P99_MS,
                "framesP95Ms": FRAME_P95_MS,
                "freezeMs": FREEZE_MS,
                "offscreenReturnMs": OFFSCREEN_MS,
                "heapGrowthPct": HEAP_GROWTH_PCT,
                "unmountHeapSlackMiB": UNMOUNT_HEAP_SLACK_BYTES / MIB,
                "instanceMax": INSTANCE_MAX,
            },
            "viewport": {"width": PERF_WINDOW[0], "height": PERF_WINDOW[1], "deviceScaleFactor": PERF_DPR},
            "server": {"baseUrl": self.base, "pid": self.session.get("serverPid")},
            "fixture": [{"name": t["name"], "taskID": t["taskID"], "shellID": t["shellID"]} for t in self.terms],
            "metrics": {},
            "performanceMdWritten": False,
        }
        self.proc = None
        self.cdp: Optional[CDP] = None
        self.rec: Optional[Recorder] = None
        self.trace = TraceSink()
        self.samples: dict = {}
        self.exc_text: Optional[str] = None
        self.console_events: list = []
        self.timeline_samples: list = []
        self.phase_tag = "setup"
        self.timeline_task: Optional[asyncio.Future] = None
        self.render_attached = False
        self.render_evidence: dict = {}
        self.trace_gaps: list = []
        self.mem = MemoryTracker()
        self.fingerprint: dict = {}

    # ------------------------------------------------------------ utilities ---

    def elapsed(self) -> float:
        return round(time.monotonic() - self.t0, 2)

    def begin(self, name: str) -> dict:
        print(f"== {name}", flush=True)
        entry = {"name": name, "startedAt": self.elapsed(), "notes": {}}
        self.phase_log.append(entry)
        self.phase_tag = name.split(":")[0].strip()
        return entry

    def on_console(self, method: str, p: dict) -> None:
        """Log.entryAdded and console warnings/errors (GPU/context lines are kept verbatim, truncated)."""
        if len(self.console_events) >= 300:
            return
        if method == "Log.entryAdded":
            e = p.get("entry", {})
            if e.get("level") in ("warning", "error") or re.search(r"gpu|webgl|context", str(e.get("text", "")), re.I):
                self.console_events.append({"t": self.elapsed(), "source": "Log", "level": e.get("level"), "text": str(e.get("text", ""))[:300], "phase": self.phase_tag})
        elif method == "Runtime.consoleAPICalled" and p.get("type") in ("warning", "error"):
            args = " ".join(str(a.get("value", a.get("description", ""))) for a in p.get("args", []))
            self.console_events.append({"t": self.elapsed(), "source": "console", "level": p.get("type"), "text": args[:300], "phase": self.phase_tag})

    async def timeline_loop(self) -> None:
        """Common timeline: focus, visibility, and WebGL state for all four columns, once per second."""
        while True:
            try:
                snap = await self.cdp.evaluate(
                    "(() => { const s = window.__perf.snapshot(); return { ...s, glByColumn: window.__perf.glByColumn(),"
                    " liveWebGL: window.__perf.liveGL(), onRenderListeners: window.__perf.renderDisposers.length }; })()",
                    timeout=10,
                )
                self.timeline_samples.append({"wall": self.elapsed(), **snap})
            except Exception as exc:  # sampling must not stop the run
                self.timeline_samples.append({"wall": self.elapsed(), "error": str(exc)[:120]})
            await asyncio.sleep(1.0)

    def end(self, entry: dict) -> None:
        entry["endedAt"] = self.elapsed()
        entry["durationS"] = round(entry["endedAt"] - entry["startedAt"], 2)

    async def read_role_procs(self) -> list:
        """Renderer and GPU processes of this profile (ps), identity (pid, lstart)."""

        def read() -> list:
            ps = subprocess.run(["ps", "-axo", "pid=,rss=,lstart=,command="], capture_output=True, text=True).stdout
            return parse_role_procs(ps, self.profile)

        return await asyncio.get_running_loop().run_in_executor(None, read)

    async def sample(self, tracing: bool, t_ref: float, phase: Optional[str] = None) -> dict:
        gc = await gc_metrics(self.cdp)
        procs = await self.read_role_procs()
        s = {
            "tSec": round(time.monotonic() - t_ref, 2),
            "jsHeapUsedBytes": int(gc.get("JSHeapUsedSize", 0)),
            "jsHeapTotalBytes": int(gc.get("JSHeapTotalSize", 0)),
            "nodes": gc.get("Nodes"),
            "jsEventListeners": gc.get("JSEventListeners"),
            "rss": process_rss(self.profile),
        }
        if tracing:
            s["memoryInfra"] = await memory_dump(self.cdp, self.trace)
        if phase is not None:
            self.mem.observe(self.elapsed(), phase, procs, (s.get("memoryInfra") or {}).get("processTotals"))
        return s

    async def inventory(self) -> dict:
        return await self.cdp.evaluate("window.__perf.inventory()")

    def terminal_open(self) -> list:
        return [c for c in self.rec.conns if c["closedAt"] is None and "/ws/terminal" in c["path"]]

    async def focus_terminal(self, col: int) -> None:
        tid = self.tids[col]
        expr = f"(({col_expr(tid)}).querySelector('.xterm-screen') || ({col_expr(tid)}).querySelector('.parallel-column-terminal'))"
        await click_el(self.cdp, expr, f"focus terminal col{col}")

    async def key(self, ch: str) -> None:
        await self.cdp.send("Input.dispatchKeyEvent", {"type": "keyDown", "text": ch, "unmodifiedText": ch, "key": ch})
        await self.cdp.send("Input.dispatchKeyEvent", {"type": "keyUp", "key": ch})

    async def enter(self) -> None:
        params = {"key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "nativeVirtualKeyCode": 13}
        await self.cdp.send("Input.dispatchKeyEvent", {"type": "keyDown", "text": "\r", "unmodifiedText": "\r", **params})
        await self.cdp.send("Input.dispatchKeyEvent", {"type": "keyUp", **params})

    async def echo_probe(self, col: int, dom: bool = False) -> dict:
        """Raw-echo probe on the foreground-cat Shell (see performance-harness.md).

        Trusted keys: a UUID marker one character at a time, then Enter. The
        response is cat's returned line on the target shell WS. The line is not
        erased afterwards. Latency = first paint after the marker's arrival minus
        the Enter keydown; arrivals before the Enter keydown are counted, not measured.
        """
        tid = self.tids[col]
        path = self.terms[col]["shellPath"]
        marker = str(uuid.uuid4())
        focused = await self.cdp.evaluate(FOCUSED_TID_JS)
        focus_snap = await self.cdp.evaluate("window.__perf.snapshot()")
        for ch in marker:
            await self.key(ch)
        await self.cdp.evaluate(f"window.__perf.setMarker({json.dumps(marker)}, {json.dumps(path)})")
        await self.enter()
        key_t = await self.cdp.evaluate(
            "(() => { const k = window.__perf.keys; return k.length ? k[k.length - 1].t : null; })()"
        )
        res: Optional[dict] = None
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            res = await self.cdp.evaluate(f"window.__perf.echoResult({json.dumps(tid)}, 'onRender')")
            if res and res.get("paintT") is not None:
                break
            await asyncio.sleep(0.02)
        dom_text_has_marker = None
        if dom:
            text = await self.cdp.evaluate(rows_text_js(tid))
            dom_text_has_marker = bool(text) and marker in text
        diag = await self.cdp.evaluate(f"window.__perf.echoDiag({json.dumps(tid)})")
        await self.cdp.evaluate("window.__perf.setMarker(null)")
        arrival = res.get("arrivalT") if res else None
        early = arrival is not None and key_t is not None and arrival < key_t
        latency = None
        if res and res.get("paintT") is not None and key_t is not None and not early:
            latency = round(res["paintT"] - key_t, 2)
        return {
            "tSec": self.elapsed(),
            "focusedTid": focused,
            "focusOk": focused == tid,
            "arrivalObserved": arrival is not None,
            "arrivalBeforeEnter": early,
            "drawKind": res.get("drawKind") if res else None,
            "renderT": res.get("drawT") if res else None,
            "paintT": res.get("paintT") if res else None,
            "pairOrdered": bool(
                res and res.get("arrivalT") is not None and res.get("drawT") is not None and res.get("paintT") is not None
                and res["arrivalT"] <= res["drawT"] <= res["paintT"]
            ),
            "diagnosticKind": diag.get("drawKind") if diag else None,
            "focusSnap": focus_snap,
            "latencyMs": latency,
            "domTextHasMarker": dom_text_has_marker,
        }

    async def attach_render_listeners(self) -> dict:
        """xterm onRender listeners on the four TermSession objects found by heap snapshot.

        Two bounded attempts. Each attempt takes a fresh snapshot, requires exactly one
        TermSession per column, attaches via Runtime.callFunctionOn on the heap object, and
        releases the remote handles. Attempt 2 first disposes anything attempt 1 attached.
        No draw-proxy fallback: failure is reported as a protocol blocker.
        """
        attempts: list = []
        for attempt in (1, 2):
            rec: dict = {"attempt": attempt}
            try:
                await self.cdp.evaluate("window.__perf.disposeRender()")
                nodes, diag = await heap_term_session_nodes(self.cdp, self.chunk_sink)
                rec["termSessionNodes"] = len(nodes)
                rec["snapshotDiagnostics"] = diag
                if len(nodes) != len(self.tids):
                    raise HarnessError(f"expected {len(self.tids)} TermSession heap objects, found {len(nodes)}")
                values = []
                for n in nodes:
                    got = await self.cdp.send(
                        "HeapProfiler.getObjectByHeapObjectId", {"objectId": str(n["id"]), "objectGroup": "perf-attach"}, timeout=60
                    )
                    oid = got["result"]["objectId"]
                    try:
                        res = await self.cdp.send(
                            "Runtime.callFunctionOn",
                            {"objectId": oid, "functionDeclaration": ATTACH_FN, "returnByValue": True},
                            timeout=60,
                        )
                        values.append(res["result"].get("value"))
                    finally:
                        await self.cdp.send("Runtime.releaseObject", {"objectId": oid}, timeout=30)
                rec["results"] = values
                tids = sorted(v["tid"] for v in values if v and v.get("ok"))
                page_count = await self.cdp.evaluate("window.__perf.renderDisposers.length")
                rec.update({"attached": len(tids), "tids": tids, "pageListeners": page_count})
                if tids == sorted(self.tids) and page_count == len(self.tids):
                    attempts.append(rec)
                    return {"ok": True, "attempts": attempts}
                rec["failure"] = "attach mismatch: need one onRender listener per column"
            except Exception as exc:
                rec["error"] = f"{type(exc).__name__}: {exc}"[:300]
            attempts.append(rec)
        return {"ok": False, "attempts": attempts}

    async def loss_snapshot(self) -> dict:
        page = await self.cdp.evaluate(
            "({ snap: window.__perf.snapshot(), liveWebGL: window.__perf.liveGL(),"
            " glByColumn: window.__perf.glByColumn(), glLostEvents: window.__perf.glLost.length })"
        )
        page["wsTarget"] = snap(self.rec, self.terms[0]["shellPath"])
        return page

    async def finish_capture(self) -> None:
        if self.timeline_task is not None:
            self.timeline_task.cancel()
        if self.cdp is not None:
            for key, expr in (("probeTimeline", "window.__perf.timeline"), ("probeGlLost", "window.__perf.glLost")):
                try:
                    self.doc[key] = await self.cdp.evaluate(expr, timeout=60)
                except Exception as exc:
                    self.doc[key + "Error"] = f"{type(exc).__name__}: {exc}"[:200]
        self.doc["timelineSamples"] = self.timeline_samples
        self.doc["consoleEvents"] = self.console_events
        self.doc["renderEvidence"] = self.render_evidence
        try:
            self.check_memory_method()
        except Exception as exc:
            self.ev.check("MEM.1", "memory method evaluation completed", False, f"{type(exc).__name__}: {exc}"[:200])

    def check_visible_window(self, entry: dict, check_id: str, label: str) -> None:
        """rAF and input are paused while the page is hidden; any hidden sample in the window is a validity failure."""
        now = self.elapsed()
        window = [s for s in self.timeline_samples if entry["startedAt"] <= s.get("wall", -1.0) <= now]
        hidden = [s for s in window if s.get("visibility") not in (None, "visible")]
        self.ev.check(
            check_id,
            f"page visible for the whole {label} window (hidden pauses rAF and input)",
            bool(window) and not hidden,
            {"samples": len(window), "hidden": len(hidden), "firstHiddenWall": hidden[0].get("wall") if hidden else None},
        )

    def check_memory_method(self) -> None:
        """Oracle-approved resident method: ps RSS of the memory-infra-attributed renderer/GPU PIDs (perf_memory).

        Gates: MEM.A attribution resolved at every dump point, MEM.C no missing process,
        MEM.B resident budget. private_footprint and peak RSS are supplemental disclosure only.
        """
        report = self.mem.report()
        self.doc["memoryBudget"] = report
        self.ev.check(
            "MEM.A",
            "renderer+GPU PIDs attributed by memory-infra at baseline, loadStart, measureEnd and unmount (no unresolved PID)",
            not report["unresolved"] and report["baselineMiB"] is not None,
            {"unresolved": report["unresolved"][:3], "blockedReasons": report["blockedReasons"]},
        )
        self.ev.check(
            "MEM.C",
            "tracked renderer/GPU processes present or reattributed by same role (no missing process, no tracker error)",
            not report["missing"] and not report["errors"],
            {"missing": report["missing"][:3], "reattributions": len(report["reattributions"]), "errors": report["errors"][:3]},
        )
        lw = report["loadWindow"]
        self.ev.check(
            "MEM.B",
            f"resident budget: max load-window renderer+GPU RSS sum minus warmed baseline <= {report['budgetMiB']:.0f} MiB",
            report["budgetPass"],
            {
                "baselineMiB": report["baselineMiB"],
                "maxSumMiB": lw["maxSumMiB"],
                "maxDeltaMiB": lw["maxDeltaMiB"],
                "maxAtTSec": lw["maxAtTSec"],
                "sampleCount": lw["sampleCount"],
                "sampledSumMiB": lw["sampledSumMiB"],
            },
        )
        # Supplemental disclosure only (not a gate): memory-infra per-PID rows with raw fields.
        measure = self.samples.get("measure") or []
        picks = {
            "baseline": self.samples.get("baseline"),
            "loadStart": self.samples.get("loadStart"),
            "measureEnd": next((s for s in reversed(measure) if s.get("memoryInfra")), None),
            "unmount": self.samples.get("unmount"),
        }
        self.doc["memoryMethodSupplemental"] = {
            name: memory_method_rows(s) for name, s in picks.items() if s and s.get("memoryInfra")
        }

    # ---------------------------------------------------------------- setup ---

    async def setup(self) -> None:
        entry = self.begin("setup")
        status, _ = api_get(self.base, self.token, "/api/v1/server/status")
        self.ev.check("S0.server", "fixture server healthy before run", status == 200, status)
        if os.path.isdir(self.profile):
            shutil.rmtree(self.profile)
        self.proc = launch_chrome(
            self.args.chrome, self.profile, self.args.port, self.chrome_log, *PERF_WINDOW, headless=not self.headed
        )
        version = wait_devtools(self.args.port)
        self.doc["chrome"] = {
            "binary": self.args.chrome,
            "browser": version.get("Browser"),
            "protocolVersion": version.get("Protocol-Version"),
            "profileDir": self.profile,
            "port": self.args.port,
            "headless": not self.headed,
            "mode": "headed" if self.headed else "headless",
            "launchFlags": "no renderer-backgrounding, occlusion, or other performance flags",
        }
        self.ev.check("S0.chrome", "system Chrome major version is 157", "/157." in str(version.get("Browser", "")), version.get("Browser"))
        self.cdp = CDP(page_ws_url(self.args.port))
        await self.cdp.connect()
        self.rec = Recorder(time.monotonic())
        self.cdp.add_listener(self.rec.on_event)
        self.cdp.add_listener(self.trace.on_event)
        self.cdp.add_listener(self.on_console)
        self.chunk_sink = ChunkSink()
        self.scroll_trace = ScrollTrace()
        self.cdp.add_listener(self.chunk_sink.on_event)
        self.cdp.add_listener(self.scroll_trace.on_event)
        for domain in ("Page", "Runtime", "Network", "Performance", "Log"):
            await self.cdp.send(f"{domain}.enable")
        await self.cdp.send(
            "Emulation.setDeviceMetricsOverride",
            {"width": PERF_WINDOW[0], "height": PERF_WINDOW[1], "deviceScaleFactor": PERF_DPR, "mobile": False},
        )
        probe_src = open(os.path.join(VERIFY_DIR, "perf_probe.js"), encoding="utf-8").read()
        await self.cdp.send("Page.addScriptToEvaluateOnNewDocument", {"source": probe_src})
        empty_layout = json.dumps({"version": 1, "columns": []}, separators=(",", ":"))
        await self.cdp.send("Page.addScriptToEvaluateOnNewDocument", {"source": perf_seed(self.token, empty_layout)})
        loaded = self.cdp.wait_event("Page.loadEventFired")
        await self.cdp.send("Page.navigate", {"url": self.base + "/#/parallel"})
        await asyncio.wait_for(loaded, 60)
        ready = await until_js(self.cdp, "!!window.__perf && !!document.querySelector('.parallel-workspace')", 60)
        self.ev.check("S0.page", "empty parallel page loaded with probe installed", ready)
        await self.cdp.send("Page.bringToFront")
        env = await self.browser_env()
        self.doc["browserEnvSetup"] = env
        if self.headed:
            self.ev.check(
                "S0.env",
                "headed window visible, DPR 2, CSS viewport 1440x900 (no headless)",
                env["visibilityState"] == "visible" and env["devicePixelRatio"] == 2
                and env["innerWidth"] == PERF_WINDOW[0] and env["innerHeight"] == PERF_WINDOW[1],
                env,
            )
        else:
            self.ev.check(
                "S0.env",
                "viewport 1440x900 CSS at DPR 2",
                env["devicePixelRatio"] == 2 and env["innerWidth"] == PERF_WINDOW[0] and env["innerHeight"] == PERF_WINDOW[1],
                env,
            )
        self.end(entry)

    async def browser_env(self) -> dict:
        env = await self.cdp.evaluate(
            "({ devicePixelRatio: window.devicePixelRatio, innerWidth: window.innerWidth,"
            " innerHeight: window.innerHeight, visibilityState: document.visibilityState,"
            " hasFocus: document.hasFocus(), userAgent: navigator.userAgent.replace(/\\s+/g, ' ') })"
        )
        env["headed"] = self.headed
        return env

    # ------------------------------------------------------------ phases ---

    async def phase_baseline(self) -> None:
        entry = self.begin("baseline: empty parallel page")
        await asyncio.sleep(self.cfg["warm_s"])
        empty = await self.cdp.evaluate("document.querySelectorAll('section.parallel-column').length")
        self.ev.check("B.1", "baseline page has no columns or terminals", empty == 0, empty)
        self.samples["baseline"] = await self.sample(tracing=True, t_ref=time.monotonic(), phase="baseline")
        self.samples["baseline"]["inventory"] = await self.inventory()
        self.doc["metrics"]["baselineHeapBytes"] = self.samples["baseline"]["jsHeapUsedBytes"]
        mi = self.samples["baseline"]["memoryInfra"]
        self.ev.check(
            "B.2",
            "baseline post-GC heap and memory-infra dump with renderer and GPU processes",
            self.samples["baseline"]["jsHeapUsedBytes"] > 0 and mi["dumpProcesses"] > 0 and "renderer" in mi["byProcessType"] and "gpu" in mi["byProcessType"],
            {"requestSuccess": mi.get("dumpSuccess"), "dumpProcesses": mi["dumpProcesses"], "types": sorted(mi["byProcessType"])},
        )
        self.end(entry)

    async def phase_load(self) -> None:
        entry = self.begin("load: four shell columns")
        layout = {
            "version": 1,
            "currentTaskID": self.tids[0],
            "columns": [
                {"taskID": t["taskID"], "terminal": {"kind": "shell", "shellID": t["shellID"]}, "width": COLUMN_WIDTH}
                for t in self.terms
            ],
        }
        await self.cdp.evaluate(f"localStorage.setItem('ocdeck:parallel-workspace', {json.dumps(json.dumps(layout))})")
        reloaded = self.cdp.wait_event("Page.loadEventFired")
        await self.cdp.send("Page.reload", {"ignoreCache": False})
        await asyncio.wait_for(reloaded, 60)
        four = await until_js(self.cdp, "document.querySelectorAll('section.parallel-column').length === 4", 60)
        self.ev.check("L.1", "four shell columns rendered from seeded layout", four)
        paths = [t["shellPath"] for t in self.terms]
        authed = await until(lambda: all((c := self.rec.latest(p)) is not None and c["connId"] and c["closedAt"] is None for p in paths), 120)
        self.ev.check("L.2", "four shell WS authenticated", authed)
        await asyncio.sleep(self.cfg["warm_s"])
        self.samples["loadStart"] = await self.sample(tracing=True, t_ref=time.monotonic(), phase="loadStart")
        self.samples["loadStart"]["inventory"] = await self.inventory()
        attach = await self.attach_render_listeners()
        self.render_evidence["attach"] = attach
        self.ev.check(
            "R.1",
            "exactly 4 xterm onRender listeners attached via heap-snapshot TermSession objects (one per column)",
            attach["ok"],
            {"attempts": len(attach["attempts"]), "last": attach["attempts"][-1]},
        )
        self.end(entry)

    async def phase_measure(self) -> None:
        entry = self.begin("measure: 10 min four-column load with echo probes")
        cfg = self.cfg
        await self.focus_terminal(0)
        await self.cdp.evaluate("window.__perf.startRaf()")
        t_ref = time.monotonic()
        series: list = [self.samples["loadStart"] | {"tSec": 0.0}]
        echo: list = []
        next_sample = cfg["sample_s"]
        next_echo = 0.0
        while True:
            el = time.monotonic() - t_ref
            if el >= cfg["measure_s"]:
                break
            # Samples are checked first, so probes can delay but never suppress a due sample.
            if el >= next_sample:
                series.append(await self.sample(tracing=False, t_ref=t_ref, phase="load-minute"))
                next_sample = max(next_sample + cfg["sample_s"], time.monotonic() - t_ref)
            elif el >= next_echo:
                echo.append(await self.echo_probe(0))
                next_echo = max(next_echo + cfg["echo_interval_s"], time.monotonic() - t_ref)
            else:
                await asyncio.sleep(0.05)
        series.append(await self.sample(tracing=True, t_ref=t_ref, phase="measureEnd"))
        raf = await self.cdp.evaluate("window.__perf.stopRaf()")
        frames = frame_stats(raf or [], FREEZE_MS)
        self.doc["browserEnvMeasureEnd"] = await self.browser_env()
        env_end = self.doc["browserEnvMeasureEnd"]
        self.ev.check(
            "M.V",
            "page visible and DPR 2 at the end of the measure window",
            env_end["visibilityState"] == "visible" and env_end["devicePixelRatio"] == 2,
            {"visibilityState": env_end["visibilityState"], "dpr": env_end["devicePixelRatio"], "hasFocus": env_end["hasFocus"]},
        )
        window_start = cfg["measure_s"] - cfg["final_window_s"]
        final = [s for s in series if s["tSec"] >= window_start]
        first, last = final[0], final[-1]
        growth = growth_pct(first["jsHeapUsedBytes"], last["jsHeapUsedBytes"])
        slope_mib_min = least_squares_slope(
            [s["tSec"] / 60.0 for s in final], [s["jsHeapUsedBytes"] / MIB for s in final]
        )
        lat = [e["latencyMs"] for e in echo if e["latencyMs"] is not None]
        misses = len([e for e in echo if e["latencyMs"] is None])
        stats = echo_stats(lat, misses)
        self.samples["measure"] = series
        self.doc["metrics"]["echo"] = {"stats": stats, "probes": echo}
        self.doc["metrics"]["measureFrames"] = frames
        self.doc["metrics"]["heapSeriesMiB"] = [
            {"tSec": s["tSec"], "postGcHeapMiB": round(s["jsHeapUsedBytes"] / MIB, 3), "rssKiB": s["rss"]["totalRssKiB"]}
            for s in series
        ]
        incremental = self.samples["loadStart"]["jsHeapUsedBytes"] - self.samples["baseline"]["jsHeapUsedBytes"]
        self.doc["metrics"]["fourColumnIncrementalHeapBytes"] = incremental
        self.doc["metrics"]["heapGrowthFinalWindowPct"] = round(growth, 3)
        self.doc["metrics"]["heapSlopeMiBPerMin"] = round(slope_mib_min, 4)
        self.ev.check("M.0", f"post-GC samples in final {cfg['final_window_s']}s window >= 2 (comparable cadence)", len(final) >= 2, [s["tSec"] for s in final])
        self.ev.check("M.1", f"post-GC heap growth over final {cfg['final_window_s']}s <= {HEAP_GROWTH_PCT}%", growth <= HEAP_GROWTH_PCT, round(growth, 3))
        self.ev.check("E.0", "every echo probe ran with the target column focused", all(e["focusOk"] for e in echo), sum(1 for e in echo if not e["focusOk"]))
        self.ev.check("E.5", "no echo arrival before its Enter keydown", not any(e["arrivalBeforeEnter"] for e in echo), sum(1 for e in echo if e["arrivalBeforeEnter"]))
        self.ev.check("E.1", f"echo samples >= {cfg['echo_min_samples']}", stats["samples"] >= cfg["echo_min_samples"], stats["samples"])
        self.ev.check("E.2", f"echo p95 <= {ECHO_P95_MS} ms", stats.get("p95Ms") is not None and stats["p95Ms"] <= ECHO_P95_MS, stats.get("p95Ms"))
        self.ev.check("E.3", f"echo p99 <= {ECHO_P99_MS} ms", stats.get("p99Ms") is not None and stats["p99Ms"] <= ECHO_P99_MS, stats.get("p99Ms"))
        self.ev.check("E.4", "every echo probe painted (no misses)", misses == 0, misses)
        listeners = await self.cdp.evaluate("window.__perf.renderDisposers.length")
        self.ev.check("R.2", "exactly 4 onRender listeners still attached after the measure window", listeners == len(self.tids), listeners)
        measured = [e for e in echo if e["latencyMs"] is not None]
        self.ev.check(
            "E.6",
            "echo pairing: arrival <= onRender render <= next rAF paint for every measured probe",
            bool(measured) and all(e["pairOrdered"] for e in measured),
            sum(1 for e in measured if not e["pairOrdered"]),
        )
        self.check_visible_window(entry, "V.1", "measure")
        self.end(entry)

    async def phase_scroll(self) -> None:
        entry = self.begin("scroll: 60 s scripted horizontal scrolling")
        trace = self.scroll_trace
        trace.events, trace.active = [], False
        tracing_done = self.cdp.wait_event("Tracing.tracingComplete")
        await self.cdp.send(
            "Tracing.start",
            {"transferMode": "ReportEvents", "traceConfig": {"recordMode": "recordAsMuchAsPossible", "includedCategories": SCROLL_TRACE_CATEGORIES}},
            timeout=60,
        )
        trace.active = True
        await asyncio.sleep(0.5)
        await self.cdp.evaluate("performance.mark('scroll-anchor')")
        await self.cdp.evaluate("window.__perf.startRaf()")
        scroll = await self.cdp.evaluate(SCROLL_JS.replace("__MS__", str(int(self.cfg["scroll_s"] * 1000))), await_promise=True, timeout=self.cfg["scroll_s"] + 60)
        raf = await self.cdp.evaluate("window.__perf.stopRaf()")
        anchor_ms = await self.cdp.evaluate("(performance.getEntriesByName('scroll-anchor')[0] || {}).startTime")
        await self.cdp.send("Tracing.end", timeout=60)
        await asyncio.wait_for(tracing_done, 120)
        trace.active = False
        st = frame_stats(raf or [], FREEZE_MS)
        gaps = scroll_gap_attribution(raf or [], anchor_ms, trace.events)
        metrics = {
            "stats": st,
            "scroll": scroll,
            "gapsOver50ms": gaps["gaps"],
            "longGaps": gaps["longGaps"],
            "anchorFound": gaps["anchorFound"],
            "traceEvents": len(trace.events),
            "traceCategories": SCROLL_TRACE_CATEGORIES,
            "memoryInfraDuringScroll": False,
            "explicitGcDuringScroll": False,
        }
        if gaps["longGaps"]:
            path = os.path.join(self.artifacts, "scroll-trace.json")
            with open(path, "w", encoding="utf-8") as fh:
                json.dump({"anchorMs": anchor_ms, "traceEvents": trace.events}, fh)
            metrics["traceArtifact"] = os.path.relpath(path, VERIFY_DIR)
        self.doc["metrics"]["scrollFrames"] = metrics
        self.ev.check("T.1", "scroll trace captured with user-timing anchor for rAF gap alignment", gaps["anchorFound"] and len(trace.events) > 0, {"anchorFound": gaps["anchorFound"], "events": len(trace.events)})
        self.ev.check("S.1", f"scroll frame interval p95 <= {FRAME_P95_MS} ms", st.get("p95Ms") is not None and st["p95Ms"] <= FRAME_P95_MS, st.get("p95Ms"))
        self.ev.check("S.2", f"no repeated freezes > {FREEZE_MS} ms (and at least one frame observed)", st.get("freezes") == 0 and st.get("frames", 0) > 0, st.get("freezes"))
        self.check_visible_window(entry, "V.2", "scroll")
        self.end(entry)

    async def phase_offscreen(self) -> None:
        entry = self.begin("offscreen return: scrollTo target and first render")
        results = []
        for k in range(self.cfg["offscreen_cycles"]):
            await self.cdp.evaluate(scroll_to_col_js(2 + (k % 2)))
            await settle_scroll(self.cdp)
            offscreen = await self.cdp.evaluate(target_offscreen_js(0))
            browser = snap(self.rec, self.terms[0]["shellPath"])
            geo = await self.cdp.evaluate(scroll_to_target_js(0))
            t0, t_vis = geo["t0"], geo["tVis"]
            render = None
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                render = await self.cdp.evaluate(
                    f"(() => {{ const d = window.__perf.draws.find(x => x.tid === {json.dumps(self.tids[0])} && x.kind === 'onRender' && x.t >= {t_vis} && x.paintT !== null); return d ? {{ drawT: d.t, paintT: d.paintT, kind: d.kind }} : null; }})()"
                )
                if render:
                    break
                await asyncio.sleep(0.02)
            await settle_scroll(self.cdp)
            after = snap(self.rec, self.terms[0]["shellPath"])
            latency = round(render["paintT"] - t0, 2) if render else None
            results.append(
                {
                    "cycle": k,
                    "offscreenBefore": offscreen,
                    "targetFullyVisibleAfterScroll": geo["fullyVisible"],
                    "targetIntersectsAfterScroll": geo["intersects"],
                    "visibleAfterScrollMs": round(t_vis - t0, 3),
                    "latencyMs": latency,
                    "drawKind": render.get("kind") if render else None,
                    "sameWs": browser["rid"] == after["rid"] and browser["connId"] == after["connId"] and after["open"],
                }
            )
        lat = [r["latencyMs"] for r in results if r["latencyMs"] is not None]
        self.doc["metrics"]["offscreen"] = {"cycles": results, "maxMs": max(lat) if lat else None}
        self.ev.check("O.1", "every target was fully offscreen before scrollTo", all(r["offscreenBefore"] for r in results), [r["offscreenBefore"] for r in results])
        self.ev.check("O.2", f"offscreen return to first render+rAF <= {OFFSCREEN_MS} ms (all cycles)", len(lat) == len(results) and max(lat) <= OFFSCREEN_MS, max(lat) if lat else None)
        self.ev.check("O.3", "same WS identity (requestId and connId) across offscreen return", all(r["sameWs"] for r in results), [r["sameWs"] for r in results])
        self.ev.check("O.4", "target fully inside the container's visible rect right after scrollTo (draws before this are discarded)", all(r["targetFullyVisibleAfterScroll"] for r in results), [r["targetFullyVisibleAfterScroll"] for r in results])
        self.end(entry)

    async def phase_instances(self) -> None:
        entry = self.begin("instance bound: WebGL canvases and terminal sockets")
        counts = await self.cdp.evaluate(
            "(() => ({ liveWebGL: window.__perf.liveGL(), xtermRoots: document.querySelectorAll('.xterm').length,"
            " shellTabs: document.querySelectorAll('.parallel-column-tabs button.tab-label').length,"
            " pageTerminalSockets: window.__perf.openSockets('/ws/terminal/') }))()"
        )
        counts["recorderOpenTerminalWs"] = len(self.terminal_open())
        self.doc["metrics"]["instances"] = counts
        self.ev.check("I.1", f"live WebGL terminal renderers <= {INSTANCE_MAX}", counts["liveWebGL"] <= INSTANCE_MAX, counts["liveWebGL"])
        self.ev.check("I.2", f"open terminal WS <= {INSTANCE_MAX}", counts["recorderOpenTerminalWs"] <= INSTANCE_MAX, counts["recorderOpenTerminalWs"])
        self.ev.check("I.3", f"terminal DOM roots <= {INSTANCE_MAX}", counts["xtermRoots"] <= INSTANCE_MAX, counts["xtermRoots"])
        self.end(entry)

    async def phase_nav(self) -> None:
        entry = self.begin("navigation: tab-switch cycles")
        col = 1
        cycles = []
        for i in range(self.cfg["nav_cycles"]):
            # Real navigator clicks: step elsewhere, then bring the switched column fully into view.
            await click_el(self.cdp, nav_item_expr(i % 4), f"navigator cycle {i}")
            await settle_scroll(self.cdp)
            await click_el(self.cdp, nav_item_expr(col), f"navigator to column {col} cycle {i}")
            geom = await settle_scroll(self.cdp)
            target_geom = next(c for c in geom["cols"] if c["tid"] == self.tids[col])
            visible = target_geom["left"] >= 0 and target_geom["right"] <= geom["clientWidth"]
            if not visible:
                raise HarnessError(f"nav cycle {i}: column {col} not fully visible {target_geom} clientWidth={geom['clientWidth']}")
            created0, closed0 = self.rec.counts["wsCreated"], self.rec.counts["wsClosed"]
            t = self.rec.now()
            to_ai = i % 2 == 0
            if to_ai:
                await click_el(self.cdp, tab_ai_expr(self.tids[col]), f"AI tab cycle {i}")
                target = self.terms[col]["tuiPath"]
            else:
                await click_el(self.cdp, tab_shell_expr(self.tids[col]), f"shell tab cycle {i}")
                target = self.terms[col]["shellPath"]
            authed = await until(lambda: (c := self.rec.latest(target)) is not None and c["createdAt"] >= t and c["connId"], 20)
            await asyncio.sleep(0.4)
            created = self.rec.counts["wsCreated"] - created0
            closed = self.rec.counts["wsClosed"] - closed0
            new = self.rec.latest(target)
            cycles.append(
                {
                    "cycle": i,
                    "to": "ai" if to_ai else "shell",
                    "targetFullyVisible": visible,
                    "authed": bool(authed),
                    "authMs": round((new["authOkAt"] - t) * 1000, 1) if authed and new.get("authOkAt") else None,
                    "created": created,
                    "closed": closed,
                }
            )
        self.doc["metrics"]["navCycles"] = cycles
        self.ev.check("N.1", f"{self.cfg['nav_cycles']} tab-switch cycles completed", len(cycles) == self.cfg["nav_cycles"], len(cycles))
        bad = [c for c in cycles if not (c["authed"] and c["created"] == 1 and c["closed"] == 1)]
        self.ev.check("N.2", "each tab switch: exactly one new WS and one close, authenticated", not bad, bad[:3])
        open_col = [c for c in self.terminal_open() if c["path"] in (self.terms[col]["shellPath"], self.terms[col]["tuiPath"])]
        self.ev.check("N.3", "single terminal WS open for the switched column after cycles", len(open_col) == 1, len(open_col))
        self.end(entry)

    async def phase_webgl_loss(self) -> None:
        entry = self.begin("forced WebGL context loss on column 1")
        await click_el(self.cdp, nav_item_expr(0), "navigator to column 1")
        await settle_scroll(self.cdp)
        await self.focus_terminal(0)
        path = self.terms[0]["shellPath"]
        before = snap(self.rec, path)
        conns_before = len(self.rec.conns_for(path))
        focus_before = await self.cdp.evaluate(FOCUSED_TID_JS)
        live_before = await self.cdp.evaluate("window.__perf.liveGL()")
        await self.cdp.evaluate("window.__perf.enableDom()")
        await self.cdp.evaluate("window.__perf.count2d = true")
        before_loss = await self.loss_snapshot()
        gate = await self.cdp.evaluate(loss_gate_js(self.tids[0]))
        self.ev.check("W.0", "live-context gate: exactly one live WebGL canvas on column 1 right before injection", gate.get("ok") is True, gate)
        lose = None
        during = None
        if gate.get("ok") is True:
            lose = await self.cdp.evaluate(lose_context_js(gate["liveCanvasIds"][0]))
            await asyncio.sleep(0.1)
            during = await self.loss_snapshot()
        await asyncio.sleep(2.0)
        after_loss = await self.loss_snapshot()
        # Read-only DOM diagnostic: which renderer structures exist in the target column after loss.
        dom_diag = await self.cdp.evaluate(
            "(() => { const col = "
            + col_expr(self.tids[0])
            + "; const root = col ? col.querySelector('.xterm') : null; if (!root) return { xterm: false };"
            " const classes = {}; for (const el of root.querySelectorAll('*')) for (const c of el.classList)"
            " classes[c] = (classes[c] || 0) + 1;"
            " const canvases = [...root.querySelectorAll('canvas')].map((c) => { const g = window.__perf.gl.get(c);"
            " return { w: c.width, h: c.height, webglLost: g ? g.isContextLost() : null }; });"
            " return { xterm: true, classCounts: classes, canvases }; })()"
        )
        lost = await self.cdp.evaluate(
            f"window.__perf.glLost.filter(x => x.tid === {json.dumps(self.tids[0])}).length"
        )
        live_after = await self.cdp.evaluate("window.__perf.liveGL()")
        rows = await self.cdp.evaluate(rows_text_js(self.tids[0]))
        dom_seq = max_visible_seq(rows or "")
        after = snap(self.rec, path)
        conns_after = len(self.rec.conns_for(path))
        focus_after = await self.cdp.evaluate(FOCUSED_TID_JS)
        echo = await self.echo_probe(0, dom=True)
        visual = await column_visual(self.cdp, self.tids[0], os.path.join(self.artifacts, "webgl-loss-col1-column.png"))
        shot = await self.cdp.send("Page.captureScreenshot", {"format": "png"})
        png = os.path.join(self.artifacts, "webgl-loss-col1.png")
        with open(png, "wb") as fh:
            fh.write(base64.b64decode(shot["data"]))
        self.doc["metrics"]["webglLoss"] = {
            "lose": lose,
            "gate": gate,
            "beforeLoss": before_loss,
            "during": during,
            "afterLoss": after_loss,
            "lockNote": "terminal input lock state is not observable by this harness; WS identity, focus and input echo are recorded instead",
            "domDiagnostic": dom_diag,
            "contextLostEvents": lost,
            "liveWebGLBefore": live_before,
            "liveWebGLAfter": live_after,
            "domRowsChars": len(rows or ""),
            "domMaxSeq": dom_seq,
            "fallbackVisual": visual,
            "focusBefore": focus_before,
            "focusAfter": focus_after,
            "connIdBefore": before["connId"],
            "connIdAfter": after["connId"],
            "newWsCreated": conns_after - conns_before,
            "echoAfterLoss": echo,
            "screenshot": os.path.relpath(png, VERIFY_DIR),
        }
        self.ev.check("G.0", "WEBGL_lose_context applied to the terminal canvas", bool(lose and lose.get("ok")), lose)
        self.ev.check("G.1", "context loss observed and live WebGL count decreased", lost >= 1 and live_after < live_before, {"lost": lost, "before": live_before, "after": live_after})
        self.ev.check("G.2", "fallback renderer paints the visible terminal column (pixel variety), not only DOM rows", (visual or {}).get("distinctColors", 0) >= 8, {"distinctColors": (visual or {}).get("distinctColors"), "domRowsChars": len(rows or "")})
        self.ev.check("G.3", "same WS connId, still open, no new WS", before["connId"] is not None and after["connId"] == before["connId"] and after["open"] and conns_after == conns_before, {"connId": after["connId"]})
        self.ev.check("G.4", "focus stays on the terminal column", focus_before == self.tids[0] and focus_after == self.tids[0], {"before": focus_before, "after": focus_after})
        self.ev.check("G.5", "raw input still echoed after loss (onRender) and the non-WebGL fallback painted (2d or dom diagnostic)", echo["latencyMs"] is not None and echo["diagnosticKind"] in ("2d-draw", "dom-mutation") and not echo["arrivalBeforeEnter"], echo)
        self.end(entry)

    async def phase_unmount(self) -> None:
        entry = self.begin("unmount to home: leaks and heap")
        disposed = await self.cdp.evaluate("window.__perf.disposeRender()")
        self.ev.check("R.3", "xterm onRender listeners disposed before unmount GC (count == 4)", disposed == len(self.tids), disposed)
        await self.cdp.evaluate("location.hash = '#/'")
        gone = await until_js(self.cdp, "document.querySelectorAll('section.parallel-column').length === 0", 30)
        await asyncio.sleep(self.cfg["unmount_settle_s"])
        survivors = await self.cdp.evaluate(
            "({ columns: document.querySelectorAll('section.parallel-column').length,"
            " xterm: document.querySelectorAll('.xterm').length,"
            " tabstrips: document.querySelectorAll('.parallel-column-tabs').length })"
        )
        open_terms = self.terminal_open()
        sample = await self.sample(tracing=True, t_ref=time.monotonic(), phase="unmount")
        inv = await self.inventory()
        base = self.samples["baseline"]
        self.samples["unmount"] = sample
        self.samples["unmount"]["inventory"] = inv
        slack = sample["jsHeapUsedBytes"] - base["jsHeapUsedBytes"]
        self.doc["metrics"]["unmount"] = {
            "routeLeftParallel": bool(gone),
            "survivors": survivors,
            "openTerminalWs": [c["path"] for c in open_terms],
            "postGcHeapBytes": sample["jsHeapUsedBytes"],
            "baselineHeapBytes": base["jsHeapUsedBytes"],
            "heapDeltaBytes": slack,
            "inventoryAfter": inv,
            "inventoryBaseline": base["inventory"],
            "limitations": "page-JS setTimeout/setInterval and sockets/WebGL contexts only; browser-internal timers and microtasks are not observable",
        }
        self.ev.check("U.1", "route left the parallel page", bool(gone))
        self.ev.check("U.2", "no open terminal WebSocket after unmount", not open_terms, [c["path"] for c in open_terms])
        self.ev.check("U.3", "no column, xterm or tabstrip DOM survivors", survivors["columns"] == 0 and survivors["xterm"] == 0 and survivors["tabstrips"] == 0, survivors)
        self.ev.check("U.4", "no open page sockets or live WebGL contexts (probe inventory)", inv["openSockets"] == 0 and inv["liveWebGL"] == 0, inv)
        self.ev.check("U.5", f"post-GC heap within baseline + {UNMOUNT_HEAP_SLACK_BYTES // MIB} MiB", slack <= UNMOUNT_HEAP_SLACK_BYTES, round(slack / MIB, 3))
        self.end(entry)

    # --------------------------------------------------------- lifecycle ---

    def write(self, final: bool) -> None:
        self.doc["checks"] = self.ev.checks
        self.doc["checksTotal"] = len(self.ev.checks)
        self.doc["checksFailed"] = self.ev.failed
        self.doc["phases"] = self.phase_log
        self.doc["samples"] = {k: v for k, v in self.samples.items()}
        if self.rec is not None:
            self.doc["events"] = dict(self.rec.counts)
            self.doc["events"]["httpSummary"] = self.rec.http_summary
        if self.exc_text:
            self.doc["phaseException"] = self.exc_text
        if final:
            self.doc["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
            ok = self.ev.failed == 0 and self.exc_text is None
            if self.preflight:
                self.doc["result"] = "preflight-mechanics-pass" if ok else "preflight-fail"
                self.doc["performanceVerdict"] = "not-evaluated (preflight: short windows; not budget acceptance, not a rerun)"
            elif self.smoke:
                self.doc["result"] = "smoke-mechanics-pass" if ok else "smoke-fail"
                self.doc["performanceVerdict"] = "not-evaluated (smoke durations)"
            else:
                validity = [c["id"] for c in self.ev.checks if not c["pass"] and c["id"] in VALIDITY_CHECK_IDS]
                mem_blocked = bool((self.doc.get("memoryBudget") or {}).get("blocked"))
                blocked_by = validity + (["memory-tracker"] if mem_blocked else []) + (["exception"] if self.exc_text else [])
                self.doc["result"] = "pass" if ok else "fail"
                self.doc["blockedBy"] = blocked_by
                self.doc["verdictClass"] = "BLOCKED" if blocked_by else ("PASS" if ok else "FAIL")
                self.doc["performanceVerdict"] = "evaluated"
        else:
            self.doc["result"] = "in-progress"
        text = json.dumps(self.doc, ensure_ascii=False, indent=2, default=str)
        text = text.replace(self.token, "<redacted>")
        with open(self.out, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")

    async def teardown(self) -> None:
        final_status = None
        try:
            final_status, _ = api_get(self.base, self.token, "/api/v1/server/status")
        except Exception as exc:
            final_status = f"unreachable: {type(exc).__name__}"
        pid = self.session.get("serverPid")
        alive = False
        if isinstance(pid, int):
            try:
                os.kill(pid, 0)
                alive = True
            except OSError:
                alive = False
        self.ev.check("F.server", "fixture server still running and healthy", alive and final_status == 200, {"pid": pid, "status": final_status})
        if self.cdp is not None:
            try:
                await self.cdp.close()
            except Exception:
                pass
        if self.proc is not None:
            stop_chrome(self.proc)
        # Helper processes can still be exiting right after the main process; poll up to 15 s.
        leftover: list = []
        deadline = time.monotonic() + 15
        while True:
            leftover = subprocess.run(["pgrep", "-f", "chrome-performance-profile"], capture_output=True, text=True).stdout.split()
            if not leftover or time.monotonic() >= deadline:
                break
            time.sleep(0.5)
        self.ev.check("F.chrome", "harness Chrome closed (no processes on the performance profile after up to 15 s)", not leftover, len(leftover))

    async def run(self) -> int:
        self.fingerprint = build_fingerprint(self.session, VERIFY_DIR, fetch_page_sha(self.base), product_head(VERIFY_DIR))
        self.doc["fingerprint"] = self.fingerprint
        if self.mode == "full":
            # Launch gate: no browser is started unless the latest preflight evidence passes on this fingerprint.
            if os.path.basename(self.out) in FIRST_RUN_PROTECTED:
                print(f"full run refused: {self.out} is protected first-run evidence", flush=True)
                return 2
            try:
                with open(PREFLIGHT_OUT, encoding="utf-8") as fh:
                    pf_doc = json.load(fh)
            except (OSError, ValueError):
                pf_doc = None
            reasons = check_preflight_gate(pf_doc, self.fingerprint)
            if reasons:
                print("full run refused (launch gate):", flush=True)
                for r in reasons:
                    print(f"  - {r}", flush=True)
                return 2
        phases = [
            ("baseline", self.phase_baseline),
            ("load", self.phase_load),
            ("measure", self.phase_measure),
            ("scroll", self.phase_scroll),
            ("offscreen", self.phase_offscreen),
            ("instances", self.phase_instances),
            ("nav", self.phase_nav),
            ("webgl_loss", self.phase_webgl_loss),
            ("unmount", self.phase_unmount),
        ]
        try:
            await self.setup()
            self.timeline_task = asyncio.ensure_future(self.timeline_loop())
            self.write(False)
            for _name, fn in phases:
                await fn()
                self.write(False)
        except Exception as exc:
            self.exc_text = f"{type(exc).__name__}: {exc}"[:600]
            print(f"!! phase exception: {self.exc_text}", flush=True)
        finally:
            await self.finish_capture()
            await self.teardown()
            self.write(True)
            print(f"checks: {len(self.ev.checks)} total, {self.ev.failed} failed; result: {self.doc['result']}; evidence: {self.out}", flush=True)
        return 0 if (self.ev.failed == 0 and self.exc_text is None) else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--smoke", action="store_true", help="brief mechanics check; not a performance verdict")
    parser.add_argument("--headed", action="store_true", help="visible Chrome window (reference environment); default headless")
    parser.add_argument("--preflight", action="store_true", help="short headed harness validation (PREFLIGHT_CFG); writes rerun-preflight.json; not a verdict")
    parser.add_argument("--selftest", action="store_true", help="pure helper self-test only (no browser)")
    parser.add_argument("--session", default=DEFAULT_SESSION)
    parser.add_argument("--chrome", default=DEFAULT_CHROME)
    parser.add_argument("--port", type=int, default=9224)
    parser.add_argument("--out", default=None)
    args = parser.parse_args()
    if args.selftest:
        import perf_helpers

        perf_helpers.selftest()
        return 0
    return asyncio.run(PerfRun(args).run())


if __name__ == "__main__":
    sys.exit(main())
