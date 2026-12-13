"""Renderer/GPU resident-memory method for task4.5 (Oracle MEMORY_METHOD_OK). Pure logic, no browser.

Attribution: each memory-infra dump names the renderer and GPU PIDs (process_name metadata).
Every live renderer/GPU process must be attributed at each dump point (baseline, loadStart,
measureEnd, unmount). Otherwise attribution is unresolved and the run is BLOCKED.

Measurement: macOS `ps` RSS (KiB) of the live renderer and GPU processes of this profile, at
the warmed baseline, loadStart, every load minute (measure window), measureEnd and unmount.
A process is identified by (pid, lstart), so PID reuse is not conflated. Each identity is
counted once. KiB -> MiB is explicit: MiB = KiB / 1024.

Budget: max renderer+GPU RSS sum over the load window (loadStart..measureEnd, inclusive)
minus the warmed baseline sum must be <= BUDGET_MIB.

Reattribution: when a tracked process exits and a live process of the same role appears in the
same sample, the slot is reattributed (recorded) and the baseline is NOT reset. A tracked process
that exits with no same-role replacement is a missing process: BLOCKED.

private_footprint / peak RSS / allocator totals are supplemental disclosure only.
"""

import re
from typing import Optional

BUDGET_MIB = 512.0
LOAD_WINDOW_START = "loadStart"
LOAD_WINDOW_END = "measureEnd"

_PS_LINE = re.compile(r"^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(.*)$")


def role_from_ps_command(cmd: str) -> Optional[str]:
    m = re.search(r"--type=([\w-]+)", cmd)
    if not m:
        return None
    return {"renderer": "renderer", "gpu-process": "gpu"}.get(m.group(1))


def role_from_dump_name(name: Optional[str]) -> Optional[str]:
    low = (name or "").lower()
    if "renderer" in low:
        return "renderer"
    if "gpu" in low:
        return "gpu"
    return None


def parse_role_procs(ps_text: str, profile: str) -> list:
    """Renderer and GPU processes launched with this profile. `ps -axo pid=,rss=,lstart=,command=`."""
    marker = re.compile(re.escape("--user-data-dir=" + profile) + r"(\s|$)")
    out = []
    for line in ps_text.splitlines():
        m = _PS_LINE.match(line)
        if not m:
            continue
        pid, rss, lstart, cmd = m.groups()
        if not marker.search(cmd):
            continue
        role = role_from_ps_command(cmd)
        if role is None:
            continue
        out.append({"pid": int(pid), "lstart": lstart, "role": role, "rssKiB": int(rss)})
    return out


def dump_attribution(process_totals: Optional[dict]) -> dict:
    """{pid: role} for renderer and GPU processes named by one memory-infra dump."""
    out = {}
    for pid, info in (process_totals or {}).items():
        role = role_from_dump_name(info.get("type"))
        if role:
            out[int(pid)] = role
    return out


