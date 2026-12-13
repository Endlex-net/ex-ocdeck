# task4.5 performance harness (protocol and limitations)

Status: prepared. Smoke is the only run so far. The full run is NOT started.
`performance.md` is intentionally not written; it is produced manually only after a
passing full run.

## Files

| File | Role |
|---|---|
| `prepare-echo-shells.py` | Puts the four isolated tmux Shells into the raw-echo state (idempotent). |
| `raw_echo_probe.py` | Independent raw-WS validation of the raw-echo mechanism (no browser). Writes `raw-echo-probe.json`. |
| `chrome_performance.py` | Main harness. `--selftest`, `--smoke`, full run. |
| `perf_helpers.py` | Pure helpers: percentiles, rAF freeze stats, growth/slope, memory-infra parsing, Chrome RSS classification. `--selftest` needs no browser. |
| `perf_probe.js` | Observation-only init script (pass-through wrappers). No product source is read or changed. |
| `cdp.py`, `chrome_functional.py` | Shared raw CDP client and functional helpers (reused, not modified). |
| `chrome-performance.json` | Full-run evidence (written only by a full run). |
| `chrome-performance-smoke.json` | Smoke evidence. Never a performance verdict. |
| `raw-echo-probe.json` | Raw-echo validation evidence. |

## Shell preparation (required before any echo measurement)

Each of the four isolated tmux Shells (socket `ocdeck`, names from `session.json`) must be:

- `bash` as the pane process;
- `fixture.mjs` running in the BACKGROUND at 100 lines/s (`node <abs>/fixture.mjs & cat`);
- `cat` as the FOREGROUND job, so typed input is echoed by the tty and returned by cat.

```sh
cd openspec/changes/parallel-orchestration-console/verification
python3 prepare-echo-shells.py --dry-run   # report only
python3 prepare-echo-shells.py             # Ctrl-C the generator, then `node '<abs>' & cat` + Enter
python3 raw_echo_probe.py                  # independent validation, 5 markers per Shell
```

Shells already in this state are left alone. The script refuses to send keys if
the pane process is not a shell. Shell IDs are not changed.

Validation (run 2026-11-18, `raw-echo-probe.json`): 20/20 markers across four
Shells were contiguous after ANSI/CSI/OSC stripping. Estimated generator rate was
99.8–100.2 lines/s per Shell.

## Commands

```sh
python3 perf_helpers.py --selftest      # no browser
python3 chrome_performance.py --selftest
python3 chrome_performance.py --smoke   # ONLY when no other browser lane is active
python3 chrome_performance.py           # full run: ~22 min, gated
```

