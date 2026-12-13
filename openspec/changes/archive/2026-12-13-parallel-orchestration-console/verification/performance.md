# task4.5 performance acceptance: full headed run

**Verdict: FAIL and BLOCKED.** task4.5 is NOT accepted.

- FAIL: budget S.2 (no rAF freeze > 200 ms during the 60 s scroll). One freeze of 2653.5 ms.
- BLOCKED: harness validity. E.0 and E.4 (12 echo probes ran without the target column focused, so they were not measured). G.0 and G.1 (the forced WebGL loss could not be applied; WebGL was already lost on column 1 before the scripted loss).

Machine and run:

- Run: `python3 chrome_performance.py --headed --out <verification>/chrome-performance-headed.json`, exit 1, 42 checks, 5 failed. Started 2026-11-18 18:43:49 JST, finished 19:01:13 JST.
- Evidence: `verification/chrome-performance-headed.json` (token not present), screenshots in `verification/chrome-performance-artifacts/` (`webgl-loss-col1.png`, `webgl-loss-col1-column.png`).
- Machine: MacBook Pro 15-inch, model identifier MacBookPro18,3, Apple M1 Pro, 16 GB, macOS 15.7.9.
- Browser: Google Chrome 157.0.8103.79, system install `/Applications/Google Chrome.app`, headed (`headless: false`), dedicated profile under the ISO root, CDP port 9224.
- Viewport: CSS 1440×900, devicePixelRatio 2 (set with `Emulation.setDeviceMetricsOverride`; the launch window-size is also 1440×900). `visibilityState` `visible` and `hasFocus` true at setup and at measurement end. Launch flags add no performance switches (no renderer-backgrounding, occlusion, or similar).
- Harness: Python 3.9.6, websockets 12.0, raw CDP client in `cdp.py`. Probe in `perf_probe.js` (observation-only wrappers). Helpers in `perf_helpers.py`.
- Fixture: ocdeck-server PID 62219 (dev build, healthy before and after). Four isolated tmux Shells (`p2-alpha`, `p2-beta`, `p2-gamma`, `p2-delta`), each with `fixture.mjs` in the background at 100 lines/s and `cat` in the foreground. Prepared by `prepare-echo-shells.py`; the run used these Shells unchanged.
- Windows (actual): baseline warmup 121.5 s, load warmup 123.2 s, measurement 604.5 s, scroll 60.1 s, offscreen 4.2 s, navigation 117.7 s, WebGL-loss 4.7 s, unmount 4.2 s. Post-GC samples once per minute during measurement (11 samples, t = 0 to 602.6 s).

## Heap and memory

| Point | Post-GC JS heap | JS total | RSS (KiB) | RSS by process type (KiB) |
|---|---|---|---|---|
| Baseline, empty parallel page (after 2 min) | 2.70 MiB | 3.0 MiB | 568,096 | browser 191,584; renderer 238,320; gpu 67,792; utility 70,400 |
| Load start, four columns (after 2 min) | 28.03 MiB | 29.67 MiB | 691,728 | browser 148,864; renderer 359,824; gpu 85,872; utility 97,168 |
| Measurement end (t = 602.6 s) | 29.73 MiB | — | 561,648 | — |
| After unmount to home | 6.79 MiB | 7.75 MiB | 788,704 | browser 162,672; renderer 404,864; gpu 138,720; utility 82,448 |

- Four-column incremental JS heap (load start minus baseline): 25.33 MiB.
- Memory-infra attribution (depth ≤ 1 allocators, summed): renderer 129.6 MiB at baseline, 940.3 MiB at load start, 1003.5 MiB at measurement end. GPU 396.8 MiB at baseline, 6293.3 MiB at load start, 6380.9 MiB at measurement end, 1496.8 MiB after unmount. The GPU totals are not plausible as process memory, and nested or shared allocators are not de-duplicated. RSS is the cross-check. Do not equate memory-infra sums with JS heap or with RSS.

Final 5 minutes (once-per-minute post-GC samples):

| t (s) | Post-GC JS heap (MiB) |
|---|---|
| 300.1 | 29.005 |
| 360.0 | 28.999 |
| 420.1 | 29.325 |
| 480.0 | 29.351 |
| 540.1 | 29.358 |
| 602.6 | 29.732 |

