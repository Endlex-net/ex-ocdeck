# LSP Navigation Specification

## Purpose
为 diff 视图提供 Go 语言服务增强：按 `(lang, root)` 懒启动并受额度约束地管理 gopls 进程池，经旁路端点提供语义高亮、hover 与声明/用法/定义导航；所有 `lsp/*` 端点 fail-open，不阻断 diff、批注与编辑主路径。

## Requirements

### Requirement: gopls 进程池与生命周期
系统 SHALL 以 `(lang, canonicalRootDir)` 为键懒启动 gopls 会话，额度 `maxActive = 2` 计量实际 gopls 进程数：启动中、运行中、以及已淘汰或已摘除但尚未退出的进程都 MUST 占用额度。额度满时 MUST 摘除最久未用的运行中会话并异步停止，本次请求返回 warming；若仍存在已摘除未退出的进程，MUST NOT 再淘汰健康会话。

同一键的并发启动 MUST 合并（singleflight）。全部等待者取消且启动未完成时，后台启动 MUST 取消；仍有等待者时启动继续供其复用。启动预算为 `coldBudget = 10s`，热态 RPC 预算为 `hotBudget = 3s`，导航整体预算为 `navigateBudget = 8s`。

空闲会话 `idleTimeout = 10 分钟`，由每分钟的周期回收释放。task 事件 `suspended`、`archived`、`deleting` 与 `deleted` MUST 立即释放对应 root 的进程；事件订阅溢出时 MUST 保守全量释放。

进程 MUST 以独立进程组启动（`Setpgid`），注入 `GOMEMLIMIT=768MiB`、`GOGC=50`。正常停止顺序为 `shutdown` → `exit`，`stopGrace = 2s` 内未退出则 SIGKILL 进程组。pool 关停后 MUST 拒绝新启动，取消并等待在途启动，再全量收割进程。

崩溃熔断：同一键在 `crashWindow = 5 分钟` 内累计 `crashLimit = 3` 次意外退出，进入 `crashCooldown = 5 分钟` 冷却，冷却期内 MUST NOT 再拉起进程。启动阶段的「二进制未找到」与「无等待者取消」MUST NOT 计入熔断。initialize 响应无 `semanticTokensProvider` 时视为 unsupported，并按键缓存。

#### Scenario: 额度满时淘汰最久未用会话
- **WHEN** 两个 gopls 会话均在运行且无已摘除未退出的进程，第三个 root 发起请求
- **THEN** 最久未用的会话被异步停止，请求返回 warming；被摘除进程退出前仍占额度

#### Scenario: 同键并发启动合并
- **WHEN** 同一 `(lang, root)` 的多个请求并发到达且无运行中会话
- **THEN** 只启动一个 gopls 进程，所有请求共享该启动结果

#### Scenario: 连续崩溃进入熔断冷却
- **WHEN** 同一 root 的 gopls 在 5 分钟内意外退出 3 次
- **THEN** 之后 5 分钟内不再拉起进程，状态为 unavailable（detail 为熔断冷却中）

#### Scenario: 任务挂起释放进程
- **WHEN** 任务状态变为 suspended、archived、deleting 或被删除
- **THEN** 该任务 root 对应的 gopls 进程被立即停止

### Requirement: RPC 并发与锁纪律
系统 SHALL 对每个 session 使用读写锁：文档同步（didOpen/didChange/didClose 及 docs 变更）MUST 持写锁保证通知有序；只读请求（semanticTokens、hover、references、implementation、definition）MUST 在读锁内执行，同一 worktree 的只读请求之间可并发。长耗时 implementation 在途时，同 worktree 的语义 token 请求 MUST 不被串行化。pool 的内存表锁 MUST NOT 在 RPC 或系统进程采集期间持有；进程停止 MUST 在锁外执行。

stdin 写入受 `writeStallTimeout = 5s` 停滞计时器约束：写入超时 MUST 关闭写端并强杀进程组，阻塞的写与排队的写 MUST 以错误返回；停滞处理 MUST 只执行一次。应答读取不随启动预算取消。LSP 端点 MUST NOT 挂在 `/git/*` 下，MUST NOT 调用 `tryLockTask`。

#### Scenario: 长请求不阻塞语义 token
- **WHEN** implementation 请求在途（延迟 1.5 秒应答），同一 worktree 发起 semantic-tokens 请求
- **THEN** semantic-tokens 请求即时返回，不等待 implementation

