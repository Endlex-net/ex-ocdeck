# Pass 2 — live visual / UX review

**Historical pre-D11 verdict: UX_PASS** (UX-1 was reproduced and verified fixed in that earlier production build; this is a pre-compact-redesign result, not acceptance of D11. Original defect details and evidence are retained below. D11 requires new final-build visual evidence.)

## Environment

- Date: 2026-11-18
- Production embedded UI: `http://127.0.0.1:8799/#/parallel` (not Vite)
- Browser: Chrome for Testing / HeadlessChrome 148.0.7778.97, driven by agent-browser 0.26.0
- Browser session: `p2-design`
- Desktop viewport: **1440 × 900**; narrow viewport: **375 × 900**
- Four active real tasks/Shells from the restored fixture (`shell-2`); no token is recorded here.
- Theme: dark for the main walkthrough; light theme also inspected.

## Results

### Desktop columns and sidebar — PASS

- Sidebar measured **232px** at default, **44px** collapsed, and **480px** at its widest.
- All four columns remained **560px** minimum at each sidebar size. At default, `.parallel-columns` measured `clientWidth=1202`, `scrollWidth=2258`; at widest sidebar it measured `clientWidth=954`, `scrollWidth=2258`.
- No root/page horizontal overflow (`documentElement.clientWidth === scrollWidth === 1440`). Task, project, branch, agent/attention, tabs, and terminal content did not overlap.
- Truncated identity elements expose complete values through `title` / `aria-label` on `.parallel-column-task-name` and `.parallel-column-middle-ellipsis`.
- All four navigator entries expose the offscreen columns. Clicking entry 4 at widest sidebar changed position to **4 / 4** and scrolled only `.parallel-columns` to `scrollLeft=1304`; root scroll stayed 0, DOM/storage order stayed unchanged, and focus remained on the navigator button rather than a terminal.

### Scroll and focus semantics — PASS

- Vertical wheel input over delta's terminal left `.parallel-columns.scrollLeft` unchanged at **1304** and root scroll at 0; vertical terminal scrolling was not converted to horizontal workspace scrolling.
- Weak current-column emphasis is visually distinct from actual terminal input focus. The current column's terminal outline remained transparent, while focusing its `textarea[aria-label="Terminal input"]` produced `.terminal-host[data-terminal-input-focused]` and a **2px accent outline** on `.parallel-column-terminal`.
- Only harmless focus/navigation interactions were used. No shell text, approval action, destructive command, or intentional terminal takeover was performed.

### Scoped AI / Shell switch — PASS

- Switched delta to AI and back to Shell. The scoped notice read **“切换终端会接回当前画面，任务进程继续运行”** with **“知道了”**.
- Only delta's persisted terminal selection changed to `ai` and back to `shell`; alpha, beta, and gamma retained active Shell tabs and visible terminal output throughout.

### 375px narrow layout — PASS except issue below

- With alpha's saved desktop width set to **1200**, exactly one `.parallel-column-current` was visible at **375px** width. Root and body both measured `clientWidth=scrollWidth=375`; there was no horizontal page overflow.
- The saved 1200px desktop width remained persisted while the narrow current column fitted the viewport.
- `.parallel-column-navigator-list` contained all **four** real entries and was independently horizontally scrollable (`clientWidth=375`, `scrollWidth=1034`). Previous/next navigation reached delta (**4 / 4**) and returned to alpha (**1 / 4**), with one current column and no root overflow.
- The top action row (`.parallel-workspace-actions`) also owns its horizontal overflow; it does not widen the page.
- No placeholder was substituted for a real task, to avoid disrupting the shared fixture.
- Restored **1440 × 900**, dark theme, saved **480px** sidebar, and alpha's saved **1200px** column width. Desktop still had no page overflow.

### Dark / light — original review PASS apart from UX-1 (now fixed)

- Both themes rendered readable identities, controls, tabs, focus states, and terminal output without additional overlap or page overflow.
- Light inspection used 1440 × 900, 480px sidebar, and the saved 1200px first column.

