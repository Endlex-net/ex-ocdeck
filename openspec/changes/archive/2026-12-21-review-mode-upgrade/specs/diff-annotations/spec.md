# Delta Spec: diff-annotations

本 delta 描述 change `review-mode-upgrade` 对 `diff-annotations` capability 的行为变更（基线：`openspec/specs/diff-annotations/spec.md`）。

来源（冲突时高者胜）：
1. `docs/review-centric-refactor-contract.md` §3（批注锚点重构）、§5（人类改动明细与同步）、§2.4.1/§2.4.2（submission 形状）
2. 实现核对：`internal/application/diffreview/annotations.go`（validate、computeStale）、`submission.go`、`payload.go`、`human_ops.go`、`internal/infrastructure/store/migrations/0022_diff_human_ops.sql`（`diff_review_submissions.kind` 列、`diff_human_ops`、`diff_review_submission_ops`）、`internal/infrastructure/store/diff_review_queries.go`（CreateDiffReviewSubmission claim 复核、CompleteDiffReviewSentCleanup）、`internal/task/diffreview_adapters.go`（DiffSourcePortAdapter.Read 任务视图语义）、`web/src/components/diff/annotation-ext.ts` / `annotation-pill.tsx`

## MODIFIED Requirements

### Requirement: 批注创建
系统 SHALL 允许用户在 git diff 页面的查看模式下，通过框选代码段落或点击代码行创建批注。每条批注 MUST 记录：文件路径、所在侧（旧侧/新侧）、1-based 闭区间行范围、快照窗口首行行号、快照窗口行数、快照窗口全文、用户评论。批注身份为 `(path, side)`（见「批注身份收敛为 (path, side)」），MUST NOT 记录或依赖 diff 来源维度（ref / untracked）；服务端写入固定值（ref 为空串、untracked 为 0）。

服务端 MUST 在落库前校验：side ∈ {old, new}；行范围为 1-based 闭区间（startLine ≥ 1 且 endLine ≥ startLine）；快照窗口自洽（窗口落在文件行范围内，且快照行数与快照文本按 `\n` 分行的行数一致）；path 词法合法（非空、非绝对路径、无 `..` 逃逸、无 NUL）；snapshot 与 comment 各 ≤ 65536 UTF-8 bytes。任一不满足 MUST 以 invalid_input 拒绝且零副作用。

快照窗口 MUST 为选中段及其前后各 3 行上下文（文件边界处裁短），使接收方能区分文件内重复出现的相同文本。未输入任何评论（trim 后为空白）的批注 MUST NOT 留存（关闭批注输入即丢弃，不产生记录）。

选区 MUST NOT 跨侧：一次批注只能锚定单侧连续行。unified（单列）形态下的归属唯一：新增行与未变上下文行归属新侧、删除行归属旧侧；并排形态按用户指针所在侧归属。快照 MUST 从 diff 接口返回的原始侧内容按行号构造并保留行尾字符，MUST NOT 取自编辑器内部文档态（其换行会被规范化，导致 CRLF 文件批注立即漂移）。

#### Scenario: 框选创建批注
- **WHEN** 用户在查看模式下框选 diff 中的一段代码并输入评论
- **THEN** 系统创建批注，记录文件、侧、行范围、快照窗口（选中段+前后各 3 行）与评论，不记录 diff 来源维度

#### Scenario: 点击创建单行批注
- **WHEN** 用户在查看模式下点击某代码行并输入评论
- **THEN** 系统创建锚定该单行的批注

#### Scenario: 空评论不留存
- **WHEN** 用户触发批注输入但未输入任何文字即关闭（Esc 或点击空白）
- **THEN** 系统丢弃该批注，批注列表无新增记录

#### Scenario: 跨侧选区拒绝
- **WHEN** 用户框选范围跨越 diff 两侧（或 unified 形态下跨越归属不同侧的区域）
- **THEN** 系统不创建批注并提示用户改为单侧选择