- Growth from first to last sample in the final 300 s: 2.506% (budget ≤ 10%, PASS).
- Least-squares slope over the final window: 0.135 MiB/min.
- Full-window samples show the same shape: 28.03 MiB at t = 0, rising to 29.73 MiB at 602.6 s.

## Input echo (raw marker + Enter, foreground cat)

- 295 probes were sent (one every 2 s). 283 were measured. 12 were invalid (see E.0 and E.4 below).
- Measured latency (Enter keydown to first paint after the marker arrival): p50 22.8 ms, p95 31.2 ms, p99 35.5 ms, max 112.8 ms, mean 24.0 ms. Budgets p95 ≤ 100 ms (PASS) and p99 ≤ 200 ms (PASS).
- All 283 measured probes had their arrival after the Enter keydown (E.5 PASS). All paint draws were WebGL.
- Invalid probes: 12 consecutive probes, measurement-relative t ≈ 569–603 s (the last 35 s of the measurement window). `focusedTid` was `None` in each (no terminal had focus), so the keystrokes reached no terminal. Their latency is not reported; they are counted as invalid, not as measured misses.
- Cause of the focus loss is not established. Focus and visibility were sampled only at setup and at measurement end, so the evidence cannot say whether the page or the window lost focus during the 35 s. This is a harness gap (see Limitations).

## Frames, scroll, offscreen

| Window | Frames | p50 ms | p95 ms | p99 ms | Max ms | Freezes > 200 ms |
|---|---|---|---|---|---|---|
| Measurement (604 s) | 68,488 | 8.3 | 15.8 | 16.9 | 117.6 | 0 |
| Scroll (60 s, scripted) | 6,256 | 8.4 | 16.6 | 17.0 | 2,653.5 | 1 |

- Scroll p95 budget ≤ 33 ms: PASS. Freeze budget (no freeze > 200 ms): FAIL, one freeze of 2653.5 ms. Cause not determined from this evidence. The freeze's timing relative to the echo focus-loss window is not recorded.
- Offscreen return (5 cycles, first target render plus rAF after the target is fully visible): 25.6, 17.4, 17.9, 24.3, 18.5 ms. Budget ≤ 250 ms: PASS. The target was fully inside the container's visible rect after each scroll, and WS requestId and connId were unchanged.

## Instances, navigation, cleanup

- Instance bound (phase `instance`): live WebGL terminal canvases 4, xterm roots 4, terminal sockets 4, shell tabs 4 (one per column). Budget ≤ 4: PASS. This does not show independence from shell-tab count; each column had one shell.
- Navigation (50 tab-switch cycles on column 2, alternating AI and shell tabs, with navigator steps; target fully visible before each click): every cycle created exactly one new WS and closed one, and every new WS authenticated. Auth latency min 59 ms, median 106 ms, max 323 ms. PASS.
- Unmount to home: parallel route left; zero open terminal WS (recorder); zero column, xterm, or tabstrip DOM survivors; probe-observed open sockets 0 and live WebGL contexts 0. Post-GC heap 6.79 MiB against baseline 2.70 MiB, a delta of 4.09 MiB (budget ≤ 20 MiB: PASS).
- Timers, not observable as zero: page `setInterval` count 2 at baseline and 2 after unmount, page `setTimeout` count 0 at both points. These counts cover only page-JS timers created through the global functions. Browser-internal timers, microtasks, and internal `TermSession` state are not observable. The unchanged count of 2 intervals is not evidence that the page is clean, and it is not a claim that the count is zero.

## WebGL context loss (BLOCKED)

- The scripted forced loss was NOT applied. G.0 failed: `no live webgl context registered in column`.
- Before the scripted loss, live WebGL contexts were 1 (against 4 at the instance phase). Column 1 already rendered through the xterm DOM renderer (2334 characters of DOM rows).
- The probe recorded one `webglcontextlost` event for column 1 before any harness loss. The evidence does not show when it fired, and it was not caused by the harness. The event filter in the harness only reported column 1, so losses on the other three columns (which dropped from 4 live contexts to 1) are not recorded.
- What did pass: WS connId unchanged and no new WS (G.3); focus unchanged (G.4); the visible column painted with 1932 distinct colors (G.2); post-loss echo painted by DOM at 27.6 ms (G.5). These are recorded as measured, but the forced-loss validity is not met.