## Original issue and fixed recheck

### UX-1: Current navigator entry is not brought into view after previous/next navigation

**Latest status: FIXED — UX_PASS.** The original defect description below is retained for regression context.

- **Selectors:** `.parallel-column-navigator-list`, its current `.parallel-column-navigator-item` / button, and the previous/next controls.
- **Reproduction at 375px:** start at alpha with navigator `scrollLeft=0`; press next three times. The content and position correctly become delta / **4 / 4**, but navigator `scrollLeft` remains **0**, so the selected delta entry is completely offscreen. Manually scrolling the navigator to `scrollLeft=659` reveals entries 3 and 4. Press previous three times to return to alpha / **1 / 4**: `scrollLeft` remains **659**, so the selected alpha entry is now offscreen.
- **Impact:** the content position says 4 / 4 or 1 / 4, but the visual selected-item affordance is absent. Users must manually swipe the navigator to locate the current entry, and the stale scroll position persists across column changes and viewport restoration.
- **Evidence:** `p2-375-fourth.png`, `p2-375-navigator-scrolled.png`, `p2-375-first.png`; the returning desktop state is also visible in `p2-light.png`.
- **Minimal recommended fix:** when the current index changes (and after responsive layout restoration), scroll only `.parallel-column-navigator-list` enough to make the current button fully visible with a small inline margin, clamped to its scroll range. Do not move focus, reorder columns, or scroll the root/terminal container. Re-run the desktop container-only scroll and focus assertions after the fix.

### UX-1 fixed recheck — latest production

- **Environment:** production PID 62219, current `shell-3` Shells, fresh `p2-design-fix` browser session, **375 × 900**, four real Shell columns, alpha's saved desktop width 1200px.
- **Next to 4 / 4 — PASS:** delta became current and its navigator button was automatically fully visible (`left=117`, `right=367` within the 0–375 list viewport). Only the navigator list scrolled, to `scrollLeft=659`. Root remained `scrollLeft=0`, `clientWidth=scrollWidth=375`; `.parallel-columns.scrollLeft` remained 0.
- **Manual list scroll, then previous to 1 / 4 — PASS:** alpha became current and was automatically fully visible (`left=8`, `right=258`); navigator `scrollLeft` corrected to 0. Root and `.parallel-columns` remained at 0 with no page overflow.
- **Desktop ↔ narrow reclamp — PASS:** with delta current, switching to **1440 × 900** clamped the now-nonoverflowing navigator list to `scrollLeft=0` (`clientWidth=scrollWidth=948`). Returning to **375 × 900** restored only the list to `scrollLeft=659`, with delta again fully visible. Root and `.parallel-columns` stayed at 0 throughout; terminal focus was never stolen.
- **Fixed evidence:** `p2-375-fourth-fixed.png` and `p2-375-first-fixed.png`.
- The recheck browser session was closed after validation.

## Screenshots

All paths are relative to `openspec/changes/parallel-orchestration-console/verification/screenshots/`:

- `p2-default-4col.png` — 1440 × 900, 232px sidebar, four 560px columns
- `p2-collapsed-sidebar.png` — 44px collapsed sidebar
- `p2-widest-sidebar.png` — 480px sidebar
- `p2-navigator-fourth.png` — desktop container scrolled to column 4
- `p2-terminal-input-focus.png` — true terminal input focus treatment
- `p2-delta-ai.png` — scoped delta AI view/reconnect hint while other columns remain Shell
- `p2-375.png` — initial 375px current column with saved 1200px desktop width
- `p2-375-fourth.png` — UX-1 at 4 / 4 with selected entry offscreen
- `p2-375-navigator-scrolled.png` — entries 3 and 4 revealed by manual navigator scroll
- `p2-375-first.png` — original UX-1 after returning to 1 / 4 with stale navigator scroll
- `p2-375-fourth-fixed.png` — fixed recheck at 4 / 4; delta navigator entry fully visible
- `p2-375-first-fixed.png` — fixed recheck at 1 / 4; alpha navigator entry fully visible
- `p2-light.png` — light-theme desktop inspection