#### Scenario: stdin 写入停滞
- **WHEN** gopls 停止读取 stdin，写入超过 5 秒
- **THEN** 写端关闭、进程组被强杀，当前与后续请求以 warming 或 unavailable 返回，且不产生 goroutine 泄漏

### Requirement: 未安装探测与安装提示
系统 SHALL 按探测链定位 gopls 二进制，探测结果以负缓存节流。未找到时状态为 unavailable，detail 为 `gopls 未安装`，并返回 `installHint`（`go install golang.org/x/tools/gopls@latest`）。系统 MUST NOT 自动安装任何语言服务器。

#### Scenario: 未安装时提示
- **WHEN** 系统中找不到 gopls 且用户查询状态或请求语义数据
- **THEN** 返回 unavailable，附带 `installHint`，且不尝试自动安装

### Requirement: 源文件受限打开与文档同步
系统 SHALL 在拉起进程之前完成受限打开：路径 MUST 通过 `git.ValidateDiffPath` 校验；解析后的真实路径 MUST 位于任务 worktree 根内；MUST 为 regular file；大小 MUST NOT 超过 `diffreview.FileEditMaxBytes`（512 KiB）；二进制内容 MUST 短路为 unsupported。不受支持的扩展名同样在拉起进程前短路为 unsupported。

文档同步：首次访问 `didOpen`；内容哈希变化时发送全量 `didChange`；仅 `(mtime,size)` 变化而哈希不变时只刷新元数据。`contentHash` 为规范化文本的 SHA-256 十六进制串，非法 UTF-8 按 U+FFFD 替换，使其与编辑器 `doc.toString()` 一致。打开文档数上限 `maxOpenDocs = 64`，超限时淘汰最久未用文档并发送 `didClose`。同步期间若文件被并发改写，MUST 重试至多 `syncAttempts = 2` 次，耗尽后返回 warming。

#### Scenario: 超大文件短路
- **WHEN** 请求的源文件大于 512 KiB
- **THEN** 返回 status `unsupported`，不拉起 gopls

#### Scenario: 路径逃逸拒绝
- **WHEN** 请求路径经符号链接解析后位于 worktree 之外
- **THEN** 返回 status `unsupported`，不拉起 gopls

#### Scenario: 同步竞争返回 warming
- **WHEN** 文件在同步过程中被连续改写超过重试次数
- **THEN** 返回 status `warming`

### Requirement: 语义 token 端点
系统 SHALL 提供 `GET /api/v1/tasks/{id}/lsp/semantic-tokens?path=`。`data` 为扁平数组，每 4 个元素为 `(deltaLine, deltaStart, length, categoryIndex)`，`categoryIndex` 为固定类别表的下标。固定类别表（有序，冻结）为 `funcDecl`、`methodDecl`、`funcCall`、`methodCall`、`type`、`interfaceType`、`builtinType`、`field`、`param`、`paramDecl`、`const`、`constDecl`、`namespace`、`variable`；gopls 的 legend 按名称映射到该表。`contentHash` 仅 status 为 `ok` 时有效。失败时 `data` MUST 为空数组，并附 `status`（`warming`、`unavailable`、`unsupported` 之一）。

#### Scenario: 正常返回语义 token
- **WHEN** 请求 `.go` 文件的 semantic-tokens 且 gopls 就绪
- **THEN** 返回 status `ok`、`contentHash`、`legend` 与扁平 `data`

#### Scenario: 非 Go 文件
- **WHEN** 请求扩展名不受支持的文件
- **THEN** 返回 200，status 为 `unsupported`，`data` 为空

### Requirement: hover 端点
系统 SHALL 提供 `GET /api/v1/tasks/{id}/lsp/hover?path=&line=&character=`，`line`/`character` 为 0 基 UTF-16 坐标。参数非整数或为负时 MUST 返回 status `unsupported`。`contents` 原样透传 gopls `textDocument/hover` 的 contents（markdown 或 plaintext）。

#### Scenario: 合法坐标返回悬停内容
- **WHEN** 请求的坐标有效且 gopls 就绪
- **THEN** 返回 status `ok` 与 `contents`

#### Scenario: 非法坐标
- **WHEN** `line` 为负数或非整数
- **THEN** 返回 200，status 为 `unsupported`

