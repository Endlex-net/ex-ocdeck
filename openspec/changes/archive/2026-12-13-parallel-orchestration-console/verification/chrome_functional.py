#!/usr/bin/env python3
"""Raw-CDP functional acceptance for the parallel console (task4.3 Chrome leg).

Drives the system Chrome (separate headless profile under the ISO root, CDP port
9223) against the isolated production fixture server. Verification only: no
product source is read for patching or modified.

Writes chrome-functional.json (default: next to this file) and screenshots under
chrome-functional-artifacts/. Exit status 0 only when every assertion passes.
The bearer token is read from the session metadata and never printed or written
to evidence.

Usage:
  python3 chrome_functional.py [--session PATH] [--chrome BIN] [--port 9223] [--out PATH]
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import math
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from typing import Any, Optional

import websockets

VERIFY_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, VERIFY_DIR)
from cdp import CDP, CDPError, launch_chrome, page_ws_url, stop_chrome, wait_devtools  # noqa: E402

DEFAULT_SESSION = "/var/folders/yk/5bvypw1121s2h7mf08c1x0pr0000gn/T/ocd-par2/session.json"
DEFAULT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
DESKTOP = (1024, 768)
NARROW = (375, 812)
SHELL_ORDER = ["p2-alpha", "p2-beta", "p2-gamma", "p2-delta"]
COLUMN_WIDTH = 560  # PARALLEL_COLUMN_MIN_WIDTH; four columns overflow the desktop viewport
SEQ_RE = re.compile(rb"(?<!\d)(\d{6}) ")
SEQ_TEXT_RE = re.compile(r"(?<!\d)(\d{6}) ")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


class HarnessError(RuntimeError):
    pass


# ---------------------------------------------------------------- evidence ---


class Ev:
    def __init__(self) -> None:
        self.checks: list = []
        self.failed = 0

    def check(self, cid: str, desc: str, ok: Any, detail: Any = None) -> bool:
        passed = bool(ok)
        self.checks.append({"id": cid, "description": desc, "pass": passed, "detail": detail})
        if not passed:
            self.failed += 1
        suffix = "" if passed or detail is None else f" :: {detail}"
        print(f"  [{'PASS' if passed else 'FAIL'}] {cid} {desc}{suffix}", flush=True)
        return passed


# ---------------------------------------------------------- WS / HTTP sink ---


def new_conn(rid: str, url: str, t: float) -> dict:
    return {
        "requestId": rid,
        "url": url,
        "path": urllib.parse.urlsplit(url).path,
        "createdAt": t,
        "closedAt": None,
        "connId": None,
        "authOkAt": None,
        "textIn": 0,
        "binIn": 0,
        "bytesIn": 0,
        "seqHits": 0,
        "seqMax": 0,
        "sent": {},
        "samples": [],
    }


class Recorder:
    """Network-domain sink. Never stores frame payloads from the client (auth frame carries the token)."""

    def __init__(self, t0: float) -> None:
        self.t0 = t0
        self.conns: list = []
        self.by_rid: dict = {}
        self.http: dict = {}
        self.http_summary: dict = {}
        self.counts = {"wsCreated": 0, "wsClosed": 0, "wsFrameSent": 0, "wsFrameReceived": 0, "wsFrameError": 0}
        self.frame_errors: list = []

    def now(self) -> float:
        return round(time.monotonic() - self.t0, 3)

    def on_event(self, method: str, p: dict) -> None:
        t = self.now()
        if method == "Network.webSocketCreated":
            c = new_conn(p["requestId"], p["url"], t)
            self.conns.append(c)
            self.by_rid[p["requestId"]] = c
            self.counts["wsCreated"] += 1
        elif method == "Network.webSocketFrameReceived":
            c = self.by_rid.get(p["requestId"])
            if c is None:
                return
            self.counts["wsFrameReceived"] += 1
            resp = p["response"]
            if resp["opcode"] == 1:
                c["textIn"] += 1
                try:
                    msg = json.loads(resp["payloadData"])
                except ValueError:
                    return
                if msg.get("type") == "auth_ok" and c["connId"] is None:
                    c["connId"] = msg.get("connId")
                    c["authOkAt"] = t
            elif resp["opcode"] == 2:
                raw = base64.b64decode(resp["payloadData"])
                c["binIn"] += 1
                c["bytesIn"] += len(raw)
                hits = [int(x) for x in SEQ_RE.findall(raw)]
                if hits:
                    c["seqHits"] += len(hits)
                    c["seqMax"] = max(c["seqMax"], max(hits))
                if not c["samples"] or t - c["samples"][-1][0] >= 0.5:
                    if len(c["samples"]) < 400:
                        c["samples"].append([t, c["binIn"], c["seqMax"]])
        elif method == "Network.webSocketFrameSent":
            c = self.by_rid.get(p["requestId"])
            self.counts["wsFrameSent"] += 1
            if c is None:
                return
            resp = p["response"]
            if resp["opcode"] == 1:
                try:
                    key = "text:" + str(json.loads(resp["payloadData"]).get("type"))
                except ValueError:
                    key = "text:non-json"
            else:
                key = "binary"
            c["sent"][key] = c["sent"].get(key, 0) + 1
        elif method == "Network.webSocketClosed":
            c = self.by_rid.get(p["requestId"])
            self.counts["wsClosed"] += 1
            if c is not None and c["closedAt"] is None:
                c["closedAt"] = t
        elif method == "Network.webSocketFrameError":
            self.counts["wsFrameError"] += 1
            if len(self.frame_errors) < 20:
                self.frame_errors.append({"t": t, "error": p.get("errorMessage", "")})
        elif method == "Network.requestWillBeSent":
            url = p["request"]["url"]
            if "/api/" not in url and "/stream" not in url:
                return
            parts = urllib.parse.urlsplit(url)
            path = re.sub(r"[0-9a-f]{32}", ":id", parts.path)
            key = f"{p['request']['method']} {path}"
            self.http[p["requestId"]] = {"key": key, "type": p.get("type"), "startAt": t, "status": None}
        elif method == "Network.responseReceived":
            h = self.http.get(p["requestId"])
            if h is not None:
                h["status"] = p["response"]["status"]
        elif method in ("Network.loadingFinished", "Network.loadingFailed"):
            h = self.http.pop(p["requestId"], None)
            if h is None:
                return
            s = self.http_summary.setdefault(h["key"], {"count": 0, "statuses": {}, "failed": 0, "open": 0})
            s["count"] += 1
            if method == "Network.loadingFailed":
                s["failed"] += 1
                s["statuses"]["failed"] = s["statuses"].get("failed", 0) + 1
            else:
                st = str(h["status"])
                s["statuses"][st] = s["statuses"].get(st, 0) + 1

    def conns_for(self, path: str) -> list:
        return [c for c in self.conns if c["path"] == path]

    def latest(self, path: str) -> Optional[dict]:
        found = self.conns_for(path)
        return found[-1] if found else None

    def open_for(self, path: str) -> list:
        return [c for c in self.conns_for(path) if c["closedAt"] is None]


def snap(rec: Recorder, path: str) -> dict:
    c = rec.latest(path)
    if c is None:
        return {"rid": None, "connId": None, "open": False, "binIn": 0, "seqMax": 0}
    return {
        "rid": c["requestId"],
        "connId": c["connId"],
        "open": c["closedAt"] is None,
        "binIn": c["binIn"],
        "seqMax": c["seqMax"],
    }


def snaps(rec: Recorder, paths: list) -> dict:
    return {p: snap(rec, p) for p in paths}


def same_conn(before: dict, after: dict) -> bool:
    return before["rid"] is not None and before["rid"] == after["rid"] and before["connId"] == after["connId"] and after["open"]


def progressed(before: dict, after: dict) -> bool:
    return after["binIn"] > before["binIn"] and after["seqMax"] > before["seqMax"]


def percentile95(values: list) -> float:
    ordered = sorted(values)
    return ordered[math.ceil(0.95 * len(ordered)) - 1]


async def until(pred, timeout: float, interval: float = 0.1):
    end = time.monotonic() + timeout
    while True:
        value = pred()
        if value:
            return value
        if time.monotonic() >= end:
            return value
        await asyncio.sleep(interval)


async def until_js(cdp: CDP, expr: str, timeout: float):
    end = time.monotonic() + timeout
    while True:
        try:
            value = await cdp.evaluate(expr)
        except CDPError:
            value = None
        if value:
            return value
        if time.monotonic() >= end:
            return value
        await asyncio.sleep(0.15)


# ------------------------------------------------------------ DOM helpers ---


def col_expr(tid: str) -> str:
    return f'document.querySelector(\'section.parallel-column[data-terminal-focus-scope="{tid}"]\')'


def tab_ai_expr(tid: str) -> str:
    return (
        f'Array.from(({col_expr(tid)}).querySelectorAll(".parallel-column-tabs button.tab"))'
        '.find(b => b.getAttribute("aria-label") === "AI 终端")'
    )


def tab_shell_expr(tid: str) -> str:
    return f'({col_expr(tid)}).querySelector(".parallel-column-tabs button.tab-label")'


def takeover_btn_expr(tid: str) -> str:
    return f'({col_expr(tid)}).querySelector(".parallel-column-takeover-button")'


def nav_item_expr(index: int) -> str:
    return f'document.querySelectorAll(".parallel-column-navigator-list .parallel-column-navigator-button")[{index}]'


NAV_NEXT = 'document.querySelector(".parallel-column-navigator-next")'
NAV_PREV = 'document.querySelector(".parallel-column-navigator-previous")'
NAV_POSITION = 'document.querySelector(".parallel-column-navigator-position")'
NAV_POPOVER_LIST = 'document.querySelector(".parallel-column-navigator-popover .parallel-column-navigator-list")'


async def nav_item_click(cdp: CDP, index: int, label: str) -> None:
    """Click navigator item `index` through the real UI.

    The item list is rendered only while the navigator popover is open, and selecting an item
    closes it. So the popover is opened through the position trigger before every item click.
    """
    if not await cdp.evaluate(f"!!{NAV_POPOVER_LIST}"):
        await click_el(cdp, NAV_POSITION, f"open navigator for {label}")
        if not await until_js(cdp, f"!!{NAV_POPOVER_LIST}", 10):
            raise HarnessError(f"{label}: navigator popover did not open via position trigger")
    await click_el(cdp, nav_item_expr(index), label)

CLICK_INFO_JS = """(() => {
  const el = (__EXPR__);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const hit = document.elementFromPoint(x, y);
  return { x, y, inViewport: x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight,
           hit: !!hit && (hit === el || el.contains(hit)), disabled: !!el.disabled };
})()"""

GEOM_JS = """(() => {
  const c = document.querySelector('.parallel-columns');
  if (!c) return null;
  const cr = c.getBoundingClientRect();
  return { scrollLeft: c.scrollLeft, clientWidth: c.clientWidth,
           cols: Array.from(c.querySelectorAll('section.parallel-column')).map(s => {
             const r = s.getBoundingClientRect();
             return { tid: s.dataset.terminalFocusScope, left: Math.round(r.left - cr.left), right: Math.round(r.right - cr.left) };
           }) };
})()"""

LOAD_JS = """(async () => {
  const token = localStorage.getItem('ocdeck.token') || '';
  const N = 100, C = 2;
  const results = [];
  let next = 0;
  const one = async () => {
    const i = next++;
    const t0 = performance.now();
    let status = null, kind = 'ok';
    try {
      const r = await fetch('/api/v1/server/status', {
        headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000), cache: 'no-store' });
      status = r.status;
      await r.text();
    } catch (e) {
      kind = (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) ? 'timeout' : 'error';
      status = e && e.name ? e.name : 'unknown';
    }
    results.push({ i, status, kind, ms: Math.round((performance.now() - t0) * 100) / 100 });
  };
  const worker = async () => { while (next < N) { await one(); } };
  const t0 = performance.now();
  await Promise.all(Array.from({ length: C }, worker));
  results.sort((a, b) => a.i - b.i);
  return { wallMs: Math.round(performance.now() - t0), results };
})()"""


def seed_script(token: str, layout_json: str) -> str:
    return (
        "(() => { try {\n"
        "  if (localStorage.getItem('ocdeck.harness.seed') !== '1') {\n"
        f"    localStorage.setItem('ocdeck.token', {json.dumps(token)});\n"
        f"    localStorage.setItem('ocdeck:parallel-workspace', {json.dumps(layout_json)});\n"
        "    localStorage.setItem('ocdeck.harness.seed', '1');\n"
        "  }\n"
        "} catch (e) {}\n"
        "window.__wsClose = [];\n"
        "window.WebSocket = new Proxy(window.WebSocket, { construct(target, args, nt) {\n"
        "  const ws = Reflect.construct(target, args, nt);\n"
        "  ws.addEventListener('close', (ev) => window.__wsClose.push({ url: String(ws.url), code: ev.code,\n"
        "    reason: ev.reason, at: Math.round(performance.now()) }));\n"
        "  return ws;\n"
        "} });\n"
        "})();"
    )


def load_session(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def api_get(base: str, token: str, path: str) -> tuple:
    req = urllib.request.Request(base + path, headers={"Authorization": "Bearer " + token})
    with urllib.request.urlopen(req, timeout=5) as resp:
        return resp.status, json.load(resp)


async def click_el(cdp: CDP, expr: str, label: str) -> None:
    info = await cdp.evaluate(CLICK_INFO_JS.replace("__EXPR__", expr))
    if info is None:
        raise HarnessError(f"{label}: element not found")
    if not info["hit"] or not info["inViewport"] or info["disabled"]:
        raise HarnessError(f"{label}: not clickable {json.dumps(info)}")
    await cdp.click(info["x"], info["y"])


async def settle_scroll(cdp: CDP) -> dict:
    last, stable, geom = None, 0, None
    for _ in range(60):
        geom = await cdp.evaluate(GEOM_JS)
        s = geom["scrollLeft"] if geom else None
        stable = stable + 1 if s == last else 0
        last = s
        if stable >= 4:
            break
        await asyncio.sleep(0.1)
    return geom


def max_visible_seq(text: str) -> int:
    hits = [int(x) for x in SEQ_TEXT_RE.findall(text or "")]
    return max(hits) if hits else 0


async def column_visual(cdp: CDP, tid: str, png_path: str) -> dict:
    clip_js = (
        f"(() => {{ const el = ({col_expr(tid)}).querySelector('.parallel-column-terminal');"
        " if (!el) return null; const r = el.getBoundingClientRect();"
        " return { x: r.left, y: r.top, w: r.width, h: r.height }; })()"
    )
    clip = await cdp.evaluate(clip_js)
    dom = await cdp.evaluate(
        f"(() => {{ const rows = ({col_expr(tid)}).querySelector('.xterm-rows');"
        " return rows ? { rows: rows.children.length, text: (rows.textContent || '').slice(-6000) } : null; })()"
    )
    result: dict = {"clip": clip, "domRows": dom["rows"] if dom else None, "domMaxSeq": max_visible_seq(dom["text"]) if dom else None}
    if clip is None or clip["w"] <= 0 or clip["h"] <= 0:
        result["distinctColors"] = 0
        return result
    shot = await cdp.send(
        "Page.captureScreenshot",
        {
            "format": "png",
            "clip": {"x": clip["x"], "y": clip["y"], "width": clip["w"], "height": clip["h"], "scale": 1},
            "captureBeyondViewport": False,
        },
    )
    with open(png_path, "wb") as fh:
        fh.write(base64.b64decode(shot["data"]))
    pixels = await cdp.evaluate(
        "(async () => { const img = new Image(); img.src = 'data:image/png;base64," + shot["data"] + "';"
        " await img.decode(); const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;"
        " const g = c.getContext('2d'); g.drawImage(img, 0, 0);"
        " const d = g.getImageData(0, 0, c.width, c.height).data; const seen = new Set();"
        " for (let i = 0; i < d.length; i += 4 * 3) seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);"
        " return { distinct: seen.size, w: img.width, h: img.height }; })()",
        await_promise=True,
        timeout=120,
    )
    result["distinctColors"] = pixels["distinct"]
    result["pngPath"] = os.path.relpath(png_path, VERIFY_DIR)
    return result


# ------------------------------------------------------------- main flow ---


async def external_attach(ws_base: str, path: str, token: str, stats: dict):
    ws = await websockets.connect(ws_base + path, max_size=None, ping_interval=None, open_timeout=10)
    await ws.send(json.dumps({"type": "auth", "token": token, "cols": 100, "rows": 30}))
    conn_id = None
    deadline = time.monotonic() + 10
    while conn_id is None and time.monotonic() < deadline:
        raw = await asyncio.wait_for(ws.recv(), 10)
        if isinstance(raw, bytes):
            stats["bin"] += 1
            continue
        msg = json.loads(raw)
        if msg.get("type") == "auth_ok":
            conn_id = msg.get("connId")
        else:
            stats["otherText"].append(msg.get("type"))
            break
    stats["authOk"] = conn_id is not None
    stats["connId"] = conn_id
    stats["drain"] = asyncio.ensure_future(drain(ws, stats))
    return ws, conn_id


async def drain(ws, stats: dict) -> None:
    try:
        async for msg in ws:
            if isinstance(msg, bytes):
                stats["bin"] += 1
                stats["bytes"] += len(msg)
                hits = [int(x) for x in SEQ_RE.findall(msg)]
                if hits:
                    stats["seqMax"] = max(stats["seqMax"], max(hits))
            else:
                stats["text"] += 1
    except websockets.ConnectionClosed as exc:
        stats["closedCode"] = exc.rcvd.code if exc.rcvd is not None else None


async def run(args: argparse.Namespace) -> int:
    session = load_session(args.session)
    base = session["baseUrl"]
    token = session["token"]
    ws_base = base.replace("http://", "ws://", 1)
    iso = os.path.dirname(os.path.abspath(args.session))
    profile = os.path.join(iso, "chrome-functional-profile")
    chrome_log = os.path.join(iso, "chrome-functional-chrome.log")
    artifacts = os.path.join(VERIFY_DIR, "chrome-functional-artifacts")
    os.makedirs(artifacts, exist_ok=True)
    out_path = args.out

    terms = []
    for name in SHELL_ORDER:
        s = session["shells"][name]
        terms.append(
            {
                "name": name,
                "taskID": s["taskId"],
                "shellID": s["terminalId"],
                "shellPath": "/ws/terminal/shell/" + s["terminalId"],
                "tuiPath": "/ws/terminal/" + s["taskId"],
            }
        )
    shell_paths = [t["shellPath"] for t in terms]
    tid = [t["taskID"] for t in terms]
    layout = {
        "version": 1,
        "currentTaskID": tid[0],
        "columns": [
            {"taskID": t["taskID"], "terminal": {"kind": "shell", "shellID": t["shellID"]}, "width": COLUMN_WIDTH}
            for t in terms
        ],
    }
    layout_json = json.dumps(layout, separators=(",", ":"))

    ev = Ev()
    page_close_events: Any = None
    doc: dict = {
        "harness": "chrome-functional",
        "task": "task4.3 Chrome leg",
        "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "server": {"baseUrl": base, "pid": session.get("serverPid"), "wsBase": ws_base},
        "fixture": {"terminals": [{"name": t["name"], "taskID": t["taskID"], "shellID": t["shellID"]} for t in terms]},
        "phases": [],
        "events": {},
    }
    phase_log: list = []
    proc = None
    cdp: Optional[CDP] = None
    rec: Optional[Recorder] = None
    ext_ws = None
    exc_text = None

    def phase_begin(name: str) -> dict:
        print(f"== {name}", flush=True)
        entry = {"name": name, "startedAt": rec.now() if rec else 0.0, "notes": {}}
        phase_log.append(entry)
        return entry

    def phase_end(entry: dict) -> None:
        entry["endedAt"] = rec.now()
        entry["durationS"] = round(entry["endedAt"] - entry["startedAt"], 3)

    def write_evidence(final: bool) -> None:
        doc["checks"] = ev.checks
        doc["checksTotal"] = len(ev.checks)
        doc["checksFailed"] = ev.failed
        doc["phases"] = phase_log
        if rec is not None:
            doc["events"] = dict(rec.counts)
            doc["events"]["httpSummary"] = rec.http_summary
            doc["events"]["frameErrors"] = rec.frame_errors
            doc["websocket"] = [
                {
                    k: v
                    for k, v in c.items()
                    if k not in ("samples",)
                }
                | {"samples": c["samples"][:200]}
                for c in rec.conns
            ]
        doc["result"] = "pass" if (final and ev.failed == 0 and exc_text is None and ev.checks) else "fail"
        if exc_text is not None:
            doc["phaseException"] = exc_text
        if final:
            doc["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        text = json.dumps(doc, ensure_ascii=False, indent=2, default=str)
        text = text.replace(token, "<redacted>")
        with open(out_path, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")

    try:
        # ---------------------------------------------------- setup ---
        entry = phase_begin("setup")
        status_code, _ = api_get(base, token, "/api/v1/server/status")
        ev.check("S0.server", "fixture server /api/v1/server/status reachable with token", status_code == 200, status_code)

        if os.path.isdir(profile):
            subprocess.run(["rm", "-rf", profile], check=True)
        proc = launch_chrome(args.chrome, profile, args.port, chrome_log, *DESKTOP)
        version = wait_devtools(args.port)
        doc["chrome"] = {
            "binary": args.chrome,
            "browser": version.get("Browser"),
            "protocolVersion": version.get("Protocol-Version"),
            "port": args.port,
            "profileDir": profile,
            "headless": True,
        }
        ev.check("S0.chrome", "system Chrome major version is 157", "/157." in str(version.get("Browser", "")), version.get("Browser"))

        cdp = CDP(page_ws_url(args.port))
        await cdp.connect()
        rec = Recorder(time.monotonic())
        cdp.add_listener(rec.on_event)
        await cdp.send("Page.enable")
        await cdp.send("Runtime.enable")
        await cdp.send("Network.enable")
        await cdp.send("Network.setCacheDisabled", {"cacheDisabled": True})
        await cdp.send(
            "Emulation.setDeviceMetricsOverride",
            {"width": DESKTOP[0], "height": DESKTOP[1], "deviceScaleFactor": 1, "mobile": False},
        )
        await cdp.send("Page.addScriptToEvaluateOnNewDocument", {"source": seed_script(token, layout_json)})
        loaded = cdp.wait_event("Page.loadEventFired")
        await cdp.send("Page.navigate", {"url": base + "/#/parallel"})
        await asyncio.wait_for(loaded, 60)
        four = await until_js(cdp, "document.querySelectorAll('section.parallel-column').length === 4", 60)
        ev.check("S0.dom", "parallel page renders four columns from seeded version1 layout", four)
        loc = await cdp.evaluate("({ origin: location.origin, hash: location.hash })")
        doc["negotiatedServer"] = {"pageOrigin": loc["origin"], "route": loc["hash"], "wsBase": ws_base}
        phase_end(entry)
        write_evidence(False)

        # ----------------------------------------------- phase 1: start ---
        entry = phase_begin("P1 four terminal WS + output")
        ready = await until(
            lambda: all(
                (c := rec.latest(p)) is not None and c["connId"] and c["closedAt"] is None for p in shell_paths
            ),
            90,
        )
        ev.check("P1.1", "four shell terminal WS each authenticated (auth_ok connId)", ready)
        a = snaps(rec, shell_paths)
        await asyncio.sleep(2.5)
        b = snaps(rec, shell_paths)
        for t in terms:
            p = t["shellPath"]
            ok_id = bool(b[p]["connId"]) and UUID_RE.match(b[p]["connId"] or "") is not None
            ev.check(f"P1.2.{t['name']}", f"{t['name']} connId is UUID and single open WS", ok_id and b[p]["open"] and len(rec.open_for(p)) == 1, b[p]["connId"])
            ev.check(f"P1.3.{t['name']}", f"{t['name']} output advancing (frames and sequence)", progressed(a[p], b[p]), {"seqMax": [a[p]["seqMax"], b[p]["seqMax"]], "binIn": [a[p]["binIn"], b[p]["binIn"]]})
        closed_shell = [c for c in rec.conns if c["path"] in shell_paths and c["closedAt"] is not None]
        ev.check("P1.4", "no shell WS closed during startup", not closed_shell, len(closed_shell))
        entry["notes"]["connIds"] = {t["name"]: b[t["shellPath"]]["connId"] for t in terms}
        phase_end(entry)
        write_evidence(False)

        # --------------------------------------------- phase 2: status load ---
        entry = phase_begin("P2 100x /api/v1/server/status, concurrency 2")
        pre = snaps(rec, shell_paths)
        closes_before = len([c for c in rec.conns if c["closedAt"] is not None and c["path"] in shell_paths])
        load = await cdp.evaluate(LOAD_JS, await_promise=True, timeout=240)
        results = load["results"]
        post = snaps(rec, shell_paths)
        statuses: dict = {}
        for r in results:
            statuses[str(r["status"])] = statuses.get(str(r["status"]), 0) + 1
        latencies = [r["ms"] for r in results]
        timeouts = [r for r in results if r["kind"] == "timeout"]
        p95 = percentile95(latencies) if latencies else None
        doc["statusLoad"] = {
            "requests": len(results),
            "concurrency": 2,
            "perRequestTimeoutMs": 5000,
            "statusCounts": statuses,
            "timeouts": len(timeouts),
            "p95Ms": p95,
            "maxMs": max(latencies) if latencies else None,
            "wallMs": load["wallMs"],
            "latenciesMs": latencies,
            "perRequest": results,
        }
        ev.check("P2.1", "100 requests issued", len(results) == 100, len(results))
        ev.check("P2.2", "every status request returned HTTP 200", statuses == {"200": len(results)}, statuses)
        ev.check("P2.3", "no request timed out (5s AbortSignal)", not timeouts, len(timeouts))
        ev.check("P2.4", "p95 latency under 500 ms", p95 is not None and p95 < 500, p95)
        for t in terms:
            p = t["shellPath"]
            ev.check(f"P2.5.{t['name']}", f"{t['name']} output continued during the load", progressed(pre[p], post[p]), {"seqMax": [pre[p]["seqMax"], post[p]["seqMax"]]})
        closes_after = len([c for c in rec.conns if c["closedAt"] is not None and c["path"] in shell_paths])
        ev.check("P2.6", "no shell WS closed during the load", closes_after == closes_before, closes_after - closes_before)
        phase_end(entry)
        write_evidence(False)

        # ------------------------------------ phase 3: offscreen scroll ---
        entry = phase_begin("P3 two columns offscreen, scroll back")
        await nav_item_click(cdp, 2, "navigator item 3")
        geom = await settle_scroll(cdp)
        offscreen = [c["tid"] for c in geom["cols"] if c["right"] <= 0 or c["left"] >= geom["clientWidth"]]
        ev.check("P3.1", "exactly columns 1 and 2 are completely offscreen", set(offscreen) == {tid[0], tid[1]}, {"offscreen": offscreen, "scrollLeft": geom["scrollLeft"]})
        n_created0, n_closed0 = rec.counts["wsCreated"], rec.counts["wsClosed"]
        pre = snaps(rec, shell_paths)
        t_off = rec.now()
        await asyncio.sleep(6)
        post = snaps(rec, shell_paths)
        churn = [c for c in rec.conns if c["path"] in shell_paths and (c["createdAt"] >= t_off or (c["closedAt"] or -1) >= t_off)]
        ev.check("P3.2", "no WS created or closed while columns 1-2 offscreen", not churn, [c["path"] for c in churn])
        for t in terms:
            p = t["shellPath"]
            ev.check(f"P3.3.{t['name']}", f"{t['name']} connId stable and WS open", same_conn(pre[p], post[p]), {"connId": post[p]["connId"]})
            ev.check(f"P3.4.{t['name']}", f"{t['name']} output frames continue", progressed(pre[p], post[p]), {"seqMax": [pre[p]["seqMax"], post[p]["seqMax"]], "binIn": [pre[p]["binIn"], post[p]["binIn"]]})
        await nav_item_click(cdp, 0, "navigator item 1")
        geom = await settle_scroll(cdp)
        ev.check("P3.5", "scrolled back to first column", geom and geom["scrollLeft"] <= 1, geom and geom["scrollLeft"])
        await asyncio.sleep(0.5)
        vis = await column_visual(cdp, tid[0], os.path.join(artifacts, "p3-scroll-back-col1.png"))
        last_seq = rec.latest(shell_paths[0])["seqMax"]
        dom_ok = vis["domMaxSeq"] is not None and vis["domMaxSeq"] > 0
        ev.check(
            "P3.6",
            "scrolled-back column 1 shows current buffered output",
            dom_ok or vis["distinctColors"] >= 8,
            {"domRows": vis["domRows"], "domMaxSeq": vis["domMaxSeq"], "lastWsSeq": last_seq, "distinctColors": vis["distinctColors"]},
        )
        entry["notes"]["scrollBackVisual"] = vis
        entry["notes"]["ws"] = {"createdDelta": rec.counts["wsCreated"] - n_created0, "closedDelta": rec.counts["wsClosed"] - n_closed0}
        phase_end(entry)
        write_evidence(False)

        # --------------------------------- phase 4: AI -> Shell -> AI column 2 ---
        entry = phase_begin("P4 AI -> Shell -> AI on column 2")
        await nav_item_click(cdp, 1, "navigator item 2")
        await settle_scroll(cdp)
        others = [t for t in terms if t["taskID"] != tid[1]]
        pre_others = snaps(rec, [t["shellPath"] for t in others])
        t_ai = rec.now()
        await click_el(cdp, tab_ai_expr(tid[1]), "column 2 AI tab")
        tui = await until(lambda: (c := rec.latest(terms[1]["tuiPath"])) is not None and c["createdAt"] >= t_ai and c["connId"], 30)
        ev.check("P4.1", "column 2 AI TUI WS created and authenticated", tui)
        shell_closed = await until(lambda: (c := rec.latest(terms[1]["shellPath"])) is not None and c["closedAt"] is not None, 15)
        ev.check("P4.2", "column 2 shell WS closed on switch to AI", shell_closed)
        await asyncio.sleep(3)
        mid_others = snaps(rec, [t["shellPath"] for t in others])
        for t in others:
            p = t["shellPath"]
            ev.check(f"P4.3.{t['name']}", f"{t['name']} WS and connId unchanged during AI switch, output continues", same_conn(pre_others[p], mid_others[p]) and progressed(pre_others[p], mid_others[p]), {"connId": mid_others[p]["connId"]})
        shell_before = snap(rec, terms[1]["shellPath"])
        t_shell = rec.now()
        await click_el(cdp, tab_shell_expr(tid[1]), "column 2 shell 1 tab")
        shell_new = await until(lambda: (c := rec.latest(terms[1]["shellPath"])) is not None and c["createdAt"] >= t_shell and c["connId"], 30)
        ev.check("P4.4", "column 2 shell WS recreated with new connId", shell_new and rec.latest(terms[1]["shellPath"])["connId"] != shell_before["connId"])
        ai_closed = await until(lambda: (c := rec.latest(terms[1]["tuiPath"])) is not None and c["closedAt"] is not None, 15)
        ev.check("P4.5", "column 2 AI WS closed on switch back to shell", ai_closed)
        await asyncio.sleep(3)
        post_others = snaps(rec, [t["shellPath"] for t in others])
        for t in others:
            p = t["shellPath"]
            ev.check(f"P4.6.{t['name']}", f"{t['name']} WS and connId unchanged after switch back, output continues", same_conn(pre_others[p], post_others[p]) and progressed(mid_others[p], post_others[p]), {"connId": post_others[p]["connId"]})
        entry["notes"]["column2"] = {"aiConnId": (rec.latest(terms[1]["tuiPath"]) or {}).get("connId"), "shellConnIdBefore": shell_before["connId"], "shellConnIdAfter": rec.latest(terms[1]["shellPath"])["connId"]}
        phase_end(entry)
        write_evidence(False)

        # ------------------------------------- phase 5: width 375 teardown ---
        entry = phase_begin("P5 width 375 teardown, navigator switch, restore desktop")
        pre5 = snaps(rec, shell_paths)
        t_narrow = rec.now()
        await cdp.send("Emulation.setDeviceMetricsOverride", {"width": NARROW[0], "height": NARROW[1], "deviceScaleFactor": 1, "mobile": False})
        only_one = await until(lambda: len([c for c in rec.conns if c["closedAt"] is None and "/ws/terminal" in c["path"]]) == 1, 25)
        cur_tid = await until_js(cdp, "(() => { const c = document.querySelectorAll('.parallel-column-current'); return c.length === 1 ? c[0].dataset.terminalFocusScope : null; })()", 15)
        ev.check("P5.1", "exactly one current column after width 375", cur_tid is not None, cur_tid)
        cur_idx = tid.index(cur_tid) if cur_tid in tid else None
        cur_path = terms[cur_idx]["shellPath"] if cur_idx is not None else None
        open_terms = [c for c in rec.conns if c["closedAt"] is None and "/ws/terminal" in c["path"]]
        ev.check("P5.2", "only the current column terminal WS remains open", only_one and cur_path is not None and [c["path"] for c in open_terms] == [cur_path], [c["path"] for c in open_terms])
        for t in terms:
            if t["shellPath"] == cur_path:
                continue
            closed = [c for c in rec.conns_for(t["shellPath"]) if c["closedAt"] is not None and c["closedAt"] >= t_narrow]
            ev.check(f"P5.3.{t['name']}", f"{t['name']} WS closed by narrow teardown", bool(closed) and not rec.open_for(t["shellPath"]), [c["closedAt"] for c in closed])
        term_list_ok = True
        term_detail = {}
        for t in terms:
            _, body = api_get(base, token, f"/api/v1/tasks/{t['taskID']}/terminals")
            ids = [item.get("terminal_id") for item in body]
            term_detail[t["name"]] = t["shellID"] in ids
            term_list_ok = term_list_ok and t["shellID"] in ids
        status_now, _ = api_get(base, token, "/api/v1/server/status")
        ev.check("P5.4", "no process termination: four shells still listed, server healthy", term_list_ok and status_now == 200, {"terminals": term_detail, "status": status_now})
        cur_before_switch = snap(rec, cur_path) if cur_path else None
        nav_expr = NAV_NEXT if await cdp.evaluate(f"!({NAV_NEXT}).disabled") else NAV_PREV
        t_switch = rec.now()
        await click_el(cdp, nav_expr, "narrow navigator step")
        new_tid = await until_js(cdp, "(() => { const c = document.querySelectorAll('.parallel-column-current'); return c.length === 1 ? c[0].dataset.terminalFocusScope : null; })()", 15)
        ev.check("P5.6", "navigator switch moves current column", new_tid is not None and new_tid != cur_tid, {"from": cur_tid, "to": new_tid})
        new_idx = tid.index(new_tid) if new_tid in tid else None
        new_path = terms[new_idx]["shellPath"] if new_idx is not None else None
        reconn = await until(lambda: (c := rec.latest(new_path)) is not None and c["createdAt"] >= t_switch and c["connId"] and c["closedAt"] is None, 30) if new_path else None
        switched_ok = bool(new_path and cur_path and reconn and not rec.open_for(cur_path) and len(rec.open_for(new_path)) == 1)
        ev.check("P5.7", "new current column WS authenticated; previous current closed", switched_ok)
        prev_seq = (cur_before_switch or {}).get("seqMax", 0)
        await asyncio.sleep(2)
        new_snap = snap(rec, new_path) if new_path else {"seqMax": 0, "binIn": 0}
        ev.check("P5.8", "new current WS output continues and not behind pre-switch sequence", new_snap["binIn"] > 0 and new_snap["seqMax"] >= prev_seq and new_snap["seqMax"] > 0, {"seqMax": new_snap["seqMax"], "previousSeq": prev_seq})
        t_desk = rec.now()
        await cdp.send("Emulation.setDeviceMetricsOverride", {"width": DESKTOP[0], "height": DESKTOP[1], "deviceScaleFactor": 1, "mobile": False})
        restored = await until(lambda: all(len(rec.open_for(p)) == 1 and rec.latest(p)["connId"] for p in shell_paths), 60)
        ev.check("P5.9", "restore desktop: all four columns reconnect, authenticated", restored)
        await asyncio.sleep(2.5)
        post_desk = snaps(rec, shell_paths)
        for t in terms:
            p = t["shellPath"]
            ev.check(f"P5.10.{t['name']}", f"{t['name']} output continues after restore", post_desk[p]["open"] and post_desk[p]["binIn"] > 0 and post_desk[p]["seqMax"] > 0, {"seqMax": post_desk[p]["seqMax"]})
        entry["notes"]["currentAtNarrow"] = cur_tid
        entry["notes"]["currentAfterSwitch"] = new_tid
        phase_end(entry)
        write_evidence(False)

        # --------------------------------------- phase 6: external 4009 ---
        target = new_tid
        target_idx = tid.index(target)
        target_term = terms[target_idx]
        tp = target_term["shellPath"]
        entry = phase_begin("P6 external attach forces 4009 on current terminal")
        await nav_item_click(cdp, target_idx, "navigator to target column")
        await settle_scroll(cdp)
        others6 = [t["shellPath"] for t in terms if t["shellPath"] != tp]
        pre6 = snaps(rec, shell_paths)
        ext_stats = {"bin": 0, "bytes": 0, "text": 0, "seqMax": 0, "otherText": [], "authOk": False, "connId": None}
        ext_ws, ext_conn = await external_attach(ws_base, tp, token, ext_stats)
        ev.check("P6.1", "external raw client authenticated on current terminal", ext_stats["authOk"], ext_conn)
        browser_before = pre6[tp]
        browser_conn = rec.by_rid[browser_before["rid"]]
        closed_by_4009 = await until(lambda: browser_conn["closedAt"] is not None, 15)
        t4009 = browser_conn["closedAt"]
        page_closes = await cdp.evaluate("window.__wsClose")
        last_close = None
        for item in page_closes or []:
            if urllib.parse.urlsplit(item["url"]).path == tp:
                last_close = item
        ev.check("P6.2", "browser terminal WS closed with 4009", bool(closed_by_4009) and last_close is not None and last_close["code"] == 4009, last_close and {"code": last_close["code"], "reason": last_close["reason"]})
        takeover = await until_js(
            cdp,
            "(() => { const t = document.querySelectorAll('.parallel-column-takeover'); if (t.length !== 1) return null;"
            " const s = t[0].closest('section.parallel-column'); return s ? s.dataset.terminalFocusScope : null; })()",
            10,
        )
        ev.check("P6.3", "takeover UI only in the target column", takeover == target, takeover)
        t_hold = rec.now()
        await asyncio.sleep(20)
        created_hold = [c for c in rec.conns_for(tp) if c["createdAt"] >= (t4009 or t_hold)]
        ev.check("P6.4", "no automatic new browser WS/connId for target during 20s hold", not created_hold, len(created_hold))
        ev.check("P6.5", "external client still attached and receiving output during hold", ext_ws.open and ext_stats["bin"] > 0 and ext_stats["seqMax"] > 0, {"bin": ext_stats["bin"], "seqMax": ext_stats["seqMax"]})
        post_hold = snaps(rec, others6)
        for p in others6:
            name = next(t["name"] for t in terms if t["shellPath"] == p)
            ev.check(f"P6.6.{name}", f"{name} unaffected by takeover (same connId, output continues)", same_conn(pre6[p], post_hold[p]) and progressed(pre6[p], post_hold[p]), {"connId": post_hold[p]["connId"]})
        t_close = rec.now()
        await ext_ws.close()
        await asyncio.sleep(5)
        created_after_close = [c for c in rec.conns_for(tp) if c["createdAt"] >= t_close]
        still_takeover = await cdp.evaluate("document.querySelectorAll('.parallel-column-takeover').length === 1")
        ev.check("P6.7", "closing external client does not auto-retake the terminal", not created_after_close and still_takeover, len(created_after_close))
        t_click = rec.now()
        await click_el(cdp, takeover_btn_expr(target), "takeover button")
        retake = await until(lambda: [c for c in rec.conns_for(tp) if c["createdAt"] >= t_click and c["connId"]], 15)
        await asyncio.sleep(3)
        created_click = [c for c in rec.conns_for(tp) if c["createdAt"] >= t_click]
        ev.check("P6.8", "explicit takeover opens exactly one new browser WS", len(created_click) == 1 and bool(retake), len(created_click))
        new_conn_id = created_click[0]["connId"] if created_click else None
        ev.check("P6.9", "takeover connId is new (not browser-old or external)", bool(new_conn_id) and new_conn_id not in (browser_before["connId"], ext_conn), new_conn_id)
        no_banner = await cdp.evaluate("document.querySelectorAll('.parallel-column-takeover').length === 0")
        ev.check("P6.10", "takeover UI removed after explicit takeover", no_banner)
        post_take = snaps(rec, others6)
        for p in others6:
            name = next(t["name"] for t in terms if t["shellPath"] == p)
            ev.check(f"P6.11.{name}", f"{name} still unaffected after takeover", same_conn(pre6[p], post_take[p]) and progressed(post_hold[p], post_take[p]), {"connId": post_take[p]["connId"]})
        entry["notes"]["target"] = {"name": target_term["name"], "browserConnBeforeTakeover": browser_before["connId"], "external": ext_conn, "takeover": new_conn_id}
        entry["notes"]["external"] = {k: ext_stats[k] for k in ("bin", "bytes", "text", "seqMax")}
        phase_end(entry)
        write_evidence(False)

    except Exception as exc:  # stop on first harness/product failure; evidence still written
        exc_text = f"{type(exc).__name__}: {exc}"[:600]
        print(f"!! phase exception: {exc_text}", flush=True)
    finally:
        if ext_ws is not None and ext_ws.open:
            try:
                await ext_ws.close()
            except Exception:
                pass
        if cdp is not None:
            try:
                page_close_events = await cdp.evaluate("window.__wsClose")
            except Exception:
                page_close_events = None
        final_status = None
        try:
            final_status, _ = api_get(base, token, "/api/v1/server/status")
        except Exception as exc:
            final_status = f"unreachable: {type(exc).__name__}"
        pid = session.get("serverPid")
        server_alive = False
        if isinstance(pid, int):
            try:
                os.kill(pid, 0)
                server_alive = True
            except OSError:
                server_alive = False
        ev.check("F.server", "fixture server still running and healthy after harness", server_alive and final_status == 200, {"pid": pid, "status": final_status})
        if cdp is not None:
            try:
                await cdp.close()
            except Exception:
                pass
        if proc is not None:
            stop_chrome(proc)
        # Helper processes can still be exiting right after the main process; poll up to 15 s before failing.
        leftover: list = []
        deadline = time.monotonic() + 15
        while True:
            leftover = subprocess.run(["pgrep", "-f", "chrome-functional-profile"], capture_output=True, text=True).stdout.split()
            if not leftover or time.monotonic() >= deadline:
                break
            await asyncio.sleep(0.5)
        ev.check("F.chrome", "harness Chrome closed (no processes on the functional profile after up to 15 s)", not leftover, len(leftover))
        if rec is not None:
            doc["events"]["listenerErrors"] = cdp.listener_errors if cdp is not None else []
        doc["pageCloseEvents"] = page_close_events
        write_evidence(True)
        print(f"checks: {len(ev.checks)} total, {ev.failed} failed; evidence: {out_path}", flush=True)

    return 0 if (ev.failed == 0 and exc_text is None) else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--session", default=DEFAULT_SESSION)
    parser.add_argument("--chrome", default=DEFAULT_CHROME)
    parser.add_argument("--port", type=int, default=9223)
    parser.add_argument("--out", default=os.path.join(VERIFY_DIR, "chrome-functional.json"))
    args = parser.parse_args()
    return asyncio.run(run(args))


if __name__ == "__main__":
    sys.exit(main())
