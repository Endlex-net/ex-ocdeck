"""Minimal raw Chrome DevTools Protocol client for the verification harness.

Stdlib + websockets only. No product code is imported; this module only speaks
CDP JSON over WebSocket to a Chrome started with --remote-debugging-port.
"""

from __future__ import annotations

import asyncio
import itertools
import json
import subprocess
import time
import urllib.request
from typing import Any, Callable, Optional

import websockets


class CDPError(RuntimeError):
    """CDP command, evaluation, or transport failure."""


class CDP:
    def __init__(self, ws_url: str) -> None:
        self._url = ws_url
        self._ws: Any = None
        self._ids = itertools.count(1)
        self._pending: dict = {}
        self._listeners: list = []
        self._waiters: list = []
        self._reader: Optional[asyncio.Future] = None
        self.listener_errors: list = []

    async def __aenter__(self) -> "CDP":
        await self.connect()
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()

    async def connect(self) -> None:
        self._ws = await websockets.connect(self._url, max_size=None, ping_interval=None, open_timeout=10)
        self._reader = asyncio.ensure_future(self._read_loop())

    async def close(self) -> None:
        if self._reader is not None:
            self._reader.cancel()
        if self._ws is not None:
            await self._ws.close()

    def add_listener(self, fn: Callable[[str, dict], None]) -> None:
        """Synchronous event sink; exceptions are recorded, never kill the reader."""
        self._listeners.append(fn)

    def wait_event(self, method: str, predicate: Callable[[dict], bool] = lambda p: True) -> asyncio.Future:
        fut = asyncio.get_running_loop().create_future()
        self._waiters.append((method, predicate, fut))
        return fut

    async def _read_loop(self) -> None:
        try:
            async for raw in self._ws:
                msg = json.loads(raw)
                if "id" in msg:
                    fut = self._pending.pop(msg["id"], None)
                    if fut is None or fut.done():
                        continue
                    if "error" in msg:
                        fut.set_exception(CDPError(str(msg["error"].get("message", "cdp error"))))
                    else:
                        fut.set_result(msg.get("result", {}))
                    continue
                method = msg.get("method")
                if method is None:
                    continue
                params = msg.get("params", {})
                for fn in list(self._listeners):
                    try:
                        fn(method, params)
                    except Exception as exc:  # keep the reader alive; reported by harness
                        self.listener_errors.append(f"{method}: {exc!r}")
                for item in list(self._waiters):
                    wm, pred, fut = item
                    if wm == method and not fut.done() and pred(params):
                        fut.set_result(params)
                        self._waiters.remove(item)
        except websockets.ConnectionClosed:
            pass
        finally:
            for fut in self._pending.values():
                if not fut.done():
                    fut.set_exception(CDPError("CDP connection closed"))
            self._pending.clear()

    async def send(self, method: str, params: Optional[dict] = None, timeout: float = 30.0) -> dict:
        msg_id = next(self._ids)
        fut = asyncio.get_running_loop().create_future()
        self._pending[msg_id] = fut
        await self._ws.send(json.dumps({"id": msg_id, "method": method, "params": params or {}}))
        return await asyncio.wait_for(fut, timeout)

    async def evaluate(self, expression: str, *, await_promise: bool = False, timeout: float = 60.0) -> Any:
        res = await self.send(
            "Runtime.evaluate",
            {"expression": expression, "awaitPromise": await_promise, "returnByValue": True},
            timeout,
        )
        details = res.get("exceptionDetails")
        if details:
            text = (details.get("exception") or {}).get("description") or details.get("text", "")
            raise CDPError("evaluate failed: " + text[:300])
        return res.get("result", {}).get("value")

    async def click(self, x: float, y: float) -> None:
        """Real pointer input through CDP Input domain (move, press, release)."""
        await self.send("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": x, "y": y})
        for kind in ("mousePressed", "mouseReleased"):
            await self.send(
                "Input.dispatchMouseEvent",
                {"type": kind, "x": x, "y": y, "button": "left", "clickCount": 1},
            )


def http_json(url: str, timeout: float = 5.0) -> Any:
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return json.load(resp)


def launch_chrome(
    binary: str,
    profile_dir: str,
    port: int,
    log_path: str,
    width: int,
    height: int,
    headless: bool = True,
) -> subprocess.Popen:
    """Start Chrome with a dedicated profile. headless=False opens a visible window.

    No performance-affecting flags are added (no renderer-backgrounding or occlusion switches).
    """
    log = open(log_path, "ab")
    args = [binary]
    if headless:
        args.append("--headless=new")
    args += [
        f"--remote-debugging-port={port}",
        f"--user-data-dir={profile_dir}",
        "--remote-allow-origins=*",
        "--no-first-run",
        "--no-default-browser-check",
        f"--window-size={width},{height}",
        "about:blank",
    ]
    return subprocess.Popen(args, stdout=log, stderr=subprocess.STDOUT)


def wait_devtools(port: int, timeout: float = 30.0) -> dict:
    deadline = time.monotonic() + timeout
    while True:
        try:
            return http_json(f"http://127.0.0.1:{port}/json/version")
        except OSError:
            if time.monotonic() > deadline:
                raise CDPError("DevTools endpoint did not come up")
            time.sleep(0.2)


def page_ws_url(port: int) -> str:
    for target in http_json(f"http://127.0.0.1:{port}/json/list"):
        if target.get("type") == "page":
            return target["webSocketDebuggerUrl"]
    raise CDPError("no page target")


def stop_chrome(proc: subprocess.Popen) -> None:
    proc.terminate()
    try:
        proc.wait(timeout=15)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=10)