### Requirement: 导航端点（声明→用法 / 定义）
系统 SHALL 提供 `GET /api/v1/tasks/{id}/lsp/navigate?path=&line=&character=&includeTests=&includeGenerated=`。点击位置落在声明上时返回用法（kind `references`，不含声明自身）；否则返回定义目标（kind `definition`，`target`）。当声明侧 symbolKind 为 method 或 interface 时，MUST 同时请求 implementation 并以之补齐结果；implementation 失败或转换失败 MUST fail-open 为空，不影响 references 主结果。

用法结果 MUST 去除目标自身，按坐标去重（references 优先）。`symbolKind` 仅 references 结果携带，取值 `func`、`method`、`type`、`interface`、`field`、`var`、`const`。库内用法的 `usageKind` 由 go/ast 分类，取值为 `call`、`write`、`read`、`impl`、`decl` 五值之一；库外或无法定位标识符时省略。

过滤先于截断：先依 `generated` 与 `test` 过滤（计入 `excludedGeneratedCount` / `excludedTestCount`，生成文件不计入测试计数），再截断到 200 条，超出时 `truncated=true`。`includeTests` 仅 `1` 时保留测试引用；`includeGenerated` 为 `1` 时显式包含、`0` 时显式排除，缺省跟随 `includeTests`。点击源本身位于 `*_test.go` 或生成文件时，其用法 MUST NOT 被对应过滤。

生成文件判定：package 子句之前、前 4 KiB 内，独占一行且匹配 `^// Code generated .* DO NOT EDIT\.$` 的文件为生成文件。库内命中项 MUST 携带 `generated` 标记。

每条 location 的 `preview` 为该行去首尾空白后的文本，超过 120 个 rune 时保留前 119 个并以 `…` 结尾。库外位置 MUST 以 `external=true` 与绝对 `externalPath` 返回，MUST NOT 读取其内容，`preview` 为空，且 MUST NOT 参与 usage 分类。`hover.contents` 在 gopls hover 有内容时附带，否则缺省。

#### Scenario: 点击声明返回用法
- **WHEN** 光标位于函数声明标识符上
- **THEN** 返回 kind `references`、`symbolKind=func`，结果不含声明自身，每条库内用法带 `usageKind`

#### Scenario: 点击引用返回定义
- **WHEN** 光标位于某标识符的引用处（非声明）
- **THEN** 返回 kind `definition` 与 `target`

#### Scenario: 接口方法补齐 implementation
- **WHEN** 点击接口方法声明，implementation 请求成功
- **THEN** 结果合并 implementation 项并标注 `usageKind=impl`；implementation 失败时仅不补齐，references 主结果保持

#### Scenario: 生成文件先于截断过滤
- **WHEN** references 中包含 2 个生成文件命中与 1 个测试命中，且总数超过 200
- **THEN** 生成文件与测试先被过滤并分别计数，截断只作用于剩余结果

#### Scenario: includeGenerated 显式覆盖
- **WHEN** 请求 `includeGenerated=1`
- **THEN** 生成文件命中保留在结果中，`excludedGeneratedCount=0`

#### Scenario: 库外目标
- **WHEN** 定义位于 worktree 之外（标准库或模块缓存）
- **THEN** 返回 `external=true`、绝对 `externalPath`，`preview` 为空，且不读取该文件内容

#### Scenario: 预览截断
- **WHEN** 某行去空白后超过 120 个 rune
- **THEN** `preview` 长度不超过 120 个 rune，并以 `…` 结尾

### Requirement: LSP 状态端点
系统 SHALL 提供 `GET /api/v1/tasks/{id}/lsp/status`，`status` 取 `idle`、`warming`、`ready`、`unavailable` 四态。端点 MUST 为只读：MUST NOT 启动进程、MUST NOT 触发探测，MUST NOT 加任务锁。状态优先级依次为：存活会话 `ready` > 启动在途 `warming` > 进程已退出未摘除 `unavailable`（detail 为刚崩溃）> 不支持 `unavailable` > 熔断冷却 `unavailable` > 近期崩溃 `unavailable` > `idle`。从未探测过的 worktree 视为 `idle`。未安装时返回 `unavailable` 并附 `installHint`。task 查询失败或 worktree 路径无法解析时，返回 200 `unavailable`。

#### Scenario: 从未访问的 worktree
- **WHEN** 用户查询一个从未触发过 LSP 的 worktree 状态
- **THEN** 返回 `idle`，且不启动 gopls

#### Scenario: 启动中
- **WHEN** 某 root 的 gopls 正在冷启动
- **THEN** 返回 `warming`

