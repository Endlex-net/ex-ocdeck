#!/usr/bin/env python3
"""Independent raw-WebSocket validation of the foreground-cat raw echo (task4.5).

No browser. For each prepared Shell it attaches a plain WS client with the same
auth frame the product uses, sends a unique UUID marker one byte per binary frame
(like the browser's onData path), then Enter (0x0d), and checks that the marker
appears CONTIGUOUSLY in the received stream after the Enter was sent, after
stripping ANSI/CSI/OSC sequences. It also estimates the generator line rate from
the sequence numbers in the stream.

Writes raw-echo-probe.json next to this file. Never prints the token.
Usage: python3 raw_echo_probe.py [--session PATH] [--markers 5]
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
import time
import uuid

import websockets

VERIFY_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_SESSION = "/var/folders/yk/5bvypw1121s2h7mf08c1x0pr0000gn/T/ocd-par2/session.json"
ANSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]")
SEQ = re.compile(rb"(?<!\d)(\d{6}) ")


async def probe_shell(base: str, token: str, name: str, terminal_id: str, markers: int) -> dict:
    url = base.replace("http://", "ws://", 1) + "/ws/terminal/shell/" + terminal_id
    frames: list = []
    async with websockets.connect(url, max_size=None, ping_interval=None, open_timeout=10) as ws:
        await ws.send(json.dumps({"type": "auth", "token": token, "cols": 120, "rows": 40}))

        async def reader() -> None:
            try:
                async for msg in ws:
                    if isinstance(msg, bytes):
                        frames.append((time.monotonic(), msg))
            except websockets.ConnectionClosed:
                pass

        task = asyncio.ensure_future(reader())
        await asyncio.sleep(1.5)
        auth_seen = len(frames) > 0
        # Line-rate estimate from the generator sequence numbers over 3 s.
        t_a = time.monotonic()
        seq_a = max((int(x) for _, f in frames for x in SEQ.findall(f)), default=0)
        await asyncio.sleep(3.0)
        t_b = time.monotonic()
        seq_b = max((int(x) for _, f in frames for x in SEQ.findall(f)), default=0)
        rate = round((seq_b - seq_a) / (t_b - t_a), 1) if seq_b > seq_a else 0.0

        results = []
        for _ in range(markers):
            marker = str(uuid.uuid4())
            for ch in marker:
                await ws.send(ch.encode())
                await asyncio.sleep(0.005)
            start = len(frames)
            await ws.send(b"\r")
            await asyncio.sleep(2.0)
            raw = b"".join(f for _, f in frames[start:])
            stripped = ANSI.sub(b"", raw)
            results.append(
                {
                    "marker": marker,
                    "contiguousRaw": marker.encode() in raw,
                    "contiguousAfterAnsiStrip": marker.encode() in stripped,
                    "framesAfterEnter": len(frames) - start,
                }
            )
        task.cancel()
    ok = [r for r in results if r["contiguousAfterAnsiStrip"]]
    return {
        "shell": name,
        "terminalId": terminal_id,
        "authFramesSeen": auth_seen,
        "generatorLinesPerSecEstimate": rate,
        "markersOk": len(ok),
        "markersTotal": len(results),
        "results": results,
    }


async def main_async(args: argparse.Namespace) -> int:
    with open(args.session, encoding="utf-8") as fh:
        session = json.load(fh)
    base, token = session["baseUrl"], session["token"]
    report = []
    for name, shell in session["shells"].items():
        report.append(await probe_shell(base, token, name, shell["terminalId"], args.markers))
    total_ok = sum(r["markersOk"] for r in report)
    total = sum(r["markersTotal"] for r in report)
    doc = {
        "harness": "raw-echo-probe",
        "method": "foreground cat under background fixture.mjs; marker one byte per binary frame; Enter 0x0d; contiguity after ANSI/CSI/OSC strip",
        "markersPerShell": args.markers,
        "markersOk": total_ok,
        "markersTotal": total,
        "shells": report,
        "pass": all(r["markersOk"] == r["markersTotal"] and r["authFramesSeen"] for r in report),
    }
    text = json.dumps(doc, ensure_ascii=False, indent=2).replace(token, "<redacted>")
    out = os.path.join(VERIFY_DIR, "raw-echo-probe.json")
    with open(out, "w", encoding="utf-8") as fh:
        fh.write(text + "\n")
    for r in report:
        print(f"{r['shell']}: markersOk={r['markersOk']}/{r['markersTotal']} auth={r['authFramesSeen']} "
              f"linesPerSec~{r['generatorLinesPerSecEstimate']}", flush=True)
    print(f"TOTAL {total_ok}/{total} pass={doc['pass']} evidence={out}", flush=True)
    return 0 if doc["pass"] else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--session", default=DEFAULT_SESSION)
    parser.add_argument("--markers", type=int, default=5)
    return asyncio.run(main_async(parser.parse_args()))


if __name__ == "__main__":
    sys.exit(main())
