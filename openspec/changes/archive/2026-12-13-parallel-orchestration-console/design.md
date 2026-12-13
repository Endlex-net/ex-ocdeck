# Design: 并行编排工作区

## Context

动机与产品边界见 `proposal.md`；行为契约以 `specs/parallel-workspace/spec.md` 与 `specs/web-ui-shell/spec.md` 为唯一基准，本文不重新定义需求。

现有前端已经具备可复用的终端原语，但其页面组合方式是单任务的：

- `TerminalView` 接收 `wsPath / active / focusIntent / onState`，`active` 只控制连接与断开；`TermSession` 持有 xterm、WebSocket、重连、锁、IME 和 resize 生命周期（`web/src/terminal/TerminalView.tsx:44-53,375-384`，`web/src/terminal/session.ts:302-307,438-479`）。
- 单任务工作台为 TUI 和每个 Shell 都挂载 `TerminalView`，隐藏标签仅通过 `active=false` 断连（`web/src/pages/TaskWorkbenchPage.tsx:835-876`）。每个 `TermSession` 构造时都会尝试创建 WebGL renderer（`web/src/terminal/session.ts:190-237`），因此不能通过复制工作台得到有界的多栏渲染模型。
- 全局 `useProjects()` 已是 SSE + 30s 兜底轮询的模块单例，快照含 `initialized/loading/error`，`Project.tasks[]` 提供本页面所需的身份、状态、分支、agent 状态和 attention count（`web/src/hooks.ts:274-315,357-365`，`web/src/types.ts:25-63`）。相反，`subscribeTask()` 是每任务一条独立详情流（`web/src/sse.ts:264-288`），本设计不为每栏复制它。
- Shell 管理已有 `GET/POST /tasks/{taskID}/terminals` 与 `DELETE /terminals/{tid}` 客户端封装（`web/src/api.ts:240-243`）；终端 WebSocket 按终端独立注册与替换，不需要新业务端点（`internal/api/ws.go:272-278,332-338`）。但现有 Shell 序号按存活会话最大值加一分配，关闭全部或挂起后会复用（`internal/task/attach_shell.go:202-218`），不能直接承担恢复身份；任务运行时已有每次 `newRuntime` 分配的 `InstVersion`（`internal/task/notice.go:75-85`，`internal/application/runtime/registry.go:106-143`），可作为只读运行实例身份来源。
- 全局导航焦点请求是模块单例；标签焦点 intent 虽由页面持有，但所有 TUI 共用目标 `tui`，白名单接受任意 `.tabstrip`（`web/src/terminal/focus-request.ts:27-29,53-77`，`web/src/terminal/tab-focus-intent.ts:17-42,56-60`）。多栏必须显式限定作用域。

## Goals / Non-Goals

**Goals:**

- 以页面本地组合实现 0–4 栏，桌面同时保持各栏当前终端连接，窄屏仅当前栏连接。
- 每栏至多挂载一个当前选中的 `TermSession`，使终端、WebGL renderer 与 WebSocket 数量都有明确上界。
- 栏位排序、焦点变化、状态推送和桌面横向滚动不重建终端；标签真实切换只重建该栏的目标终端。
- 以单一、版本化、本机持久化配置恢复栏位和终端选择；运行时可变状态不进入存储。
- 保留现有单任务工作台、每终端单客户端、移动端锁、重连与 Zen 契约。
- 在页面组合前先补齐两项可靠身份：任务生命周期内不复用的 Shell 序号，以及 projects 摘要中的当前运行实例身份。

**Non-Goals:**

- 不新增任务业务 HTTP/SSE/WebSocket 端点，不改变现有 WS 帧、关闭码或既有字段语义；运行实例字段与 Shell 计数持久化为可加性扩展。
- 不引入 React 全局状态库、跨标签页实时布局同步或工作区编排服务。
- 不保留未选中标签的前端 xterm scrollback；规格只承诺重新接回 tmux 当前画面。
- 不用 IntersectionObserver、文档可见性或横向滚动位置驱动传输断连。
- 不在本 change 中改造现有单任务工作台为单实例标签模型。

## Decisions

### D0：先补 Shell 与运行实例身份，再实现页面

**Shell 序号持久化。** 新增 `0020_task_shell_counters.sql`，使用独立表避免改动 `tasks` 的位置扫描列：

```sql
CREATE TABLE task_shell_counters (
    task_id  TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    next_seq INTEGER NOT NULL CHECK (next_seq >= 1)
);
```

Store 提供窄接口 `ReserveShellNumber(ctx, taskID, minNext) (n, error)`：在一个事务中原子读取/推进计数，返回 `max(persistedNext, minNext)` 并将下一值存为 `n+1`。`CreateShell` 在既有 per-task mutex 内先 `listShellSessions` 得 `liveMax`，以 `minNext=liveMax+1` 完成持久化预留，再调用 `NewSession`。生产 store 不支持该窄接口或预留失败时返回 internal，且不得发生 tmux 副作用；预留后创建失败/崩溃允许永久空洞。该计数不推进任务 `updated_at`，不发业务事件，不加入 TaskRow/任务领域实体。删除任务时由外键级联清理。替换存活 max+1 分配器与未使用的 `shellCounter` 占位，禁止形成第二套分配路径。

**运行实例只读投影。** 复用 `newRuntime -> Registry.NewInstVersion` 的现有生产路径，新增导出 `Manager.RuntimeInstanceID(taskID) string`，统一承接原 `currentRuntimeInstVersion` 的 live-only 读取语义：仅读 `getRuntime` 的当前存活实例并加锁复制，无 runtime 返回空串，MUST NOT 读取 Registry tombstone（实现：`internal/task/runtime_instance.go`）。依次扩展：

1. `application.ProjectTaskSummary.RuntimeInstanceID string`，由 `ListProjectTaskSummaries` 纯内存填充；
2. `projectTaskSummaryDTO.runtime_instance_id,omitempty`，REST 与 SSE 共用 `buildProjectsSnapshot/toProjectTaskSummaryDTOs` 透出；
3. `web/src/types.ts TaskSummary.runtime_instance_id?: string`。

该字段只在当前运行实例存活时出现；同实例普通更新保持等值，新激活/恢复实例按当前 `InstVersion` 透出。调用方只做 taskID 内等值比较，不排序、不解析时间、不假设跨进程唯一或重启后持久。整个请求/SSE 组装路径不得新增 DB 写入、tmux/opencode 调用或 align。

### D1：复用现有每终端 WebSocket，不增加传输层前置改造

每个栏位当前选中的 AI 或 Shell 使用既有 `/ws/terminal/{taskID}` 或 `/ws/terminal/shell/{terminalID}`。四栏最多四条工作区 WebSocket；每条连接沿用既有认证、resize、背压、connId、关闭码与单客户端替换语义。服务端已通过 HTTP Upgrade/Hijack 接管独立底层连接（`internal/api/ws.go:61-77,115-133`）。任一 Shell REST 401 或 WS 4001 继续触发既有全局清令牌/未认证退出，不进入单栏局部隔离或重试；其余任务/连接错误才按栏隔离。

**备选：** 服务端多路复用或 HTTP/2。前者需要重新实现 channel 鉴权、背压、替换和投递归属；后者不是现有 WebSocket endpoint 的直接替代品。四路规模均不足以证明这些成本合理，故不采用。

### D2：共享 projects store 是唯一任务读模型，不挂载多个工作台

`ParallelWorkspacePage` 将 `useProjects()` 的 `Project[]` 展平为 `taskID -> { project, task }`。任务选择器只开放 `task.status === 'active'` 的项；已配置栏位则保留所有状态及缺失占位。agent 状态和 attention 只更新栏头，不改变栏位、终端选择或焦点。

本页面 MUST NOT 调用 `subscribeTask()`，也 MUST NOT 新增第二条 projects 流或 projects 轮询。首版不需要 `tasks/active/stream`：D0 扩展后的 `TaskSummary` 已覆盖本页面规格所需字段。Shell 列表仅使用短请求 `api.listTerminals(taskID)`。

任务解析按下表规则执行，禁止把“尚未知道”误判为“已删除”：

| 条件 | 解析结果 | 连接行为 |
|---|---|---|
| `initialized=false` | `loading` | 不连接，不判定缺失 |
| 已初始化且找到 task | 采用 task.status | 仅 `active` 具备连接资格 |
| 已初始化、无 error 且找不到 taskID | `missing` | 保留可移除占位，不连接 |
| 已初始化但有 error，且快照找不到 taskID | `unresolved` | 保留最后身份/选择，不宣称删除，不连接 |
| 流/请求后续失败但有旧快照 | 保留旧解析并显示错误 | 不因错误帧单独触发重连或清理 |

