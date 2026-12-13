#!/usr/bin/env python3
"""Prepare the four isolated tmux Shells for task4.5 raw-echo measurement.

Target state per Shell (idempotent; already-correct shells are left alone):
  - bash is the pane process; `fixture.mjs` runs in the BACKGROUND at 100 lines/s;
  - `cat` is the FOREGROUND job, so typed marker+Enter is echoed by the tty and
    returned by cat as one contiguous line.

Steps per non-conforming Shell: Ctrl-C the foreground generator (the only job),
then send `node <abs fixture.mjs> & cat` + Enter. Nothing else is sent. The tmux
socket and session names come from session.json; the token is never read or printed.

Usage: python3 prepare-echo-shells.py [--session PATH] [--dry-run]
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time

VERIFY_DIR = os.path.dirname(os.path.abspath(__file__))
FIXTURE = os.path.join(VERIFY_DIR, "fixture.mjs")
DEFAULT_SESSION = "/var/folders/yk/5bvypw1121s2h7mf08c1x0pr0000gn/T/ocd-par2/session.json"


def tmux(env: dict, *args: str) -> str:
    res = subprocess.run(["tmux", "-L", "ocdeck", *args], env=env, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"tmux {' '.join(args)} failed: {res.stderr.strip()[:200]}")
    return res.stdout


def ps_field(pid: int, field: str) -> str:
    return subprocess.run(["ps", "-o", f"{field}=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()


def children(ppid: int) -> list:
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,stat=,command="], capture_output=True, text=True).stdout
    rows = []
    for line in out.splitlines():
        parts = line.strip().split(None, 3)
        if len(parts) == 4 and parts[1] == str(ppid):
            rows.append({"pid": int(parts[0]), "stat": parts[2], "command": parts[3]})
    return rows


def shell_state(pane_pid: int) -> dict:
    tpgid = int(ps_field(pane_pid, "tpgid") or 0)
    fg_cmd = ps_field(tpgid, "command") if tpgid else ""
    bg = [c for c in children(pane_pid) if FIXTURE in c["command"] and "+" not in c["stat"]]
    return {
        "paneCommand": ps_field(pane_pid, "command"),
        "foregroundCommand": fg_cmd[:120],
        "foregroundIsCat": os.path.basename(fg_cmd.split()[0]) == "cat" if fg_cmd else False,
        "backgroundFixture": [c["pid"] for c in bg],
    }


def conforming(state: dict) -> bool:
    return state["foregroundIsCat"] and len(state["backgroundFixture"]) == 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--session", default=DEFAULT_SESSION)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    with open(args.session, encoding="utf-8") as fh:
        session = json.load(fh)
    report = {}
    for name, shell in session["shells"].items():
        env = dict(os.environ, TMUX_TMPDIR=shell["tmux"]["tmuxTmpdir"])
        target = shell["tmux"]["target"]
        pane_pid = int(tmux(env, "display-message", "-p", "-t", target, "#{pane_pid}").strip())
        before = shell_state(pane_pid)
        entry = {"session": shell["tmux"]["session"], "before": before}
        if conforming(before):
            entry["action"] = "already-conforming"
        elif args.dry_run:
            entry["action"] = "would-prepare"
        else:
            if before["paneCommand"].split("/")[-1] not in ("bash", "zsh", "sh"):
                raise RuntimeError(f"{name}: pane process is not a shell ({before['paneCommand']}); refusing to send keys")
            tmux(env, "send-keys", "-t", target, "C-c")
            time.sleep(0.8)
            tmux(env, "send-keys", "-t", target, f"node '{FIXTURE}' & cat", "Enter")
            time.sleep(2.0)
            entry["after"] = shell_state(pane_pid)
            entry["action"] = "prepared" if conforming(entry["after"]) else "FAILED"
        report[name] = entry
        print(f"{name}: {entry['action']} fg={entry.get('after', before)['foregroundCommand'][:40]!r} "
              f"bgFixture={len((entry.get('after') or before)['backgroundFixture'])}", flush=True)
    failed = [n for n, e in report.items() if e["action"] == "FAILED"]
    print("OK" if not failed else f"FAILED: {failed}", flush=True)
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