### Requirement: 批注行内标记
打过批注的代码行 SHALL 在 diff 视图中显示弱存在感标记（如行号旁小圆点）。标记 MUST NOT 遮挡代码内容，MUST NOT 改变 diff 的红绿主色语义。标记与批注的匹配 MUST 以 `(文件路径, 所在侧, 行范围)` 为准；同一路径的批注 MUST 在任务变更、未提交与 master 对比三视图中共享（同一工作区文件的批注语义统一，视图切换不使批注消失或串扰）。同一行有多条批注时 MUST 聚合为一个带数量的标记；悬停 SHALL 按（创建时间、id）顺序显示各条评论摘要；点击 SHALL 在批注列表中定位并高亮全部匹配批注。单条批注时悬停显示评论摘要、点击定位对应条目。

#### Scenario: 悬停查看批注摘要
- **WHEN** 用户悬停某行的批注标记
- **THEN** 系统显示该条批注的评论摘要

#### Scenario: 标记与列表互定位
- **WHEN** 用户点击某行的批注标记
- **THEN** 批注列表定位并高亮对应批注条目

#### Scenario: 视图切换标记不丢失
- **WHEN** 用户在任务变更与未提交视图之间切换，或在 agent 执行 `git add` / `git commit` 之后再次打开文件
- **THEN** 同一路径同侧同行范围的批注标记仍显示，不因 ref 维度变化而隐藏

### Requirement: 批注锚定状态
每条批注 SHALL 具有锚定状态：有效（active）或已漂移（stale）。系统 MUST 以任务视图两侧内容为比对基线（新侧 = 工作区；旧侧 = 任务 `base_ref` 的 merge-base，无可解析 merge-base 时为 HEAD），与批注创建时所在视图无关。系统 MUST 按批注的所在侧取对应侧当前内容，取快照窗口对应行范围与快照全文比对：不相等即转为已漂移。**截断文件的窗口完整落在返回内容前缀内时 MUST 正常比对并保持有效；仅当窗口无法完整取得（截断点落在窗口内、文件删除、不可读）时才转为已漂移**。任何读取失败 MUST NOT 报错阻断批注列表。已漂移批注 MUST 在列表与行内标记中显示漂移标识；已漂移批注所在行无法在原位置显示标记时，仅在列表中标记。已漂移批注 MUST 仍可被提交；其快照窗口全文（若按「提交给 task agent 会话」的统一省略规则未被省略）作为接收方的定位依据，省略时以行范围为定位依据。锚定状态仅在读取时惰性计算，MUST NOT 落库。

#### Scenario: 批注漂移标记
- **WHEN** 批注创建后对应代码被修改，快照窗口与当前内容失配
- **THEN** 该批注转为已漂移并显示漂移标识，仍可正常提交

#### Scenario: 截断文件窗口完整保持有效
- **WHEN** 批注位于 truncated 文件、且其快照窗口完整落在返回内容前缀内且未失配
- **THEN** 该批注保持有效状态，不因 truncated 标记转为已漂移

#### Scenario: 漂移批注提交
- **WHEN** 用户提交包含已漂移批注的批次
- **THEN** 提交内容中该批注以快照窗口全文作为定位依据；若其引用范围按统一省略规则被省略，则以行范围为定位依据

### Requirement: markdown 预览块级批注
markdown 渲染预览模式下，系统 SHALL 提供块级批注能力：用户 MUST 可点击渲染块上的批注入口创建锚定该块源码行范围的批注。可批注块 MUST 为：`p`、`h1`-`h6`、`li`、`table`（整块）、`pre`、`blockquote`；容器元素（`ul`/`ol` 等）与 `hr` MUST NOT 可批注；嵌套时批注目标 MUST 为指针位置最内层可批注块。批注的行范围 MUST 由渲染节点携带的源码位置信息按仅以 `\n` 分行的行模型映射得出（1-based 闭区间；与 git-operations「diff 视图渲染」行模型一致，映射公式见 design D8）；位置信息缺失或范围零宽的节点 MUST NOT 提供批注入口。块级批注的所在侧 MUST 为其所在预览栏（左栏=旧侧、右栏=新侧；单侧预览按存在侧）。块级批注 MUST 复用既有批注数据契约（含 ±3 行快照窗口），锚定状态（stale）与批注列表行为与源码模式创建的批注一致。未输入任何评论的块级批注草稿 MUST NOT 留存。全局同时 MUST 最多存在一个批注草稿（源码草稿与块级草稿互斥）；退出预览或切换文件 MUST 丢弃未提交的块级草稿。预览模式 SHALL 为范围与某可批注块位置范围精确相等且侧别匹配的批注显示块级徽章（无论其创建于预览还是源码模式）；范围不精确匹配任何块的批注 MUST NOT 在预览中显示标记。徽章的批注集合 MUST 先按文件路径过滤，再按侧别与精确范围匹配（身份为 `(path, side)`，不按 ref / untracked 过滤）；同一范围同时匹配嵌套块时 MUST 仅归属最内层匹配块；同一块有多条匹配批注时 MUST 聚合为一个带数量的徽章，悬停按（createdAt、id）顺序显示各条评论摘要，点击在批注列表定位全部匹配条目；已漂移批注的徽章 MUST 显示漂移标识。