No product code or CSS was edited; no tasks were marked and no commit was created.

---

# D11 — final compact navigator visual / UX review

**D11 verdict: UX_PASS.** The compact redesign passed the measured layout, navigation, focus, responsive, theme, and motion checks below. The sole remaining defect, D11-UX-1's visible **“屏外 0”**, was fixed and rechecked on rebuilt production assets: the zero-count trigger now keeps its reserved geometry with `visibility:hidden`, while the nonzero trigger and full navigation popover still work. Historical issue details and screenshots are retained below. This verdict does not alter the separate pre-D11 historical `UX_PASS`.

## D11 environment and served fingerprint

- Date: 2026-11-18; read-only product review using agent-browser 0.26.0.
- Production URL: `http://127.0.0.1:8799/#/parallel`; isolated fixture server PID **95311**, not Vite.
- Browser: Chromium / HeadlessChrome **148.0.7778.97**; fresh session `d11-visual-review`.
- Viewports: **1440 × 900** and **375 × 900**, DPR **1**. Dark and light themes were both inspected.
- Served JS: `assets/index-D6oVqu1Q.js`, SHA-256 `0ad66b3e673e998acacf6e0ee23c1addceabf6984b49177735d290b9c7750eb0`.
- Served CSS: `assets/index-DwAUcyWb.css`, SHA-256 `121dec7308919cdf9fb5776ae19e2f749d925bb288b138fe84eb107253e50995`.
- Fixture: the same four active real tasks, initially selecting each existing original `shell-4`. No token is recorded in this document or screenshots.
- Final targeted fix recheck: rebuilt isolated production server PID **2575**, same URL, browser, agent-browser version, and 1440 × 900 / DPR 1 desktop setup. The fresh browser's local layout alone was seeded with the existing four tasks and selected **alpha shell-9, beta/gamma/delta shell-5**; no task or Shell lifecycle was changed.
- Final served JS: `assets/index-CGpeXyJW.js`, SHA-256 `cc5dd6b957278c2913852119fcc2ad7b3e50d311d53f39e97f21cffb25984c02`.
- Final served CSS: `assets/index-CS-TENRP.css`, SHA-256 `f8b35df59fbe6965b525fa6be396296681267248c11eedeb1d4b608e94070358`. Browser resource URLs confirmed both filenames; direct served-byte hashes match the values above.

## Desktop geometry and terminal space — PASS

At 1440 × 900, `.parallel-workspace-toolbar` measured **44px**, every `.parallel-column-header` measured **52px**, and every terminal's top was exactly **96px below `.parallel-workspace` top** (therefore ≤150px). There were zero closed-state `.parallel-column-navigator-item` cards and zero `.parallel-column > .tabstrip` separate tab rows. The terminal receives the remaining **804px** of each normal 856px column, making terminal content rather than chrome the visual priority.

| Sidebar | Workspace scroller `clientWidth` | Four-column `scrollWidth` | Column widths | Root overflow |
|---|---:|---:|---|---|
| 232px default | 1202px | 2258px | 560 / 560 / 560 / 560 | none: root 1440 / 1440 |
| 44px collapsed | 1396px | 2258px | 560 / 560 / 560 / 560 | none |
| 480px widest | 954px | 2258px | 560 / 560 / 560 / 560 | none |

A separate local two-column layout measured **598px + 6px handle + 598px**, exactly filling the 1202px scroller; terminal offset remained 96px. No identity, agent/status, tabs, actions, or terminal content overlapped at any sidebar width.

## Toolbar, full navigation, Add, More, and focus — PASS apart from D11-UX-1

