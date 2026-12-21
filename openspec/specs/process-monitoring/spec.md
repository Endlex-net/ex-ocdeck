# Process Monitoring Specification

## Purpose
在设置页提供 ocdeck 资源监控：通过一次性 `ps` 快照识别 ocdeck 自身、托管 gopls、托管 opencode 与 shell 命令进程，并以 30 秒后台采样写入 SQLite 供趋势展示。口径为近似值，不用于计费或精确告警。

## Requirements

### Requirement: 进程资源快照
系统 SHALL 提供 `GET /api/v1/system/processes` 只读端点，每次请求执行一次全量 `ps -axo pid=,ppid=,pgid=,rss=,pcpu=,args=`（`LC_ALL=C`），ps 调用 MUST 受 2 秒超时约束。端点 MUST NOT 加任务锁，MUST NOT 依赖 git。响应 MUST 包含 `processes`（条目含 `name`、`category`、`pid`、`rssBytes`、`cpuPercent`、`status`）与 `collectedAt`（unix 秒）。`status` 取值 `running` 或 `unavailable`。`rssBytes` 由 ps 的 KiB 换算为字节；`cpuPercent` 为 ps 给出的进程生命周期均值，系统 MUST NOT 做二次采样。

#### Scenario: 正常快照
- **WHEN** 用户请求 `GET /api/v1/system/processes` 且 ps 成功执行
- **THEN** 返回 200，条目包含 ocdeck 自身与已识别的托管进程，`status` 均为 `running`，`collectedAt` 为当前时间

#### Scenario: ps 失败降级
- **WHEN** ps 执行失败或超时
- **THEN** 端点仍返回 200 与 `collectedAt`；ocdeck 自身与已知 gopls 条目以 `status=unavailable` 保留，MUST NOT 返回 opencode 与 shell 条目，错误仅写日志

### Requirement: 进程分类与托管归属
系统 SHALL 将进程划分为 `self`、`lsp`、`opencode`、`shell` 四类。`self` 为 ocdeck server 自身（name 为 `ocdeck-server`）；`lsp` 为进程池中运行中的 gopls 会话（name 为 `gopls (<根目录 basename>)`）；`opencode` 与 `shell` 依下述规则判定。

opencode 归属限定为 ocdeck 托管进程：argv[0] 的 basename 为 `opencode`，且满足以下任一签名——service 角色：`--port <整数>` 与 `--hostname 127.0.0.1` 成对出现；cli 角色：`--server http://127.0.0.1:` 前缀。签名不匹配时，若 pid 等于 `provider_runtime` 中 v2 默认实例已验证的 serve pid，则兜底判定为 service；该记录无效、为 NULL 或读取失败时仅按签名判定（读取失败记日志）。用户自有 opencode（如 `opencode serve --service`、裸 `opencode`、非 loopback hostname）MUST NOT 归入 opencode 条目。

`opencode-pty daemon` 仅当其直接父进程为上述 service 角色时作为 opencode 条目（name 为 `opencode pty daemon`）归入；其他 `opencode-pty` 进程不纳入。

#### Scenario: 托管 service 与 CLI 识别
- **WHEN** 进程 argv 为 `opencode serve --port 50000 --hostname 127.0.0.1`，或 `opencode --server http://127.0.0.1:50000 --session ses_x`
- **THEN** 分别归为 opencode service 与 opencode cli 条目

#### Scenario: 用户自有 opencode 不纳入
- **WHEN** 进程为 `opencode serve --service`、裸 `opencode`，或 hostname 为 `0.0.0.0`
- **THEN** 该进程 MUST NOT 出现在结果中

#### Scenario: 签名边缘由 provider_runtime 兜底
- **WHEN** 某 v2 serve 进程命令行签名不匹配，但其 pid 等于 provider_runtime 已验证 pid
- **THEN** 该进程按 opencode service 归入

#### Scenario: lsp 进程已退出
- **WHEN** ps 成功执行但某运行中 gopls 进程已不在 ps 输出中
- **THEN** 该 gopls 条目 MUST 被跳过（视为已退出）

### Requirement: shell 命令进程组归集
系统 SHALL 将 opencode pty daemon 的后代命令进程按进程组（pgid）归集为 `shell` 条目，每组一条，RSS 与 CPU 求和。归集域为 daemon 的后代（按 ppid 逐层展开）；若某进程已后台逃逸（reparent 到 ppid=1 但保留 pgid），且同组另有成员在归集域内，则按 pgid 闭包并入。serve 与 daemon 所在进程组 MUST NOT 参与归集。无 daemon 时 MUST NOT 产生 shell 条目。

条目 name 为 `shell: <命令文本>`：若 argv[0] 为 zsh/bash/sh 且含 `-c`，取 `-c` 之后的文本，否则使用完整 args；命令文本超过 60 个 rune 时截断并追加 `…`。组根进程（pid == pgid）存在时 pid 取组根；组根已退出时取组内首个进程的命令，pid 记为 pgid。

#### Scenario: 命令组按 pgid 聚合
- **WHEN** daemon 下某命令的多个进程同属一个进程组
- **THEN** 返回一条 `shell: <命令>` 条目，RSS 与 CPU 为组内求和