#### Scenario: 块级批注创建
- **WHEN** 用户在预览模式点击某段落块的批注入口并输入评论提交
- **THEN** 创建锚定该块源码行范围（1-based 闭区间）、所在侧为所在预览栏的批注，快照窗口为选中范围前后各 3 行

#### Scenario: 嵌套块取最内层
- **WHEN** 用户点击表格单元格内文本的批注入口
- **THEN** 批注锚定整块 table 的源码行范围

#### Scenario: 特殊换行内容行模型一致
- **WHEN** markdown 内容包含裸 `\r` 或 CRLF 换行，用户在预览模式创建块级批注
- **THEN** 批注行范围按仅以 `\n` 分行的行模型映射，与源码模式行级批注使用同一行模型

#### Scenario: 块级徽章显示
- **WHEN** 预览模式渲染的某块位置范围与一条同侧批注的行范围精确相等
- **THEN** 该块显示批注徽章；悬停显示评论摘要，点击在批注列表定位该条目

#### Scenario: 徽章视图身份隔离
- **WHEN** 存在同路径同侧同范围的存量批注（创建时 ref 或 untracked 标记为旧值，如 ref='HEAD' 或 untracked=1）
- **THEN** 预览徽章按 `(path, side, range)` 匹配并显示该批注，不因旧 ref / untracked 标记而隐藏

#### Scenario: 同范围嵌套徽章归属最内层
- **WHEN** 一条批注的行范围同时与嵌套块（如列表项及其内段落）的位置范围相等
- **THEN** 徽章仅归属最内层匹配块，外层块不重复显示

#### Scenario: 同块多条批注聚合徽章
- **WHEN** 同一块匹配多条批注
- **THEN** 聚合为一个带数量的徽章；悬停按（createdAt、id）顺序显示各条评论摘要；点击在批注列表定位全部匹配条目

#### Scenario: 漂移批注徽章标识
- **WHEN** 匹配某块的批注中存在已漂移批注
- **THEN** 该块的徽章显示漂移标识

#### Scenario: 范围不匹配不显示标记
- **WHEN** 一条批注的行范围不精确等于任何可批注块的位置范围（如源码模式创建的多行批注）
- **THEN** 预览模式不显示该批注的标记，切回源码模式后照常可见

#### Scenario: 空评论不留存（块级）
- **WHEN** 用户打开块级批注输入但未输入任何文字即关闭
- **THEN** 系统丢弃该草稿，批注列表无新增记录

#### Scenario: 退出预览丢弃块级草稿
- **WHEN** 用户存在未提交的块级批注草稿时退出预览或切换文件
- **THEN** 该草稿被丢弃，不产生记录

#### Scenario: 草稿中同 key 内容刷新
- **WHEN** 用户存在未提交的块级批注草稿时，同一视图内 diff 刷新使该侧内容或存在性变化
- **THEN** 该侧块级草稿被清除，不产生记录

### Requirement: 提交给 task agent 会话
确认提交后，系统 SHALL 由后端向当前 task 的 agent 会话调用 `prompt_async` 消息发送接口。提交类型（review / commit / human_ops，见「提交类型与零批注提交」）决定固定指令头；review 类型提交内容 MUST 包含：每条批注的文件与行号（以 `Q(path):start-end` 表述，单行为 `Q(path):start`）、评论与用户补充说明。未包含批注的类型（commit / human_ops）MUST 仍按其类型组装，人类改动明细节按「人类改动明细进入提交 payload」附加。批注涉及的文件 MUST 以 file part（`file://` 绝对路径 URI，mime text/plain）附在文本 part 之后一并提供给 agent；file part 仅来自本次提交的批注涉及文件（去重，保持 items 顺序），人类改动明细不附带 file part。文件在发送时缺失或非普通文件时，系统 MUST 跳过该文件的 file part 且 MUST NOT 阻断发送。