- At the 480px sidebar, the keyboard-opened navigation popover measured **340px** wide at x=582…922. All four rows were **48px** high; current alpha had `aria-current="location"` and initial focus, while beta/gamma/delta exposed their accessible identities and “屏外” state. The list had `clientHeight=scrollHeight=192`, `scrollTop=0`.
- Selecting delta produced one captured normal-mode call: **`.parallel-columns.scrollTo({left:1698, behavior:"smooth"})`**, settling at `scrollLeft=1304`. Column order and persisted layout were unchanged, focus returned to the position trigger, no terminal received focus, and the popover closed.
- Real keyboard regression: with three columns, Enter opened navigation; three Tabs reached Add and closed navigation without focus restoration; Enter then opened only Add and focused **“选择活动任务”**. Navigation and Add were never simultaneously open.
- At four columns Add was disabled with title **“已达 4 栏上限”**. After locally removing delta, Add measured **320px** wide at x=1110…1430, focused its **34px** select, disabled occupied options, and kept its 34px submit disabled until selection. Selecting and submitting delta restored four columns.
- Beta's More menu measured **172 × 112px**, x=1181…1353 / y=89.5…201.5, fully unclipped, with 34px forward/back/remove actions. While navigation tracked alpha, beta's forward action moved only beta ahead of alpha; stored currentTaskID remained alpha. The reverse action restored original order.
- First-column More was fully visible at x=1255…1427 with forward disabled. Last-column delta More was fully visible at x=1257…1429 with back disabled. Remove/re-add affected workspace layout only, not task lifecycle.

## Long identity and multiple Shells — PASS with disclosed visual fixture

Four additional idle Shells were created through alpha's real **新建 Shell** UI to exercise overflow. The original `shell-4` was never closed and was reselected afterward. With AI plus five Shell tabs:

- At **598px**, identity, status, tabs, and actions did not overlap. `.tabstrip-scroll` measured `clientWidth=318`, `scrollWidth=408`, `scrollLeft=0`.
- At **560px**, the same regions still did not overlap; tabstrip measured `clientWidth=293`, `scrollWidth=408`. All five Shell close buttons computed `display:flex`, `visibility:visible`, `opacity:1`, **24 × 30px** on desktop.
- Because real names are short, a **DOM-only visual fixture** replaced the first column's rendered task/project/branch text with long strings. Full values remained available in task `title` and both MiddleEllipsis `title`/`aria-label`; no storage, API task, or product source was changed. The injected DOM was discarded by reload.

## 375 × 900 narrow layout and placeholders — PASS

- Workspace-owned chrome measured **48px toolbar + 72px fused header = 120px terminal offset**. Only `.parallel-column-current` was visible. Alpha's saved desktop width stayed **1200px** in storage while its actual narrow column was **375px**; restoring 1440 × 900 restored its rendered width to **1200px**.
- Root and body both measured `clientWidth=scrollWidth=375`; there was no root overflow. The h1 remained in the accessibility tree as a 1px clipped element. The offscreen-only trigger was `display:none` on narrow.
- Main hit areas: previous **44×44**, position **179×44**, next **44×44**, Add **82×44**, select **44px** high, submit **44px** high. Dense hit areas: selected tab **32px** high, close **32×32**, new **32×32**, More **32×32**. More menu actions were each **44px** high.
- Narrow navigation measured **359px** wide at x=8…367, entirely inside the viewport. All four rows were 48px; the focused current item was fully visible. Selecting delta left only delta visible and did not focus a terminal. Narrow Add also measured x=8…367 and stayed inside the viewport.
- A local-layout-only `d11-visual-missing` ID exposed the fourth navigator item as **“任务已不可用”** with `data-unavailable="true"`. Selecting it showed only **“任务已不可用，可移除此栏”**, with no terminal textarea, 72px header, 120px terminal offset, and no overflow. Real tasks were not suspended or edited. Non-active and unresolved server states were not separately instantiated in this protected real-task fixture.

## Dark/light, control states, terminal focus, and motion — PASS