## Failed budgets and validity checks

| ID | Check | Result |
|---|---|---|
| S.2 | No rAF freeze > 200 ms during scroll | FAIL: 1 freeze, 2653.5 ms (budget) |
| E.0 | Every echo probe ran with the target focused | FAIL: 12 probes unfocused (validity) |
| E.4 | Every echo probe painted (no misses) | FAIL: the same 12 probes (validity) |
| G.0 | WEBGL_lose_context applied to the terminal canvas | FAIL: no live WebGL context (validity) |
| G.1 | Context loss observed and live WebGL decreased | FAIL: no forced loss; live WebGL was 1 before and after (validity) |

Passed: S0 (server, Chrome 157, page, env headed DPR2 1440×900 visible), B1–B2, L1–L2, M.V, M.0, M.1 (2.5% growth), E.1 (283 samples), E.2, E.3, E.5, S.1, O.1–O.4, I.1–I.3, N.1–N.3, G.2–G.5, U.1–U.5, F.server, F.chrome.

## Measurement limitations (must accompany any reading of these numbers)

- The render signal is a proxy. xterm `onRender` is not reachable without an xterm instance. The paint is the first WebGL draw call (or DOM mutation or 2D draw after loss) on the target column's terminal canvas, followed by the next rAF. Draws are not proven to be data-driven, because the generators run continuously.
- Offscreen and visibility: the visible-rect check runs right after `scrollTo`. It does not prove that the visible pixels changed.
- Echo focus loss: the 35 s focus-loss window has no periodic evidence of focus or visibility. The page or window focus state during it is unknown.
- Freeze cause: the 2653.5 ms gap is not explained by this evidence.
- Context loss: the timing and cause of the pre-scripted column-1 loss are not recorded. Other columns' losses are not recorded.
- Memory-infra GPU totals are not reliable as GPU memory. They are attribution aids only.
- Headed on one machine; the device DPR and CSS viewport come from `Emulation`, not from a native window.
- Single full run. No second full run was made, so run-to-run variance is unknown. Smoke headed runs (see performance-harness.md) differed by about a factor of two in echo p95.
- Only one shell per column; independence from shell-tab count is untested.
- Environment not controlled: other apps, notifications, display sleep, and thermal state.

## Decision

- task4.5 is not accepted. tasks.md remains orchestrator-owned and is not updated here.
- Next step (orchestrator decision): repeat the full headed run after the harness records focus and visibility periodically, records loss timestamps for all four columns, and makes the forced loss precondition an explicit gate. No thresholds or product code were changed for this run.

## Design review disposition (2026-11-18)

- Oracle authorized **one** instrumented full rerun as the diagnostic outcome of returning to design. D4/D5/D9, every performance budget, and desktop offscreen connection behavior remain unchanged; no product optimization or threshold relaxation is permitted.
- The 2653.5 ms gap is a real observed anomaly and release blocker, but this evidence does not establish a product root cause. The original design wording is “no repeated >200 ms freezes”; the harness used the stricter zero-freeze gate. Retain that stricter gate for the rerun without retroactively claiming the single event unambiguously violates the design wording.
- Echo focus failures and forced-loss failures are invalid measurements, not proof of slow input or broken fallback. Focus loss and the unexpected 4→1 live-WebGL reduction remain unresolved reliability questions.
- The next run must use real xterm `onRender` (or an explicitly approved equivalent), common-timeline focus/visibility/context/freeze evidence, all-column context lifecycle logging, and a verified live forced-loss target. It must not silently refocus, discard gaps, remount terminals, or retry until green.
- Renderer + GPU resident memory ≤512 MiB remains unverified. Overlapping allocator sums cannot satisfy it; valid process-resident totals/PID attribution or an explicitly approved documented equivalent are required.
- Stop again on a valid budget failure, recurrent/unexplained context loss, product-caused focus loss, or missing required evidence. Functional 75/75 and UX_PASS do not waive this gate.