**统一省略规则（对所有文件类型生效）**：单条批注的引用范围行数 = endLine - startLine + 1（1-based 闭区间），引用范围字符数 = 从快照窗口切取的范围文本 rune 数；行数 > 5 或字符数 > 300 时，该批注块仅输出批注头（含文件、行范围、侧别与来源）与评论，MUST NOT 包含快照窗口全文；否则 MUST 包含快照窗口全文。切取与校验公式（与 design D9 语义一致）：范围文本 = `Split(snapshot, "\n")[startLine-snapshotStartLine : endLine-snapshotStartLine+1]` 以 `"\n"` Join，以 `utf8.RuneCountInString` 计 rune；内部 `\n` 与 CRLF 的 `\r` 均计入，末行后不额外计分隔符。每条批注 MUST 先无条件计算并校验窗口索引 `lo = startLine - snapshotStartLine`、`hi = endLine - snapshotStartLine + 1`，满足 `0 <= lo <= hi <= len(Split(snapshot, "\n"))`；越界统一返回 `ErrInvalidSnapshotWindow`（API 映射 `invalid_input`），且 MUST 发生在核心区大小准入与提交记录创建之前，MUST NOT 创建提交记录、MUST NOT 清空批注；校验通过后再计算 rune 数并判断阈值。省略分支仅删除 fence 段，批注头与评论逐字不变。省略规则 MUST NOT 改变批注及提交条目的快照存储（存储仍为完整快照窗口）。提交内容 MUST NOT 包含相关 diff / Context 段（未省略时批注快照窗口自带上下文即足够，省略时以行范围与 file part 为定位依据）。

提交内容 SHALL 具有体积保护：核心区（固定指令头、补充说明、全部批注块、人类改动明细节）超过 65536 字节阈值时，系统 MUST 拒绝该次提交并返回明确错误，MUST NOT 创建提交记录、MUST NOT 清空批注或人类改动。提交记录的 truncated 标记恒为 false（不存在 diff 上下文截断，字段仅保留 wire 兼容）。

投递语义 MUST 为至多一次：发送结果不确定（网络错误、超时、进程重启）时，提交 MUST 转为「投递未知」状态并展示给用户，MUST NOT 自动重投。发送前读取提交条目快照失败时，该提交 MUST 转为失败且不产生任何发送副作用。修复执行者 MUST 始终为当前 task 的 agent 会话。系统 MUST NOT 改经平台 LLM 直连生成修改。目标环境的 agent 会话不具备消息发送能力时，系统 MUST 禁用提交能力或返回明确错误，MUST NOT 改走其他 AI 通道。

#### Scenario: 提交组装内容完整
- **WHEN** 用户确认提交 3 条引用范围均不超过 5 行且 300 字符的批注并填写补充说明
- **THEN** 发送给 agent 会话的内容包含每条批注的文件与行号、快照窗口、评论、补充说明，且涉及文件以 file part 附于文本 part 之后

#### Scenario: 大引用范围省略内容
- **WHEN** 提交中某条批注的引用范围超过 5 行或 300 字符
- **THEN** 该批注块仅包含批注头（文件、行范围、侧别与来源）与评论，不包含快照窗口全文；其余未超阈值批注照常包含快照窗口

#### Scenario: 提交涉及文件缺失不阻断发送
- **WHEN** 提交中某批注涉及的文件在发送时已不存在于工作区（或非普通文件）
- **THEN** 该文件的 file part 被跳过，提交仍正常发送；批注评论始终保留在提交内容中，快照窗口全文仅在未触发统一省略规则时保留

#### Scenario: 核心内容超限拒绝提交
- **WHEN** 核心区（固定指令头、补充说明、全部批注块、人类改动明细节）超过体积阈值
- **THEN** 提交被拒绝并返回明确错误，不创建提交记录，批注与人类改动保持原样

#### Scenario: 快照窗口不自洽拒绝提交
- **WHEN** 组装提交内容时某批注的行范围与其快照窗口不自洽（行偏移越界）
- **THEN** 该次提交以 `invalid_input` 明确失败，不创建提交记录、不调用消息发送接口、批注保持原样