- Dark and light screenshots show readable compact controls and token-separated toolbar/header/terminal surfaces. Hover changed the next control from transparent/muted to the surface-hover/foreground state; pressed used accent-soft; disabled previous had opacity 0.35 and `cursor:not-allowed`.
- Active-column emphasis remained a fixed **2px inset accent line**. With chrome focused, terminal outline was transparent and no input marker existed. Focusing the real `textarea[aria-label="Terminal input"]` set `.terminal-host[data-terminal-input-focused]` and a distinct **2px accent terminal outline**, without changing the active-column line.
- Normal computed `animationName` was `none` on terminal wrapper, `.terminal-host`, and `.xterm`; host transition duration was 0s. No terminal output animation was added.
- Under `prefers-reduced-motion: reduce`, computed control/popover transition durations were **0s**, and popover, agent-dot, and terminal animation names were **none**. Captured navigation used **`.parallel-columns.scrollTo({left:2338, behavior:"auto"})`**, settled at `scrollLeft=1696`, and did not focus a terminal. This contrasts with the normal-mode `behavior:"smooth"` capture above.
- Browser error collection was empty. Performance and Safari/Firefox were intentionally not rerun.

## D11-UX-1 — historical zero-offscreen defect, fixed below

**Historical status: UX_ISSUE, reproduced on the original D11 served assets listed above.**

- **Anchor:** `.parallel-column-navigator-offscreen-trigger` in the two-column, fully fitting desktop layout.
- **Reproduction:** 1440 × 900, 232px sidebar, two default **598px** columns; `.parallel-columns` has `clientWidth=scrollWidth=1202` and all columns fit.
- **Actual:** trigger text is **“屏外0”**, accessible name **“打开工作栏导航，0 栏在屏外”**, with computed `display:flex`, `visibility:visible`, `opacity:1`, and width **50px**. The screenshot visibly shows “屏外 0” between next and Add.
- **Expected:** retain the reserved geometry but use `visibility:hidden` at zero so there is no distracting empty-count label.
- **Evidence:** `screenshots/d11-two-columns-offscreen-zero.png`.
- **Minimal fix suggestion:** expose a zero-count hook on the existing trigger, for example `data-offscreen-empty={offscreenCount === 0 || undefined}`, and add `.parallel-column-navigator-offscreen-trigger[data-offscreen-empty] { visibility:hidden; }`. Keep the existing 50px reservation; do not remove the full-navigation position trigger or alter navigation callbacks/focus.

### Final rebuilt-production recheck — FIXED / PASS

The implementation uses `data-offscreen-count` and `[data-offscreen-count='0'] { visibility:hidden; }`. The original defect and screenshot above remain historical evidence; the following measurements are from the final PID 2575 asset fingerprint recorded in the environment section.

- **Zero count:** at two default **598px** columns, `.parallel-columns` measured `clientWidth=scrollWidth=1202`. The trigger exposed `data-offscreen-count="0"`, computed `display:flex`, `visibility:hidden`, `opacity:1`, and retained its **50 × 28px** rectangle. No visible toolbar text contained “屏外”; the accessible name and DOM text remain intact for the existing control. Evidence: `screenshots/d11-offscreen-zero-fixed.png`.
- **Nonzero count and popover:** at four **560px** columns, the scroller measured `clientWidth=1202`, `scrollWidth=2258`. The trigger computed `visibility:visible`, retained width **50px**, and displayed **“屏外 2”** with `data-offscreen-count="2"`. Its popover opened with all four items and gamma/delta marked “屏外”. Selecting gamma closed the popover, returned focus to the offscreen trigger, updated position to **3 / 4**, completed `scrollLeft=1056`, and did not focus a terminal. Evidence: `screenshots/d11-offscreen-nonzero-final.png`.
- **No chrome regression:** both layouts retained **44px** toolbar and **52px** fused headers; every terminal offset remained exactly **96px**. The zero-count layout had no closed-state navigation cards and root `clientWidth=scrollWidth=1440`.
- Together with all prior passing D11 checks above, this targeted final-build evidence resolves the sole remaining visual issue and supports **D11 UX_PASS**.

## Design judgment