class MemoryTracker:
    def __init__(self, budget_mib: float = BUDGET_MIB):
        self.budget_mib = budget_mib
        self.slots: dict = {}  # (role, n) -> identity (pid, lstart)
        self.baseline_mib: Optional[float] = None
        self.baseline_processes: list = []
        self.samples: list = []
        self.in_window = False
        self.reattributions: list = []
        self.missing: list = []
        self.unresolved: list = []
        self.errors: list = []

    @staticmethod
    def _identity(p: dict) -> tuple:
        return (p["pid"], p["lstart"])

    def observe(self, t: float, phase: str, procs: list, process_totals: Optional[dict] = None) -> None:
        by_id: dict = {}
        dupes = 0
        for p in procs:
            key = self._identity(p)
            if key in by_id:
                dupes += 1
                continue
            by_id[key] = p
        if dupes:
            self.errors.append({"tSec": t, "phase": phase, "error": f"duplicate process identities: {dupes}"})

        if phase == "baseline":
            if self.baseline_mib is not None:
                self.errors.append({"tSec": t, "phase": phase, "error": "baseline observed twice"})
                return
            self._set_baseline(by_id, t)
        elif self.baseline_mib is None:
            self.errors.append({"tSec": t, "phase": phase, "error": "observation before warmed baseline"})
            return
        else:
            self._reattribute(by_id, t, phase)

        if process_totals is not None:
            attr = dump_attribution(process_totals)
            bad = [
                {"pid": k[0], "role": p["role"], "dumpRole": attr.get(k[0])}
                for k, p in by_id.items()
                if attr.get(k[0]) != p["role"]
            ]
            if bad:
                self.unresolved.append({"tSec": t, "phase": phase, "processes": bad})

        if phase == LOAD_WINDOW_START:
            self.in_window = True
        mib = sum(p["rssKiB"] for p in by_id.values()) / 1024.0
        self.samples.append(
            {
                "tSec": round(t, 2),
                "phase": phase,
                "count": len(by_id),
                "sumMiB": round(mib, 3),
                "deltaMiB": round(mib - self.baseline_mib, 3),
                "inLoadWindow": self.in_window,
                "dumpAttributed": process_totals is not None,
                "processes": [
                    {"pid": p["pid"], "lstart": p["lstart"], "role": p["role"], "rssKiB": p["rssKiB"]}
                    for p in sorted(by_id.values(), key=lambda p: (p["role"], p["pid"]))
                ],
            }
        )
        if phase == LOAD_WINDOW_END:
            self.in_window = False

    def _set_baseline(self, by_id: dict, t: float) -> None:
        roles = {p["role"] for p in by_id.values()}
        if not {"renderer", "gpu"} <= roles:
            self.unresolved.append({"tSec": t, "phase": "baseline", "reason": f"roles present at baseline: {sorted(roles)}"})
        for role in ("renderer", "gpu"):
            ids = sorted(k for k, p in by_id.items() if p["role"] == role)
            for n, ident in enumerate(ids):
                self.slots[(role, n)] = ident
        self.baseline_mib = sum(p["rssKiB"] for p in by_id.values()) / 1024.0
        self.baseline_processes = [
            {"pid": p["pid"], "lstart": p["lstart"], "role": p["role"], "rssKiB": p["rssKiB"]}
            for p in sorted(by_id.values(), key=lambda p: (p["role"], p["pid"]))
        ]

    def _reattribute(self, by_id: dict, t: float, phase: str) -> None:
        assigned = set(self.slots.values())
        for slot, ident in sorted(self.slots.items()):
            if ident in by_id:
                continue
            repl = next(
                (k for k, p in sorted(by_id.items()) if p["role"] == slot[0] and k not in assigned),
                None,
            )
            if repl is None:
                self.missing.append({"tSec": t, "phase": phase, "slot": f"{slot[0]}#{slot[1]}", "pid": ident[0], "lstart": ident[1]})
                continue
            self.reattributions.append(
                {
                    "tSec": t,
                    "phase": phase,
                    "slot": f"{slot[0]}#{slot[1]}",
                    "fromPid": ident[0],
                    "fromLstart": ident[1],
                    "toPid": repl[0],
                    "toLstart": repl[1],
                }
            )
            assigned.discard(ident)
            assigned.add(repl)
            self.slots[slot] = repl

    def report(self) -> dict:
        window = [s for s in self.samples if s["inLoadWindow"]]
        blocked_reasons: list = []
        if self.baseline_mib is None:
            blocked_reasons.append("no warmed baseline observation")
        if self.missing:
            blocked_reasons.append("missing renderer/GPU process (no same-role replacement)")
        if self.unresolved:
            blocked_reasons.append("unresolved memory-infra attribution of renderer/GPU PIDs")
        if self.errors:
            blocked_reasons.append("tracker error")
        if len(window) < 2:
            blocked_reasons.append("fewer than 2 load-window samples")
        blocked = bool(blocked_reasons)

        max_s = max(window, key=lambda s: s["sumMiB"]) if window else None
        max_delta = round(max_s["sumMiB"] - self.baseline_mib, 3) if (max_s and self.baseline_mib is not None) else None
        budget_pass = max_delta is not None and max_delta <= self.budget_mib and len(window) >= 2
        mibs = [s["sumMiB"] for s in window]
        return {
            "method": (
                "macOS ps RSS (KiB) of renderer and GPU processes attributed by memory-infra dumps; "
                "identity (pid, lstart); each identity counted once; MiB = KiB / 1024; "
                "load window loadStart..measureEnd; private_footprint and peak RSS supplemental only"
            ),
            "budgetMiB": self.budget_mib,
            "baselineMiB": round(self.baseline_mib, 3) if self.baseline_mib is not None else None,
            "baselineProcesses": self.baseline_processes,
            "loadWindow": {
                "from": LOAD_WINDOW_START,
                "to": LOAD_WINDOW_END,
                "sampleCount": len(window),
                "sampledSumMiB": mibs,
                "maxSumMiB": round(max_s["sumMiB"], 3) if max_s else None,
                "maxAtTSec": max_s["tSec"] if max_s else None,
                "maxDeltaMiB": max_delta,
                "minSumMiB": round(min(mibs), 3) if mibs else None,
                "meanSumMiB": round(sum(mibs) / len(mibs), 3) if mibs else None,
            },
            "budgetPass": budget_pass,
            "reattributions": self.reattributions,
            "missing": self.missing,
            "unresolved": self.unresolved,
            "errors": self.errors,
            "blockedReasons": blocked_reasons,
            "blocked": blocked,
            "verdictClass": "BLOCKED" if blocked else ("PASS" if budget_pass else "FAIL"),
            "samples": self.samples,
        }