每栏另持有不持久化的 `{lastObservedRuntimeID, currentRuntimeID|null, initialized}` 观察态，以全量快照中的当前值而非生命周期边沿驱动恢复。`lastObservedRuntimeID` 仅作历史等值比较，current=null 时不得冒充当前实例。

共享 projects store 必须增加**双向**来源仲裁，禁止只挡迟到 REST：

1. store 持有 `streamRevision`（当前代际成功提交的数据帧计数）、`streamGeneration`（订阅代际）和唯一当前 subscription。每次创建 stream 捕获 generation；onData/onError 仅当代际仍匹配才可处理，退役代际即使回调已排队也直接忽略。
2. 当前代际 SSE onData 先推进 streamRevision 再整表发布；流内顺序保持不变。它使启动较早的 REST 回包失效。stream error 不推进 data revision，使错误后的 REST 可作为回退。
3. REST `doLoad` 启动同时捕获 revision/generation。成功回包若两者已变化，MUST 整体丢弃 projects 结果，只结束 loading/waiter，不得改 projects、initialized、error 或重启流。
4. 成功 REST 若两者仍等值，在发布前 MUST 先推进 streamGeneration 并 close 旧 subscription，使所有旧 SSE 回调（含已组装、已排队但未交付者）失效；随后发布 REST 快照，再创建唯一新 SSE subscription，最后 settle refresh waiters。新流首帧按新代际正常提交并自愈合关闭间隙。
5. REST 失败不退役健康流；dispose/401 reset 推进 generation 并关闭当前流。既有 single-flight/trailing refresh 与项目 CRUD 轮询保留，任何时刻不得同时接受两个 stream generation。

该机制不解析或排序 `runtime_instance_id`，同时阻止“旧 REST 晚于新 SSE”与“旧 SSE 晚于新 REST”两种回滚；共享侧栏/指挥中心也使用同一栅栏。

| 快照情况 | 唯一处理 |
|---|---|
| 页面/栏首次获得 active + 非空 runtime ID | 将 last/current 均设为该 ID；恢复页保留已保存终端选择，新加栏本已为 AI，不当作“重新激活”重复清理 |
| 后续快照 ID 等值 | 恢复 current=该 ID；不重置选择、锁、epoch 或连接 |
| 后续快照出现与 lastObserved 不同的非空 ID，即使前后 status 都是 active | 判定新运行实例并更新 last/current：选择归一 AI、清接管锁、推进 runtimeEpoch、使在途请求失效并重新加载 Shell；仅按 D5 资格接回，不聚焦 |
| status 非 active，无论字段是否省略 | 进入时立即执行同一套 AI 归一/清理并令 current=null；last 仅保留作历史比较。重复非 active 快照不重复推进 epoch |
| status active 但 runtime ID 为空 | 进入 `runtime-unresolved`：令 current=null、保留 last 仅供历史比较，保留配置中的终端选择但临时以 AI 为恢复目标。已挂载栏仅在进入该状态时推进一次 runtimeEpoch；首次 hydrate 尚未挂载终端时不推进，由挂载连接 effect 产生唯一 attach。布局资格满足且未被接管锁阻断时，AI WS 按既有 ReopenAttach 触发幂等恢复，随后沿用 1013 recovering；不得伪造 ID、直接接 Shell 或创建 Shell。重复空 ID 快照不得重复推进 epoch |
| 快照 error/未初始化 | 不推进观察态，不根据缺失字段做清理或重连 |

runtime-unresolved 后获得非空 ID 时，先按 lastObserved 做上述“等值/不同”判断：首次观察可恢复保存的 Shell；不同 ID 必须归一 AI；同一 ID 仅恢复 current 和正常选择解析。active→suspended→active 即使只表现为前后两个 active 快照，也能由 ID 变化触发 AI 归一；普通 attention/agent 更新因 ID 等值不会误重置。

### D3：页面拥有可序列化配置，栏拥有运行时状态

不引入状态库。`ParallelWorkspacePage` 用一个纯 reducer 管理配置；`ParallelColumn` 管理 Shell 列表请求、操作错误、连接呈现与接管锁；`TerminalView/TermSession` 继续拥有终端内部状态。

新增前端 VO（不属于 Go 领域实体，不入库）：

```ts
type TerminalSelection =
  | { kind: 'ai' }
  | { kind: 'shell'; shellID: string };

interface ParallelColumnConfig {
  taskID: string;
  terminal: TerminalSelection;
  /** 缺省 = 响应式等宽；存在时为已提交的 px 宽度。 */
  width?: number;
}

interface ParallelWorkspaceConfigV1 {
  version: 1;
  columns: ParallelColumnConfig[];
  /** 窄屏当前栏；桌面活动焦点栏不持久化。 */
  currentTaskID?: string;
}
```

Reducer 动作固定为 `hydrate / add / remove / swap / setTerminal / setWidth / setCurrentTask`：

- `add` 前置条件：目标在最新成功快照中为 active、未占栏、栏数 `<4`；不满足时不产生 API、WS 或存储副作用。
- `remove/swap` 只改配置和浏览器视图；不得调用任务激活、挂起、删除或 Shell 关闭 API。
- `setTerminal` 是父级唯一选择写入点；栏内不维护第二份选择副本。
- `setWidth` 的提交才进入配置；拖拽中的临时宽度可仅存页面内存。
- `currentTaskID` 的运行时不变量：空配置必须为 `undefined`；非空配置必须属于 columns。从空态添加首栏时选中该栏，后续添加保留当前栏；删除当前栏时选择原索引的下一栏，无下一栏则选前一栏，删除非当前栏保持当前任务 ID；删除最后一栏后回到 `undefined`。swap 保持当前任务 ID，不按索引切换。
- `remove` 同时清理被删任务的活动栏引用与待消费焦点 intent；若删除的是当前工作区焦点请求所属任务，该请求 MUST 取消，不得落到下一栏。
- reducer 保持纯函数；localStorage、REST 和 WS 均在 reducer 外执行。

### D4：稳定任务键 + 每栏单终端实例

栏位在同一稳定父节点下以 `key={column.taskID}` 渲染，禁止 index key 或“固定槽位内更换 task prop”。交换仅移动配置记录，因此保留该任务的组件与当前 `TermSession`。

每栏只渲染当前有效选择的一个终端；`effectiveSelection` 通常为配置选择，runtime-unresolved 时按 D5 临时为 AI 恢复目标，但不覆盖配置中的保存 Shell：

```tsx
<TerminalView
  key={terminalKey(effectiveSelection)}
  wsPath={terminalWsPath(taskID, effectiveSelection)}
  active={eligible && !takeoverBlocked}
  connectionEpoch={runtimeEpoch}
  navigationFocusEnabled={false}
  focusIntent={matchingWorkspaceIntent}
  onState={onColumnTerminalState}
/>
```

- `terminalKey` 为 `ai` 或 `shell:<shellID>`；真实 AI/Shell 标签切换会 dispose 旧实例并创建新实例，按既有 tmux attach 恢复当前画面。
- `TerminalView` 新增可选 `connectionEpoch?: number`（默认 0），仅加入连接 effect 的依赖而 MUST NOT 加入 `TermSession` 构造 effect。实例变化推进该值时，若资格满足则对既有 session 调用 `connect()` 以替换 WS/connId，若隐藏/接管锁则不连接。`connectionEpoch` 本身不得重建 xterm、额外主动 focus 或解锁；新连接的 `auth_ok` 继续遵循既有锁契约：锁能力启用时先回锁并 blur，再暴露 connected；未启用时不引入额外锁定或聚焦行为（`web/src/terminal/session.ts:348-355`，`web/src/terminal/session-coordination.ts:74-81`）。active(oldID, AI)→active(newID, AI) 即使 key/wsPath/active 均不变，也能经此通路重接。
- 未选中的 Shell 只保留列表元数据，不创建 xterm、renderer 或 WS。
- 栏位排序、宽度变化、活动栏变化、agent/attention 更新和桌面横向滚动均不改变 `terminalKey`。
- 桌面/窄屏使用同一组件树，不通过条件分支把栏位移动到另一个父节点。

### D5：显式连接资格，与几何可见性解耦

统一计算（runtime-unresolved 时 `effectiveSelection=AI`，否则为配置选择）：

