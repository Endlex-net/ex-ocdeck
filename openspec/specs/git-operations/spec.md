# Git Operations Specification

## Purpose
在 Web 端提供任务 worktree 的状态查看、diff 渲染、提交与推送能力，全部经本机 git CLI 执行并保障并发与命令注入安全。

## Requirements

### Requirement: 工作区状态查询
系统 SHALL 提供任务 worktree 的变更文件列表查询，端点为 `GET /api/v1/tasks/{id}/git/status?view=task|working|master`，`view` 缺省为 `working`，取值非法 MUST 返回 invalid_input。视图基线语义见「任务变更与未提交视图基线」与「master 对比视图」。

列表 MUST 每路径唯一一行：同一路径的已暂存与未暂存改动合并为一行，增删行数为该路径相对视图基线的净结果；条目 MUST NOT 再携带 `staged` / `unstaged` / `x` / `y` 字段。每条目字段为 `path`、`additions`、`deletions`、`isBinary`、`reviewState`（`unreviewed|reviewed|outdated`）、`committedAhead`。

增删行数 SHALL 与列表同源单次 `git diff --numstat -z --no-renames <视图基线>` 计算（与 raw 调用同参数集，逐路径可对齐），MUST NOT 将 index 与工作区两次计数后相加。变更文件数 MUST 有上限（默认 10000），超限返回明确错误而非截断。

`committedAhead` 仅 `view=task` 有意义：该路径在 merge-base 与 HEAD 之间内容不同即为 true；`view=working` 与 `view=master` MUST 为 false 或省略。该字段的计算允许每次刷新额外一次 `git diff --raw -z <mergeBase> <HEAD>` 调用，是唯一例外（见「git 变更列表性能约束」）。

未跟踪（untracked）文件照常并入列表，与其他路径同样每路径一行，不区分独立分组。

未跟踪（untracked）文件的行数统计 SHALL 按文件实际行数计入 additions（deletions=0）：行计数语义与 git 一致（`count('\n')`，末行无换行符时 +1）；所有 regular file MUST 始终执行二进制嗅探（前 8000 字节含 NUL → 标记 IsBinary 且不计行），嗅探不受行计数预算约束；非 regular file（symlink/fifo 等）MUST 跳过；行计数读取受容量保护——单文件超过 16MB 或全部 untracked 文本读取累计超过 64MB（按实际读取字节计）时 MUST 跳过相应文件的行计数（additions 保持 0，IsBinary 仍正确标记，视为容量保护而非失败）；文件读取 IO 错误 MUST 返回明确错误（含文件路径与操作上下文），MUST NOT 静默置零；唯一例外：status 快照后文件被并发删除（ENOENT）属正常竞态，MUST 跳过该文件计数且不视为错误（代码中须注释区分 ENOENT 竞态跳过与其他 IO 错误）。

#### Scenario: 查看任务改动
- **WHEN** 用户在任务的 git 面板请求状态
- **THEN** 系统返回文件级状态列表与增删行数（默认 `working` 视图，每路径一行）

#### Scenario: 未跟踪新文件显示行数
- **WHEN** worktree 中新增一个 100 行的未跟踪文本文件
- **THEN** 状态列表中该文件 additions=100、deletions=0

#### Scenario: 未跟踪二进制文件
- **WHEN** worktree 中新增一个未跟踪的二进制文件
- **THEN** 该文件标记 IsBinary，不计入行数统计

#### Scenario: 非法 view 取值
- **WHEN** 请求 `view` 取值不在 `task|working|master` 之内（非空）
- **THEN** 系统返回 invalid_input，且未执行任何 git 命令

### Requirement: 文件 diff 查看
系统 SHALL 提供任务 worktree 单文件的两侧版本内容查询，供前端 CodeMirror merge 视图渲染。端点为 `GET /api/v1/tasks/{id}/git/diff?path=<p>&scope=task|working|master`；响应承载旧侧内容、新侧内容、两侧存在性标记、两侧 git mode、二进制标记与截断标记。`ref` 与 `untracked` 查询参数已废除：服务端 MUST NOT 将其作为输入参与任何判定。

内容来源语义（唯一判定，由 `scope` 决定）：
- 新侧恒为工作区侧内容（三个 scope 一致）。
- 旧侧 treeish：`scope=task` → 视图基线 merge-base（降级规则见「任务变更与未提交视图基线」）；`scope=working` → HEAD（unborn 时为空树）；`scope=master` → master 基线 tip（基线不可解析 → invalid_state）。旧侧 MUST NOT 读取 git index。
- 旧侧存在性探测 MUST 对 treeish 使用 `:(literal)` pathspec 包裹 path 并逐条核对返回记录：仅记录路径与请求 path 精确相等的条目参与判定——regular blob（mode 100644/100755）→ 存在，内容为该 blob；symlink（mode 120000）→ 存在，内容为该 blob（符号链接目标文本）；gitlink（mode 160000）→ 存在，内容为该记录的 commit OID 文本；tree 等其他类型 → 存在性=false。path 不存在于该 treeish → 旧侧存在性=false（正常结果，非错误）。blob 内容读取 MUST 以探测取得的 blob OID 为读取对象，MUST NOT 以 `<treeish>:<path>` 形式二次拼路径读取。旧侧 mode MUST 取自探测记录。
- 新侧（工作区）：path 防御校验（拒绝绝对路径、`..` 逃逸、NUL → invalid_input）；以 `Lstat` 判定类型——ENOENT（含并发删除竞态）→ 新侧存在性=false；regular file → 候选读取对象，执行禁锢校验（resolve 后的真实路径 MUST 仍位于 worktree 根内，越界 → invalid_input）后有界读取，mode 依 owner 执行位（0100）为 100644/100755；symlink → 存在，内容为 `Readlink` 目标文本（读取链接文本而非跟随；MUST 先校验该链接的 resolved parent 位于 worktree 根内，越界 → invalid_input；链接目标本身不受禁锢），mode=120000；directory → 按 gitlink 工作区侧处理：MUST 先校验 resolved 路径位于 worktree 根内（越界 → invalid_input）再执行任何 git 命令；存在，以 `git -C <path> rev-parse --show-toplevel` 的输出仅去除行尾换行后与目标目录做 canonical（EvalSymlinks）比较，MUST NOT 整体 TrimSpace；真实未初始化子模块会向上发现父仓库，MUST 视为未初始化——不一致或失败 → 内容为空字符串；一致 → 内容为 `git -C <path> rev-parse HEAD` 的 commit OID 文本，并以 `git -C <path> status --porcelain` 非空判定 dirty，dirty 时内容 MUST 以 `-dirty` 后缀标记；dirty 探测执行失败 → git_error 并透传 stderr，MUST NOT 静默按 clean 处理；mode=160000；其他非 regular 类型 → 新侧存在性=false。
- 任一侧存在性=false 时该侧内容与 mode MUST 为空字符串，前端按全部新增/全部删除渲染。

调用约定：`path` MUST 非空（空 path → invalid_input）；`scope` 缺失或不在 `task|working|master` → invalid_input。路径词法校验与 scope 校验 MUST 在任何 git 命令与文件读取之前完成。执行顺序 MUST 为：词法校验 → 视图基线解析（含 master 可用性）→ 旧侧读取 → 新侧读取，多源同时失败时返回首个失败。

容量与二进制：
- 单侧内容处理管线 MUST 为唯一顺序：原始字节读取 → NUL 二进制嗅探 → UTF-8 规范化（`strings.ToValidUTF8`，非法序列替换为 U+FFFD）→ 规范化结果按 UTF-8 rune 边界限制至 524288 bytes。`truncated=true` 当且仅当原始读取超出读取上限**或**规范化结果因上限被裁短（替换扩张导致的裁短同样置位）；truncated 时该侧返回规范化后的有界前缀。
- 二进制判定 MUST 对两侧各自执行（原始内容前 8000 字节含 NUL，与 status 行计数嗅探同一口径）；任一侧为二进制 → isBinary=true 且两侧内容 MUST 为空；truncated 仅表示容量裁短，MUST NOT 兼任二进制含义。
- 响应八字段（oldContent/newContent/oldExists/newExists/oldMode/newMode/isBinary/truncated）MUST 始终全部返回。派生规则唯一：`isBinary` = 任一侧二进制（mode 为 120000/160000 的侧 MUST NOT 参与二进制嗅探）；`truncated` = 任一侧被裁短；二进制清空两侧内容但 MUST NOT 改变 `truncated` 取值。响应内容为 UTF-8 文本契约，MUST NOT 承诺字节级 round-trip。
- 前端渲染优先级与 mode 横幅、截断横幅的展示规则见「diff 视图渲染」，与本端点派生字段保持一致。

错误映射（唯一）：词法非法（path 为空/越界/含 NUL、scope 非法）→ invalid_input；候选 regular file 的真实路径逃逸 → invalid_input；scope=master 且 master 基线不可解析 → invalid_state（文案「仓库无 master/main 分支」）；视图基线解析或旧侧 git 执行失败 → git_error 并透传 stderr；新侧非 ENOENT 的 IO 错误 → internal（消息含相对 path 与操作名）；ENOENT 竞态与其他非 regular 类型（fifo/socket 等）→ 新侧存在性=false（正常结果）；子模块 rev-parse 失败或 toplevel 校验不一致 → 新侧存在性=true、内容为空、mode=160000（正常结果，非错误）；子模块 dirty 探测（status --porcelain）执行失败 → git_error 并透传 stderr。端点本身不因 index 冲突状态返回专门错误（未解决冲突的拒绝仅由撤销端点执行，见「单文件撤销」）。该端点为只读操作，MUST NOT 修改 git index 或工作区，MUST NOT 进入 repo 写锁。执行期间持任务锁，与生命周期操作冲突时返回 409。

#### Scenario: 查看修改文件 diff
- **WHEN** 用户在 `scope=task` 视图选择某个已修改文件
- **THEN** 旧侧为 merge-base 版本、新侧为工作区内容，两侧存在性=true，前端渲染 merge 对比视图

#### Scenario: 查看未提交中的已暂存与未暂存文件
- **WHEN** 用户在 `scope=working` 视图选择某个同时存在已暂存与未暂存改动的文件
- **THEN** 旧侧为 HEAD 版本、新侧为工作区内容（不以 index 为旧侧），前端渲染 HEAD 相对工作区的完整差异

#### Scenario: 查看未跟踪新文件 diff
- **WHEN** 用户选择一个未跟踪新文件（不在 HEAD 与 merge-base 中）
- **THEN** 旧侧存在性=false、内容为空，新侧为文件全文，前端渲染为全部新增行视图，且 git index 未被修改

