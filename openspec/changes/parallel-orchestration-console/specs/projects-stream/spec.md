## MODIFIED Requirements

### Requirement: 项目任务树 SSE 推送端点

系统 SHALL 提供 `GET /api/v1/projects/stream` 端点，鉴权方式与其他 `/api/v1/*` 管理 API 一致（Bearer token）。端点 MUST 以 `text/event-stream` 推送，所有数据帧的 data MUST 为与 REST `GET /api/v1/projects` 响应体完全同构的**裸数组**（元素结构见 project-management spec「项目列表与详情」，含每个项目的 `tasks` 摘要数组；摘要元素含 `agentStatus`——来自内存快照、不可用时省略——`attention_count` 与 `runtime_instance_id`——来自当前存活运行实例、无实例时省略）。建连时序 MUST 为：认证通过 → 对领域 topic `task`/`session`/`serve_runtime`/`control` 各订阅一次并 fan-in（任一路溢出视为溢出）→ 再组装初始快照；组装期间到达且通过本场景消费过滤的事件 MUST 置脏标记。初始快照组装失败时 MUST 四路全部退订并返回 500 标准错误信封，MUST NOT 写入 SSE 响应头。组装成功 MUST 写 200 与 SSE 响应头、发送完整 `event: snapshot` 帧并随即 flush（首帧 MUST 立即可达）；若脏标记已置位 MUST 紧接着进入合并窗口补发 `event: update`。此后事件到达 MUST 经合并窗口（固定 500ms，与活跃会话流一致；后续调整须另走规格变更）合并，窗口到期以最新全量快照发送 `update` 帧；组装失败 MUST 跳过本次发送、保持脏标记并在后续事件或心跳 tick 重试，MUST NOT 关闭连接。订阅溢出信号置位时 MUST 先置脏标记再立即触发一次窗口外全量快照重推；写/flush 失败按统一写路径立即退订退出。无事件期间 MUST 以心跳注释行维持连接（默认 25s；任一成功写出的业务帧 MUST 重新起算心跳）。所有帧 MUST 经统一写路径写出并检查写与 flush 错误。帧组装 MUST 复用与 REST 端点相同的读模型组装逻辑。推送路径 MUST 为纯读操作，MUST NOT 实时调用 opencode 或 tmux 接口，MUST NOT 产生任何写副作用。端点 MUST 在客户端断开或服务进程 context 取消时释放订阅并退出 handler；服务端关停 MUST 先取消活跃 stream 再执行 HTTP Shutdown。路由 MUST 以字面路径注册：请求 `GET /api/v1/projects/stream` MUST 由本端点处理，MUST NOT 被 `GET /api/v1/projects/{id}` 通配模式吞没。

500ms 合并窗口与断流恢复只保证最新全量快照，不保证逐生命周期边沿送达；`runtime_instance_id` MUST 在每份成功组装的全量快照中携带组装时刻的当前运行实例身份，使消费方能以字段等值变化识别被合并或漏送的中间生命周期过程。不得为逐边沿推送而修改既有合并窗口或增加每任务详情流。

#### Scenario: 连接即收快照

- **WHEN** 已认证客户端建立 SSE 连接
- **THEN** 客户端立即收到一帧 `snapshot`，data 为当前项目任务树裸数组（无项目时为 `[]` 非 `null`），无需等待心跳

#### Scenario: 帧与 REST 同构

- **WHEN** 客户端先后请求 `GET /api/v1/projects` 与订阅本端点并接收首帧
- **THEN** 两者 data/响应体的项目数组完全同构，任务摘要字段（含 `agentStatus`、`runtime_instance_id` omitempty 与 `attention_count`）逐字段一致

#### Scenario: 合并后快照携带当前运行实例

- **WHEN** 500ms 窗口内或断流期间任务完成多次生命周期变化，随后成功组装一帧全量快照
- **THEN** 该帧不承诺重放中间边沿，但 `runtime_instance_id` 为组装时刻当前实例身份，可与上一快照等值比较

#### Scenario: 路由不被项目详情通配吞没

- **WHEN** 客户端请求 `GET /api/v1/projects/stream`（已认证）与 `GET /api/v1/projects/{id}`（真实项目 ID）
- **THEN** 前者按 SSE 端点处理（返回 `text/event-stream`），后者按项目详情处理（返回 JSON 项目对象），互不串扰

#### Scenario: 订阅先于首次组装

- **WHEN** 建连过程中组装初始快照期间发生通过本场景消费过滤的领域事件
- **THEN** snapshot 帧发送后紧接补发一帧 `update`，变更不丢失

#### Scenario: 初始组装失败

- **WHEN** 建连时初始快照组装因底层查询失败
- **THEN** 响应为 500 标准错误信封，不写入 SSE 响应头，订阅被释放

#### Scenario: 事件驱动更新

- **WHEN** 连接存续期间某任务状态发生真实迁移（如 `suspended → activating`）
- **THEN** 客户端在合并窗口到期后收到一帧 `update`，data 为该变更后的最新全量裸数组

#### Scenario: 窗口内多次变更合并

- **WHEN** 500ms 合并窗口内到达多个被本场景消费过滤标脏的领域事件
- **THEN** 客户端仅收到一帧 `update`，data 为窗口到期时刻的全量快照

#### Scenario: 心跳维持连接且业务帧重置

- **WHEN** 连接存续且超过心跳间隔无任何业务帧
- **THEN** 客户端收到 `: ping` 注释行，连接保持打开；任一成功写出的业务帧后心跳间隔重新起算

#### Scenario: 组装失败不断连且可重试

- **WHEN** 某次 update 组装时底层读模型查询失败
- **THEN** 该帧被跳过并记录日志，脏标记保持，连接保持，后续事件或心跳 tick 触发重试

#### Scenario: 事件溢出自愈

- **WHEN** 订阅缓冲溢出导致事件被丢弃、溢出信号置位
- **THEN** 服务端立即推送一次最新全量快照，客户端状态自愈；若该次组装失败，脏标记保持并由后续事件或心跳 tick 重试至成功；若写/flush 失败，连接关闭，客户端重连后经 snapshot 自愈

#### Scenario: 未认证访问被拒

- **WHEN** 请求缺失或携带错误 token
- **THEN** 返回 401，不建立事件流，不泄露任何资源信息

#### Scenario: 推送无写副作用

- **WHEN** SSE 连接存续并发生多次推送
- **THEN** 数据库内容、任务状态机与进程集合除外部因素外不发生变化，且推送路径不发起任何 opencode 或 tmux 调用

#### Scenario: 服务关停及时释放

- **WHEN** SSE 连接存续期间服务进程 context 被取消
- **THEN** handler 退出、订阅释放，HTTP Shutdown 在其预算内完成，不拖到超时