```text
effectiveTargetResolved
AND task.status == active
AND (currentRuntimeID IS non-empty OR effectiveSelection == AI)
AND (NOT narrow OR currentTaskID == column.taskID)
AND NOT takeoverBlocked(currentTarget)
```

`active + runtime-unresolved` 是显式恢复分支而非连接死锁：首次挂载或进入该状态会产生一次 AI attach；现有 `ReopenAttach` 在 active 无 runtime/process 时触发幂等 `ensureRecoveryFromAttach` 并返回 recovering，WS 继续沿用 1013 recovering/3s 探测（`internal/task/attach_shell.go:20-26,77-88`，`internal/task/recovery.go:381-385`）。重复空 ID 快照不新增 attach；只有新运行实例/新连接 epoch 或既有 recovering probe 可重试。恢复 attach 不伪造运行 ID、不自动聚焦、不创建 Shell，也不得绕过 AI 接管锁。

保存选择为 Shell 时，recovery AI 只是临时 effective target，配置选择不被恢复动作改写；runtime-unresolved 期间 MUST NOT 用 Shell 空列表判定原 Shell 缺失，也不得发 Shell mutation。拿到非空 ID 后按 D2 首次/同值/不同值规则恢复正常选择或对账。窄屏隐藏、栏位移除、任务非 active/missing 会使浏览器连接资格失效；不得因迟到快照在隐藏栏重新 attach。

桌面横向屏外不进入判断，因此仍连接并接收输出。窄屏非当前栏保持挂载但 `active=false`，任务进程不受影响；切回后接回保存的选择。不得使用 IntersectionObserver 断开传输，也不得在后台标签页可见性变化时自行增加断连规则。

当前 Shell 选择的解析门禁：

- AI 选择不等待 Shell 列表；runtime-unresolved 的恢复 AI 同样不等待，但按 D5 作为 ReopenAttach 入口。
- runtime-unresolved 时暂停 Shell 列表的缺失提交与 mutation；在途 GET 由 runtimeEpoch 失效，其空结果不得解释为原 Shell 已不存在。恢复非空 currentRuntimeID 后才重新加载并对账。
- 恢复 Shell 选择时，列表 `loading/error` 均不连接该 Shell，也不擅自回退 AI；显示对应加载/错误与重试。
- 仅当一次最新、成功的列表响应明确不含所选 ID，才提示并执行 `setTerminal({kind:'ai'})`；不得创建 Shell。
- 所有列表响应携带栏内 request generation；任务退出 active、栏卸载或重新加载后，旧响应不得写回。

Shell REST 使用每栏统一的 `runtimeEpoch + listGeneration + mutationID + selectionVersion` 仲裁，禁止 GET/POST/DELETE 各自独立改状态：

| 时点 | 唯一规则 |
|---|---|
| REST 前 | 校验栏仍挂载、任务仍为同一 active runtime、close 目标确属该栏、该栏无其他 Shell mutation；不满足时不得发请求。认证失败仍走全局 401 例外 |
| mutation 开始 | 创建/关闭共用单一 busy 槽；记录 `runtimeEpoch / mutationID / selectionVersion`，递增 `listGeneration` 使旧 GET 失效。不得乐观改列表或选择 |
| 标签切换 | 允许；递增 `selectionVersion`，不取消已发 REST，也不允许其后到回包自动覆盖新选择 |
| GET 回包 | 仅当 generation、runtimeEpoch 和栏挂载身份均最新才生效；mutation 开始后到达的旧 GET 一律忽略 |
| POST 成功 | 仅在 runtime/mutation 身份仍有效时进入提交；随后发起新列表对账。仅当 `selectionVersion` 仍等于发起值才选中新 Shell，否则只让新 Shell 出现在列表中 |
| DELETE 成功 | 仅在身份仍有效时提交并发起新列表对账；是否回退 AI 按**提交时当前 selection** 是否为被删 ID 判定，不使用发起时捕获的选择 |
| 失败/网络错误 | 当前身份下清 busy、展示「操作结果未知，已重新读取 Shell 列表」并发起一次列表对账；不得自动重试 POST/DELETE，也不得假定零副作用。只有最新成功列表明确缺失所选 Shell 时才按既有规则回退 AI |
| 过期回包 | runtimeEpoch、mutationID 或栏挂载身份失配时，成功与失败均不得更新列表、选择、错误或存储，也不得补偿性关闭已创建 Shell；新操作的 busy 不得被旧 finally 清除 |
| 任务失活/栏移除 | 推进 runtimeEpoch/挂载代际并清当前操作态；所有在途回包按过期处理，不发补偿请求 |

DELETE 可能在 KillSession 已发生后因 notice 写入失败返回错误（`internal/task/attach_shell.go:264-271`），因此“错误响应 = 未执行”在本设计中明确不成立。401 仍优先走全局认证退出，局部对账不得吞掉它。

### D6：版本化单快照持久化，配置与在线解析分离

存储 key 固定为 `ocdeck:parallel-workspace`，值为 D3 的 JSON。不得持久化 socket、连接状态、锁、scrollback、agent 状态、任务状态或 Zen。

读取规则：

1. localStorage 读取抛错、JSON 无法解析、根结构错误或 version 不支持：返回空配置并显示「布局未恢复」；不得自动选任务，也不得在 hydration 时立即覆盖原值。
2. version 1 下逐栏校验：空/非字符串 taskID 的项丢弃；重复 taskID 保留首次出现；仅保留前 4 项；发生任一项清理时显示恢复警告。
3. 非法 terminal selection 回退 `{kind:'ai'}` 并警告；合法 Shell ID 原样保留，即使当前列表尚未加载。
4. width 仅接受有限数值，取整并 clamp 到 `[560, 1200]`；非法 width 视为缺省。`currentTaskID` 不在恢复栏位中时归一为首个 taskID，无栏则省略。
5. 不按当前活跃任务集合交集清理保存 ID；missing/non-active 是有效占位配置。

写入规则：

- hydration 完成后，仅已提交的配置变更触发一次完整快照写入：包括用户配置动作，以及规格明确要求的 Shell 确认失效回退 AI、任务离开 active 归一 AI；agent/attention 状态推送、终端输出、断点自动选栏和 render 不得触发写入。
- 拖拽 pointer move 只更新内存，pointerup/键盘提交才写入，沿用 `ResizeHandle` 的 `onDrag/onCommit` 边界（`web/src/components/resize.tsx:90-106,186-227`）。
- 写入失败保留内存配置、连接和输入，显示持久化失败；不得回滚用户操作。
- v1 不订阅 `storage` 事件、不使用 BroadcastChannel；多个同源页面不实时互相应用布局，避免意外接管终端。

### D7：每目标接管锁，保留现有关闭码语义

`TermSession` 的既有策略不变：4009/4010/4004/1000 不自动重试，1013 走 recovering 探测，其他瞬态错误走既有有界指数退避（`web/src/terminal/session.ts:377-428`）。不新增全局重连协调器或 ticker。

`ParallelColumn` 额外持有内存态 `replacedTargets: Set<terminalKey>`：

- 当前目标 `onState('replaced')` 时加入集合；`eligible` 即使为 true 也不得连接。
- 集合在窄屏隐藏/显示、标签切换后返回、普通 projects 更新和重连退避中均保留；父层显示该目标的「被接管」说明与「接管」按钮。
- 只有用户点击该目标的「接管」才删除对应锁，随后正常 `active=true` 建连。
- 任务确认离开 active，或 D2 观察到不同非空 `runtime_instance_id`（含 active→active）时，清空该栏接管锁并将选择归一为 AI，以满足重新活跃自动接回 AI；已失效 Shell 的锁随列表/栏位移除清理。
- 接管锁不持久化。刷新建立的新页面按恢复规则接回，不继承旧页面的瞬时客户端冲突状态。

接管 UI 由 `ParallelColumn` 唯一拥有。为 `TerminalView` 增加可选 `suppressTakeoverOverlay?: boolean`（默认 `false`）；并行页传 `true`，使内置 replaced 状态不渲染自己的接管说明/按钮，其他连接 overlay 不变。父层在目标被锁时持续显示：「此 AI 终端已在其他标签页打开。接管后，另一标签页将断开。」或 Shell 对应文案；唯一按钮分别为「接管 AI 终端」「接管 Shell」。点击只清当前目标锁并触发现有 reconnect，不影响其他栏。不得同时出现父层与 `TerminalView` 两套 CTA。

