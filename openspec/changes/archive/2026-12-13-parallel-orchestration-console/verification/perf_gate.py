"""Launch gates for chrome_performance.py (task4.5). Pure logic plus file/HTTP/git reads.

A full run is refused unless the latest preflight evidence:
  - is a finished headed preflight on the same build/fixture fingerprint (no stale acceptance),
  - passed every REQUIRED_PREFLIGHT_CHECKS mechanics check, including the hard visibility
    gates V.1 (measure window) and V.2 (scroll window), the real onRender attach (R.1-R.3),
    echo pairing (E.6), the trace anchor (T.1), the forced-loss gate and transition (W.0, G.0,
    G.1, G.3), and memory attribution and tracking (MEM.A, MEM.C).
The token is never included in a fingerprint.
"""

import hashlib
import json
import os
import subprocess
import urllib.request
from typing import Optional

HARNESS_FILES = (
    "chrome_performance.py",
    "perf_probe.js",
    "perf_helpers.py",
    "perf_helpers_preflight.py",
    "perf_memory.py",
    "perf_gate.py",
    "cdp.py",
)

REQUIRED_PREFLIGHT_CHECKS = (
    "S0.env",
    "M.V",
    "V.1",
    "V.2",
    "R.1",
    "R.2",
    "R.3",
    "E.1",
    "E.5",
    "E.6",
    "T.1",
    "W.0",
    "G.0",
    "G.1",
    "G.3",
    "MEM.A",
    "MEM.C",
)


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def fetch_page_sha(base_url: str) -> Optional[str]:
    """SHA-256 of the served embedded page (the build the browser loads)."""
    try:
        with urllib.request.urlopen(base_url + "/", timeout=5) as resp:
            return _sha(resp.read())
    except Exception:
        return None


def product_head(repo_dir: str) -> Optional[str]:
    try:
        out = subprocess.run(["git", "rev-parse", "HEAD"], cwd=repo_dir, capture_output=True, text=True, timeout=10)
        return out.stdout.strip() or None
    except Exception:
        return None


def build_fingerprint(session: dict, verify_dir: str, page_sha: Optional[str], head: Optional[str]) -> dict:
    harness = {}
    for name in HARNESS_FILES:
        with open(os.path.join(verify_dir, name), "rb") as fh:
            harness[name] = _sha(fh.read())
    shells = sorted(
        [s.get("taskId"), s.get("terminalId")] for s in (session.get("shells") or {}).values()
    )
    parts = {
        "harness": harness,
        "fixture": {"baseUrl": session.get("baseUrl"), "serverPid": session.get("serverPid"), "shells": shells},
        "page": page_sha,
        "productHead": head,
    }
    combined = _sha(json.dumps(parts, sort_keys=True).encode("utf-8"))
    return {**parts, "combined": combined}


def check_preflight_gate(doc: Optional[dict], current: dict) -> list:
    """Reasons a full run must be refused. Empty list means the gate passes."""
    if not doc:
        return ["no preflight evidence (rerun-preflight.json); run --headed --preflight first"]
    reasons = []
    if doc.get("mode") != "preflight":
        reasons.append(f"latest evidence is mode={doc.get('mode')!r}, not preflight")
    if not doc.get("finishedAt"):
        reasons.append("latest preflight did not finish (no finishedAt)")
    if (doc.get("chrome") or {}).get("mode") != "headed":
        reasons.append("latest preflight was not headed")
    if current.get("page") is None:
        reasons.append("served page unavailable: fingerprint incomplete")
    pf = (doc.get("fingerprint") or {}).get("combined")
    if pf is None or pf != current.get("combined"):
        reasons.append("latest preflight fingerprint differs from current build/fixture (stale evidence)")
    checks = {c.get("id"): c for c in doc.get("checks", [])}
    for cid in REQUIRED_PREFLIGHT_CHECKS:
        c = checks.get(cid)
        if c is None:
            reasons.append(f"preflight has no required check {cid}")
        elif not c.get("pass"):
            reasons.append(f"preflight required check failed: {cid}")
    return reasons


def selftest() -> None:
    def doc_with(checks: dict, **over) -> dict:
        d = {
            "mode": "preflight",
            "finishedAt": "2026-11-18T20:00:00+0900",
            "chrome": {"mode": "headed", "headless": False},
            "fingerprint": {"combined": "FP"},
            "checks": [{"id": k, "pass": v} for k, v in checks.items()],
        }
        d.update(over)
        return d

    cur = {"combined": "FP", "page": "PAGE"}
    ok_checks = {cid: True for cid in REQUIRED_PREFLIGHT_CHECKS}
    assert check_preflight_gate(doc_with(ok_checks), cur) == []
    assert check_preflight_gate(None, cur)
    assert any("stale" in r for r in check_preflight_gate(doc_with(ok_checks, fingerprint={"combined": "OLD"}), cur))
    hidden = dict(ok_checks, **{"V.1": False})
    assert any("V.1" in r for r in check_preflight_gate(doc_with(hidden), cur))
    assert any("V.2" in r for r in check_preflight_gate(doc_with(dict(ok_checks, **{"V.2": False})), cur))
    missing = {k: v for k, v in ok_checks.items() if k != "MEM.C"}
    assert any("MEM.C" in r for r in check_preflight_gate(doc_with(missing), cur))
    assert any("headed" in r for r in check_preflight_gate(doc_with(ok_checks, chrome={"mode": "headless"}), cur))
    assert any("mode" in r for r in check_preflight_gate(doc_with(ok_checks, mode="full"), cur))
    assert any("unfinished" in r or "finishedAt" in r for r in check_preflight_gate(doc_with(ok_checks, finishedAt=None), cur))
    assert check_preflight_gate(doc_with(ok_checks), {"combined": "FP", "page": None})
    print("perf_gate selftest: OK")


if __name__ == "__main__":
    import sys

    if "--selftest" in sys.argv:
        selftest()
        sys.exit(0)
    print("usage: perf_gate.py --selftest", file=sys.stderr)
    sys.exit(2)