#### Scenario: 后台逃逸进程按 pgid 闭包并入
- **WHEN** 某命令进程 reparent 到 ppid=1 但保留 pgid，且同组另有归集域内成员
- **THEN** 该进程并入同一条 shell 条目

#### Scenario: 无 daemon 不归集
- **WHEN** 系统中不存在 opencode pty daemon
- **THEN** 结果中不含 shell 条目

### Requirement: 后台资源采样
系统 SHALL 在 server 启动后由后台采样器每 30 秒执行一轮与快照端点相同的采集，并写入一条总计快照到表 `resource_samples`（migration 0025，ts 为 unix 秒）。采样器 MUST 随 server context 取消退出，不 drain。`resourceSamples` 未注入时 MUST NOT 启动采样器。

单轮采集 ps 失败时 MUST 跳过本轮写库并记日志，MUST NOT 熔断；采样器 MUST NOT 将降级结果写入。汇总口径：`process_count` 为运行中条目数；`total_rss`、`total_cpu` 为全部运行中条目求和；`self_rss`、`lsp_rss` 分别按类别求和；`opencode_rss` 同时包含 opencode 与 shell 条目（shell 不新增列）；shell 组 CPU 仅计入 `total_cpu`。

写入与过期清理 MUST 在同一事务内提交：插入新行后删除 `ts < now - 86400` 的旧行。

#### Scenario: 周期采样写入
- **WHEN** 采样器启动且 ps 成功
- **THEN** 每 30 秒写入一条汇总快照，保留窗口为 24 小时

#### Scenario: ps 失败跳过本轮
- **WHEN** 某轮采样时 ps 失败
- **THEN** 本轮不写库，记录日志，下一轮照常执行

#### Scenario: 采样器随 server 退出
- **WHEN** server context 被取消
- **THEN** 采样 goroutine 退出，不再写库

### Requirement: 资源趋势统计端点
系统 SHALL 提供 `GET /api/v1/system/processes/stats?hours=N` 只读端点，返回最近 N 小时的 5 分钟桶趋势。`hours` 缺省为 24，合法范围为 1 至 72 的整数；非法值 MUST 返回 400（`invalid_input`，消息 `hours must be an integer in [1, 72]`）。`resourceSamples` 未注入时 MUST 返回 500（`internal`）。

桶 TS 为 `floor(ts/300)*300`；每桶取桶内末值，排序以 `(ts, id)` 为准（同秒取后写入者）。无样本的桶 MUST NOT 返回。响应 `buckets` 按 ts 升序，每项包含 `ts`、`totalRssBytes`、`totalCpuPercent`、`selfRssBytes`、`lspRssBytes`、`opencodeRssBytes`、`sampleCount`，并附 `collectedAt`。

#### Scenario: 默认 24 小时趋势
- **WHEN** 请求不带 `hours`
- **THEN** 返回最近 24 小时内有样本的桶，按 ts 升序

#### Scenario: 非法 hours
- **WHEN** 请求 `hours=0` 或 `hours=73` 或 `hours=abc`
- **THEN** 返回 400 `invalid_input`

#### Scenario: 无样本时段缺桶
- **WHEN** 某 5 分钟时段内无采样
- **THEN** 响应中不包含该时段的桶

### Requirement: 设置页资源监控面板
系统 SHALL 在设置页提供「资源监控」tab，由 `SystemResourcePanel` 渲染。面板 MUST 每 5 秒刷新一次快照与趋势（`REFRESH_INTERVAL_MS = 5000`）。面板展示总计内存大数字与 24 小时内存趋势图（SVG 折线，悬停显示十字线与该桶数值）。分组表展示 ocdeck 自身、托管 LSP、托管 opencode、托管 shell 命令四组：`self`、`lsp`、`opencode` 组无条目时显示空态文案；`shell` 组无条目时 MUST 隐藏。

接口失败时面板 MUST 显示固定错误文案：404 显示「资源采集接口尚未接入。」，其他错误显示「读取资源占用失败，请稍后重试。」。

#### Scenario: 周期刷新
- **WHEN** 用户停留在资源监控 tab
- **THEN** 面板每 5 秒重新请求快照与趋势

#### Scenario: shell 组为空时隐藏
- **WHEN** 快照中不存在 shell 条目
- **THEN** 分组表不渲染「托管 shell 命令」分组，其他分组照常显示（空组显示空态文案）

#### Scenario: 趋势悬停
- **WHEN** 用户将鼠标悬停在趋势图某桶上
- **THEN** 显示十字线与该桶的时间和数值

### Requirement: 资源口径与已知局限
系统 SHALL 按以下口径计算与展示资源数据，且 MUST NOT 将其用于计费或精确告警：CPU 为 ps 给出的进程生命周期均值，非瞬时占用；采样粒度为 30 秒，短于 30 秒的峰值不可见；RSS 为各进程求和，共享页会被重复计入，总计高估；趋势每桶取末值而非平均值。

#### Scenario: 口径可追溯
- **WHEN** 维护者查看 `resource_samples` 数据或面板数值
- **THEN** 数值与上述口径一致，且 CPU 与 RSS 的偏差可由本需求解释