D11 substantially resolves the user's **“上方栏目太多 / 交互很死板 / 空间浪费”** feedback in structure and visual hierarchy. Two compact chrome layers replace the former title/actions, permanent navigation cards, and separate tab rows; terminal content begins at 96px and dominates the screen. Quiet transparent controls, coherent popovers, visible selected states, short transitions, and reliable keyboard focus make the workspace feel less rigid without adding terminal motion. The original review's only remaining noise—the visible zero-offscreen label—is now hidden while its space and nonzero navigation behavior are preserved, so final visual acceptance is **UX_PASS**.

## D11 screenshots

All paths below are relative to `openspec/changes/parallel-orchestration-console/verification/`:

- `screenshots/d11-desktop-232-dark.png` — default sidebar, four compact columns.
- `screenshots/d11-desktop-collapsed-dark.png` — collapsed sidebar.
- `screenshots/d11-desktop-480-dark.png` — widest sidebar.
- `screenshots/d11-nav-popover-dark.png` — keyboard-opened full navigation.
- `screenshots/d11-more-beta-dark.png` — beta menu while navigation tracks alpha.
- `screenshots/d11-more-first-dark.png` — first-column boundary state.
- `screenshots/d11-more-last-dark.png` — last-column boundary state.
- `screenshots/d11-add-popover-dark.png` — focused Add select after local removal.
- `screenshots/d11-two-columns-offscreen-zero.png` — historical D11-UX-1 visible “屏外 0”.
- `screenshots/d11-offscreen-zero-fixed.png` — final two-column zero-count state: hidden trigger with reserved space.
- `screenshots/d11-offscreen-nonzero-final.png` — final four-column visible “屏外 2” and working full navigation popover.
- `screenshots/d11-long-identity-multishell-598.png` — disclosed long identity and tab overflow at 598px.
- `screenshots/d11-long-identity-multishell-560.png` — same at 560px.
- `screenshots/d11-terminal-input-focus-dark.png` — active inset plus real terminal input outline.
- `screenshots/d11-desktop-light.png` — light-theme compact workspace.
- `screenshots/d11-narrow-375-dark.png` — 375px current column and dense controls.
- `screenshots/d11-narrow-nav-popover.png` — narrow full navigation and current item.
- `screenshots/d11-narrow-more.png` — narrow 44px More actions.
- `screenshots/d11-narrow-add.png` — narrow 44px select/submit.
- `screenshots/d11-narrow-nav-unavailable.png` — missing/unavailable navigator identity.
- `screenshots/d11-narrow-missing-placeholder.png` — reachable missing placeholder without a terminal.

Review cleanup: local layout was restored to the four real tasks with original `shell-4` selections and alpha's 1200px saved width; browser authentication was cleared, the browser was closed, and fixture PID 95311 was left running. No product code/CSS, task lifecycle, docs/tasks specification, or git history was changed; only this verification document and new `d11-*.png` evidence were added.

## D17 桌面多栏尾白修复（末栏吸收）

- 构建/源码：末栏吸收 `renderColumnWidths`，非末栏=base，末栏=max(base,CW-prefix)；全量120文件/2027测试、生产构建、strict validate、diff-check均exit 0。
- 真实Chromium（designer UX_PASS）：W1354保存560/560→560+6+788，末栏间隙0且不写存储；右拖20/50/100把手与指针误差0；提交/取消几何与保存无跳变；最小560左拖不动；填充→溢出连续（788恰好填满，789进入溢出）；2800两默认1200+6+1594间隙0；三栏560+6+560+6+630、四栏560×3+564均填满；375窄屏仅当前栏、无把手无页面横滚。
- 比例分配余量方案曾致把手落后指针（20px位移仅移12px），实测否决后改末栏吸收。
- 截图（$TMPDIR/opencode/parallel-ux/）：absorb-two560-initial.png、absorb-drag100-before-commit.png、absorb-overflow-transition.png、absorb-wide2800.png、absorb-three-underfit.png、absorb-four-underfit.png、absorb-narrow375.png。