### D8：工作区作用域焦点，不改全局导航协议

现有单任务导航焦点协议保持不变。为 `TerminalView` 增加可选 `navigationFocusEnabled?: boolean`（默认 `true`）；并行页传 `false`，使其不订阅/消费全局 `focus-request`。该开关不得随活动栏变化，也不得因 callback identity 变化重建 `TermSession`。

为 `TabFocusIntent` 增加可选 `scope`，为 `nextTabFocusIntent(target, scope?)` 与 `isTabFocusTargetAllowed(el, scope?)` 增加兼容参数；旧调用不传 scope，行为不变。并行栏根节点设置 `data-terminal-focus-scope=<taskID>`，点击标签生成 `scope=taskID` 的 intent。校验时除了既有输入元素排除和 `.tabstrip` 要求，还要求事件焦点位于相同 scope 的栏内。

页面只持有一个 `{taskID, intent}` 待消费工作区焦点请求：

- 用户点击某栏 AI/Shell 标签时，以新请求覆盖旧请求，仅向该栏当前终端下发。
- 用户与另一栏交互时，清除前一栏未消费 intent，防止慢连接稍后抢焦点。
- 当前标签偏离 target、卸载、过期、触屏锁定或用户已进入其他输入区时按既有规则取消。
- 活动栏高亮由 `pointerdown/click` 或 `focusin` 交互更新，MUST NOT 使用 `pointerenter/move` 或 hover。活动栏与真实键盘输入焦点采用两种视觉状态：栏级弱边框表示最近交互栏；`TerminalView` 仅在 `.terminal-host` 内 focusin/focusout 的实际 target 为 textarea 时维护 `data-terminal-input-focused`，栏位只以该属性显示终端输入强调框，MUST NOT 使用 wrapper-wide `:focus-within`。锁、剪贴板、文件投递、Shell 按钮或 resize handle 获得焦点时不得伪装为终端输入焦点。不得用活动栏 effect 自动调用 `focus()`。挂载、后台重连、重新活跃、hover 和状态推送均不产生焦点请求。
- 不增加全局键盘分发器；输入仍只由 xterm 自身 focused textarea 发出。

### D9：有界 renderer，并补全 WebGL context-loss 回退

每栏单终端使并行页最多存在 4 个 `TermSession` 和 4 个 WebGL renderer；Shell 标签数量不增加该上界。保留既有 5000 行 scrollback，不在首版引入 renderer 池或活动栏 renderer 切换。

`TermSession` 当前只捕获 WebGL 初始化异常。补充实例级 `WebglAddon.onContextLoss`：事件发生时 dispose 该 addon 并将 `webgl=null`，让 pinned xterm 6 恢复默认 renderer；不得因此重建 xterm、替换 WS、转移焦点或改变锁状态。该 API 与 dispose 回退由 xterm 6.0.0 源码明确支持（`addons/addon-webgl/README.md` “Handling Context Loss”；`addons/addon-webgl/src/WebglAddon.ts` 的 `onContextLoss` 与 dispose 时 `_createRenderer()`）。

### D10：路由、壳层与空间布局

- `RouteResolution.page` 增加 `'parallel'`，`resolveRoute('/parallel')` 返回独立页面；其余 fallback 和 redirect 保持原顺序。现有 `CONFIGS_TABS` 含 `branch-prefix`，路由改动不得丢失该代码现状（`web/src/router.ts:49-60`）。
- `App.tsx` 在 home fallback 前渲染 `ParallelWorkspacePage`，不设置任务式 remount key。
- `AppShell` 在指挥中心之后增加「并行工作区」导航与 `aria-current`；`fullbleed` 扩展为 task 或 parallel，保留侧栏宽度/折叠偏好与 ServerStatusBanner（`web/src/components/AppShell.tsx:92-99,116-153,207-212`）。
- 新样式表承载布局，不复制 `.workbench` 的绝对定位多 pane 结构。桌面 `.parallel-columns` 为横向 flex + `overflow-x:auto`；栏为确定 flex-basis，终端内部滚动所有权不变。工作区设置 `overscroll-behavior-x: contain`，不得把普通垂直 wheel/touch 输入转换为工作区横向滚动；resize handle 沿用 pointer capture 和键盘操作，导航/拖拽前后均不得自动聚焦终端。
- React 与 CSS 共用现有 `(max-width: 767px)` 窄屏断点。窄屏仅当前栏具有布局尺寸和连接资格，其他栏留挂载但断开；不渲染列宽把手。窄屏当前栏 MUST 使用工作区可用宽度并设置 `min-width:0`，暂时忽略但不覆盖其桌面保存 width；恢复桌面后继续采用原 width/defaultWidth。

`ParallelColumnNavigator` 位于工作区栏容器之外，以 D12 的常驻位置入口与全量弹层提供键盘可访问的导航。完整条目展示任务身份及 attention/unavailable 状态，弹层 MUST 列出全部配置栏（含 missing/non-active/unresolved 占位）；项目与分支完整身份经 accessible name/title 提供：

- 桌面点击条目或前/后项仅对 `.parallel-columns` 执行目标栏的水平 `scrollTo`，不重排、不改 `currentTaskID`、不断连、不聚焦终端。
- 窄屏点击条目通过 `setCurrentTask` 选择唯一可见栏；不得自动聚焦终端。前/后项采用边界禁用，保证位置可预测。
- 桌面进入窄屏时，当前栏按以下优先级唯一确定：实际键盘焦点所在栏 → 最近 `pointerdown/click/focusin` 活动栏 → 既有 `currentTaskID` → 首栏。该断点自动选择只更新内存，不写 localStorage。
- 窄屏恢复桌面时保留原顺序与宽度，所有 active 栏按 D5 恢复连接，不自动聚焦任何栏。两种断点迁移均不更换组件父级或 task key。

默认宽度由工作区可用内容宽度和栏数计算；`columnCount=0` 时不计算宽度、不渲染栏或 resize handle，仅显示空配置。对 1–4 栏，设 `H=6*(N-1)`、`CW=max(0,availableWidth-H)`：

```text
default = clamp(floor(CW / N), 560, 1200)
base[i] = dragWidth[i] ?? column[i].width ?? default
```

`base` 是用户保存或正在拖动的栏宽基准，不是最终展示宽度。桌面采用**末栏吸收剩余空间**：非末栏始终按 `base` 展示；末栏展示 `max(base[last], CW - sum(base[0..N-2]))`。因此 `sum(render) = max(sum(base), CW)`——基准不足时末栏吸收剩余并精确填满，基准超宽或低于最低宽度时全部按基准展示并横向滚动，经过填满/溢出边界时末栏宽度连续、无跳变。展示宽度允许超过 1200px；1200px 仅是手动拖拽提交上限。

展示补齐 MUST NOT 写回 localStorage，拖拽把手仍读取/提交 `base`。每个把手都位于非末栏之后，而非末栏 `render === base`，故把手与指针位移严格 1:1（此前按比例分配余量会导致把手随拖拽逐渐落后指针，已实测否决）；处于最小宽度时左拖保持不动，提交与取消均无视觉跳变。新增/移除栏、窗口尺寸变化和拖拽后均重新计算，不再留下可填充的右侧尾白；基准超宽时不自动压缩，屏外连接与导航行为不变。

窄屏完全绕过桌面分配，继续以同一组件树只显示 current 栏并暂时忽略桌面保存宽度。

栏头与标签采用 D12 的单行呈现：可见行只保留任务名、agent/注意力状态、AI/Shell 标签与操作；项目和分支不再占可见第二行，完整身份经任务名 tooltip、栏与导航项的 accessible name 提供。任务名最后才尾部省略，状态和操作优先保留。AI/Shell 标签条在单行栏头内使用独立的 `.tabstrip-scroll` 横向溢出，不挤压身份或触发工作区横滚。标签切换的 reconnect 提示只出现在受影响栏，并以一次性帮助/tooltip 说明「切换终端会接回当前画面，任务进程继续运行」。

保存 Shell 确认缺失后的提示为栏内持久、可关闭的 inline notice，文案固定为「原 Shell 已不可用，已接回 AI 终端；未自动新建 Shell」，不得仅用会随 AI connected 消失的 toast。

### D11：双层紧凑工作台与克制的交互反馈

**动机。** 用户实机反馈：「功能没有问题，界面不好看，交互很死板，上方栏目太多，很多空间浪费」。当前桌面依次占用页面标题/添加/排序、整行导航卡片、双行栏头和独立标签行，信息重复且推迟终端首屏。此次调整只改呈现与交互反馈，不改变任务、终端、持久化或导航副作用契约。

