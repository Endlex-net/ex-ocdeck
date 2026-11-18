## 1. 后端可靠身份前置

- [x] 1.1 新增 `0020_task_shell_counters.sql` 与 Store 窄接口 `ReserveShellNumber(ctx, taskID, minNext)`，以独立表和事务实现原子预留、liveMax 下限、删除级联且不推进任务 `updated_at`；通过 migration/Store 单测验证首次分配、持久值推进、并发/失败回滚及从 0019 升级，`go test ./internal/infrastructure/store` 通过。
- [x] 1.2 改造 `CreateShell` 为 per-task mutex 内 liveMax 计算 → 持久化预留 → `NewSession`，移除存活 max+1 与死 `shellCounter` 分配路径；以任务测试验证关闭全部、挂起重激活、服务重启、存量 liveMax、预留失败零 tmux 副作用、创建失败序号空洞及并发新建，`go test ./internal/task -run 'Shell|ReopenAttach'` 通过。
- [x] 1.3 新增 `Manager.RuntimeInstanceID` 并贯通 `application.ProjectTaskSummary`、projects REST/SSE DTO 与 `TaskSummary.runtime_instance_id?: string`，仅读当前 runtime、绝不读 tombstone或引入 tmux/opencode 副作用；通过 accessor、DTO、REST/SSE parity 与前端类型消费测试，`go test ./internal/task ./internal/api -run 'Project|Projects|Runtime|Attention'` 通过。
- [x] 1.4 补齐运行实例语义回归：同实例普通 agent/attention/session/权限更新等值、新激活/恢复实例变化、无 runtime 省略、activating 已注册 runtime 透出及纯读路径无外部调用；`go test ./internal/task ./internal/api -run 'Project|Projects|Runtime|Attention'` 和 `npm --prefix web test -- src/__tests__/shell-contracts.test.ts` 通过。

## 2. 共享前端契约与原语

- [x] 2.1 新建 `web/src/parallel-workspace/model.ts`，实现 TerminalSelection/工作区 VO、纯 reducer、0–4/唯一性/currentTaskID 继任规则、任务解析、运行实例观察、effectiveSelection 与连接资格；以纯函数测试覆盖首栏添加、删除中间/末尾/最后栏、swap、非法添加零副作用、active→active 新 ID、runtime-unresolved 与窄屏资格，`npm --prefix web test -- src/__tests__/parallel-workspace-model.test.ts`（新增测试文件）通过。
- [x] 2.2 新建 `persistence.ts`，实现 `ocdeck:parallel-workspace` version 1 的 hydration、逐栏 sanitizer、提交写入和失败提示；测试损坏/未知版本不立即覆盖、重复/超额清理、missing ID 保留、width clamp、Shell 选择保留、读写失败不动内存/任务状态及断点自动选栏不写存储，`npm --prefix web test -- src/__tests__/parallel-workspace-persistence.test.ts`（新增测试文件）通过。
- [x] 2.3 在共享 projects store 实现 `streamRevision + streamGeneration` 双向栅栏：SSE 提交使旧 REST 失效，接受 REST 前先退役旧 SSE 再发布并重建唯一订阅，退役回调全部忽略；以 deferred 测试覆盖两个迟到方向、stream error 回退、single-flight/trailing、项目 CRUD 轮询、dispose/401 和单订阅不变量，扩展 `shell-contracts.test.ts` 并新增 `parallel-projects-store.test.ts`；`npm --prefix web test -- src/__tests__/shell-contracts.test.ts src/__tests__/parallel-projects-store.test.ts` 通过。
- [x] 2.4 扩展 `TerminalView` 的 `connectionEpoch`、`navigationFocusEnabled`、`suppressTakeoverOverlay`，保持默认旧行为；验证 AI→AI/runtime 变化仅重连同一 session 的 WS、不重建 xterm、隐藏/接管不连接、唯一接管 CTA、401/4001 全局退出及 auth_ok 在锁能力开启时先回锁/blur，扩展命令中前三个既有测试并新增 `parallel-terminal-view.test.tsx`；`npm --prefix web test -- src/__tests__/tab-focus-intent-terminal.test.tsx src/__tests__/navigation-focus.test.tsx src/__tests__/terminal-fonts-view.test.tsx src/__tests__/parallel-terminal-view.test.tsx` 通过。
- [x] 2.5 为 TabFocusIntent 增加兼容 scope，并实现 taskID 作用域、跨栏取消、真实 textarea 的 `data-terminal-input-focused` 与活动栏/输入焦点双状态；扩展 `tab-focus-intent.test.tsx`、`tab-focus-intent-terminal.test.tsx`、`navigation-focus.test.tsx` 并新增 `parallel-focus.test.tsx`，验证 hover/状态推送不聚焦、非目标栏不接收、锁/剪贴板/文件/resize 控件不伪造输入焦点及旧工作台不传 scope 行为不变；`npm --prefix web test -- src/__tests__/tab-focus-intent.test.tsx src/__tests__/tab-focus-intent-terminal.test.tsx src/__tests__/navigation-focus.test.tsx src/__tests__/parallel-focus.test.tsx` 通过。
- [x] 2.6 在 `TermSession` 增加 WebGL `onContextLoss` dispose/DOM 回退和实例清理；以强制 context loss 测试验证 WS 身份、xterm、焦点、锁与输入状态不变，扩展 `term-recovering.test.ts` 并新增 `terminal-webgl.test.tsx`；`npm --prefix web test -- src/__tests__/term-recovering.test.ts src/__tests__/terminal-webgl.test.tsx` 通过。