#### Scenario: 查看空的新文件
- **WHEN** 用户选择未跟踪的空文件
- **THEN** 旧侧存在性=false，新侧存在性=true 且内容为空，前端正常展示空文件状态

#### Scenario: 查看已删除文件 diff
- **WHEN** 用户选择的文件已在工作区删除
- **THEN** 新侧存在性=false、内容为空，旧侧为对应视图基线版本内容，前端渲染为全部删除行视图

#### Scenario: 查看冲突中的文件
- **WHEN** 用户选择的文件处于未解决冲突（unmerged）状态
- **THEN** 端点按视图基线旧侧与工作区新侧正常返回两侧内容，不因 index 冲突状态返回 invalid_state（冲突拒绝仅由撤销端点执行）

#### Scenario: 查看 master 对比文件 diff
- **WHEN** 用户在 `scope=master` 视图选择文件且 master 基线可解析
- **THEN** 旧侧为 master 基线 tip 版本、新侧为工作区内容

#### Scenario: master 基线不可用
- **WHEN** 用户请求 `scope=master` 且仓库无 origin/master、master、origin/main、main 任一分支
- **THEN** 系统返回 invalid_state，文案「仓库无 master/main 分支」

#### Scenario: 非法参数组合
- **WHEN** 请求的 scope 缺失或非法，或 path 为空，或 path 含绝对路径 / `..` 逃逸 / NUL
- **THEN** 系统返回 invalid_input 错误，且未执行任何 git 命令或文件读取

#### Scenario: 超大文件
- **WHEN** 文件任一侧内容超过 524288 bytes
- **THEN** 该侧返回规范化后的有界前缀并标记 truncated=true，前端显示截断提示，不冻结浏览器

#### Scenario: 非法 UTF-8 替换扩张裁短
- **WHEN** 文件原始读取未超上限，但非法 UTF-8 序列替换为 U+FFFD 后规范化结果超过 524288 bytes
- **THEN** 规范化结果按 rune 边界裁短并标记 truncated=true

#### Scenario: 二进制文件
- **WHEN** 文件任一侧为二进制
- **THEN** 系统返回 isBinary=true 且两侧内容为空，前端显示二进制不支持标记

#### Scenario: 权限位变更
- **WHEN** 文件仅 mode 发生变化（如 100644→100755），内容相同
- **THEN** 两侧内容与存在性正常返回、mode 不同，前端显示权限/类型变更横幅，MUST NOT 显示「无变更」

#### Scenario: 符号链接目标变更
- **WHEN** 符号链接（mode 120000）的目标路径发生变化
- **THEN** 两侧内容为链接目标文本（旧侧取 blob、新侧取 Readlink），前端以 merge 视图渲染目标差异

#### Scenario: 子模块（gitlink）变更
- **WHEN** 子模块（mode 160000）的 commit OID 发生变化（含工作区 dirty 产生的 `-dirty` 后缀变化）
- **THEN** 两侧内容为各自 commit OID 文本（新侧 dirty 时带 `-dirty` 后缀），前端显示子模块变更提示而非 merge 视图，MUST NOT 落入「不存在/无变更」

### Requirement: diff 视图渲染
diff 视图 SHALL 使用 CodeMirror 6 merge 组件渲染文件两侧版本内容；markdown 文件（扩展名 `.md` / `.markdown`）例外——可按「markdown 渲染预览」需求以只读渲染预览替代 merge 视图。视图 SHALL 具有查看与编辑两种模式，默认查看模式；查看模式下视图为只读，编辑模式行为见「diff 文件直接编辑」。视图 SHALL 支持单列（unified）与并排（side-by-side）两种形态且用户 MUST 可切换（作用于源码模式）；首次打开的默认形态按视口唯一确定：>1024px MUST 默认并排，≤1024px MUST 默认单列；用户手动选择 MUST 跨文件切换与视口变化保留，直至当前 Git 面板会话结束（不持久化）。代码行默认 MUST NOT 折行，超出视口宽度的长行横向滚动；视图 SHALL 提供「换行」切换控件（作用于源码模式），用户 MUST 可在横向滚动与自动折行之间切换，两种形态（单列/并排）均 MUST 生效；换行选择的保留规则与形态切换一致（跨文件切换与视口变化保留，Git 面板会话结束丢弃，不持久化）。行号范围唯一：并排形态两侧 MUST 各显示本侧行号；单列形态 MUST 显示当前文档行号，删除块 SHALL NOT 要求展示旧侧行号。视图 MUST 仅以 `\n` 为行分隔符（`\r` 保留为文档字符），仅换行符风格差异（如 CRLF↔LF）MUST 仍呈现为可见差异而非「无变更」。系统 SHALL 按文件扩展名加载对应语法高亮，语言包 MUST 按需懒加载；未识别的扩展名 MUST 降级为纯文本渲染而非报错。旧侧存在性=false 时 MUST 渲染为全部新增视图；新侧存在性=false 时 MUST 渲染为全部删除视图；两侧存在性均为 false 时 MUST 展示「文件已不存在」状态；任一侧 mode=160000 时 MUST 展示子模块变更提示（含两侧 OID 文本），MUST NOT 渲染 merge 视图或落入「不存在/无变更」；至少一侧存在、两侧内容均为空且（两侧均存在时 mode 相同）时 MUST 展示空文件状态；两侧均存在、内容与 mode 均相同且 truncated=false 时 MUST 展示「无变更」状态而非空 merge 视图；两侧均存在且 mode 不同时 MUST 显示权限/类型变更横幅（内容相同但 mode 不同 MUST NOT 显示「无变更」）；两侧均存在、truncated=true 且返回的有界前缀相同时 MUST NOT 展示「无变更」（真实尾部可能不同），MUST 展示「截断范围内无可见差异」并显示截断横幅。渲染优先级 MUST 与「文件 diff 查看」的派生规则一致。isBinary=true 时 MUST NOT 渲染 merge 视图，MUST 显示二进制不支持提示；truncated=true 时 MUST 显示截断提示横幅。diff 渲染 MUST NOT 使用 `dangerouslySetInnerHTML`。

#### Scenario: 切换 diff 形态
- **WHEN** 用户在源码模式下点击形态切换控件
- **THEN** 视图在单列与并排之间切换，diff 内容与可读性保持正常

#### Scenario: 窄屏默认单列
- **WHEN** 用户在视口宽度 ≤1024px 下打开文件 diff
- **THEN** 视图默认单列形态，且仍允许手动切换为并排

#### Scenario: 语法高亮渲染
- **WHEN** 用户打开已知扩展名（如 .go）文件的 diff
- **THEN** 代码按对应语言语法高亮，增删区域标记叠加生效

#### Scenario: 未识别文件类型
- **WHEN** 用户打开无已知扩展名文件的 diff
- **THEN** 视图按纯文本渲染，无报错

#### Scenario: 长行横向滚动
- **WHEN** 默认（未开启换行）状态下 diff 包含超视口宽度的长代码行，用户横向滚动
- **THEN** 行不折行，行号与代码行保持逐行对齐，无错位

#### Scenario: 切换换行展示
- **WHEN** 用户在源码模式下点击「换行」切换控件
- **THEN** 长代码行在当前形态（单列或并排）下自动折行展示，再次点击恢复横向滚动；切换查看其他文件或调整视口后选择保留

#### Scenario: 宽屏默认并排
- **WHEN** 用户在视口宽度 >1024px 下首次打开文件 diff
- **THEN** 视图默认并排形态，且仍允许手动切换为单列

#### Scenario: 用户形态选择保留
- **WHEN** 用户手动切换形态后，切换查看其他文件或调整视口宽度
- **THEN** 视图保持用户所选形态，直至 Git 面板会话结束

#### Scenario: 仅换行符差异可见
- **WHEN** 文件仅换行符风格发生变化（CRLF↔LF 或末尾换行变化）
- **THEN** 视图呈现可见差异，不显示「无变更」

#### Scenario: 两侧内容相同
- **WHEN** 两侧均存在、内容与 mode 均相同且 truncated=false
- **THEN** 视图显示「无变更」状态而非空 merge 视图

#### Scenario: 截断前缀相同
- **WHEN** 两侧均存在、返回的有界前缀相同但 truncated=true
- **THEN** 视图显示「截断范围内无可见差异」与截断横幅，MUST NOT 显示「无变更」

#### Scenario: 双侧不存在
- **WHEN** 两侧存在性均为 false（如查询期间文件被并发删除）
- **THEN** 视图显示「文件已不存在」状态

#### Scenario: 内容为空的已删除文件
- **WHEN** 用户选择工作区已删除且旧侧内容为空的文件（oldExists=true、newExists=false、两侧内容均为空）
- **THEN** 视图展示空文件状态（至少一侧存在、两侧内容均为空），不显示「无变更」

#### Scenario: 默认查看模式只读
- **WHEN** 用户打开文件 diff 且未显式进入编辑模式
- **THEN** 视图为查看模式，内容只读

