"""Preflight helpers for task4.5 rerun (pure; no browser).

- find_term_session_nodes: V8 heap-snapshot scan for TermSession objects (property edges
  `term`, `host`, `wsPath`, with `wsPath` a string starting with /ws/terminal/).
- process_totals_by_pid: per-PID memory-infra `process_totals` (resident/private footprint
  fields) from raw Tracing `ph == 'v'` dumps. No summing of allocators.
- ps_by_pid: per-PID RSS for one Chrome profile (macOS `ps` rss, KiB).
- gap_summary: trace-event overlap for rAF gaps (GC, GPU, RunTask, etc.).
- selftest(): synthetic checks, no browser.
"""

from __future__ import annotations

import re
import sys
from typing import Any, Optional


def find_term_session_nodes(snap: dict) -> list:
    """Return TermSession-like object nodes from a V8 heap snapshot dict.

    Matches objects that have property edges `term`, `host` and `wsPath`. The value of
    `wsPath` is not checked here (its node type varies for concatenated strings); the
    attach step verifies it in the page. Output: [{id, edges}].
    """
    meta = snap["snapshot"]["meta"]
    nf = meta["node_fields"]
    ef = meta["edge_fields"]
    node_types = meta["node_types"][0]
    edge_types = meta["edge_types"][0]
    nfn, efn = len(nf), len(ef)
    ni = {f: i for i, f in enumerate(nf)}
    ei = {f: i for i, f in enumerate(ef)}
    nodes, edges, strings = snap["nodes"], snap["edges"], snap["strings"]
    obj_t = node_types.index("object")
    prop_t = edge_types.index("property")
    total = len(nodes) // nfn
    results: list = []
    edge_pos = 0
    for i in range(total):
        cnt = nodes[i * nfn + ni["edge_count"]]
        base = edge_pos
        edge_pos += cnt * efn
        if nodes[i * nfn + ni["type"]] != obj_t:
            continue
        props: dict = {}
        for e in range(cnt):
            off = base + e * efn
            if edges[off + ei["type"]] != prop_t:
                continue
            name = strings[edges[off + ei["name_or_index"]]]
            if name in ("term", "host", "wsPath"):
                props[name] = edges[off + ei["to_node"]] // nfn
        if set(props) != {"term", "host", "wsPath"}:
            continue
        results.append({"id": nodes[i * nfn + ni["id"]], "edges": cnt})
    return results


def term_session_diagnostics(snap: dict) -> dict:
    """Why a scan may find nothing: objects named TermSession and their property names (no values)."""
    meta = snap["snapshot"]["meta"]
    nf, ef = meta["node_fields"], meta["edge_fields"]
    node_types, edge_types = meta["node_types"][0], meta["edge_types"][0]
    nfn, efn = len(nf), len(ef)
    ni = {f: i for i, f in enumerate(nf)}
    ei = {f: i for i, f in enumerate(ef)}
    nodes, edges, strings = snap["nodes"], snap["edges"], snap["strings"]
    obj_t = node_types.index("object")
    prop_t = edge_types.index("property")
    total = len(nodes) // nfn
    named = 0
    sample: list = []
    edge_pos = 0
    for i in range(total):
        cnt = nodes[i * nfn + ni["edge_count"]]
        base = edge_pos
        edge_pos += cnt * efn
        if nodes[i * nfn + ni["type"]] != obj_t or strings[nodes[i * nfn + ni["name"]]] != "TermSession":
            continue
        named += 1
        if len(sample) < 2:
            props = sorted({strings[edges[base + e * efn + ei["name_or_index"]]] for e in range(cnt) if edges[base + e * efn + ei["type"]] == prop_t})
            sample.append({"propertyNames": props[:40]})
    return {"nodeCount": total, "objectsNamedTermSession": named, "sample": sample}


def hex_int(value) -> Optional[int]:
    """Chrome memory-infra process_totals values are hex strings (no 0x prefix in the trace)."""
    if value is None:
        return None
    if isinstance(value, int):
        return value
    try:
        return int(str(value).strip(), 16)
    except ValueError:
        return None


def process_totals_by_pid(events: list) -> dict:
    """Last memory-infra dump per PID: raw `process_totals` fields plus process type name.

    Returns {pid: {"type": str, "totals": {field: value}}}. Field names are kept as-is so
    evidence shows exactly what the trace provides.
    """
    names: dict = {}
    for e in events:
        if e.get("ph") == "M" and e.get("name") == "process_name":
            names[e.get("pid")] = (e.get("args") or {}).get("name", "")
    last: dict = {}
    for e in events:
        if e.get("ph") != "v":
            continue
        dumps = (e.get("args") or {}).get("dumps") or {}
        totals = dumps.get("process_totals")
        if totals is not None:
            last[e.get("pid")] = totals
    out: dict = {}
    for pid, totals in last.items():
        out[pid] = {"type": names.get(pid, ""), "totals": totals}
    return out


def ps_by_pid(ps_text: str, profile_path: str) -> dict:
    """{pid: {type, rssKiB, command_kind}} for processes launched with this profile."""
    marker = "--user-data-dir=" + profile_path
    out: dict = {}
    for line in ps_text.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 3 or marker not in parts[2]:
            continue
        pid, rss, cmd = parts
        m = re.search(r"--type=([\w-]+)", cmd)
        ptype = m.group(1) if m else "browser"
        if ptype == "gpu-process":
            ptype = "gpu"
        out[int(pid)] = {"type": ptype, "rssKiB": int(rss)}
    return out