**双层结构。** 正常工作区只保留两层自有 chrome，不再渲染独立导航卡片行或独立 AI/Shell 标签行：

1. **工作区工具条**：桌面高 44px、窄屏高 48px，左右 padding 10px/8px。桌面依次放置 13px/600 的 h1「并行工作区」、分隔线、28px 上一栏/下一栏、至少 70px 的位置触发器（如 `1 / 4`）、固定预留的屏外数量触发器，以及右侧 30px「添加栏位」。标题不重复显示栏数；窄屏标题 visually hidden 但 h1 保留。四栏、无活动任务等禁用原因经 tooltip 可达。
2. **融合栏头**：桌面高 52px、padding 8px 10px；身份区宽 `clamp(160px, 32%, 200px)`，第一行任务名与 agent/attention，第二行以 `项目 · 分支` 和现有 MiddleEllipsis 展示完整身份。剩余区域融合 AI/Shell `.tabstrip-scroll`、固定 28px 新建 Shell 按钮和 28px「更多」按钮。标签高 30px，AI 视觉文案可缩为「AI」但 accessible name 仍为「AI 终端」；Shell 关闭始终可见，新建 busy 在原位显示 spinner，不撑宽栏头。

「更多」菜单固定提供「前移一栏」「后移一栏」及 danger「移除工作栏」，按首尾位置禁用排序项，失效占位同样可移除。排序/移除目标 MUST 为菜单所属栏的 taskID，而不是当前导航位置或活动栏；即使导航停在 A，操作 B 菜单也只能变更 B。它们调用原 reducer/页面动作，不新增行为，不自动聚焦或改变任务生命周期。原页面常驻的前移/后移按钮和栏头独立「移除」按钮移除。

**导航弹层。** 位置与屏外数量触发器打开同一全量栏位弹层，桌面宽 340px、最大高 360px、行高 48px；窄屏宽 `calc(100vw - 16px)`、最大约 60dvh、主操作行高至少 44px。行包含栏号、任务/项目、agent 或 unavailable、attention、当前项 accent 与 `aria-current="location"`；屏外项可显示小型「屏外」文字。打开时仅将弹层列表当前项滚到可见，点击仍按 D10 的桌面/窄屏回调分流。Tab 可逐项访问；Escape 关闭并归还触发器焦点，点击外部关闭。弹层不得修改顺序、连接资格或终端焦点。

**添加弹层。** 「添加栏位」在触发器下方打开右对齐 320px 弹层（窄屏可占可用宽度），内含标题、桌面 34px/窄屏至少 44px 的原生 select 和主按钮「加入工作区」，沿用 active-only/去重/上限过滤。导航与添加弹层互斥。空配置保留工具条和添加入口。

**三个弹层的统一焦点契约。** 导航、添加和更多菜单的触发器均有可辨 accessible name、`aria-expanded`/`aria-controls`，Enter/Space 可打开；打开后分别聚焦当前导航项、首个可用添加控件、当前更多菜单首项。Escape 或完成操作后归还对应触发器；排序后仍聚焦同 taskID 的更多按钮，移除后聚焦继任栏更多按钮，无继任栏或原触发器已禁用/移除时回到工具条位置或添加这一稳定入口。外点关闭 MUST NOT 抢回用户明确点击的新焦点；弹层切换不得让旧弹层异步归还焦点。打开任一弹层即取消待消费工作区焦点 intent，非标签操作不生成 intent，也不程序性聚焦终端。融合栏头不得扩大既有 `.tabstrip` 焦点白名单。

**窄屏。** 工具条只保留步进器、位置和「＋ 添加」；导航、添加、select/提交等主操作命中区 MUST 至少 44px。融合栏头保持 72px 两行：36px 身份/更多，36px AI/Shell/新建；其中标签及关闭/新建/更多等密集辅助控件命中区 MUST 至少 32px。状态与更多优先，其次任务名，项目/分支中间省略；其余 currentTaskID、保存宽度、断点迁移、占位和直接交互规则完全沿用 D10。

**视觉与动效。** 不引入新色相：工具条/栏头使用 `var(--bg)`，底层 `var(--surface)`，终端 `var(--term-bg)`；普通边界 `var(--border)`，选中标签 `var(--accent-soft)` + 2px `var(--accent)` 下划线，弹层使用现有 pop shadow、10px 圆角。活动栏使用固定 inset accent 线，真实输入焦点仍只由 `data-terminal-input-focused` 触发，二者不得合并。

Hover/pressed/focus-visible/disabled 均有一致反馈；hover 不独占暴露操作。按钮、标签、菜单背景/边框过渡 120ms ease-out，弹层 140ms opacity + 至多 4px 位移；`prefers-reduced-motion: reduce` 取消位移，并同时令 JS 工作区/弹层滚动使用即时 `behavior:'auto'`，不得只关 CSS 动画而保留 JS 平滑滚动。resize 不加 width transition，保留 6px pointer/keyboard 热区和 accent 中心线。不得给终端输出、xterm、占位或重连内容加动画，状态变化不得改变栏宽或造成布局跳动。

**空间验收。** 1440×900、无异常 banner/临时 notice 时，终端顶部相对应用内容起点 MUST 不高于 150px，目标约 96px；375px 下工作区自有 chrome 为 48+72px。两栏约 598px 与四栏 560px 均不得出现身份、标签、状态或操作重叠。完整导航、添加、排序、Shell CRUD、notice、takeover、双焦点态和 reduced-motion 均须重跑组件及真实浏览器验收；最终功能、视觉和性能证据 MUST 绑定同一最终页面构建指纹。此前 75/75、截图、UX_PASS 与性能局部通过仅属 D11 改版前历史证据，不得替代改版后的复验；既有性能 BLOCKED 继续保持。

### D12：零工具栏、单行栏头与固定工作区控制簇

**动机与覆盖关系。** 用户进一步明确：「将红色的栏目压成一行，可以不展示项目的分支；删除绿色的栏目；参考终端标签的 + 扩展栏目。」D12 取代 D11 的可见工作区工具条、44/52px 与 48/72px 双层几何、常驻上一/下一栏和可见项目/分支行；D11 已实现的弹层互斥、任务归属、焦点可用性回退、屏外几何和 reduced-motion 契约继续有效，但稳定焦点兜底由工具条改为工作区根节点。

**单行终端工作区。** 不再渲染任何工作区顶部工具条、独立导航行或项目/分支第二行。桌面每个栏头严格 40px、窄屏 48px，可见内容仅为任务名、agent/attention、AI/Shell 标签、新建 Shell、常驻 `→` 工作台按钮和 More。任务名 12.5px/20px、600，单行尾部省略；桌面身份区可 `clamp(120px,28%,180px)`，窄屏最小 64px，窄屏 agent 只留状态点与 attention。完整 `项目 / 任务 · 分支` 由任务名 title、栏 section 与导航项 accessible name 提供，添加 select 仍显示 `项目 / 任务` 消除同名歧义。

桌面正常终端起点相对工作区内容 MUST 不超过 40px，窄屏不超过 48px；临时 notice/banner 不计入正常 chrome。标签继续由自身 `.tabstrip-scroll` 横滚，任务名、状态、Shell 与 More 不得被固定控件覆盖。

**固定控制簇与视口级安全区。** 新增 `.parallel-columns-frame` 包裹 `.parallel-columns`，在工作区滚动视口右上角、栏头高度内放置绝对定位但不随栏位横滚的控制簇，仅含当前位置 `1 / 4` 和添加工作栏按钮。控制簇距右边缘 8px、间距 4px。frame  MUST 在栏头层建立**视口级安全区**，桌面宽 120px、窄屏 128px：安全区使用不透明栏头背景并位于滚动栏头之上，任意横滚/半栏位置下进入该矩形的栏位内容即被裁切或遮蔽，不得与位置/添加控件同时可见；不得依赖每栏右侧 padding 保护固定控件。终端区域仍使用完整视口宽度，不保留全高右侧空白。导航 `scrollTo`/scroll-padding MUST 将安全区计入目标对齐，使被选栏可完整操作。存储 notice 位于 frame 之前，不造成控制簇与栏头错位。