### Requirement: markdown 渲染预览
对扩展名为 `.md` / `.markdown`（判定口径与语法高亮语言选择一致，复用同一扩展名提取规则）且处于 merge 渲染状态的 diff，系统 SHALL 在查看模式的工具栏提供「预览」开关，默认处于源码模式。开启预览后，视图 MUST 以只读渲染预览替代 CodeMirror merge 视图：两侧均存在时左右两栏分别渲染旧侧与新侧的完整返回内容（双侧等宽并分别标注「旧侧/新侧」），单侧存在（纯新增/纯删除）时仅渲染存在的一侧且该侧占满宽度。渲染 MUST 遵循 GFM（GitHub Flavored Markdown）语义，表格、任务列表、删除线、自动链接 MUST 正确渲染；渲染 MUST NOT 使用 `dangerouslySetInnerHTML`，markdown 源中的原始 HTML MUST NOT 被渲染。预览模式 MUST NOT 提供渲染级的行/段落差异高亮。预览选择 MUST NOT 跨文件切换保留、MUST NOT 持久化；切换文件后 MUST 回到源码模式。非 merge 渲染状态（二进制、子模块、文件已不存在、空文件、无变更、截断范围内无可见差异）MUST NOT 提供预览开关；truncated=true 的 diff MUST NOT 提供预览开关（即使派生状态为 merge）。URL 与外部请求策略：仅绝对 `http(s)` URL 有效——图片仅绝对 `http(s)` 可加载且使用 `loading="lazy"`，其他图片只显示 alt/占位且不得产生 `src`；链接仅绝对 `http(s)` 可点击并使用 `target="_blank"` + `rel="noopener noreferrer"`，相对路径、锚点、`mailto:` 等其他链接仅显示文本、不导航。外部图片请求仅在进入预览并挂载图片后发生；源码模式 MUST NOT 因 markdown 内容中的 URL 发起任何外部资源请求（应用自身的 API 请求与语言包 chunk 动态加载属既有行为，不在此限）。URL 策略检查 MUST 作用于渲染交付的最终 href/src 值（而非 markdown 原文目标）：以无 base 的 URL 解析判定协议，仅 http/https 协议通过；URL 缺失、为空或解析抛异常时 MUST 判定为不合格，判定函数 MUST NOT 向外抛错；www 前缀自动链接经 GFM 产出 http:// href，MUST 判定通过并可点击；邮箱自动链接产出 mailto: href，MUST 降级为纯文本；不合格链接 MUST 将整个后代树降级为纯文本等价物（其中图片显示 alt），任何后代 MUST NOT 导航或发起资源请求；不合格或加载失败的图片 MUST 统一渲染固定占位并显示 alt，MUST NOT 保留 img/src；图片加载失败状态 MUST 按最终 src 隔离，src 或内容变化后 MUST 允许重新加载。预览模式为只读，且满足状态不变量：预览模式 ⇒ 查看模式且无编辑会话（不存在「编辑中预览」状态）。预览模式下 MUST NOT 提供编辑入口、MUST NOT 提供源码行级批注手势、MUST NOT 展示源码行级批注标记；预览模式 SHALL 提供块级批注能力（行为契约见 diff-annotations「markdown 预览块级批注」需求）；编辑模式下 MUST NOT 提供预览开关。显式进入编辑与编辑偏好驱动的自动进入编辑 MUST 同时满足：非预览状态、merge 渲染状态、编辑门禁成立、资格为可编辑且持有有效编辑基线。预览期间完成的编辑资格预取 MUST NOT 触发进入编辑；diff 在同一视图内刷新后若编辑门禁或 merge 状态不再成立，MUST 作废缓存的资格结果与编辑基线；切回源码后若编辑偏好与资格仍成立，自动进入编辑恢复正常。进入预览 MUST 同时关闭未提交的批注草稿并清除跨侧选区提示，且 MUST NOT 清除编辑模式偏好；源码模式的批注瞬态 UI（草稿、候选高亮、跨侧选区提示）MUST 仅在非预览激活时显示；预览模式的块级批注草稿与块级徽章按 diff-annotations「markdown 预览块级批注」需求显示。预览模式不随单列/并排形态切换改变布局语义；预览态工具栏 MUST 仅保留「预览」开关，MUST NOT 显示单列/并排/换行控件；退出预览 MUST 恢复进入预览前的形态与换行偏好。预览模式 MUST 隐藏全部编辑相关控件与资格提示（含禁用编辑入口、资格检查中、重试、资格拒绝原因与进入编辑失败提示），编辑资格预取 MUST 继续在后台运行，退出预览后按当前资格恢复显示。预览资格谓词 canPreview = isMarkdown && state.kind === 'merge' && !diff.truncated && editPhase === 'view'；渲染激活谓词 previewActive = preview && canPreview。「预览」开关的出现条件 MUST 为 canPreview；开关的 aria-pressed、实际渲染分支、编辑器创建短路及相应 effect 依赖 MUST 使用 previewActive。diff 在同一视图内刷新（如同文件内容再拉取）导致资格失效时，视图 MUST 立即按源码/既有派生状态渲染并退出预览，后续资格恢复 MUST NOT 自动重进预览。权限/类型变更横幅在预览模式 MUST 照常显示（truncated=true 不得进入预览，截断横幅无预览态）。每侧预览 MUST 独立失败隔离：单侧渲染失败仅替换该侧为固定提示「渲染失败，请切回源码」，另一侧继续正常显示；切回源码再进入预览、切换文件或该侧内容变化时 MUST 重置并重试渲染。图片等网络加载失败不属于渲染失败，MUST 按固定占位与 alt 降级。任何渲染失败 MUST NOT 呈现空白视图。

#### Scenario: markdown 文件进入渲染预览
- **WHEN** 用户查看 `.md` 文件的 merge 状态 diff，点击查看模式工具栏的「预览」开关
- **THEN** 视图以左右两栏分别渲染旧侧与新侧内容的 GFM 效果（表格、任务列表、删除线、自动链接正确呈现），不渲染 merge 视图

#### Scenario: 预览模式只读
- **WHEN** diff 处于预览模式
- **THEN** 视图不提供编辑入口与源码行级批注手势，不展示源码行级批注标记（块级批注入口与徽章按 diff-annotations「markdown 预览块级批注」需求提供）

#### Scenario: 编辑与预览入口互斥
- **WHEN** diff 处于编辑模式，或 diff 处于预览模式
- **THEN** 编辑模式下不出现预览开关，预览模式下不出现编辑入口

#### Scenario: 预览中资格预取完成不进入编辑
- **WHEN** 用户已开启编辑模式偏好，在编辑资格预取在途期间进入预览，随后预取完成且结果为可编辑
- **THEN** 视图保持预览模式，不自动进入编辑；切回源码后资格与偏好仍成立时可正常进入编辑

#### Scenario: 单侧存在的 markdown 预览
- **WHEN** 用户预览一个纯新增（或纯删除）的 markdown 文件
- **THEN** 仅渲染存在的一侧（新增渲染新侧，删除渲染旧侧），该侧占满宽度

#### Scenario: 非 markdown 文件无预览开关
- **WHEN** 用户查看非 `.md` / `.markdown` 扩展名文件的 diff
- **THEN** 工具栏不出现预览开关，视图行为与既有源码模式一致

#### Scenario: 非 merge 状态无预览开关
- **WHEN** markdown 文件 diff 处于二进制、子模块、文件已不存在、空文件、无变更或截断范围内无可见差异状态
- **THEN** 不出现预览开关，维持既有状态提示

#### Scenario: 截断文件无预览开关
- **WHEN** markdown 文件 diff 的 truncated=true（无论派生状态是否为 merge）
- **THEN** 不出现预览开关，视图保持 canonical 源码状态与截断横幅；若派生状态为 merge，则显示源码 merge 视图

#### Scenario: 预览中资格失效退出预览
- **WHEN** 用户处于预览模式，diff 在同一视图内刷新后资格失效（如变为 truncated=true）
- **THEN** 视图立即按源码/既有派生状态渲染并退出预览；后续资格恢复时不自动重进预览

#### Scenario: 预览不跨文件保留
- **WHEN** 用户在预览模式下切换查看其他文件
- **THEN** 新文件 diff 回到源码模式

#### Scenario: 切回源码保留形态选择
- **WHEN** 用户从预览模式切回源码模式
- **THEN** 视图按用户原有的单列/并排形态与换行选择渲染 merge 视图

#### Scenario: 预览态工具栏仅保留预览开关
- **WHEN** diff 处于预览模式
- **THEN** 工具栏仅显示「预览」开关，不显示单列/并排/换行控件及编辑相关控件与资格提示；退出预览后恢复进入预览前的形态与换行偏好

#### Scenario: 自动链接 URL 判定
- **WHEN** 预览内容包含 www 前缀自动链接（如 www.example.com）与邮箱自动链接
- **THEN** www 自动链接按 http:// 判定通过、可点击并以新标签页安全打开；邮箱自动链接降级为纯文本、不导航

#### Scenario: markdown 中的原始 HTML 不渲染
- **WHEN** 预览的 markdown 内容包含原始 HTML（如 `<script>` 或内联标签）
- **THEN** 原始 HTML 不被渲染注入，视图无脚本执行风险

#### Scenario: 图片与链接 URL 策略
- **WHEN** 预览内容包含绝对 http(s) 图片、相对路径图片、绝对 http(s) 链接、相对路径或 mailto 链接
- **THEN** 绝对 http(s) 图片以 lazy loading 加载；相对路径图片仅显示 alt/占位且不产生 src 请求；绝对 http(s) 链接可点击并以新标签页安全打开；相对路径与 mailto 等链接仅显示文本、不导航

#### Scenario: 源码模式无外部请求
- **WHEN** markdown diff 处于源码模式（从未进入预览）
- **THEN** 视图不因 markdown 内容中的 URL 发起任何外部资源请求

#### Scenario: 单侧渲染失败隔离
- **WHEN** 预览模式下一侧内容渲染失败（解析异常）
- **THEN** 仅该侧替换为「渲染失败，请切回源码」提示，另一侧继续正常显示；切回源码再进入预览、切换文件或该侧内容变化后重试渲染

#### Scenario: 非法 URL 降级不抛错
- **WHEN** 预览内容包含空 URL、相对路径或解析抛异常的链接/图片
- **THEN** 判定为不合格且判定函数不向外抛错：链接仅显示文本，图片显示固定占位与 alt，整侧预览正常渲染不失败

#### Scenario: 图片加载失败按 src 隔离可重试
- **WHEN** 预览中的图片网络加载失败
- **THEN** 该图片按固定占位与 alt 降级显示，不触发渲染失败提示；该图片的 src 变化或内容更新后允许重新加载

#### Scenario: 编辑门禁失效不进入编辑
- **WHEN** 预览期间编辑资格预取完成且结果为可编辑，随后 diff 在同一视图内刷新使编辑门禁或 merge 状态不再成立
- **THEN** 视图不进入编辑模式，缓存的资格结果与编辑基线作废

#### Scenario: 进入预览清除批注瞬态 UI
- **WHEN** 查看模式存在跨侧选区提示或未提交的批注草稿，用户进入预览
- **THEN** 草稿关闭且跨侧选区提示清除，预览中不显示任何源码模式批注瞬态 UI

#### Scenario: 预览模式横幅保持
- **WHEN** markdown diff 两侧 mode 不同（权限/类型变更），用户进入预览模式
- **THEN** 权限/类型变更横幅照常显示

### Requirement: diff 文件直接编辑
diff 视图 SHALL 提供查看与编辑两种模式，默认查看模式；编辑模式 MUST 由用户显式进入。编辑模式下用户 MUST 可直接修改新侧（工作区）内容；修改 SHALL 实时生效（无保存按钮、无脏状态概念），写回工作区文件。查看模式承担批注手势；编辑模式 MUST NOT 提供批注手势。

编辑能力 SHALL 仅对满足编辑读取契约的文件开放：服务端对文件做可编辑判定（regular file、有界大小、有效 UTF-8、换行风格统一为 LF 或 CRLF），并向客户端返回内容、检测出的换行风格与 BOM 有无指示；判定不通过的文件 MUST NOT 提供编辑入口，并显示明确原因。