def _is_gc(ev: dict) -> bool:
    name = str(ev.get("name", ""))
    return "GC" in name or "Collect" in name or "gc" in str(ev.get("cat", "")).lower()


def _is_gpu(ev: dict) -> bool:
    return "GPU" in str(ev.get("name", "")) or "gpu" in str(ev.get("cat", "")).lower()


def gap_summary(gap_start_us: float, gap_end_us: float, trace_events: list, min_dur_us: float = 5000.0) -> dict:
    """Overlap report for one rAF gap in trace time (microseconds)."""
    hits = []
    for ev in trace_events:
        if ev.get("ph") not in ("X", "B", "E") or "dur" not in ev:
            continue
        start = ev.get("ts", 0)
        end = start + ev.get("dur", 0)
        if end < gap_start_us or start > gap_end_us or ev.get("dur", 0) < min_dur_us:
            continue
        hits.append(ev)
    hits.sort(key=lambda e: -e.get("dur", 0))
    return {
        "gapStartUs": gap_start_us,
        "gapEndUs": gap_end_us,
        "overlappingEvents": len(hits),
        "gcEvents": sum(1 for e in hits if _is_gc(e)),
        "gpuEvents": sum(1 for e in hits if _is_gpu(e)),
        "top": [{"name": e.get("name"), "cat": e.get("cat"), "durMs": round(e.get("dur", 0) / 1000.0, 2)} for e in hits[:8]],
    }


def selftest() -> None:
    # Snapshot with two object nodes: one TermSession-like, one decoy without wsPath string.
    meta = {
        "node_fields": ["type", "name", "id", "self_size", "edge_count", "trace_node_id", "detachedness"],
        "node_types": [["hidden", "object", "string", "number"], "string", "number"],
        "edge_fields": ["type", "name_or_index", "to_node"],
        "edge_types": [["context", "element", "property", "internal"], "string_or_number", "node"],
    }
    strings = ["", "term", "host", "wsPath", "/ws/terminal/shell/abc", "other", "x"]
    nfn = 7
    # nodes: 0 object(TermSession, 3 edges), 1 term-object, 2 host-object, 3 string wsPath value, 4 decoy object(1 edge)
    nodes = [
        1, 0, 100, 0, 3, 0, 0,   # object TermSession, edge_count 3
        1, 5, 101, 0, 0, 0, 0,   # object (term target), name index 5 -> "other"
        1, 5, 102, 0, 0, 0, 0,   # object (host target)
        2, 4, 103, 0, 0, 0, 0,   # string node value strings[4]
        1, 5, 104, 0, 1, 0, 0,   # decoy object with 1 edge
    ]
    # string node name field is index into strings? In real snapshots string nodes store the string directly.
    # Here nodes[3*7+1] = 4 -> strings[4] is the wsPath value.
    edges = [
        2, 1, 1 * nfn,  # term -> node 1
        2, 2, 2 * nfn,  # host -> node 2
        2, 3, 3 * nfn,  # wsPath -> node 3
        2, 3, 2 * nfn,  # decoy edge (ignored: only 1 edge in decoy)
    ]
    snap = {"snapshot": {"meta": meta}, "nodes": nodes, "edges": edges, "strings": strings}
    found = find_term_session_nodes(snap)
    assert len(found) == 1, found
    assert found[0]["id"] == 100, found
    assert hex_int("45dd000") == 0x45DD000 and hex_int(None) is None
    diag = term_session_diagnostics(snap)
    assert diag["objectsNamedTermSession"] == 0 and diag["nodeCount"] == 5, diag

    events = [
        {"ph": "M", "name": "process_name", "pid": 7, "args": {"name": "Renderer"}},
        {"ph": "v", "pid": 7, "args": {"dumps": {"process_totals": {"resident_set_bytes": "100", "private_footprint_bytes": "50"}}}},
        {"ph": "v", "pid": 7, "args": {"dumps": {"process_totals": {"resident_set_bytes": "200", "private_footprint_bytes": "80"}}}},
    ]
    totals = process_totals_by_pid(events)
    assert totals[7]["type"] == "Renderer" and totals[7]["totals"]["resident_set_bytes"] == "200"

    ps_text = "\n".join(
        [
            "  10 2048 /Chrome --user-data-dir=/p/prof",
            "  11 4096 /Chrome --type=renderer --user-data-dir=/p/prof",
            "  12 8192 /Chrome --type=gpu-process --user-data-dir=/p/prof",
            "  13 1 /Chrome --type=renderer --user-data-dir=/other",
        ]
    )
    by = ps_by_pid(ps_text, "/p/prof")
    assert by[11]["type"] == "renderer" and by[12]["type"] == "gpu" and 13 not in by

    trace = [
        {"ph": "X", "name": "MinorGC", "cat": "v8.gc", "ts": 1000, "dur": 9000},
        {"ph": "X", "name": "GPUTask", "cat": "gpu", "ts": 50000, "dur": 9000},
        {"ph": "X", "name": "RunTask", "cat": "devtools.timeline", "ts": 1000000, "dur": 9000},
    ]
    g = gap_summary(0, 20000, trace)
    assert g["overlappingEvents"] == 1 and g["gcEvents"] == 1 and g["gpuEvents"] == 0
    print("perf_helpers_preflight selftest: OK")


if __name__ == "__main__":
    if "--selftest" in sys.argv:
        selftest()
        sys.exit(0)
    print("usage: perf_helpers_preflight.py --selftest", file=sys.stderr)
    sys.exit(2)