## 3. 并行工作区页面组合

- [x] 3.1 实现栏内 Shell 请求控制器，统一 `runtimeEpoch/listGeneration/mutationID/selectionVersion` 和单 mutation busy；deferred 测试覆盖 GET/POST/DELETE 乱序、操作中切标签、失活/移除栏、提交时 DELETE 选择、结果未知重新对账、禁止自动重试/补偿关闭及 401 例外，`npm --prefix web test -- src/__tests__/parallel-shell-controller.test.tsx`（新增测试文件）通过。
- [x] 3.2 实现 `ParallelColumn.tsx`：项目/任务/分支与状态栏头、AI/Shell 标签、单当前终端、持久 Shell 失效 inline notice、runtime 生命周期清理、临时 AI ReopenAttach、每目标接管锁与唯一接管文案；组件测试验证交换不重建、最多一个实例、存活 Shell 精确恢复、缺失回 AI、4009 后 20 秒无自动争抢、active 无 runtime 可恢复且重复快照不重复 attach，`npm --prefix web test -- src/__tests__/parallel-column.test.tsx`（新增测试文件）通过。
- [x] 3.3 实现 `ParallelWorkspacePage.tsx` 并接入 model/persistence/shared projects：跨项目 active-only 选择器、增删交换、空态、missing/non-active 占位和自动 AI 恢复；测试无自动激活/补位/重排、最后一栏可移除、刷新恢复、存储失败继续工作、漏生命周期边沿及窄屏隐藏栏延后接回，`npm --prefix web test -- src/__tests__/parallel-workspace-page.test.tsx`（新增测试文件）通过。
- [x] 3.4 实现 `ParallelColumnNavigator.tsx` 与 `parallel-workspace.css`：常驻位置/总数和全栏导航、560–1200px 栏宽、ResizeObserver 默认等宽、commit-only resize、桌面横滚/屏外持续连接、375px 单栏及断点迁移；测试桌面导航只滚动、窄屏包含失效占位、断点选栏优先级、不自动聚焦/写存储、保存 1200px 宽度往返恢复和终端滚动/横滚隔离，`npm --prefix web test -- src/__tests__/parallel-layout.test.tsx`（新增测试文件）通过。
- [x] 3.5 修改 `router.ts`、`App.tsx`、`AppShell.tsx` 接入 `#/parallel`、侧栏/窄屏入口和 fullbleed，保留 `branch-prefix`、旧重定向、侧栏偏好与 Zen 离页重置；运行路由/AppShell/Zen 回归及新增入口测试，扩展命令中前三个既有测试并新增 `parallel-route.test.tsx`；`npm --prefix web test -- src/__tests__/shell-contracts.test.ts src/__tests__/navigation-focus.test.tsx src/__tests__/task-workbench-zen.test.tsx src/__tests__/parallel-route.test.tsx` 通过。

## 4. 集成回归与实机验收

- [x] 4.1 完成 Go 全量回归与中央 lint：核对无新业务端点/WS 协议变化、0020 可回滚保留及项目摘要 additive 兼容；`go test ./...` 和 `bash /Users/mendlex/workplace/opencode_ext/go-lint/lint.sh` 均 exit 0。
- [x] 4.2 完成前端全量回归与生产构建：`npm --prefix web test`、`npm --prefix web run build` 均 exit 0，并确认现有单任务、Shell、移动锁、焦点、WebGL、路由和 Zen 测试无退化。
- [ ] 4.3 对生产构建执行 Chrome/Safari/Firefox 真实浏览器矩阵：四个跨项目 Shell 持续输出、100 次并发 2 的 server/status（5s 超时、p95<500ms）、桌面屏外连接不变、单栏切换不碰其他 connId、窄屏仅当前连接及 4009 二十秒不争抢；记录浏览器版本和通过证据，触屏锁另在真实触屏 Safari 验证。
- [ ] 4.4 在 15 寸 MacBook 1440×900 下完成默认/折叠/480px 侧栏及 375px 窄屏视觉验收：最小栏无身份/标签/输入重叠、tooltip/accessible name 完整、导航可达全部屏外栏、双焦点态清晰、垂直 wheel 不转横滚、无浏览器历史 overscroll；保存截图或检查记录。
- [ ] 4.5 按 design 固定 fixture、Chrome 版本、baseline、CDP/memory-infra 工具执行 10 分钟性能预算和 50 次清理测试；将实例数、输入/绘制、rAF、屏外返回、heap/GPU、post-GC 稳定性及 context-loss 结果写入 `openspec/changes/parallel-orchestration-console/verification/performance.md`，任何预算失败均停止交付并回到设计而不是断开桌面屏外栏。
- [ ] 4.6 汇总自动化、浏览器、视觉和性能证据，确认所有 specs 场景均有对应通过项；`openspec validate parallel-orchestration-console --strict` exit 0，且实现 diff 不含 Git/设置面板复制、输入广播、每栏任务详情 SSE 或隐式任务生命周期操作。