写回保真：写回 MUST 按编辑会话冻结的换行风格（首次编辑读取检测值，CRLF 文件保持 CRLF）重建换行，并保持原文件的 BOM 有无与**完整权限位（含 setuid/setgid/sticky 特殊位，一个 bit 都不变）**；末尾换行状态以用户编辑内容为准（属可编辑内容，未触碰时自然保持原值）；MUST NOT 引入用户编辑之外的换行风格、编码或权限变化。写回请求内容 MUST 仅以 `\n` 为换行字符，含任何 `\r` 时 MUST 拒绝写回并返回 invalid_input（由编辑读取契约保证客户端提交的内容天然满足）。

冲突保护：写回 MUST 携带加载时的内容校验基线；写回时若文件相对基线已在外部变化（内容、权限 mode 或换行风格，如 agent 会话修改），系统 MUST 在写盘生效前（含临时文件写入后、原子 rename 前的最终复检）拒绝写回、保留用户编辑器内容并提示冲突，MUST NOT 静默覆盖外部修改或丢弃用户内容。最终复检与 rename 之间的极小残余窗口为已接受的残留风险。

agent 会话忙时 MUST 仍允许进入编辑模式，但编辑区 MUST 显示醒目警告横幅（提示 agent 正在修改代码、保存可能冲突被拒）。

#### Scenario: 进入编辑模式并修改
- **WHEN** 用户在查看模式下显式进入编辑模式并修改新侧内容
- **THEN** 修改实时写回工作区文件，diff 随之反映最新改动

#### Scenario: 写回保真
- **WHEN** 用户对 CRLF 换行的文件做局部编辑
- **THEN** 写回后文件保持 CRLF 风格与 BOM 状态，仅用户编辑的内容（含末尾换行，若用户改动）发生变化

#### Scenario: 外部变化拒绝覆盖
- **WHEN** diff 加载后文件被外部修改，用户编辑触发写回
- **THEN** 系统拒绝写回、保留用户编辑器内容并提示冲突，外部修改未被覆盖（最终复检与 rename 之间的极小残余窗口除外，为已接受的残留风险）

#### Scenario: 保存结果未知的恢复确认
- **WHEN** 写回请求因网络或服务内部错误导致结果未知（写可能已生效）
- **THEN** 客户端重新读取该文件：返回内容与该请求实际发送的内容相等、BOM 有无与编辑会话冻结值相等、（发送内容含换行时）换行风格与冻结值相等、权限 mode 与首次编辑读取值相等——全部相等才视为保存成功并采用新校验基线，任一不一致则保持冲突阻塞态；两种分支均不丢弃用户编辑器内容

#### Scenario: busy 时编辑带警告
- **WHEN** agent 会话正在执行任务时用户进入编辑模式
- **THEN** 编辑模式可用，编辑区显示醒目警告横幅

#### Scenario: 非 UTF-8 文件不可编辑
- **WHEN** 用户查看的文件不是有效 UTF-8 或换行风格混杂（含仅 CR 换行）
- **THEN** 系统不提供编辑模式入口，并显示明确原因

#### Scenario: 只读文件不可编辑
- **WHEN** 用户查看的文件无 owner 写位（如 mode 0444）
- **THEN** 系统不提供编辑模式入口，并显示明确原因

#### Scenario: 无换行文件可编辑
- **WHEN** 用户查看的文件内容不含任何换行符（单行文件）
- **THEN** 该文件按 LF 风格判定为可编辑，编辑模式入口正常提供

### Requirement: 编辑的特殊文件边界
编辑模式 SHALL 仅对满足全部条件的文件可用：渲染了 merge 视图、新侧存在、非 binary、非 truncated、新侧为 regular file（非 symlink/gitlink）、内容满足编辑读取契约（有效 UTF-8 且换行风格统一）、**文件带 owner 写位**。binary、truncated、gitlink、symlink、新侧不存在、非 UTF-8、换行风格混杂或**只读（无 owner 写位）**的文件 MUST NOT 提供编辑模式入口。

#### Scenario: 截断文件不可编辑
- **WHEN** 用户查看 truncated=true 的文件
- **THEN** 系统不提供编辑模式入口

#### Scenario: 符号链接不可编辑
- **WHEN** 用户查看 symlink（mode 120000）文件的 diff
- **THEN** 系统不提供编辑模式入口

#### Scenario: 已删除文件不可编辑
- **WHEN** 用户查看新侧不存在的已删除文件
- **THEN** 系统不提供编辑模式入口

### Requirement: 编辑还原入口
编辑模式下系统 SHALL 提供「还原」入口，将文件内容恢复为用户本次编辑会话开始前的内容快照。还原 MUST 经用户明确确认后执行。还原仅回退本次编辑会话内用户产生的改动，MUST NOT 影响该文件在编辑会话开始前已存在的改动。还原写回 MUST 遵守与「diff 文件直接编辑」相同的写回保真与冲突保护约束。

#### Scenario: 还原编辑会话改动
- **WHEN** 用户在编辑会话中做了若干修改后，确认执行还原
- **THEN** 文件恢复为编辑会话开始前的内容，编辑会话开始前的既有改动不受影响

#### Scenario: 还原需确认
- **WHEN** 用户点击还原入口
- **THEN** 系统先请求用户明确确认，确认前不执行还原

### Requirement: 提交改动
系统 SHALL 保留 `POST /api/v1/tasks/{id}/git/commit` 后端端点，作为低频兜底、人类门控的提交能力：请求体为 `{"message": "...", "paths": [...]}`，`paths` 为空表示提交全部改动。该端点 MUST 使用本机 git CLI 执行，保持与用户环境一致（含 hooks、签名）。前端 git 面板 MUST NOT 暴露 commit 入口（无行首 commit checkbox、无 commit 输入框、无提交按钮）；agent 侧提交由「人类改动明细与同步给 AI」中的「通知 AI 提交」收尾条触发 submission 完成。

#### Scenario: 提交全部改动
- **WHEN** 调用方以非空 message 调用 commit 端点且 paths 为空
- **THEN** 系统在 worktree 中执行 stage + commit 并返回结果

#### Scenario: commit hook 失败
- **WHEN** commit 被 git hook 拒绝
- **THEN** 系统将 git 的错误输出原样返回给调用方

#### Scenario: 前端无 commit 入口
- **WHEN** 用户在 Git 面板查看任意视图
- **THEN** 面板不提供 commit checkbox、commit 输入框或提交按钮

### Requirement: 推送分支
系统 SHALL 支持将任务分支 push 到远端（含首次 push 时设置 upstream）。系统 MUST NOT 自动 force-push。

#### Scenario: 首次推送
- **WHEN** 用户对未推送过的任务分支执行 push
- **THEN** 系统执行 `git push -u origin <branch>` 并返回结果

#### Scenario: 推送被拒绝
- **WHEN** push 被远端拒绝（non-fast-forward 等）
- **THEN** 系统展示 git 错误，不自动采取任何补救动作

### Requirement: git 操作串行化
对同一项目仓库的 worktree 增删等仓库级写操作 SHALL 经每 repo 锁串行执行，避免并发 git 锁冲突；status/diff 等只读操作 MUST NOT 进入写队列。

#### Scenario: 并发创建任务
- **WHEN** 用户同时创建多个任务
- **THEN** worktree 创建操作排队串行执行，全部成功

### Requirement: git 执行安全约束
系统 SHALL 以固定命令白名单 + argv 数组调用 git CLI，MUST NOT 拼接 shell 字符串。分支名 MUST 经 `git check-ref-format` 校验。全部 git 命令 MUST 支持 context 取消，stdout/stderr 有界读取。

#### Scenario: 非法分支名
- **WHEN** 任务名称生成的分支名不合法
- **THEN** 创建被拒绝并提示修正任务名称

### Requirement: 纯目录项目任务的 git 操作降级
对 `kind=dir` 项目的任务，任务级 git 操作（status/diff/commit/push）SHALL 统一拒绝并返回明确错误（invalid_input，消息说明该项目为纯目录类型、非 git 仓库），MUST NOT 对任务目录执行任何 git 命令，MUST NOT 尝试探测目录内的子仓库。Web UI SHALL 对 dir 项目的任务隐藏 git 面板入口（status/diff/commit/push），不展示分支名。repo 项目 local-path 模式任务不适用本降级（见「repo 项目 local-path 模式任务的 git 能力」）。

#### Scenario: dir 任务请求 git 状态
- **WHEN** 对 `kind=dir` 项目的任务调用 git status/diff/commit/push 任一 API
- **THEN** 系统返回 invalid_input 错误，明确说明纯目录项目不支持 git 操作，且未执行任何 git 命令

#### Scenario: dir 任务的 UI 降级
- **WHEN** 用户在 Web UI 打开 dir 项目的任务
- **THEN** git 面板入口不可见，任务不显示分支名；项目列表/详情显示项目类型标识

### Requirement: 评审文件面板尺寸调整与收起

git 评审面板（`.git-panel`）的左侧文件列表面板 SHALL 支持拖拽调整宽度与收起/展开：面板右缘提供拖拽把手，拖动实时调整宽度且 MUST 约束在 [240px, 600px]（默认 340px）；提供显式收起/展开入口，收起后文件列表区域隐藏、diff 区域占满，展开后恢复收起前宽度。调整后的宽度 MUST 持久化于 localStorage（键 `ocdeck:git-side-width`）并在刷新/重新进入后恢复。窄视口（≤1024px）纵向堆叠形态下的既有布局行为 MUST NOT 被破坏。

#### Scenario: 拖拽调整文件面板宽度并持久化

- **WHEN** 用户在 git 评审面板拖拽左侧文件面板右缘调整宽度，随后刷新页面重新进入评审
- **THEN** 文件面板以调整后的宽度渲染

#### Scenario: 收起后展开恢复宽度

- **WHEN** 用户收起左侧文件面板，随后展开
- **THEN** 文件面板恢复收起前的宽度，diff 区域相应回缩

### Requirement: diff 并排分栏比例调整

side-by-side diff 视图中 old/new 两侧的边界 SHALL 支持拖拽调整分栏比例：边界处提供拖拽把手，拖动实时调整两侧编辑器宽度占比（比例 MUST 约束在 [0.2, 0.8]，默认 0.5）；调整后的比例 MUST 持久化于 localStorage（键 `ocdeck:diff-split-ratio`）并在刷新/重新进入后恢复。unified（单列）视图不受影响；切回 side-by-side 时 MUST 应用已持久化的比例。**适用范围仅两侧文件均存在的并排形态**：纯新增/纯删除 diff 的单侧坍缩布局 MUST NOT 被分栏比例覆盖（不应用比例、不显示把手、不访问比例存储），已持久化的比例 MUST 保留并在返回双侧形态时恢复。