- 当前位置按钮桌面约 68×30px、窄屏 64×44px，屏外数量仅作为按钮内小徽标，零时隐藏徽标但保留几何。
- 添加工作栏使用「双栏轮廓 + 小加号」组合图标，accessible name/title 为「添加工作栏」；桌面 32×32px、窄屏 44×44px。它与栏内纯 `+`「新建 Shell」分属不同控制组，不得混淆。四栏或无活动任务时原位禁用并给出原因。
- 空工作区不渲染空白栏头，显示简洁空态和中央「＋ 添加栏位」；无活动任务时禁用并保留项目页引导。

**导航与添加弹层。** 常驻只保留位置按钮，上一栏/下一栏移入导航弹层顶部，与位置、屏外数量组成弹层控制行；其余桌面/窄屏导航回调和全量占位规则不变。弹层默认锚定位置按钮右对齐，但左右边缘 MUST 相对视口至少保留 8px；窄屏使用视口固定定位 `left:8px; right:8px; width:auto`，不得按位置按钮右缘计算后产生负 left。桌面导航弹层 340px/最大 360px/行 48px，窄屏最大 60dvh/主操作至少 44px；导航行改为单行栏号+任务名+状态，完整项目身份放 title/accessible name。添加弹层继续 320px、select/提交桌面 34px/窄屏 44px，空态中央添加同样按视口左右至少 8px 夹紧。

**快速进入活动任务。** 每个已配置栏的栏头操作组 MUST 以「新建 Shell + → 工作台箭头 → More ⋯」顺序提供常驻、仅显示 `→` 的工作台按钮，通过 hover title 与 accessible name 表达「打开任务工作台：项目 / 任务」，不得显示额外文字。桌面按钮 28×28px，窄屏命中区 44×44px；任务名继续优先压缩，不增加新行。任意状态与解析状态（active、非 active、loading、missing、unresolved）均可点击，且只导航到 `#/task/{taskID}?from=parallel`；missing 等状态进入既有工作台恢复/notFound 页面，不得隐式激活任务。已配置工作栏的位置弹层行不再重复提供打开按钮，行主体只执行桌面滚动或窄屏选栏。

位置弹层同时命名为「工作栏与活动任务」。未配置为栏位的 active 任务列在「其他活动任务」中，按 taskID 去重，展示项目/任务与 agent/attention，整行是明确的打开按钮；已配置任务不得重复出现。

空工作区有 active 任务时，在中央添加入口下提供次级「打开活动任务」入口，复用同一弹层且只显示活动任务，不制造 `0 / 0` 位置控件；无活动任务则不显示。已有栏位但无活动任务时弹层显示弱化「暂无正在执行的任务」，全部活动任务均已配置时不显示其他任务区。

打开操作不得增删或排序栏位、改变 currentTaskID、写布局存储、隐式激活任务或生成并行终端 focus intent。路由 `FromSource` 增加 `parallel`，任务工作台返回链接解析为 `/parallel`；浏览器前进/返回仍按本机持久化恢复布局。打开时关闭弹层且不向并行触发器异步归还焦点，也不额外调用全局终端 focus request，交由目标任务工作台管理进入后的焦点。

**焦点与反馈。** 沿用 D11 的三个弹层互斥和可用焦点回退：打开取消旧 intent，Escape/完成操作回原触发器，外点不抢新焦点，排序回同 taskID More，移除回继任 More。无继任栏时依次尝试添加工作栏、当前位置、带 `tabIndex=-1` 的工作区根节点；第四栏提交使添加禁用时回当前位置，空态且无活动任务时回工作区根节点。不得再引用已删除的工具条节点。120/140ms 控件/弹层反馈、真实终端输入焦点、reduced-motion CSS+JS 和终端无内容动画保持 D11 契约。

**迁移边界。** Page 删除可见 toolbar/h1 可见排版并增加 frame/固定控制簇与根焦点兜底；Navigator 合并常驻入口并把步进器移入弹层；Column 删除可见 MiddleEllipsis 行但保留完整身份；CSS 改为 40/48px 和视口级栏头安全区。reducer、持久化格式、任务解析、连接资格、Shell controller、TerminalView、focus intent 与 resize 模型不得改变。D11 的截图和 44/52、48/72 测量成为历史证据，D12 须以最终构建重新完成功能、视觉、焦点和性能验收。

### D13：并行入口的菜单可见性管理

设置页新增 `菜单管理` 子标签，深链 `#/configs#menu`，位于「终端外观」之后、「环境变量」之前。页面以现有 `od-card` 提供唯一原生 checkbox「显示『并行工作区』」，默认勾选；说明文案明确「仅隐藏侧边栏和窄屏顶栏中的入口；不会清除工作区布局或停止任务，仍可通过链接访问」。无需保存按钮或确认弹层。

偏好保存于当前浏览器 `ocdeck:nav-parallel-visible`，`'1'` 为显示、`'0'` 为隐藏；缺省、非法值或读取异常均回退显示且不回写。写入成功后派发自定义变更事件，AppShell 与设置页通过共享外部 store 即时同步，并监听 `storage` 更新其他标签页。写入失败不得翻转受控状态或派发事件，设置项下以 `role=alert` 显示错误。

隐藏仅条件移除 AppShell 中现有 `#/parallel` 导航链接及其键盘 Tab 顺序，恢复时仍位于「指挥中心」之后。不得修改 `/parallel` 路由、App 页面分发、fullbleed、当前页面、`ocdeck:parallel-workspace` 布局或任务/终端生命周期；直接链接和任务工作台「← 并行工作区」返回继续有效。跨标签隐藏导致持有焦点的导航链接被移除时，焦点回退到「指挥中心」；设置页自身操作保持 checkbox 焦点，不得抢占终端输入。

### D14：当前双层栏头完整项目身份

根据用户实机反馈，D11 当前双层栏头不再使用 `MiddleEllipsis`：第二行仅渲染完整 `projectName`，不得中间省略、尾部截断或仅保留尾段；worktree/分支名不渲染可见节点。完整项目名仍保留于栏位 accessible identity，分支可在 D12 未来的 tooltip/ARIA 中提供。项目名展示不得覆盖 AI/Shell 标签、工作台箭头或 More；D12 尚未实施的单行栏头仍作为独立后续呈现阶段，届时按用户确认的方案迁移。

### D15：B 方案终端标签条（用户已采纳）

用户先要求「B方案 我先看看」，预览后明确回复「ok」，现作为定稿。AI 与全部 Shell 共享一条连续标签带；选中项使用中性 `surface/surface-hover` 级背景与较亮前景，不使用饱和蓝色实底或 accent 下划线；非当前项透明/弱色，hover 轻量提亮。Shell 关闭按钮沿用同组中性反馈，标签带继续独立横滚，右侧新建 Shell、工作台箭头和 More 固定。桌面与窄屏保持现有栏头高度、命中区和 reduced-motion，不增加外框卡片、额外行、渐变或阴影。

本方案不改变 AI/Shell 选择、连接或 Shell CRUD。真实 Chromium 1440×900、375×900 已验证 AI/Shell 选中、hover、两个真实 Shell、标签内部横滚及无操作区碰撞；全量 120 文件/2016 测试、生产构建和严格 OpenSpec 校验通过。

| 类别 | 变更前 | 变更后 |
|---|---|---|
| RPC | 无 RPC | 无变更 |
| HTTP 业务 API | 单任务页使用既有 Shell REST；项目摘要无运行实例字段 | 复用同一 Shell REST；项目任务摘要可加性增加 `runtime_instance_id`，无新端点或状态码 |
| SSE | 工作台每任务一条详情流；全局 projects 单例 | 并行页仅消费全局 projects 单例；SSE 与 REST 同构增加运行实例字段，无每栏详情流 |
| WebSocket | 每终端独立 WS + auth/resize/close code | 协议不变；并行页最多四条当前终端 WS |
| DDL / Go 持久化 | SQLite 任务模型，无 Shell 分配计数 | 新增 `task_shell_counters` 独立计数表与 0020 migration；任务表结构不变 |
| 浏览器持久化 | 无并行工作区 key | 新增 `ocdeck:parallel-workspace` version 1 |
| Ticker | 既有终端 retry/recovery timer | 无新增 ticker、轮询或全局重连调度 |
| Go entity / 状态机 | 任务生命周期与 `InstVersion` 生产路径已有定义 | 生命周期状态机与 InstVersion 分配不变；新增只读运行实例投影和 Shell 计数 store 窄接口 |
| 前端 VO / 状态 | 单任务页 tab 与详情 | 新增 D3 配置 VO、D2 解析态和 D7 接管锁 |

## Business Flows

### 建立与恢复工作区