### Requirement: 旁路端点 fail-open 契约
系统 SHALL 将 LSP 端点视为旁路增强层：所有 `lsp/*` 端点 MUST 返回 HTTP 200 并以 `status` 表达结果，失败 MUST NOT 产生 5xx，且 MUST NOT 阻断 diff、批注、编辑主路径。状态映射：路径非法、不支持的语言或文件、超大或二进制文件、非法参数为 `unsupported`；额度满、同步竞争、超时与取消为 `warming`；未安装、进程崩溃、熔断、LSP 服务未启用、task 不可用及其他错误为 `unavailable`。

#### Scenario: 服务未启用
- **WHEN** LSP 服务未注入
- **THEN** 所有端点返回 200，status 为 `unavailable`

#### Scenario: 超时不产生 5xx
- **WHEN** 热态 RPC 超过 3 秒预算
- **THEN** 返回 200，status 为 `warming`

### Requirement: Cmd/Ctrl+Click 符号导航手势
前端 SHALL 仅以 `metaKey` 触发符号导航手势（Ctrl 不触发）。mousedown 携带 `metaKey` 时 MUST `preventDefault`；mouseup 时指针位移 MUST ≤ 5px 才触发导航，超出则取消；窗口失焦 MUST 清零待定手势。old 侧与删除块 MUST 禁用导航手势。导航手势 MUST 与批注手势的门控相互独立判定。

#### Scenario: 位移超阈值取消
- **WHEN** 用户按住 Cmd 在某标识符上按下并在 mouseup 时位移 7px
- **THEN** 不触发导航

#### Scenario: 仅 Ctrl 不触发
- **WHEN** 用户按住 Ctrl 点击标识符
- **THEN** 不触发导航

### Requirement: 本地语义 range 命中
前端 SHALL 将 semantic-tokens 解码为文档 offset 区间并按 from 升序保存于编辑器状态。下划线与命中判定 MUST 通过二分查找在本地完成，MUST NOT 为每次悬停或点击发起 RPC。文档内容变化后语义区间 MUST 立即清空，直至重新拉取。越界（行号、列、跨行）的 token MUST 整条丢弃。

#### Scenario: 悬停命中零 RPC
- **WHEN** 用户在已高亮的标识符上悬停
- **THEN** 通过本地区间二分命中，不产生网络请求

#### Scenario: 编辑后清空
- **WHEN** 文档内容被编辑
- **THEN** 语义区间清空，写回后重新拉取

### Requirement: 用法弹窗与导航栈
用法弹窗 SHALL 依 symbolKind 自适应分组：`field`、`var`、`const` 优先展示读写类分组；`type`、`interface` 优先展示类型引用；`func`、`method` 优先展示调用类分组；`tests` 与 `generated` 分组恒置末尾。分组标签随 symbolKind 变化（如 `func`/`method` 的 `read` 组标为「值引用」）。库外条目 MUST 带「外部」标记。

导航栈 MUST 保留最近 30 帧（`NAV_STACK_LIMIT = 30`），超出时丢弃最早帧。

库外目标 SHALL 以 NavExternalCard 展示绝对路径，并在 hover 有内容时展示签名与文档；提供复制路径与外部 IDE 行号唤起（依配置的编辑器 URI 模板）。

#### Scenario: 方法引用分组
- **WHEN** 用法结果 `symbolKind=func` 含 call 与 tests 项
- **THEN** call 组优先展示，tests 组置于末尾

#### Scenario: 导航栈上限
- **WHEN** 用户连续跳转超过 30 次
- **THEN** 栈中保留最近 30 帧

### Requirement: LSP 状态灯
前端 SHALL 通过状态灯展示 `LspStatusBadge` 的 `idle`、`warming`、`ready`、`unavailable` 状态，每 5 秒轮询一次（`LSP_STATUS_POLL_MS = 5000`）。`warming` 文案为「LSP 启动中…」。状态灯 MUST NOT 触发任何启动。

#### Scenario: 启动中显示
- **WHEN** 状态端点返回 `warming`
- **THEN** 状态灯显示「LSP 启动中…」，5 秒后再次轮询

### Requirement: 语义色板
语义 token 高亮的颜色 SHALL 采用 Material Deep Ocean 色板，按词法类别（函数声明、方法、类型、字段、参数、常量、命名空间、变量等）分类着色，增删区域标记叠加生效。

#### Scenario: Go 语义着色
- **WHEN** 用户打开 `.go` 文件的 diff
- **THEN** 函数、类型、参数与局部变量按 Material Deep Ocean 色板着色，关键字按词法着色