#### Scenario: 拖拽调整分栏比例并持久化

- **WHEN** 用户在 side-by-side diff 视图拖拽 old/new 边界调整比例，随后刷新页面重新打开该 diff
- **THEN** 两侧编辑器以调整后的比例渲染

#### Scenario: 单列视图不受影响

- **WHEN** 用户切换到 unified 单列视图
- **THEN** diff 渲染为单列形态，分栏比例不生效、不被清除

### Requirement: 本地分支改名

系统 SHALL 支持将 worktree 当前检出的本地分支原子改名（`git branch -m` 语义）：改名后 worktree HEAD 自动跟随新分支名，分支 reflog 与分支级配置保留，worktree 磁盘路径与工作区内容不变。改名 MUST 在该 repo 写锁内执行（与 worktree add/remove、远端 refresh 等写操作串行）；repo 写锁由编排层以**项目公共仓库路径**获取（锁键按传入路径归一，不会自动把 worktree 路径折算为公共仓库），git 原语本身 MUST NOT 重复加锁。改名前 MUST 在写锁内完成 HEAD 身份验证：目标 worktree 的 symbolic HEAD 指向待改分支；HEAD 不匹配、detached HEAD 或 worktree 路径缺失 MUST 拒绝且零副作用。改名前 MUST 完成无副作用校验：新分支名通过 `git check-ref-format --branch` 规范校验，且目标本地分支不存在（写锁内复查，防锁外竞态）；校验失败 MUST 返回错误且零副作用。MUST NOT 对远端分支执行任何写操作。改名操作失败时 MUST 保持原分支名不变（`git branch -m` 单命令原子性保证无中间态；跨 git 与任务记录的恢复语义见 task-lifecycle spec「任务分支改名」）。

#### Scenario: worktree 检出分支改名成功

- **WHEN** 对 worktree 中检出的本地分支 `ocdeck/old` 执行改名为 `ocdeck/new`
- **THEN** 分支引用原子更名，worktree HEAD 指向 `ocdeck/new` 且提交不变，worktree 路径不变，reflog 保留

#### Scenario: 新分支名非法

- **WHEN** 改名目标分支名未通过 check-ref-format 校验
- **THEN** 返回错误，不执行任何 git 写操作，原分支名不变

#### Scenario: 新分支名已存在

- **WHEN** 改名目标分支名与既有本地分支冲突
- **THEN** 返回错误，不执行任何 git 写操作，原分支名不变

#### Scenario: 改名与写操作串行

- **WHEN** 改名请求与同 repo 的 worktree add/remove 或远端 refresh 并发到达
- **THEN** 改名在该 repo 写锁内与其他写操作串行执行，互不交错

#### Scenario: HEAD 身份不匹配拒绝

- **WHEN** 目标 worktree 的 symbolic HEAD 不指向待改分支（detached HEAD、HEAD 指向其他分支、或 worktree 路径缺失）
- **THEN** 系统拒绝改名（invalid_state），不执行任何 git 写操作，原分支名不变

### Requirement: 并排 diff 横向滚动协同

side-by-side（并排）形态下，两侧编辑区的横向滚动 SHALL 双向协同：用户横向滚动任一侧时，另一侧 MUST 同步至其最大可行横向偏移（目标偏移 = 源偏移经目标侧最大可滚动距离 clamp；两侧内容最大可滚动距离相同时即为相同偏移）。协同 MUST NOT 形成滚动回环——由同步驱动的一侧滚动 MUST NOT 再次触发反向同步；目标侧 clamp 到小于源侧的偏移时，源侧 MUST 保持用户设定偏移，MUST NOT 被目标侧 echo 回拉。同值竞态例外（显式声明）：程序性同步写入的 echo 事件与同值的用户滚动事件在技术上无法区分；若用户恰在 echo 在途期间将一侧滚至与在途 echo 相同的偏移，该次滚动允许不触发对侧同步，任一下一次滚动事件到达后 MUST 恢复同步（自愈，MUST NOT 形成持久分叉）。开启「换行」时两侧不存在横向滚动，本需求不产生行为；unified（单列）形态不适用；纯新增/纯删除 diff 的单侧坍缩布局不适用——仅一侧存在内容时该侧 MUST 可独立横向滚动，MUST NOT 被同步逻辑回拉。协同 MUST NOT 改变既有纵向滚动与变更块对齐行为；查看模式与编辑模式下行为一致。

#### Scenario: 拖动任一侧横向滚动

- **WHEN** 用户在并排形态（未开启换行）下横向滚动旧侧或新侧
- **THEN** 另一侧同步滚动至其最大可行横向偏移（源偏移经目标侧 clamp；两侧最大可滚动距离相同则为相同偏移），两侧代码列保持对齐

#### Scenario: 同步无回环振荡

- **WHEN** 用户连续快速交替拖动两侧横向滚动
- **THEN** 两侧最终收敛停住，无持续振荡或失控滚动；两侧最大可滚动距离不同时，目标侧停在其最大可行偏移，源侧保持用户偏移不被回拉

#### Scenario: 换行模式无横向协同

- **WHEN** 用户开启「换行」
- **THEN** 两侧内容自动折行、无横向滚动条，横向协同不适用

#### Scenario: 单侧 diff 不启用协同

- **WHEN** 纯新增（或纯删除）diff 处于并排形态的单侧坍缩布局，用户横向滚动存在内容的一侧
- **THEN** 该侧独立横向滚动查看长行，不被同步逻辑回拉

#### Scenario: 单列形态不适用

- **WHEN** 用户切换到 unified 单列形态
- **THEN** 横向协同不生效，视图行为与既有单列形态一致

### Requirement: diff 文件列表横向滚动

文件列表行内容（完整路径、增删统计）超出列表可用宽度时，列表 SHALL 支持横向滚动以查看完整内容，MUST NOT 仅以路径尾部截断作为唯一查看手段。横向滚动 MUST NOT 破坏列表纵向滚动与「评审文件面板尺寸调整与收起」的拖拽调宽行为。本需求对任务变更、未提交与 master 对比三视图的文件列表均生效。

#### Scenario: 长路径横向滚动

- **WHEN** 文件路径超出列表宽度
- **THEN** 用户可横向滚动查看完整路径与增删统计

#### Scenario: 调窄面板后仍可查看

- **WHEN** 用户将文件面板拖拽调窄后行内容溢出
- **THEN** 横向滚动仍可用，纵向滚动与条目点击行为正常

### Requirement: diff 文件列表 tree 模式

文件列表 SHALL 支持扁平列表与目录树两种展示形态，用户 MUST 可显式切换，默认形态为扁平列表。两种形态 SHALL 对任务变更、未提交与 master 对比三视图的文件列表均生效。

目录树形态 MUST 按路径的目录层级组织条目：目录节点 MUST 可折叠/展开；文件节点保留审阅圆圈、增删统计与点击打开 diff 的行为，与扁平形态一致；文件节点 MUST 仅展示文件名，其 `title` / `aria-label` MUST 保留完整路径（与扁平形态一致）。不含任何变更文件的目录层级 MUST NOT 出现。

节点标识与排序 MUST 确定：目录节点按目录路径唯一；每个变更路径对应唯一一个文件节点；同级节点按路径段 UTF-8 byte-wise 字典序排列。

形态选择 MUST 在 Git 面板会话内保留，会话结束（或页面刷新）后丢弃、MUST NOT 持久化。

#### Scenario: 切换目录树形态

- **WHEN** 用户切换到目录树形态
- **THEN** 文件按目录层级嵌套展示，目录可折叠/展开，文件条目行为与扁平形态一致

#### Scenario: 形态选择会话内保留

- **WHEN** 用户切换到目录树形态后切换查看不同文件或切换视图
- **THEN** 列表保持目录树形态；Git 面板会话结束（或页面刷新）后恢复默认扁平列表

### Requirement: 任务变更与未提交视图基线
系统 SHALL 以 `view`（status）与 `scope`（diff/reviewed/discard）参数区分两个基线视图，二者共用同一基线解析逻辑：
- **任务变更**（`task`）：列表与 diff 的旧侧基线为 `merge-base(base_ref, HEAD)`，新侧为工作区。
- **未提交**（`working`）：基线为 HEAD，新侧为工作区。

降级规则（`task` 视图，唯一判定）：
1. 任务 `base_ref` 为空 → 基线为 HEAD（等同未提交视图）；
2. HEAD 为 unborn（仓库无任何提交）→ 基线为空树，全部路径按新增处理（`working` 视图同理）；
3. `base_ref` 非空且无法解析 → git_error 并透传 stderr，MUST NOT 静默降级为 HEAD；
4. `base_ref` 可解析但与 HEAD 无 merge-base → 基线为 HEAD。

视图切换是纯展示切换。`task` 视图中已 commit 的改动依然在列表中（相对 merge-base 仍有差异，`committedAhead=true`），这是 review 的核心语义：agent 提交不使任务变更视图的文件消失。

#### Scenario: 任务变更基线为 merge-base
- **WHEN** 任务配置了 `base_ref` 且 base_ref 与 HEAD 存在 merge-base
- **THEN** `view=task` 的列表与 diff 旧侧以 merge-base 为基线，新侧为工作区

#### Scenario: base_ref 为空降级为 HEAD
- **WHEN** 任务无 `base_ref` 且请求 `view=task`
- **THEN** 基线为 HEAD，结果与 `view=working` 一致

#### Scenario: unborn HEAD 全部按新增
- **WHEN** 仓库无任何提交且请求 `view=working` 或 `view=task`
- **THEN** 基线为空树，所有工作区文件按新增处理

#### Scenario: base_ref 无法解析
- **WHEN** 任务 `base_ref` 非空但无法解析为 commit
- **THEN** 系统返回 git_error 并透传 stderr，不降级为 HEAD

#### Scenario: agent 提交后任务变更不消失
- **WHEN** agent 对已审文件执行 commit，使 HEAD 内容变化但 merge-base 与工作区字节不变
- **THEN** 该文件仍在 `view=task` 列表中，`committedAhead=true`，`reviewState` 保持 reviewed