```text
进入 #/parallel
  |
  +-- 读取并校验 version 1 配置（不连接）
  |
  +-- 等待共享 projects 快照
  |     |
  |     +-- 未初始化/错误未决 -> 保留配置与占位
  |     +-- active + 已解析 runtime -> 解析 Shell 选择并计算连接资格
  |     +-- active + runtime 未决  -> 保留配置，以临时 AI attach 触发 ReopenAttach；Shell 暂停
  |     +-- non-active/missing    -> 保留占位，不连接
  |
  +-- 用户增删/交换/调宽
        |
        +-- 纯 reducer 校验并更新内存
        +-- 仅成功配置动作写 localStorage
        +-- 不调用任务生命周期 API
```

### 栏内 Shell 主流程与恢复变体

```text
栏 active + runtime-unresolved：临时 AI attach -> ReopenAttach/1013 -> 非空 runtime ID
  |
栏挂载 / 任务重新 active 且 runtime 已解析
  |
  +-- GET /tasks/{id}/terminals（generation 校验）
  |     |
  |     +-- 失败 -> 栏内错误 + 重试；不改其他栏，不伪造空列表
  |     +-- 成功且保存 Shell 存在 -> 接回该 Shell
  |     +-- 成功且保存 Shell 缺失 -> 提示 + 选择 AI；不 POST 重建
  |
  +-- 新建 Shell：每栏单 mutation；POST 成功且身份/选择版本有效才选中，随后重新对账
  +-- 关闭 Shell：DELETE 成功按提交时当前选择决定是否回 AI，随后重新对账
  +-- 失败/网络错误：提示结果未知并重新对账；不自动重试，不假定服务端零副作用
  +-- 迟到回包：runtime/mutation/挂载身份失配即忽略，不做补偿性关闭
  +-- 任务离开 active 或 runtime_instance_id 变化：断开浏览器、选择归一 AI、清接管锁并使全部在途回包过期
  +-- 新 runtime 已解析：仅布局资格满足时自动接 AI；不自动 focus
```

### 直接交互与焦点

```text
用户点击栏 B 标签/终端
  |
  +-- 活动栏视觉状态 -> B
  +-- 取消其他栏未消费焦点 intent
  +-- 仅 B 的当前 TerminalView 获得匹配 intent
  +-- connected + scope + 锁/输入区门禁通过 -> B.focus()
  |
  +-- 栏 A 状态推送/重连/输出 -> 不改变焦点，不重建 B
```

## Implementation Flow

### Phase 0：后端可靠身份前置（页面依赖）

1. 新增 `internal/infrastructure/store/migrations/0020_task_shell_counters.sql` 与原子 `ReserveShellNumber` 窄接口；改造 `CreateShell` 为 liveMax 下限 + reserve-first，删除旧存活 max+1/死 `shellCounter` 路径。
2. 覆盖关闭全部、挂起重激活、服务重启、存量 liveMax、预留失败零 tmux 副作用、创建失败空洞与并发分配测试。
3. 新增当前 `RuntimeInstanceID` 只读 accessor，贯通 `application.ProjectTaskSummary`、REST/SSE DTO 和前端 `TaskSummary`；不得读 tombstone 或引入外部探测。
4. 覆盖同实例普通更新等值、active→suspended→active 中间帧缺失时新值、无当前 runtime 时省略、activating 已注册 runtime 时仍透出、REST/SSE 逐字段同构及纯读测试。

### Phase 1：可独立验证的前端基础原语（依赖 Phase 0 契约）

1. 新增 `web/src/parallel-workspace/model.ts`：VO、reducer、任务解析与连接资格纯函数。
2. 新增 `web/src/parallel-workspace/persistence.ts`：version 1 decoder/sanitizer 与读写适配。
3. 扩展 `TerminalView` 的导航焦点 opt-out、仅重连 WS 的 `connectionEpoch`、`TabFocusIntent.scope` 兼容参数；旧工作台默认行为不变，session 构造依赖不得包含 connectionEpoch。
4. 在共享 projects store 增加 `streamRevision + streamGeneration` 双向接收栅栏；接受 REST 时先退役旧 SSE 再发布并重建唯一订阅，保持 single-flight/trailing 和项目 CRUD 轮询语义。
5. 在 `TermSession` 增加 WebGL context-loss dispose 回退及清理测试。

### Phase 2：页面组合与壳层接入

1. 新增 `web/src/pages/ParallelWorkspacePage.tsx`：共享 projects 解析、reducer、持久化、宽度、断点迁移与窄屏当前栏。
2. 新增 `web/src/components/ParallelColumnNavigator.tsx`：按 D11 实现常驻紧凑步进/位置/屏外入口、全量导航弹层、键盘焦点归还和桌面/窄屏导航。
3. 新增 `web/src/components/ParallelColumn.tsx`：按 D11 融合身份、AI/Shell 标签、新建与更多菜单；保留 Shell 请求状态机、单终端实例、唯一接管 UI 和接管锁。
4. 新增 `web/src/parallel-workspace/parallel-workspace.css`：全幅高度链、双层紧凑工具条/栏头、弹层、桌面横滚、栏宽、双焦点态、克制动效、reduced-motion 和窄屏回退。
5. 修改 `router.ts`、`App.tsx`、`AppShell.tsx` 接入 `#/parallel`；不复制 `TaskWorkbenchPage`，不改 Git/设置面板。

### Phase 3：契约与实机验收

1. 纯函数测试：reducer 数量/唯一性、无任务副作用；空态首栏、删除当前中间/末尾/最后一栏、swap 的 `currentTaskID` 不变量；存储损坏/重复/超额/缺失任务；连接资格与生命周期边沿。
2. 组件测试：稳定 key、交换后实例身份、每栏单实例、AI/Shell 恢复、异步旧响应、单栏错误与全局 401 例外、4009 锁、scope 焦点取消和窄屏断连；用 deferred promises 覆盖 GET/POST/DELETE 乱序、mutation 中切换标签、失活、移除栏位和结果未知对账。
3. 回归：现有路由（含 `branch-prefix`）、单任务焦点、WebGL、移动锁、Shell、Zen 测试不得退化。
4. 生产构建实机验证后才允许性能调优；不得通过断开桌面横向屏外栏来“优化”。

## Risks / Trade-offs

- **标签切换丢失未选标签的前端 scrollback** → 每栏单实例是有界内存的必要取舍；tmux 当前画面与任务进程保留，UI 不承诺隐藏标签的额外历史连续性。
- **projects 旧快照与 task 缺失混淆** → 按 D2 区分 initialized/error/missing；只有无错误的已初始化快照可确认 missing。
- **Shell 列表在途时用户操作** → generation + 当前 selection 校验；旧响应不得覆盖新选择或回退 AI。
- **4009 后可见性切换自动抢回** → D7 每目标内存接管锁，仅显式接管清除。
- **异步焦点落到错误任务** → D8 taskID + scope + 单一待消费 intent + 跨栏交互取消。
- **四路 WebGL/内存压力** → D4/D9 上界与 context-loss 回退；按下方实测预算验收，失败先定位 buffer/glyph/parser，不引入未证明必要的传输重构。
- **本地多标签页最后写入覆盖** → v1 明确不做实时同步；不在运行中应用外部 storage 事件，避免意外重连。
- **共享 TerminalView 小改影响旧工作台** → 可选参数默认保持旧行为；完整回归现有导航焦点与终端测试。

## Verification & Acceptance

### 自动化

