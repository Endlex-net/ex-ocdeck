"""Pure helpers for chrome_performance.py (task4.5). No browser, no network.

Covers: percentiles, rAF interval/freeze statistics, growth/slope, memory-infra
trace parsing (renderer vs GPU attribution), and Chrome RSS classification from
`ps`. `python3 perf_helpers.py --selftest` exercises these with synthetic data.
"""

from __future__ import annotations

import math
import re
import sys
from typing import Any, Optional

PROCESS_NAMES = {
    "Browser": "browser",
    "Renderer": "renderer",
    "GPU Process": "gpu",
    "Utility": "utility",
}


def percentile(values: list, pct: float) -> float:
    """Nearest-rank percentile (ceil(pct/100 * n), 1-based)."""
    if not values:
        raise ValueError("percentile of empty sample")
    ordered = sorted(values)
    rank = max(1, math.ceil(pct / 100.0 * len(ordered)))
    return ordered[rank - 1]


def echo_stats(latencies_ms: list, misses: int) -> dict:
    out: dict = {"samples": len(latencies_ms), "misses": misses}
    if latencies_ms:
        out["p50Ms"] = percentile(latencies_ms, 50)
        out["p95Ms"] = percentile(latencies_ms, 95)
        out["p99Ms"] = percentile(latencies_ms, 99)
        out["maxMs"] = max(latencies_ms)
    return out


def frame_stats(timestamps_ms: list, freeze_ms: float = 200.0) -> dict:
    """rAF timestamps (ms) -> interval distribution and freeze count (interval > freeze_ms)."""
    intervals = [b - a for a, b in zip(timestamps_ms, timestamps_ms[1:])]
    out: dict = {"frames": len(timestamps_ms), "intervals": len(intervals), "freezeThresholdMs": freeze_ms}
    if intervals:
        out["p50Ms"] = percentile(intervals, 50)
        out["p95Ms"] = percentile(intervals, 95)
        out["p99Ms"] = percentile(intervals, 99)
        out["maxMs"] = max(intervals)
    out["freezes"] = sum(1 for x in intervals if x > freeze_ms)
    return out


def growth_pct(first: float, last: float) -> float:
    if first <= 0:
        raise ValueError("growth base must be positive")
    return (last - first) / first * 100.0


def least_squares_slope(xs: list, ys: list) -> float:
    n = len(xs)
    if n < 2:
        return 0.0
    mx = sum(xs) / n
    my = sum(ys) / n
    den = sum((x - mx) ** 2 for x in xs)
    if den == 0:
        return 0.0
    return sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / den


def _alloc_bytes(alloc: dict) -> Optional[int]:
    attrs = alloc.get("attrs") or {}
    for key in ("effective_size", "size"):
        attr = attrs.get(key)
        if isinstance(attr, dict) and attr.get("value") is not None:
            try:
                return int(str(attr["value"]), 16)
            except ValueError:
                return None
    return None


def parse_memory_dump(events: list) -> dict:
    """Parse memory-infra `ph == 'v'` dumps from Tracing.dataCollected events.

    Keeps the last dump per process, attributes allocator sizes to the process type
    (renderer / gpu / browser / utility), and sums only depth-<=1 allocator names
    (`seg` or `seg/child`) to limit double counting of nested allocators.
    Limitation: memory-infra ownership edges are not resolved; treat sums as
    attribution aids, not exact totals.
    """
    names: dict = {}
    for e in events:
        if e.get("ph") == "M" and e.get("name") == "process_name":
            raw = (e.get("args") or {}).get("name", "")
            names[e.get("pid")] = PROCESS_NAMES.get(raw, raw or "other")
    latest: dict = {}
    for e in events:
        if e.get("ph") != "v":
            continue
        allocators = ((e.get("args") or {}).get("dumps") or {}).get("allocators") or {}
        if allocators:
            latest[e.get("pid")] = allocators
    by_type: dict = {}
    for pid, allocators in latest.items():
        ptype = names.get(pid, f"pid-{pid}")
        bucket = by_type.setdefault(ptype, {"pid": pid, "bytesByAllocator": {}})
        for name, alloc in allocators.items():
            if name.count("/") > 1:
                continue
            size = _alloc_bytes(alloc)
            if size is None:
                continue
            seg = name.split("/")[0]
            bucket["bytesByAllocator"][seg] = bucket["bytesByAllocator"].get(seg, 0) + size
    for bucket in by_type.values():
        bucket["totalBytes"] = sum(bucket["bytesByAllocator"].values())
    return {"dumpProcesses": len(latest), "byProcessType": by_type}