### Requirement: diff 文件列表每路径一行与行布局
diff 文件列表 SHALL 以单一列表展示当前视图（任务变更、未提交、master 对比）的全部变更文件，每路径唯一一行，MUST NOT 按暂存 / 未暂存 / 未跟踪拆分为独立条目或分组。每条目行内布局为 `[审阅圆圈] [文件名] … [批注计数] [+adds/−dels]`，审阅圆圈语义见「面板审阅交互」。条目的状态信息 MUST 由审阅圆圈与可访问文本（`title` / `aria-label`）承载；文件名颜色 MUST NOT 作为唯一状态信息，且 MUST NOT 承载暂存状态语义。

条目内容布局：flat 形态 MUST 先展示文件名、随后展示目录路径（目录路径为次要视觉层级）；tree 形态文件节点 MUST 仅展示文件名。两种形态条目的 `title` / `aria-label` MUST 保留完整路径。

列表排序 MUST 确定：路径按 UTF-8 byte-wise 字典序排列（MUST NOT 使用 locale 相关比较）。点击条目打开当前视图 scope 下的单文件 diff；增删行数与二进制标记与视图数据一致。

#### Scenario: 同一路径仅一行
- **WHEN** 工作区中某文件同时存在已暂存与未暂存改动
- **THEN** 列表中该路径仅显示一行，增删行数为净结果，点击后打开当前视图 scope 的 diff

#### Scenario: 文件名优先展示
- **WHEN** 列表（扁平形态）展示位于深层目录的文件
- **THEN** 条目先展示文件名、随后展示目录路径，用户无需横向滚动即可识别文件名

#### Scenario: 排序确定
- **WHEN** 列表包含多个路径（含非 ASCII 路径）
- **THEN** 条目按路径 UTF-8 byte-wise 字典序排列，多次刷新顺序一致

### Requirement: repo 项目 local-path 模式任务的 git 能力（review 模型）
repo 项目 local-path 模式任务 SHALL 开放任务级 git 管理：status / diff / diff review / commit / push / diff 视图内文件编辑读写 / 三视图（任务变更、未提交、master 对比）。操作对象为项目目录（`worktree_path` 即项目路径）当前 checkout 的**当前分支**。`assertGitRepoTask` 门禁按 D2 有效模式放行（repo + local-path 通过），非法 kind/mode 组合仍 internal fail-closed。

三视图语义与 repo worktree 任务一致：`task` 视图的基线为 `base_ref` 的 merge-base，`base_ref` 为空时降级为 HEAD（同「任务变更与未提交视图基线」）；`working` 视图为 HEAD → 工作区；`master` 视图基线同「master 对比视图」。所有条目（含 task 视图中的已提交条目）的新侧均为项目目录工作区，编辑与批注能力统一可用。

commit SHALL 提交到当前分支 HEAD；push SHALL 为 `git push -u origin <当前分支>` 且 MUST NOT force-push。diff 视图内文件编辑读写 SHALL 经 /git/file 接线与 diffreview_fileedit.go 同一门禁放行：读（ReadRaw）与编辑写回落点均为项目目录当前 checkout。diff review 的来源 `(scope, path)` 由 UI 传入，DiffSourcePortAdapter.ReadLocked 与 worktree 任务同一门禁。

风险归属（显式契约）：操作对象是用户主仓库当前分支，改动就地生效，提交/推送/文件编辑写回直接作用于用户分支与工作区；dirty 混杂与直接修改/提交/推送主仓库的风险由用户自担（与 local 模式共享目录语义一致）。

#### Scenario: local-path 模式任务 git 操作放行且作用于项目目录
- **WHEN** 对 repo 项目 local-path 模式任务调用 git status/diff/commit/push 任一 API
- **THEN** 系统放行并在项目目录当前 checkout 上执行（`worktree_path` 即项目路径），无 base_ref 依赖；commit 落到当前分支 HEAD，push 执行 `git push -u origin <当前分支>` 且 MUST NOT force-push

#### Scenario: local-path 模式任务三视图可用
- **WHEN** repo 项目 local-path 模式任务在 GitPanel 切换任务变更、未提交或 master 对比视图
- **THEN** 各视图按上述 scope 语义返回列表与 diff；task 视图在 `base_ref` 为空时降级为 HEAD

#### Scenario: local-path 模式任务 diff review 放行
- **WHEN** repo 项目 local-path 模式任务发起 diff review（DiffSourcePortAdapter.ReadLocked 同一门禁，来源 `(scope, path)` 由 UI 传入）
- **THEN** 门禁放行，review 基于项目目录当前 checkout 的指定视图执行

#### Scenario: local-path 模式任务 diff 视图内文件编辑读写放行
- **WHEN** repo 项目 local-path 模式任务在 GitPanel diff 视图内读取（ReadRaw）或编辑写回文件（/git/file 接线，经 diffreview_fileedit.go 同一门禁）
- **THEN** 读取与写回落点均为项目目录当前 checkout（`worktree_path` 即项目路径），改动就地生效；风险由用户自担

#### Scenario: detached HEAD 边界
- **WHEN** 项目目录当前分支被外部切为 detached HEAD 后，用户查看 status 或执行 push
- **THEN** status 的分支显示留空、不阻断；push 失败并透传 git 错误，MUST NOT 伪装成功

#### Scenario: local-path 模式任务的 UI 展示
- **WHEN** 用户在 Web UI 打开 repo 项目 local-path 模式任务
- **THEN** Git tab 与 git 面板入口可见（isGitless 仅对 dir 项目成立）；工作台页头不展示任务分支名（`task.branch` 恒为空），GitPanel 内展示实时分支（status.branch）

#### Scenario: 任务行分支显示维持隐藏
- **WHEN** 用户在指挥中心或项目页查看 repo 项目 local-path 模式任务行
- **THEN** 任务行不展示分支名（维持 gitless 隐藏不变）

### Requirement: git 变更列表性能约束
status 刷新的 git 调用次数 MUST 与变更文件数、已审记录数无关（固定常数次 git 调用）。`view=task` 额外的 `committedAhead` 调用（`git diff --raw -z <mergeBase> <HEAD>`）仅在 merge-base 与 HEAD 不同时执行，是唯一允许的额外调用。

无盖章记录的路径 MUST 零指纹成本；有盖章记录的路径才计算工作区哈希，其成本有界于已审记录数。`POST /git/file` 热路径 MUST NOT 新增 git fork（人类改动记账为纯 DB upsert）。human-ops 明细生成 MUST 只发生在 submission 组装时，不进入列表或刷新路径。zlib 快照的压缩与解压 MUST 仅发生在编辑写回、撤销与 submission 组装三个时点。

status、diff、discard 执行期间 MUST 持任务锁（与生命周期操作互斥，冲突返回 409），MUST NOT 进入 repo 写锁。

#### Scenario: 列表刷新调用次数与文件数无关
- **WHEN** 100 个变更文件、其中 20 个已盖章时刷新 `view=task` 列表
- **THEN** git 调用次数为常数，与变更文件数无关；无记录路径不触发工作区哈希

#### Scenario: 编辑写回不新增 git fork
- **WHEN** 用户通过 `POST /git/file` 保存编辑
- **THEN** 人类改动记账仅执行数据库 upsert，不新增 git 子进程

### Requirement: master 对比视图
系统 SHALL 提供第三视图「master 对比」（`view=master` / `scope=master`）：基线为 master 类分支的当前 tip，two-dot 语义（`masterTip → 工作区`），随 master 移动，MUST NOT 主动 fetch。用途为 pre-merge 体检。

基线按以下优先级取第一个解析成功的 ref：
1. `refs/remotes/origin/master`
2. `refs/heads/master`
3. `refs/remotes/origin/main`
4. `refs/heads/main`

全部失败时：`view=master` 的 status 与 `scope=master` 的 diff MUST 返回 invalid_state（文案「仓库无 master/main 分支」）。status 响应 MUST 始终携带 `masterAvailable` 布尔值；可用时 MUST 同时携带 `masterRef`（如 `origin/master`）与 `masterShortOid`，供前端在头部展示实际对比基线（只读，不提供 fetch 按钮）。

master 视图语义：列表、diff、reviewed 三态与 task/working 视图同构（每路径一行，指纹基线为 masterTip blob）；`committedAhead` 恒为 false 或省略；reviewed 记录以 `scope=master` 独立存储；discard 在 master 视图 MUST 被拒绝（invalid_input），因为 two-dot 基线下的 restore 会销毁任务在 merge-base 之上的合法改动。

#### Scenario: 按优先级解析 master 基线
- **WHEN** 仓库同时存在 `origin/master` 与本地 `master`
- **THEN** master 视图基线取 `origin/master` 的 tip，头部展示 `origin/master@<短 OID>`

#### Scenario: 仅有 main 分支
- **WHEN** 仓库无 master 分支但存在 `main`
- **THEN** master 视图基线按优先级取 `origin/main` 或 `main`

#### Scenario: 无 master/main 分支
- **WHEN** 仓库中四个候选 ref 均不存在
- **THEN** status 的 `masterAvailable=false`，`view=master` 请求返回 invalid_state，前端禁用「master」分段并提示「仓库无 master/main 分支」

#### Scenario: master 视图禁止撤销
- **WHEN** 用户在 master 视图对某文件请求 discard
- **THEN** 系统返回 invalid_input，且未修改任何文件

### Requirement: reviewed 三态与内容指纹
系统 SHALL 为每个 (task, path, scope) 维护盖章记录（`diff_reviewed_files`，scope ∈ `task|working|master`，三视图互相独立）。reviewState 派生规则唯一：
- 无记录 → `unreviewed`；
- 有记录且当前指纹与盖章时指纹相等 → `reviewed`；
- 有记录且当前指纹不等 → `outdated`；
- unmerged 条目不计算指纹，`reviewState` 恒为 `unreviewed`。

内容指纹 MUST 按以下字节格式计算：`SHA256("ocdeck-diff-fp-v1" + \x00 + sideFP(old) + \x00 + sideFP(new))`，其中 `sideFP = existsFlag + \x00 + mode + \x00 + digest`。
- 旧侧 digest 为视图基线侧 blob OID 原文（task → merge-base blob，working → HEAD blob，master → masterTip blob）；基线侧不存在时 existsFlag=0。
- 新侧 digest 为工作区原始字节流式 SHA256；symlink 以链接目标文本计，gitlink 以 OID + dirty 标记计，非 regular 视为不存在。
- 工作区哈希 MUST 使用 stat 快路（dev / ino / size / mtime_ns / mode 未变则复用结果）；mtime 距当前不足 2 秒（racy）时 MUST 重算。gitlink digest 由 status 派生，零额外 fork。