#### Scenario: 提交条目快照读取失败
- **WHEN** 发送前读取该提交的条目快照失败（存储异常）
- **THEN** 该提交转为失败并记录明确错误，不调用消息发送接口、不产生任何发送副作用

#### Scenario: 投递结果不确定
- **WHEN** 发送过程中发生网络错误或超时，无法确定 agent 会话是否已收到
- **THEN** 该提交转为「投递未知」状态并展示给用户，系统不自动重投

#### Scenario: agent 会话不支持消息发送
- **WHEN** 目标环境的 agent 会话不具备消息发送能力
- **THEN** 系统禁用提交能力或返回明确错误，不尝试其他 AI 通道

### Requirement: 提交清空与历史
提交成功投递（状态转为 sent）后，系统 SHALL 在同一清理事务内仅清空本次实际提交且未被再次编辑的批注（排队期间被编辑的批注新版本 MUST 保留），并按 `(path, op_revision)` 匹配清理本次提交快照内的人类改动记录（`diff_human_ops`；发送期间再次编辑导致 revision 递增的记录 MUST 保留），并将该次提交归档为只读历史记录。历史记录 MUST 持久化、只读、可删除，仅包含成功投递的提交，展示提交时间、补充说明与批注快照。失败与投递未知的提交 MUST 在单独的失败分区展示（可删除），MUST NOT 混入历史；失败与投递未知的提交 MUST NOT 清理批注或人类改动（均保持待处理）；撤回的提交 MUST NOT 留下任何记录。

#### Scenario: 提交后清空与归档
- **WHEN** 提交成功投递
- **THEN** 本次提交且未被再次编辑的批注从活动列表清空，该次提交出现为只读历史记录，本次快照内未再编辑的人类改动记录同时被清理

#### Scenario: 排队期间编辑的批注保留
- **WHEN** 提交排队期间用户编辑了某条批注，随后该提交成功投递
- **THEN** 该批注的新版本保留在活动批注列表，历史记录中为提交时刻快照

#### Scenario: 删除历史记录
- **WHEN** 用户删除某条历史记录
- **THEN** 该记录被移除，不影响其他历史与活动批注

## ADDED Requirements

### Requirement: 批注身份收敛为 (path, side)
批注的身份 SHALL 为 `(task_id, path, side)` 加行范围与快照窗口。`ref` 与 `untracked` 维度 MUST NOT 参与批注的创建校验、列表过滤、行内标记匹配、块级徽章匹配与锚定状态比对；新批注写入固定值（ref 为空串、untracked 为 0）。`git add` 与 `git commit` MUST NOT 使批注从 diff 视图消失，因为 agent 对索引或 HEAD 的操作不改变批注身份，而任务视图的比对基线与批注锚点保持一致。

存量旧行（历史上以 ref='HEAD' 或 untracked=1 写入的批注）MUST 保留并继续可读、可编辑（修改评论）、可删除、可提交：其在批注列表中正常返回，锚定状态按同一规则惰性计算，不因旧 ref / untracked 标记而被迁移删除或隐藏。

#### Scenario: git add 后批注仍挂载
- **WHEN** 用户对某文件创建批注后，agent 执行 `git add` 该文件
- **THEN** 该批注仍在 diff 视图的行内标记与批注列表中显示，锚定状态不因此改变

#### Scenario: 存量旧行可读可提交
- **WHEN** 任务中存在历史写入的 ref='HEAD' 或 untracked=1 的批注
- **THEN** 该批注出现在活动批注列表中，可编辑评论、删除，并可被纳入提交

### Requirement: 批注与视图的关系
批注锚点 SHALL 固定为任务视图基线：新侧为工作区，旧侧为 merge-base（无可解析 merge-base 时为 HEAD）。批注不随视图切换而重新锚定，且与批注创建时所在视图无关。

任务变更、未提交与 master 对比三视图的所有条目（包括任务变更视图中的已提交条目）MUST 支持创建、编辑与管理批注；已提交条目不再因已提交而只读。在 master 对比视图中，旧侧内容为 master 基线而非批注锚点基线，因此旧侧批注的漂移判定 MUST 仍按任务视图基线计算；旧侧标记在该视图中的显示位置 MUST 以批注行范围对应当前视图该侧的行为准，不保证与任务视图旧侧内容一致。