def selftest() -> None:
    ps = "\n".join(
        [
            "  100 2048 Tue Nov 18 19:00:00 2026 /Chrome --user-data-dir=/p/prof",
            "  101 40960 Tue Nov 18 19:00:01 2026 /Chrome --type=renderer --user-data-dir=/p/prof",
            "  102 81920 Tue Nov  4 19:00:02 2026 /Chrome --type=gpu-process --user-data-dir=/p/prof",
            "  103 1000 Tue Nov 18 19:00:03 2026 /Chrome --type=renderer --user-data-dir=/p/prof2",
            "  104 1000 Tue Nov 18 19:00:04 2026 /Chrome --type=utility --user-data-dir=/p/prof",
        ]
    )
    procs = parse_role_procs(ps, "/p/prof")
    assert sorted((p["pid"], p["role"]) for p in procs) == [(101, "renderer"), (102, "gpu")], procs
    assert [p for p in procs if p["pid"] == 102][0]["lstart"] == "Tue Nov  4 19:00:02 2026"
    attr = dump_attribution({101: {"type": "Renderer", "totals": {}}, 102: {"type": "GPU Process", "totals": {}}, 100: {"type": "Browser", "totals": {}}})
    assert attr == {101: "renderer", 102: "gpu"}, attr

    def _dump(roles: dict) -> dict:
        """processTotals-shaped input, as PerfRun passes from one memory-infra dump."""
        return {pid: {"type": "GPU Process" if r == "gpu" else "Renderer", "totals": {}} for pid, r in roles.items()}

    base = [
        {"pid": 101, "lstart": "a", "role": "renderer", "rssKiB": 40 * 1024},
        {"pid": 102, "lstart": "b", "role": "gpu", "rssKiB": 80 * 1024},
    ]
    same_attr = _dump({101: "renderer", 102: "gpu"})

    # Normal window with a PID replacement (renderer 101 exits, 201 appears) and no baseline reset.
    t = MemoryTracker(budget_mib=512)
    t.observe(0, "baseline", base, same_attr)
    t.observe(1, LOAD_WINDOW_START, base, same_attr)
    t.observe(60, "load-minute", base)
    replaced = [{"pid": 201, "lstart": "c", "role": "renderer", "rssKiB": 50 * 1024}, base[1]]
    t.observe(120, "load-minute", replaced)
    t.observe(180, LOAD_WINDOW_END, replaced, _dump({201: "renderer", 102: "gpu"}))
    r = t.report()
    assert r["blocked"] is False and r["verdictClass"] == "PASS", r["blockedReasons"]
    assert r["baselineMiB"] == 120.0, r["baselineMiB"]
    assert r["reattributions"][0]["fromPid"] == 101 and r["reattributions"][0]["toPid"] == 201
    assert r["loadWindow"]["maxDeltaMiB"] == 10.0 and r["loadWindow"]["sampleCount"] == 4, r["loadWindow"]

    # Budget breach: renderer grows by 700 MiB -> FAIL (not BLOCKED).
    t2 = MemoryTracker(budget_mib=512)
    t2.observe(0, "baseline", base, same_attr)
    t2.observe(1, LOAD_WINDOW_START, base, same_attr)
    big = [{"pid": 101, "lstart": "a", "role": "renderer", "rssKiB": 740 * 1024}, base[1]]
    t2.observe(60, LOAD_WINDOW_END, big, _dump({101: "renderer", 102: "gpu"}))
    r2 = t2.report()
    assert r2["verdictClass"] == "FAIL" and r2["blocked"] is False and r2["budgetPass"] is False, r2["verdictClass"]

    # Missing process: gpu gone with no replacement -> BLOCKED.
    t3 = MemoryTracker(budget_mib=512)
    t3.observe(0, "baseline", base, same_attr)
    t3.observe(1, LOAD_WINDOW_START, base, same_attr)
    t3.observe(60, LOAD_WINDOW_END, [base[0]])
    r3 = t3.report()
    assert r3["verdictClass"] == "BLOCKED" and r3["missing"], r3["blockedReasons"]

    # Unresolved attribution: dump names the GPU PID as renderer -> BLOCKED.
    t4 = MemoryTracker(budget_mib=512)
    t4.observe(0, "baseline", base, same_attr)
    t4.observe(1, LOAD_WINDOW_START, base, _dump({101: "renderer", 102: "renderer"}))
    t4.observe(60, LOAD_WINDOW_END, base, same_attr)
    r4 = t4.report()
    assert r4["verdictClass"] == "BLOCKED" and r4["unresolved"], r4["blockedReasons"]

    # No samples before baseline -> BLOCKED.
    t5 = MemoryTracker()
    t5.observe(1, LOAD_WINDOW_START, base, same_attr)
    assert t5.report()["verdictClass"] == "BLOCKED"
    print("perf_memory selftest: OK")


if __name__ == "__main__":
    import sys

    if "--selftest" in sys.argv:
        selftest()
        sys.exit(0)
    print("usage: perf_memory.py --selftest", file=sys.stderr)
    sys.exit(2)