盖章与取消的接口：
- `PUT /api/v1/tasks/{id}/git/reviewed` 携带 `scope`、`path`、`expectedFingerprint`。仅对当前打开条目的单一指纹比对；`expectedFingerprint` 与当前指纹不一致 MUST 返回 409，响应为标准错误信封并附带当前 `reviewState` 与 `fingerprint`。
- `DELETE /api/v1/tasks/{id}/git/reviewed?scope=&path=` 取消盖章，无指纹参数，幂等（记录不存在仍返回成功）。
- `POST /api/v1/tasks/{id}/git/reviewed/batch` 携带 `scope`、`paths`、`skipOutdated`（缺省 true）：`skipOutdated=true` 时跳过 outdated 条目；为 false 时按当前指纹盖章。
- 请求体不再接受 `base` 字段（基线由任务 `base_ref` 决定）。

#### Scenario: 盖章后为 reviewed
- **WHEN** 用户对未改动的已审文件盖章，随后再次拉取 status
- **THEN** 该路径 `reviewState=reviewed`

#### Scenario: 文件再次修改后为 outdated
- **WHEN** 已盖章文件在工作区内容或基线侧发生变化，指纹与盖章时不等
- **THEN** 该路径 `reviewState=outdated`，计入待审

#### Scenario: 指纹不匹配拒绝盖章
- **WHEN** PUT 请求的 `expectedFingerprint` 与当前指纹不一致
- **THEN** 返回 409，响应含当前 reviewState 与 fingerprint，记录不被写入

#### Scenario: 取消盖章幂等
- **WHEN** DELETE 请求的记录不存在
- **THEN** 返回成功，无副作用

#### Scenario: 批量盖章跳过 outdated
- **WHEN** batch 请求 `skipOutdated` 缺省且列表中包含 outdated 路径
- **THEN** outdated 路径被跳过，其余路径按当前指纹盖章

#### Scenario: 三视图审阅状态独立
- **WHEN** 同一文件在 task 视图已盖章，在 working 视图未盖章
- **THEN** working 视图该路径 `reviewState=unreviewed`，两视图记录互不影响

### Requirement: 单文件撤销
系统 SHALL 提供 `POST /api/v1/tasks/{id}/git/discard`，body 为 `{"path": "<p>", "scope": "task|working"}`，对单个文件执行撤销。

语义：基线侧（`task` 为 merge-base，`working` 为 HEAD）存在该路径 → mode=`restore`，将工作区文件恢复为基线版本；基线侧不存在该路径（含本就未跟踪的文件）→ mode=`delete`，删除工作区文件。`scope=master` MUST 返回 invalid_input。

校验顺序：path 词法校验（invalid_input）→ scope 校验（invalid_input）→ 任务锁 → 拒绝 unmerged 条目与 gitlink（invalid_state）→ 读取撤销前工作区快照（作为 baseline）→ 执行文件操作 → 原子记账。`agentBusy=true` MUST NOT 拒绝请求（由前端弹窗警告）。

原子记账（文件操作成功后，同一存储事务）：① upsert `diff_human_ops` 的 discard 记录（见「人类手动改动记账」）；② 删除该 (task_id, path) 在全部 scope 下的 `diff_reviewed_files` 记录；③ 删除该路径的未提交批注（在途与历史提交快照不动）。若文件操作成功而记账事务失败，系统 MUST 返回 internal 错误并提示重试；重复撤销是幂等的（restore 重写同内容，删除缺失视为成功），重试即可完成清理。

成功响应 200：`{"mode": "restore|delete", "clearedAnnotations": <int>}`。错误映射：path/scope 非法 → invalid_input；unmerged/gitlink → invalid_state；git 执行失败 → git_error 并透传 stderr；记账事务失败 → internal。

#### Scenario: tracked 文件恢复基线
- **WHEN** 对 `scope=working` 下已修改的 tracked 文件请求撤销
- **THEN** 工作区文件恢复为 HEAD 版本，响应 mode=`restore`，该路径 reviewed 记录与未提交批注被清除

#### Scenario: 未跟踪文件删除
- **WHEN** 对未跟踪新文件请求撤销
- **THEN** 工作区文件被删除，响应 mode=`delete`

#### Scenario: 已提交部分随撤销回滚
- **WHEN** 对 `scope=task` 下 HEAD 已提交改动但工作区无额外改动的文件请求撤销
- **THEN** 工作区被恢复为 merge-base 版本，即已提交部分的改动同时被回滚（确认弹窗已明示）

#### Scenario: 拒绝 unmerged 与 gitlink
- **WHEN** 对处于未解决冲突（unmerged）或子模块（gitlink）的路径请求撤销
- **THEN** 系统返回 invalid_state，且未修改任何文件

#### Scenario: 越界路径拒绝
- **WHEN** path 含 `..` 逃逸或绝对路径
- **THEN** 系统返回 invalid_input，且未执行任何 git 命令

#### Scenario: 记账失败后重试
- **WHEN** 文件已撤销但记账事务失败
- **THEN** 系统返回 internal 错误提示重试；重试撤销成功并完成记账与清理

### Requirement: 人类手动改动记账
系统 SHALL 在服务端为任务记录「上次同步给 AI 之后、人类产生的文件改动」，数据模型为 `diff_human_ops`（主键 `(task_id, path)`，`op_type ∈ edit|discard`，`discard_mode ∈ ''|restore|delete`，携带 baseline 快照（zlib）、`before_hash`、`after_hash`、`revision`、`first_at`、`updated_at`）。

记账折叠规则（写语义）：
- `POST /git/file` 真实写回且 `newHash != baseHash`：
  - 无记录 → INSERT op_type=edit，baseline=该次读取响应已返回的基线内容，`revision=1`；
  - 已有 edit 记录 → 保留原 baseline 与 before_hash 不动，更新 after_hash，`revision+1`；
  - 新内容 hash 等于记录的 before_hash（回到基线）→ DELETE 该记录（自抵消）；
  - 已有 discard 记录 → 转为 edit，baseline 清空（避免误自抵消）。
- 撤销成功 → UPSERT op_type=discard，baseline=撤销前工作区内容快照，覆盖同路径未同步的 edit 记录。

基线体积约束：基线原文超过 512KiB 或 binary 时 MUST NOT 存 baseline（before_hash 仍记录），明细降级为 stat；zlib 压缩后超过 256KiB 同样降级。

`GET /api/v1/tasks/{id}/git/human-ops` SHALL 返回 `{"ops": [{"path", "opType", "discardMode", "diffstat", "updatedAt"}]}`（独立端点，不并入 status）；`diffstat` 为字符串，无法计算时为空串；无记录时 `ops` 为空数组。`DELETE /api/v1/tasks/{id}/git/human-ops` 接受可选 body `{"paths": [...]}`，body 缺失或 paths 为空数组 = 清空全部，成功返回 204 无响应体，且不通知 AI。

#### Scenario: 多次编辑折叠为一行
- **WHEN** 用户对同一文件连续保存 30 次
- **THEN** 该路径只存在一条 edit 记录，baseline 为首次未同步编辑前的内容，revision 递增

#### Scenario: 编辑回到基线自抵消
- **WHEN** 用户将文件内容改回与 baseline 相同的内容
- **THEN** 该路径的 human-op 记录被删除，列表中不再出现

#### Scenario: 先编辑后撤销覆盖
- **WHEN** 文件存在未同步 edit 记录，用户随后撤销该文件
- **THEN** 该路径记录变为 op_type=discard，baseline 为撤销前内容，原 edit 记录被覆盖

#### Scenario: 大文件降级为 stat
- **WHEN** 文件基线超过 512KiB
- **THEN** 记录仍存在但不保存 baseline，明细降级为 `+x −y` 统计

#### Scenario: 忽略手动改动
- **WHEN** 用户在提示条点击「忽略」并确认
- **THEN** 调用 DELETE human-ops 清空记录，不创建 submission，AI 不收到通知

### Requirement: 人类改动明细与同步给 AI
系统 SHALL 仅在 submission 组装时为未同步的人类改动生成逐行明细，并通过既有批注 submission 队列投递给 AI；系统 MUST NOT 主动推送。

明细生成规则：
- edit：`diff(baseline, 当前工作区内容)` 的 unified 格式逐行明细，单文件超过 200 行 MUST 只保留前 200 行并附截断标注；baseline 缺失时降级为 `+x −y` 统计。
- discard：MUST NOT 展示被撤销内容全文，只展示撤销的行数统计摘要（`restore` / `delete` 与撤销前存在的行数）及一句话说明。
- AI 混入标注：若生成时当前工作区 hash 不等于记录的 after_hash（人类编辑后文件又被改动，通常来自 agent 或外部），该文件节 MUST 标注「⚠ 此文件在人类编辑后又有其他改动，以下 diff 可能包含非人类修改的行」。

payload 组装为 `## 期间人类手动改动` 区块，并附固定指令「以工作区当前内容为准，勿覆盖或重新引入已被人类撤销/修改的内容」。

submission 类型：`POST /api/v1/tasks/{id}/annotation-submissions` body 为 `{"type": "review|commit|human_ops", "annotations": [...], "note": ""}`，`type` 缺省为 `review`；`commit` 与 `human_ops` 类型允许 `annotations` 为空数组。类型 MUST 落库以便历史查询区分。
- `review`（批注提交）与 `commit`（通知 AI 提交）submission 入队时，同一事务内 MUST 将当前未同步的 ops 快照写入 `diff_review_submission_ops`（含发送时刻的 diffstat），顺带投递；
- `human_ops` submission 为显式「同步给 AI」入口，纯同步、零批注；
- 入队前 MUST 通过 `NOT EXISTS` 过滤已在途的同 revision ops，防止重复投递。

投递后清理：submission 状态变为 sent 时，`CompleteDiffReviewSentCleanup` MUST 按 `(path, op_revision)` 匹配清理 `diff_human_ops`；发送期间若用户再次编辑（revision 变化）则该记录保留。submission 失败或撤回 MUST NOT 清理 ops。`delivery_unknown` 状态 MUST NOT 自动重投，MUST 提供手动出口。

会话挂起期间（HasRuntime 为 false）ops 照常落库，但 MUST NOT 创建 submission。

「通知 AI 提交」收尾条：触发条件为当前视图 `已审 == 全部 && outdated == 0 && 无未提交批注`；创建 `commit` 类型 submission，文案为固定模板并附带 ops 明细；确认弹窗显示「将附带 N 项手动改动明细」。收尾条不自动审批、不阻塞；未同步的 ops 不阻塞收尾条。

Git 面板在 `pendingOps > 0` 时显示单行提示条：`N 项手动改动未同步 · [同步给 AI] · [忽略]`；「忽略」调用 DELETE human-ops（需二次确认）。