#### Scenario: 已提交条目可批注
- **WHEN** 用户在任务变更视图对一个已提交（committedAhead=true）的文件创建批注
- **THEN** 批注正常创建，锚点为任务视图基线两侧内容

#### Scenario: master 视图旧侧漂移按任务基线计算
- **WHEN** 用户在 master 对比视图查看一条旧侧批注
- **THEN** 该批注的锚定状态仍按任务视图基线（merge-base 旧侧）判定，与 master 旧侧内容无关

### Requirement: 批注胶囊手势
代码行的批注创建 SHALL 通过「选区胶囊」手势完成，以保证拖选复制不受干扰：代码行拖选完成后在选区附近浮出胶囊（形如「+ 批注 L{start}」，多行时带结束行号），点击胶囊才打开批注输入卡并以该行范围创建批注。

具体行为：
- 胶囊 MUST NOT 抢占焦点或改动选区；胶囊的 mousedown MUST 阻止默认行为。
- 右键与中键 MUST NOT 改动选区或弹出胶囊，以保留右键菜单复制能力。
- Cmd/Meta 组合键按下时 MUST NOT 起拖选批注手势（该组合属于符号导航）。
- 行号区域的单击 MUST 直接打开单行批注（保留既有快捷路径）。
- 删除块（仅旧侧存在的行）MUST NOT 拦截 mousedown，原生框选与复制 MUST 可用；删除块与普通内容混合选区 MUST 判定为跨侧并拒绝。
- 拖选跨侧时 MUST 提示用户改为单侧选择，且不弹出胶囊。

#### Scenario: 拖选后胶囊点击才开卡
- **WHEN** 用户在查看模式拖选若干代码行并松开鼠标
- **THEN** 选区附近浮出胶囊，选区保持不变；仅点击胶囊时打开批注输入卡

#### Scenario: 拖选复制不受干扰
- **WHEN** 用户拖选代码后执行复制（键盘或右键菜单）
- **THEN** 复制内容为选中文本，胶囊未改动选区且不拦截复制

#### Scenario: 行号单击直达单行批注
- **WHEN** 用户单击某代码行的行号区域
- **THEN** 直接打开该行的单行批注输入卡，不经过胶囊

#### Scenario: 删除块原生框选
- **WHEN** 用户在删除块内拖选文本
- **THEN** 原生选区生效并可复制，不弹出批注胶囊

#### Scenario: 跨侧拖选提示
- **WHEN** 用户拖选范围同时包含删除块与普通内容
- **THEN** 不弹出胶囊，并提示改为单侧选择

### Requirement: 提交类型与零批注提交
提交请求 SHALL 携带类型 `type ∈ {review, commit, human_ops}`，缺省为 `review`，类型落库于 `diff_review_submissions.kind` 列（迁移 0022，CHECK 约束同值域）以便历史查询区分。取值非法 MUST 以 invalid_input 拒绝。

- `review`：批注提交。`annotations` MUST 非空（空数组 → invalid_input）。可顺带带出当前待同步人类改动。
- `commit`：通知 AI 提交。允许零批注（`annotations` 为空数组）；固定指令头 MUST 请求 agent 检查并提交当前 worktree 改动；同样顺带带出当前待同步人类改动。
- `human_ops`：纯人类改动同步。零批注合法；固定指令头 MUST 声明该消息仅用于同步上下文、无需回复。

`human_ops` 提交在无待同步人类改动时 MUST NOT 创建 submission：若存在在途（queued/sending）同步则返回 conflict（「同步进行中」），否则返回 invalid_state（无待同步改动）。

#### Scenario: 默认类型为 review
- **WHEN** 提交请求未携带 type 且包含至少一条批注
- **THEN** 提交类型为 review，固定指令头为批注修复指令

#### Scenario: review 空批注拒绝
- **WHEN** 提交类型为 review 且 annotations 为空
- **THEN** 系统返回 invalid_input，不创建提交记录

#### Scenario: 零批注 human_ops 同步
- **WHEN** 用户点击「同步给 AI」且存在待同步人类改动
- **THEN** 创建 `human_ops` 类型提交，无批注条目，payload 含人类改动明细节，不附带 file part