Chrome: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` (157),
headless, fresh profile `<ISO>/chrome-performance-profile`, CDP port 9224
(default). Viewport 1440x900 CSS, DPR 2. The bearer token is read from
`session.json`, is never printed, and is redacted in evidence.

## Phase order (full)

1. Baseline: empty parallel page, 120 s warmup. Post-GC heap, RSS per process type,
   memory-infra dump.
2. Load: seed four shell columns, reload, 120 s warmup, same samples.
3. Measure: 600 s. Post-GC sample once per minute. Sampling is checked before echo
   probes each loop iteration, so probes can delay a sample but never suppress it.
   Echo probe every 2 s (about 300 probes). rAF timestamps are collected throughout.
   Heap growth = (last − first) / first over the final 300 s (samples at 300…600 s).
4. Scroll: 60 s scripted horizontal scrolling. rAF interval p95 and freezes.
5. Offscreen return: 5 cycles. Columns 3/4 are scrolled in, then column 1 is brought
   back with `scrollTo` (instant). Geometry is sampled right after `scrollTo`. Draws
   before that moment are discarded. The target must be fully inside the container's
   visible rect.
6. Instance bound: live WebGL canvases inside `.xterm`, DOM roots, open terminal WS.
7. Navigation: 50 tab-switch cycles on column 2 (alternating AI and shell tabs). Before
   each click the column is brought fully into view by real navigator clicks and checked.
8. WebGL loss: real `WEBGL_lose_context.loseContext()` on column 1's WebGL canvas. The
   canvas is chosen from the probe's WebGL registry, not by DOM position. After loss the
   harness checks: the visible column paints (pixel variety on a column screenshot), WS
   identity and focus are unchanged, and the post-loss echo is painted by a non-WebGL
   draw (`2d` or `dom`). Observed (smoke): xterm's DOM rows (`.xterm-rows`, 40 rows)
   appear only some time after the loss. A diagnostic 2 s after loss found no rows, and
   a later column read found 40. The first post-loss echo took about 1 s. This is
   recorded as measured. It is not a pass/fail criterion.
9. Unmount: `location.hash = '#/'`, then leak checks and post-GC heap vs baseline.

## Raw-echo marker semantics

The echo is a deterministic local echo, not a model response:

- Input: a UUID4 marker typed one character at a time by trusted
  `Input.dispatchKeyEvent`, then a trusted Enter (`\r`). There is no backspace or
  erasure afterwards, and nothing else is typed.
- Response: `cat` returns the marker line on the target Shell's WS stream. The tty
  also echoes the typed characters. Both are read as the same marker text.
- `arrivalT`: the WS `message` event on the target path whose binary payload contains
  the marker text. The probe is set just before Enter. An arrival before the Enter
  keydown is counted (`arrivalBeforeEnter`) and is not measured (check E.5).
- `draw`: first terminal render pass for the target column after `arrivalT`. Either a
  WebGL draw call (`drawArrays`, `drawElements`, `drawArraysInstanced`,
  `drawElementsInstanced`) on a canvas inside `.xterm`, or, in DOM-renderer mode, a
  MutationObserver record inside `.xterm-rows`. Draws are de-duplicated per column per frame.
- `paintT`: first `requestAnimationFrame` callback after the draw.
- Latency = `paintT − t_key`, where `t_key` is the Enter keydown timestamp.

Why this shape: with generators streaming into the same tty, typed characters
without Enter are split across rows by the generator's newlines, so the marker is
never contiguous. Verified in an earlier smoke. With foreground `cat`, the marker
line is returned as one write and is contiguous (raw probe 20/20).

## Known limitations (must be stated with any result)

- xterm `onRender` is not reachable without an xterm instance. The renderer draw
  (WebGL draw call or DOM mutation) is used as the observable proxy for the render
  pass that onRender reports. The marker-to-draw path is therefore a proxy, not the
  xterm event itself.
- Data-driven draws: the generators run continuously, so an idle period (no output)
  cannot be produced to show that draws stop without data. Under continuous output,
  draws happen at least once per data-bearing frame. Whether xterm also redraws when
  there is no new data is not separately observable in this setup.
- Offscreen latency uses the same draw proxy. The visibility check (containment in
  the container's visible rect after `scrollTo`) rules out draws of a column that is
  still offscreen, but it does not prove the visible pixels changed.
- rAF cadence: measured frame intervals are affected by the environment (headless
  Chrome 157, four WebGL terminals at DPR 2). These numbers are reported as measured,
  not as a product verdict on their own. Smoke measurement after the generation-token
  fix: scroll p50 about 38 ms, p95 about 80 ms, no freezes. The earlier p50 of about 1 ms
  came from two live loops and is not a valid result.
- Smoke result (last run): echo p95 about 147 ms against a 100 ms budget, and scroll
  p95 about 83 ms against 33 ms. These are measured values in this environment. The
  budgets were not relaxed. Smoke M.1 (10 s window) is not evaluated; the full run's
  300 s window decides it.
- Timers: only page-JS `setTimeout` / `setInterval` created through the global functions
  are counted. Browser-internal timers and microtasks are not observable.
- Sockets: page-level `WebSocket` objects through the probe, plus the Network recorder.
  Internal `TermSession` objects are not observable.
- "Lock" state (`lockOrchestrator`) and xterm internal session state are not observable.
  The WebGL-loss check uses observable proxies: same connId, no new WS, focus retained,
  and echo still painted (DOM mode).
- Instance bound: each column has one shell tab in the current fixture, so the result
  does not show independence from shell tab count. Creating extra shells would mutate
  the fixture and is out of scope.
- Memory: post-GC JS heap is the only quantity used for growth and unmount checks.
  memory-infra sums use depth ≤ 1 allocators and are attribution aids only. They are
  never equated with JS heap.

## Headless versus headed (environment evidence)

The reference environment is system Chrome 157 headed on the MacBook Pro (M1 Pro, 16 GB,
macOS 15.7.9), with a 1440×900 CSS viewport at DPR 2. Headless runs are environment
evidence only. They are not a product verdict.

| Run | Mode | Echo p95 / p99 (ms) | Scroll rAF p95 (ms) | Measure rAF p50 / p95 (ms) | Notes |
|---|---|---|---|---|---|
| Smoke (before renderer-loop fix) | headless | about 147–168 / about 153–212 | about 76–83 | about 34–43 / about 79–83 | scroll p50 about 1 ms from two live rAF loops (invalid) |
| Smoke, after fixes | headless | 147 / 153 | 83 | 43 / 79 | M.1, E.2, S.1 fail |
| Smoke | headed | 51.3 / 144.5 | 16.7 | 8.4 / 16.8 | run 1 |
| Smoke | headed | 28.3 / 38.3 | 16.2 | 8.3 / 16.5 | run 2; M.1 fails (10 s window) |
| Full (reference) | headed | 31.2 / 35.5 | 16.6 | 8.3 / 15.8 | one scroll freeze of 2653.5 ms; see performance.md |

- Headed runs use the default `Emulation` viewport and DPR 2, with `Page.bringToFront`.
  They add no renderer-backgrounding, occlusion, or other performance switches.
- Headless budget failures are kept as environment evidence. Under headless Chrome on this
  machine, frame cadence was about 2.5× slower than headed. Headless is not used for verdicts.
- The headed smoke runs differed by about 2× in echo p95, so single runs are not reliable
  for the verdict. The full run is the verdict run.

## Render signal and validity (preflight rev. 2)

- Echo render signal (authoritative): xterm's own `term.onRender` event. After the four
  shell columns load, `attach_render_listeners` takes a V8 heap snapshot, selects objects
  with property edges `term`, `host` and `wsPath` (`perf_helpers_preflight.find_term_session_nodes`),
  and attaches a listener on each heap object via `Runtime.callFunctionOn`. The page keeps
  only the `IDisposable` (`window.__perf.renderDisposers`); session objects are not retained.
  The attach function checks that `wsPath` starts with `/ws/terminal/` and that the
  session's column comes from `section.parallel-column`. Remote handles are released.
  Two bounded attempts; failure is a protocol blocker, with no draw-proxy fallback.
- Production build note: the TermSession class name is minified. The name `TermSession`
  appears on 0 heap objects (`snapshotDiagnostics.objectsNamedTermSession`), so matching
  is by property set only, and the attach step verifies the rest.
- Marker semantics: keys are dispatched with trusted events; arrival = WS message on the
  target path containing the UUID marker; render = the next `onRender` after arrival;
  paint = the next rAF after the render. E.6 checks `arrival <= render <= paint`.
- Draw-kind diagnostics (`webgl-draw`, `2d-draw`, `dom-mutation`) are secondary only and
  never used as the echo result.
- Common timeline: 1 Hz samples of focus, `document.visibilityState`, `hasFocus`, the
  active element, live WebGL per column, plus probe events (window focus/blur,
  visibility, focusin/out, gl create/lost/disconnect, phase, render dispose). Console and
  Log entries with warning/error or GPU/context text are kept. Nothing is refocused
  silently; the only focus action is the scripted click at phase start.
- Visibility validity: V.1 (measure window) and V.2 (scroll window) fail if any timeline
  sample inside the window is not `visible`. A hidden page pauses rAF and input, and in
  preflight it also produced WebGL context loss handling after 2 min. Hidden windows are
  not measurement evidence.
- Scroll trace: a `performance.mark('scroll-anchor')` gives the user-timing alignment.
  Trace categories are listed in the evidence. rAF gaps over 50 ms are preserved;
  gaps over 200 ms are attributed to overlapping trace events and saved with the trace
  as `scroll-trace.json`. No memory-infra dump and no explicit GC run during the scroll.
- Memory method (Oracle-approved equivalent, MEMORY_METHOD_OK; this is the method, not a
  waiver). Memory-infra dumps name the renderer and GPU PIDs. Their trace
  `process_totals` carry no `resident_set_bytes` on this macOS Chrome 157 (the fields are
  `is_peak_rss_resettable`, `peak_resident_set_size`, `private_footprint_bytes`), so the
  resident number is macOS `ps` RSS of exactly those attributed PIDs (`perf_memory.py`):
  - Attribution (MEM.A): every live renderer/GPU process must be named by the memory-infra
    dump at baseline, loadStart, measureEnd and unmount. An unresolved PID is BLOCKED.
  - Identity: `(pid, lstart)`. PID reuse is not conflated. Each identity is counted once.
  - Sampling: warmed baseline, loadStart, one sample per load minute (measure window),
    measureEnd, and unmount. Each sample is timestamped. KiB -> MiB is `KiB / 1024`.
  - Tracking (MEM.C): a process that changes PID but keeps its role is reattributed
    (recorded) without resetting the baseline. A tracked process with no same-role
    replacement is a missing process: BLOCKED.
  - Budget (MEM.B): max renderer+GPU RSS sum over the load window (loadStart..measureEnd)
    minus the warmed baseline sum must be <= 512 MiB. The raw per-sample values are kept in
    the evidence (`memoryBudget.samples`, `loadWindow.sampledSumMiB`).
  - Supplemental only (no gate): `private_footprint_bytes`, `peak_resident_set_size` and
    allocator totals (`memoryMethodSupplemental`). Allocators are never summed.
- Process-level and JS heap values are reported separately. They are not equated.

## Launch gates (full run)

- Visibility is a hard gate: V.1 (measure window) and V.2 (scroll window) fail on any
  hidden timeline sample. A hidden window pauses rAF and input, and the earlier preflight
  showed WebGL context loss handling while hidden. Hidden evidence is never accepted.
- A full run is refused before any browser starts (exit 2) unless the latest
  `rerun-preflight.json` is a finished headed preflight with the same build/fixture
  fingerprint and passed these required mechanics checks: S0.env, M.V, V.1, V.2, R.1, R.2,
  R.3, E.1, E.5, E.6, T.1, W.0, G.0, G.1, G.3, MEM.A, MEM.C (`perf_gate.py`).
- The fingerprint covers the harness file hashes, the served page hash, the product git
  HEAD, and the fixture (baseUrl, server PID, task and terminal IDs). It contains no token.
- A full run never writes to first-run names (`chrome-performance-headed.json`,
  `performance.md`, and others), and its default output is `rerun-full.json`.
- Full-run command (run only after the visible-window readiness gate and a passing preflight):
  `/usr/bin/caffeinate -dims python3 chrome_performance.py --headed`
  Preflight command: `/usr/bin/caffeinate -dims python3 chrome_performance.py --headed --preflight`
  `caffeinate` only prevents sleep. It is not a renderer or performance flag.

## Gating

- Do not start the full run or the smoke while another browser lane is active. Check
  with `ps` and the listener ports first.
- `performance.md` is written only manually, and only after a full run with
  `result: pass`. Smoke reports `smoke-mechanics-pass` with
  `performanceVerdict: not-evaluated`.