#### Scenario: 同步给 AI 附带逐行明细
- **WHEN** 用户点击「同步给 AI」，存在一条 edit 记录（单文件 diff 为 3 行新增）
- **THEN** 创建 `human_ops` 类型 submission，payload 含 `## 期间人类手动改动` 区块与该文件的逐行明细

#### Scenario: 超长明细截断
- **WHEN** 单文件 edit 明细超过 200 行
- **THEN** 仅保留前 200 行并附截断标注

#### Scenario: AI 混入标注
- **WHEN** 人类编辑后文件 hash 与 after_hash 不一致
- **THEN** 该文件节 payload 含「⚠ 此文件在人类编辑后又有其他改动」标注

#### Scenario: 发送期间再次编辑不误删
- **WHEN** 某 ops 随 submission 发送，发送完成前用户再次编辑该文件使 revision 递增
- **THEN** sent 清理按 `(path, op_revision)` 不匹配，记录保留

#### Scenario: delivery_unknown 不自动重投
- **WHEN** submission 状态为 delivery_unknown
- **THEN** 系统不自动重投，提供手动出口

#### Scenario: 收尾条出现条件
- **WHEN** 当前视图全部文件已审、无 outdated、无未提交批注
- **THEN** 收尾条显示「通知 AI 提交」，确认后创建 `commit` 类型 submission 并附带未同步 ops

### Requirement: 文件屏蔽规则存储与匹配
系统 SHALL 支持屏蔽规则（review-ignore）以 gitignore 子集 glob 表达要从 review 列表中隐藏的路径。

模式语法（冻结）：逐行一个 glob；空行与 `#` 开头行忽略；`*` 匹配段内任意字符（不跨 `/`）；`?` 匹配段内单字符；`**` 可跨目录；`[abc]` 字符类。不含 `/` 的模式 MUST 匹配任意层级目录下的 basename（如 `*_test.go` 命中所有目录的 Go 测试文件）；含 `/` 或以 `/` 开头的模式 MUST 相对于仓库根匹配（根锚定，如 `web/dist/**`、`/go.sum`）。无反向否定语法、无目录-only 语义。

校验：逐行校验，非法 glob、单行超过 256 字符、总数超过 200 条 MUST 拒绝整体替换（不做部分写入）。项目级（`PUT /api/v1/projects/{id}/review-ignore`，invalid_input）与全局级（`PUT /api/v1/config/review-ignore`，HTTP 422）的校验规则一致。

存储：
- 项目级：表 `review_ignore_patterns(project_id, pattern, position)`，GET 按 position 返回且仅返回项目自身规则（不含并集）。
- 全局级：`<dataDir>/review-ignore.json`（`{"patterns": [...]}`），原子 rename 写入，权限 0600；文件损坏时降级为空规则并记录日志，启动 MUST NOT 失败。

生效规则为全局 ∪ 项目（并集，任一命中即屏蔽）；项目规则 MUST NOT 减去全局规则。匹配器与校验 MUST 共用同一实现，供 task / api / infrastructure 三方使用。

#### Scenario: 无斜杠模式匹配任意层级
- **WHEN** 屏蔽规则为 `*_test.go`，存在 `internal/a/b_test.go`
- **THEN** 该路径被屏蔽

#### Scenario: 含斜杠模式根锚定
- **WHEN** 屏蔽规则为 `web/dist/**`
- **THEN** 仅 `web/dist/` 下的路径被屏蔽，`other/web/dist/x.js` 不被屏蔽

#### Scenario: 非法规则整体拒绝
- **WHEN** PUT 请求中某行为非法 glob
- **THEN** 整个替换被拒绝，已存储规则不变

#### Scenario: 全局与项目规则取并集
- **WHEN** 全局规则含 `*.snap`，项目规则含 `package-lock.json`
- **THEN** 两类文件在该项目中均被屏蔽；项目 GET 仅返回 `package-lock.json`

#### Scenario: 全局规则文件损坏
- **WHEN** `review-ignore.json` 内容无法解析
- **THEN** 全局规则降级为空并记录日志，服务正常启动

### Requirement: 屏蔽规则过滤位置
屏蔽过滤 MUST 在服务端完成：`GET /api/v1/tasks/{id}/git/status` 与 `GET /api/v1/tasks/{id}/git/files` 在组装响应前按全局 ∪ 项目并集过滤。过滤 MUST 为纯字符串匹配，MUST NOT 引入逐路径 git 调用；全局规则以内存快照读取，零 I/O。

被屏蔽路径 MUST NOT 出现在任务变更 / 未提交 / master 对比列表、浏览文件树、进度计数（已审 X/Y 的分子与分母）、目录聚合、批量盖章范围与待审筛选结果中；批注展示层的角标计数同样按并集过滤。

屏蔽是纯展示与统计层过滤：`diff_reviewed_files`、`diff_annotations`、`diff_human_ops` 既有记录 MUST NOT 删除，解除屏蔽后原样恢复。diff 端点 MUST NOT 过滤（直接 URL 访问仍可达）。屏蔽规则变更后，前端重新拉取列表即生效，无缓存失效复杂度。

#### Scenario: 屏蔽后列表与计数不含该文件
- **WHEN** 文件 `a_test.go` 命中屏蔽规则
- **THEN** status 列表不含该路径，已审 X/Y 分母不计入该路径

#### Scenario: 解除屏蔽恢复记录
- **WHEN** 屏蔽规则移除该路径后重新拉取列表
- **THEN** 该路径原有的 reviewed 记录与批注恢复显示

#### Scenario: 直接访问 diff 不过滤
- **WHEN** 屏蔽命中的路径被直接请求 `GET git/diff`
- **THEN** 端点正常返回两侧内容

### Requirement: 面板审阅交互
Git 面板 SHALL 以 review 为主要工作流，交互规则如下：
- 行首审阅圆圈：unreviewed 条目点击 MUST 仅打开 diff，MUST NOT 盖章；reviewed / outdated 条目点击 MUST 取消盖章。
- 标记按钮位于 diff 头部右端，用于对当前文件盖章 / 取消。
- 目录行 MUST 为只读聚合（显示该目录下已审数量）；目录「⋯」溢出菜单提供批量盖章，批量前 MUST 二次确认，并跳过 outdated 条目。
- 顶部提供全局已审 X/Y 与筛选「全部 | 待审」，待审 = unreviewed + outdated；盖章成功后 SHOULD 自动选中下一个待审文件。
- 视图分段为「变更 | 浏览」（侧栏模式）与变更内「任务变更 | 未提交 | master 对比」三段，二者正交；master 分段不可用时 MUST 禁用并提示。
- 文件行 `⋯` 菜单提供「撤销此文件的变更」（master 视图 MUST NOT 显示该项）与「屏蔽此文件模式…」；撤销前 MUST 二次确认，弹窗文案 MUST 动态包含：批注清除数量（N>0 时）、agent 忙碌警告（agentBusy 时）、已提交部分回滚提示（task 视图下 committedAhead 为 true 时）。
- 面板工具栏 `⋯` 溢出菜单提供「推送到远端」（调用 `POST /git/push`）与「屏蔽规则…」（项目级规则弹窗，标题「屏蔽规则（项目级）」）。
- 文件行的批注计数角标在存在未提交批注时显示。
- 浏览模式展示全仓树且只读，隐藏审阅圆圈、标记按钮、批注面板与收尾条；从浏览切回变更时，若所选文件在当前视图列表中则定位到该文件。

#### Scenario: 点击未审圆圈只打开不盖章
- **WHEN** 用户点击 unreviewed 条目的审阅圆圈
- **THEN** diff 打开，该路径 reviewState 仍为 unreviewed

#### Scenario: 目录批量盖章跳过 outdated
- **WHEN** 用户对目录执行批量盖章并确认
- **THEN** outdated 条目被跳过，其余条目盖章

#### Scenario: master 视图无撤销项
- **WHEN** 用户在 master 对比视图打开文件行菜单
- **THEN** 不出现「撤销此文件的变更」

#### Scenario: 撤销确认文案动态
- **WHEN** 撤销的文件存在 2 条未提交批注、agent 忙碌且 committedAhead 为 true
- **THEN** 确认弹窗同时显示批注清除数量、agent 忙碌警告与已提交回滚提示

#### Scenario: 浏览模式只读
- **WHEN** 用户切换到浏览模式
- **THEN** 展示全仓文件树，不显示审阅圆圈、标记按钮与收尾条

### Requirement: 阅读现场持久化
系统 SHALL 在浏览器 localStorage 持久化 Git 面板的阅读现场（文件级，不含行级位置），键为 `ocdeck:review-ui:<taskId>`，JSON 结构为 `{"view": "task|working|master", "filter": "all|pending", "selectedPath": string|null, "collapsedDirs": string[], "browseCollapsedDirs": string[]}`。

恢复时机：面板激活且 status 首次加载完成后，view / filter / collapsedDirs 直接应用；`selectedPath` 仅当该文件仍在当前视图列表中时恢复选中并打开 diff，否则清除该字段。写入时机：上述任一值变化时防抖写入（300ms）。

明确不存：滚动像素位置、编辑器光标、diff 内部状态。reviewed 标记本身在服务端 SQLite，不在 localStorage 中。

#### Scenario: 刷新后恢复视图与选中文件
- **WHEN** 用户选中某文件并切换到未提交视图后刷新浏览器
- **THEN** 面板恢复未提交视图，若该文件仍在列表中则重新选中并打开 diff

#### Scenario: 选中文件已消失
- **WHEN** 恢复时 selectedPath 对应的文件已不在当前视图列表中
- **THEN** 清除 selectedPath，不打开 diff

### Requirement: 面板用户可见命名为 Review
Git 面板的用户可见产品文案 SHALL 使用「Review」：tab 标签由 `Git` 改为 `Review`，面板标题与空态等作为产品概念出现的「Git」文案同步替换；作为技术概念出现的文案（如「git 仓库」「非 git 任务」错误提示）保留。

内部实现 MUST NOT 随之改名：API 路由 `/git/*`、表名 `diff_*`、Go 包与符号、TS 类型与函数名、CSS 类名 `git-*`、localStorage 键、tab 常量值 `'git'` 均保持不变（`'git'` 值可能被持久化，改动会破坏存量用户现场）。

#### Scenario: tab 标签显示 Review
- **WHEN** 用户打开任务工作台
- **THEN** 对应 tab 标签显示为 `Review`，且 tab 的持久化值仍为 `'git'`

#### Scenario: 技术性错误文案保留
- **WHEN** 对非 git 任务请求 git 操作
- **THEN** 错误提示仍使用「git 仓库」相关技术文案