#### Scenario: 无待同步改动时拒绝同步
- **WHEN** 用户请求 `human_ops` 提交而当前无待同步人类改动
- **THEN** 系统返回 invalid_state，不创建提交记录

#### Scenario: 在途同步期间重复请求
- **WHEN** 用户在已有 queued/sending 的同步提交存在时再次请求 `human_ops` 提交且无新待同步改动
- **THEN** 系统返回 conflict（同步进行中），不创建提交记录

### Requirement: 人类改动明细进入提交 payload
提交 payload 的核心区 SHALL 在批注节之后附加「期间人类手动改动」节（标题 `## 期间人类手动改动`），内容为固定指令「以工作区当前内容为准，勿覆盖或重新引入已被人类撤销/修改的内容」加每个待同步文件的一个明细块。明细仅在提交组装时生成，不进入列表或刷新路径。

每个文件块的标题包含路径与类型：edit 显示「人类编辑」及 `+x −y` 统计；discard 显示「人类撤销（restore|delete）」。

- edit 的逐行 diff 以代码围栏（语言标记 `diff`）承载，围栏长度 MUST 大于正文内最长反引号串（最小 3）。单文件逐行 diff 超过 200 行 MUST 只保留前 200 行，并附「… 已截断，共 N 行变更」标注。
- 基线缺失（超出快照上限或二进制）MUST 以文本说明「无法展示逐行明细」代替 diff；变更规模超出逐行比对上限时同样以文本说明代替。
- discard MUST NOT 展示被撤销内容全文，仅说明撤销了 N 行原有内容；基线缺失时说明未展示行数。
- 若文件当前工作区 hash 不等于记录的 after_hash，该文件块 MUST 附加「⚠ 此文件在人类编辑后又有其他改动，以下 diff 可能包含非人类修改的行」标注。
- 人类改动明细节计入核心区 65536 字节阈值（见「提交给 task agent 会话」）。
- 人类改动明细节 MUST NOT 产生 file part。

#### Scenario: 明细超过 200 行截断
- **WHEN** 某 edit 文件的逐行 diff 超过 200 行
- **THEN** payload 中仅包含前 200 行并附「… 已截断，共 N 行变更」标注

#### Scenario: discard 只展示统计
- **WHEN** 待同步项为撤销记录（discard，restore 模式）
- **THEN** 块内仅说明撤销的行数统计，不包含被撤销内容全文

#### Scenario: 基线缺失降级说明
- **WHEN** 某 edit 记录的基线因超过快照上限未保存
- **THEN** 该文件块说明无法展示逐行明细，并保留 `+x −y` 统计标题

#### Scenario: AI 混入标注出现在明细块
- **WHEN** 人类编辑后该文件又被 agent 或外部修改（工作区 hash 与 after_hash 不一致）
- **THEN** 该文件块包含 AI 混入警告标注

### Requirement: 人类改动快照并发占用
每个待同步人类改动快照（`(path, op_revision)`）在一次提交中被占用后，SHALL 视为在途（claim）：在途提交（queued / sending）占用的快照 MUST NOT 出现在待同步列表中，且 MUST NOT 被第二个提交再次带出。

提交创建 MUST 在单一存储事务内复核全部快照：每个快照在事务内仍为当前 revision 且未被其他在途提交占用；任一不符即整个提交回滚（零落库）。human_ops 的全部快照均已被占用 → invalid_state（无待同步改动）；其他复核失败 → conflict（「human ops changed while creating submission; retry」）。

在途提交被撤回（queued 删除）或转为失败、投递未知时，其占用的快照 MUST 释放回待同步列表（不自动重投，用户需再次同步）；仅在提交转为 sent 时，快照才按「提交清空与历史」规则清理。

#### Scenario: 在途占用不重复带出
- **WHEN** 某人类改动已随一条 queued 提交入队，用户随即再次请求同步
- **THEN** 该改动不出现在待同步列表中，不被第二条提交带出

#### Scenario: 并发复核冲突整体回滚
- **WHEN** 提交创建期间某快照被其他提交占用或 revision 已变化
- **THEN** 本次提交整体回滚（不产生提交记录），返回 conflict 提示重试

#### Scenario: 投递未知后快照回到待同步
- **WHEN** 同步提交转为「投递未知」状态
- **THEN** 对应人类改动快照重新出现在待同步列表中，系统不自动重投，用户可手动再次同步