- `web` 现有 Vitest + 新增 parallel-workspace 测试全绿，TypeScript/Vite build 通过；Go 相关 store/task/api 测试与中央 lint 通过。
- 后端身份：Shell 序号在关闭全部、挂起重激活、服务重启后不复用，存量 liveMax 得到尊重，预留失败零 tmux 副作用；`runtime_instance_id` 在同实例普通更新下等值、无当前 runtime 时省略、activating 已有 runtime 时仍透出、REST/SSE 同构。
- 漏边沿恢复：只向组件交付 active(oldID) → active(newID) 两个快照（中间 suspended 完全未送达），仍必须归一 AI、清接管锁、使旧回包失效；窄屏隐藏栏延后接回且不聚焦。
- 来源栅栏：以 deferred REST R1 → SSE R2 → 迟到 REST R1 验证旧 REST 被丢弃；再以已组装延迟 SSE R1 → 接受 REST R2（先退役流）→ 迟到 SSE R1 验证旧流回调被忽略。两者均不得回滚 projects、改变选择/接管锁/runtimeEpoch 或新增 WS，且接受 REST 后只存在一个有效共享 SSE；stream error 后新 REST 可作为回退提交。
- AI→AI 重接：active(R1, AI) → active(R2, AI) 时 TermSession 身份不变、WS/connId 更新、其他栏不变且不额外抢焦点；connectionEpoch 不得进入 session 构造 effect。
- 无 runtime 恢复：从 active + 无 runtime + 无进程开始，布局可见栏必须经 AI WS 进入既有 ReopenAttach/recovering 并最终获得 runtime ID；重复空 ID 快照不新增 epoch/attach。保存 Shell 不被空列表提前判失，恢复后按 D2 对账；窄屏隐藏栏不 attach，切回才触发，移除/非 active 后迟到快照不得重连。
- 重接回锁：锁能力启用且原终端已解锁时，新 WS `auth_ok` 必须先回锁并 blur 再暴露 connected；锁能力关闭时不新增锁定/聚焦行为，其他栏状态不受影响。
- 实例不变量：0–4 栏任意 Shell 数量下，每栏至多一个当前 `TerminalView`；排序、焦点和横向滚动不创建新 session。
- 副作用不变量：非法添加/移除/交换/布局存储失败均不得触发任务生命周期或 Shell 修改 API；只有明确新建/关闭 Shell 才调用对应 REST。
- 接管：4009 后隐藏/显示、标签往返和 projects update 20 秒内无自动重连；仅显式接管产生新 WS。
- 恢复：存活 Shell 精确重接；缺失 Shell 提示并回 AI；missing task 保留占位；损坏布局不自动选任务。
- 导航与断点：桌面导航只横滚容器，不改顺序、连接或焦点；窄屏导航覆盖失效占位。桌面→窄屏按 D10 优先级选栏，反向迁移不自动聚焦，断点自动选择不写存储。
- 接管与提示：每个被替换目标只有一个父层接管 CTA，文案说明另一客户端将断开；Shell 失效 notice 在 AI connected 后仍可辨识，直至用户关闭。

### 视觉与可读性验收

在 1440×900、15 寸 MacBook 默认终端偏好下分别验证默认 232px、折叠和最宽 480px 侧栏：560px 最小栏的单行任务名、agent/attention、AI/Shell 标签和固定控制簇不得互相覆盖，完整项目/任务/分支身份可经 tooltip/accessible name 获取，栏头内标签条独立横滚。验证两栏约 598px 默认宽度、三栏约 1692px 与四栏约 2258px 的总宽度（含 6px handle）均产生预期横滚；D12 固定位置/添加入口在任意横滚位置可用，弹层可发现全部屏外栏，桌面工作区 chrome≤40px 且无顶部工具条、导航卡片行、项目/分支第二行或独立标签行。活动栏弱边框与终端输入强调框不得混淆，普通垂直 wheel 不转为工作区横滚，横向 overscroll 不触发浏览器历史导航。另在 375px 视口验证 48px 单行栏头、保存 1200px 的栏宽被窄屏临时忽略、无横向溢出，往返桌面后恢复 1200px。空态添加、暗/亮主题、弹层键盘焦点归还、屏外/占位条目、更多菜单和 reduced-motion 均须实测。

### 真实浏览器与连接预算

对生产构建和第一方 Go HTTP server 执行，记录浏览器版本；如支持代理部署则重复关键组：

1. Chrome、Safari、Firefox 中选择四个跨项目任务，使用四个显式 Shell 产生带序号的限频输出，同时保持 projects 与已启用通知 SSE。
2. 以并发 2 发出 100 次轻量认证 `/api/v1/server/status`，单请求 5 秒超时，任一超时即失败；全部成功时本机目标 p95 <500ms，四路输出持续到达，无持久 pending/连接饥饿。
3. 将两栏完全横滚出视口：WS 身份与连接不变，返回时已有缓冲输出可见。
4. 切换一栏 AI/Shell：仅该栏 WS/connId 变化，其余三栏不变。
5. 窄屏：teardown 收敛后仅当前栏连接；切回当前画面，触屏锁与显式解锁仍按既有契约。
6. 在另一页面打开同一终端：仅目标栏进入 replaced，至少 20 秒无自动争抢，其他栏不受影响。

### 15 寸 MacBook 性能预算

记录机型/RAM/macOS，使用约 1440×900 CSS viewport、DPR 2、默认终端偏好和生产构建。资源预算的参考浏览器固定为同一台机器上的当前稳定 Chrome 并记录精确版本；Safari/Firefox 执行上一节功能矩阵，不与 Chrome 的 heap/GPU 数值混比。

测量协议固定如下：

| 项目 | 统一口径 |
|---|---|
| 输出 fixture | 每行含 6 位递增序号、96 个 ASCII 可见字符、16 个 CJK 字符与 8 组确定 ANSI SGR 色彩切换，最后换行；四个 Shell 各 100 行/s，使用同一可重跑生成器 |
| 预热与窗口 | 页面和四路连接建立后预热 2 分钟；随后测量 10 分钟，即每 Shell 60,000 行，确定超过 5,000 行 scrollback |
| baseline | 同一浏览器配置下空并行页预热 2 分钟后的 post-GC JS heap，以及对应 renderer/GPU 进程内存；增量 = 四栏测量值 − 同次运行 baseline |
| JS heap | 通过 CDP `HeapProfiler.collectGarbage` 后读取 `Performance.getMetrics` 的 JS heap；最终 5 分钟每分钟一个可比采样点 |
| 进程/GPU 内存 | 使用 Chrome `memory-infra` tracing process dumps 归属 renderer 与 GPU 进程，并以 macOS 进程内存工具交叉检查；不得把 JS heap 当 GPU memory |
| 输入至绘制 | CDP 可信 key dispatch 前打 `input` 标记；预期 raw echo 首次进入 xterm `onRender` 后的下一个 rAF 打 `painted` 标记，二者差值为样本 |
| 横滚/返回 | 固定 60 秒脚本横滚窗口采集全部 rAF interval；返回样本从容器 `scrollTo` 起，到目标 sentinel 首次 `onRender` 后的下一个 rAF 止 |
| 清理 | 50 次导航/标签切换并卸载后执行显式 post-GC，与空并行页 warmed baseline 比较，并核对存活 session/timer/socket 清单 |

四个 Shell 各约 100 行/s（含 ANSI/Unicode）运行上述 10 分钟窗口：

- 当前目标 `TermSession` / WebGL renderer 始终 `<=4`，数量不随 Shell 标签总数增长。
- 本地 raw-echo 输入至绘制 p95 `<=100ms`、p99 `<=200ms`；横滚操作 p95 rAF interval `<=33ms`，无重复 `>200ms` 冻结。
- 屏外返回后当前缓冲内容 `<=250ms` 内绘制，WS 身份不变。
- 四栏增量 JS heap `<=200MiB`；renderer + GPU resident memory 增量 `<=512MiB`，两者分别测量。
- buffer 填满后，最终 5 分钟可比 post-GC heap 增长 `<=10%`。
- 50 次导航/标签切换并卸载后无保留 session/timer/socket；post-GC heap 回到 warmed baseline `+20MiB` 内。
- 强制 WebGL context loss 后 DOM 回退可用，WS 身份、焦点、锁与输入状态不变。

上述数值是验收预算而非现状声明；失败时先出测量报告并回到设计决策，不以降低规格中的桌面持续更新行为换取通过。

## Migration Plan

- 新增 0020 `task_shell_counters` 为独立可加性表，不修改既有 tasks 列；回滚应用代码时可保留该表，旧版本不会读取，无需破坏性 down migration。升级首次分配以 liveMax 为下限保护存量 Shell。
- 项目摘要新增 `runtime_instance_id` 为 additive/omitempty 字段，旧前端按 JSON 未知字段忽略；移除并行页后无需回滚该只读投影。
- 并行工作区使用独立本机 key，无跨设备迁移；老版本忽略未知 localStorage key。回滚只需移除路由/导航与并行页面，共享 TerminalView 可选参数和 WebGL 回退保持向后兼容。
- 不自动迁移或覆盖损坏/未知 version 的浏览器配置；只有用户后续明确修改配置才写入 version 1。
- 灰度可按构建发布；若实机预算不通过，关闭导航入口即可回退，既有任务和终端进程不受影响。

## Open Questions

无。所有会影响 specs、架构或任务拆分的问题均已在本文决策；剩余只有实现阶段的实测结果与按测量定位的优化选择。