def classify_chrome_processes(ps_text: str, profile_path: str) -> dict:
    """`ps -axo pid=,rss=,command=` text -> RSS per Chrome process type for one profile."""
    marker = "--user-data-dir=" + profile_path
    by_type: dict = {}
    pids: list = []
    for line in ps_text.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 3 or marker not in parts[2]:
            continue
        pid, rss, cmd = parts
        m = re.search(r"--type=([\w-]+)", cmd)
        ptype = m.group(1) if m else "browser"
        if ptype == "gpu-process":
            ptype = "gpu"
        bucket = by_type.setdefault(ptype, {"count": 0, "rssKiB": 0})
        bucket["count"] += 1
        bucket["rssKiB"] += int(rss)
        pids.append(int(pid))
    return {
        "byType": by_type,
        "pids": sorted(pids),
        "totalRssKiB": sum(b["rssKiB"] for b in by_type.values()),
    }


def selftest() -> None:
    assert percentile([1, 2, 3, 4], 50) == 2
    assert percentile([1, 2, 3, 4], 95) == 4
    assert percentile(list(range(1, 101)), 95) == 95
    assert percentile(list(range(1, 101)), 99) == 99
    assert percentile([7], 99) == 7

    stats = echo_stats([10.0] * 95 + [150.0] * 5, misses=1)
    assert stats["samples"] == 100 and stats["misses"] == 1
    assert stats["p95Ms"] == 10.0 and stats["p99Ms"] == 150.0

    ts = [0.0, 16.7, 33.4, 50.1, 300.0, 316.7]
    fs = frame_stats(ts, freeze_ms=200.0)
    assert fs["intervals"] == 5 and fs["freezes"] == 1
    assert abs(fs["maxMs"] - 249.9) < 0.01

    assert abs(growth_pct(100.0, 109.0) - 9.0) < 1e-9
    assert abs(least_squares_slope([0, 1, 2], [10, 12, 14]) - 2.0) < 1e-9

    def alloc(hex_value: str, use_effective: bool = True) -> dict:
        key = "effective_size" if use_effective else "size"
        return {"attrs": {key: {"type": "scalar", "units": "bytes", "value": hex_value}}}

    events = [
        {"ph": "M", "name": "process_name", "pid": 1, "args": {"name": "Browser"}},
        {"ph": "M", "name": "process_name", "pid": 2, "args": {"name": "Renderer"}},
        {"ph": "M", "name": "process_name", "pid": 3, "args": {"name": "GPU Process"}},
        {"ph": "v", "pid": 2, "args": {"dumps": {"allocators": {"v8/main": alloc("100"), "malloc": alloc("200", False)}}}},
        {"ph": "v", "pid": 2, "args": {"dumps": {"allocators": {"v8/main": alloc("1000"), "v8/main/child": alloc("999999")}}}},
        {"ph": "v", "pid": 3, "args": {"dumps": {"allocators": {"gpu/gl": alloc("400")}}}},
    ]
    parsed = parse_memory_dump(events)
    assert parsed["dumpProcesses"] == 2
    # sizes are hex strings in memory-infra traces: "1000" -> 0x1000; last dump only; depth<=1 only
    assert parsed["byProcessType"]["renderer"]["totalBytes"] == 0x1000
    assert parsed["byProcessType"]["gpu"]["bytesByAllocator"] == {"gpu": 0x400}
    assert "browser" not in parsed["byProcessType"]

    ps_text = "\n".join(
        [
            "  100 2048 /Chrome --user-data-dir=/p/prof",
            "  101 4096 /Chrome --type=renderer --user-data-dir=/p/prof",
            "  102 8192 /Chrome --type=gpu-process --user-data-dir=/p/prof",
            "  103 999 /Chrome --type=renderer --user-data-dir=/other",
        ]
    )
    cls = classify_chrome_processes(ps_text, "/p/prof")
    assert cls["byType"]["renderer"]["rssKiB"] == 4096
    assert cls["byType"]["gpu"]["count"] == 1 and cls["byType"]["browser"]["count"] == 1
    assert cls["pids"] == [100, 101, 102] and cls["totalRssKiB"] == 2048 + 4096 + 8192
    print("perf_helpers selftest: OK")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
        sys.exit(0)
    print("usage: perf_helpers.py --selftest", file=sys.stderr)
    sys.exit(2)
