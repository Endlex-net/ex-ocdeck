# Web UI Shell Specification

## Purpose

全局应用壳层能力：侧栏导航脊柱、亮/暗双主题体系（含终端配色跟随主题）、⌘K 全局命令面板、路由收敛与旧链重定向、设计系统与全站响应式。这是 Web UI 的导航与视觉基座，所有管理页面运行于该壳层之内。

## Requirements

### Requirement: 全局应用壳层与侧栏导航

系统 SHALL 提供全局应用壳层包裹全部管理页面：左侧导航脊柱包含品牌区、指挥中心顶层项、按项目分组的任务组（任务项带 agent 状态点与注意力标记）、管理组（项目管理、设置）与底栏（⌘K 入口、本地地址、主题切换）。壳层 MUST 支持 ⌘B 快捷键与底栏按钮折叠为 44px 图标轨，折叠状态 MUST 持久化于 localStorage 并在下次打开时恢复。未认证时 MUST NOT 渲染壳层（仅呈现令牌门）。ServerStatusBanner MUST 在壳层内所有页面可见。

侧栏任务组数据 MUST 来自 App 层共享 projects store（`/api/v1/projects/stream` SSE 订阅 + 常驻低频兜底轮询，见 projects-stream spec）：壳层侧栏、指挥中心与项目管理页消费同一数据源，应用内 MUST NOT 存在第二个 `/projects` 轮询或第二条 projects 流订阅（兜底轮询属于 store 内部、single-flight 语义保持）。store MUST 暴露 `refresh()`（trailing 语义）：任何变更操作成功后调用；若调用时已有加载在途，MUST 在该请求结束后再补发一次——`refresh()` 承诺其结果反映调用之后的最新状态（MUST NOT 以 mutation 前的在途快照交差）。流订阅或兜底轮询失败时侧栏 MUST 保留上次成功数据静默展示（错误由 ServerStatusBanner 与页面级错误提示承担，侧栏本身不闪空态）。

**移动端任务入口**：≤767px 视口侧栏任务组隐藏时，普通布局的任务切换入口 MUST 由工作台页头的任务切换器承担（执行与侧栏相同的 hash 导航 + 按 taskID 重挂载），普通布局下移动端 MUST NOT 失去任务间直达能力。任务工作台网页全屏期间，任务切换入口 SHALL 随全局侧栏和任务页头暂时隐藏，此期间上述任务入口常驻要求不适用；全屏退出按钮 MUST 始终可见，退出后任务切换能力 MUST 立即恢复。网页全屏 MUST NOT 永久移除或禁用移动端任务导航。

**折叠任务悬浮详情**：全局折叠侧栏与 Zen 任务状态窄栏中的任务项 SHALL 使用自定义悬浮详情替代原生 `title` 提示。鼠标 hover 到任务状态点时 MUST 无额外人为延迟地展示任务名称、所属项目、当前状态及待处理数量（无待处理项时显示 0），移出任务项及其悬浮详情后 MUST 隐藏。两处入口 MUST 使用同一任务数据与状态文案，MUST NOT 因悬浮详情新增数据请求；全局展开侧栏及移动端的既有任务展示不受此要求影响。

#### Scenario: 跨页面导航

- **WHEN** 用户在任意页面点击侧栏的指挥中心/项目管理/设置
- **THEN** 应用切换到对应页面且侧栏保持渲染（不整页重载）

#### Scenario: 折叠持久化

- **WHEN** 用户按 ⌘B 折叠侧栏后刷新页面
- **THEN** 侧栏保持折叠的图标轨形态

#### Scenario: 侧栏任务组状态呈现

- **WHEN** 存在活跃或挂起任务
- **THEN** 侧栏按项目分组展示这些任务，活跃任务显示 agent 状态点（idle/busy/retry），有待处理注意力项的任务显示注意力标记；归档任务 MUST NOT 出现在侧栏

#### Scenario: projects 数据流驱动更新

- **WHEN** store 订阅存续期间收到 projects 流的 `snapshot` 或 `update` 帧
- **THEN** store 以帧内裸数组整表替换快照，侧栏任务组随之收敛，期间不存在对 `/api/v1/projects` 的固定 5 秒轮询请求

#### Scenario: 侧栏切换任务

- **WHEN** 用户点击侧栏任务组中的某任务
- **THEN** 应用导航至该任务工作台 `#/task/:id`

#### Scenario: 折叠任务详情无延迟展示

- **WHEN** 用户在全局折叠侧栏或 Zen 任务状态窄栏中 hover 任一任务状态点
- **THEN** 自定义悬浮详情无额外人为延迟地展示任务名称、所属项目、当前状态及待处理数量，移出任务项及详情后隐藏，且不发起额外数据请求

#### Scenario: 移动端网页全屏暂时隐藏任务入口

- **WHEN** 用户在 ≤767px 视口进入任务工作台网页全屏
- **THEN** 全局侧栏及页头任务切换器暂时隐藏，全屏退出按钮始终可见；退出后页头任务切换器及任务间直达能力立即恢复

### Requirement: 任务工作台网页全屏布局与入口

任务工作台 SHALL 允许从当前 TUI、Shell 或 Git 标签进入网页内全屏（Zen）模式。进入后，系统 MUST 隐藏全局侧栏和任务页头，保留工作台标签栏、当前工作区及明确的全屏退出按钮，使当前工作区利用释放的可视空间。ServerStatusBanner MUST 保持既有可见性。标签栏 MUST 提供随当前状态显示 `zen` 或 `out zen` 的固定操作入口；已进入 Zen 后切换到“设置”也保持该退出入口。该模式 MUST NOT 调用浏览器原生 Fullscreen API。退出后 MUST 恢复普通工作台布局，且 MUST NOT 修改用户已有的侧栏折叠状态、侧栏宽度或其他持久化布局偏好。

桌面端（≥768px）Zen SHALL 默认展示独立于全局侧栏的 44px 任务状态窄栏：窄栏仅包含活跃及挂起任务的状态点与当前任务标识，沿用全局侧栏的任务数据、排序、状态及过渡态语义，不包含品牌、全局导航、项目分组标题或侧栏底栏。任务状态 MUST 来自现有共享 projects store，MUST NOT 新增轮询或第二条数据流订阅。窄栏底部 MUST 提供隐藏按钮；隐藏后 MUST 移除整条窄栏及其边框，仅在工作区左下角保留可发现的小型展开按钮，使用户无需退出 Zen 即可恢复窄栏；MUST NOT 保留全高残轨。窄栏显隐在 TUI、Shell、Git、设置标签切换间保持，仅属于当前 Zen 会话；退出 Zen、切换任务、离页或刷新后 MUST 重置为下一次进入 Zen 时默认展示。移动端（≤767px）MUST NOT 展示任务状态窄栏。任务悬浮详情遵循「全局应用壳层与侧栏导航」的统一契约。

#### Scenario: 从 TUI 进入网页全屏

- **WHEN** 用户在任务工作台的 TUI 标签点击 `zen`
- **THEN** 全局侧栏和任务页头隐藏，标签栏、TUI 工作区及 `out zen` 按钮保持可见，浏览器不进入原生全屏

#### Scenario: 桌面 Zen 默认展示任务状态窄栏

- **WHEN** 用户在 ≥768px 视口进入 Zen
- **THEN** 全局侧栏隐藏，专用任务状态窄栏默认展示任务状态点与当前任务标识，不展示品牌、全局导航或侧栏底栏

#### Scenario: 隐藏并恢复任务状态窄栏

- **WHEN** 用户在桌面 Zen 中点击窄栏底部的隐藏按钮，随后点击保留的展开入口
- **THEN** 整条窄栏及边框先消失，仅保留左下小型展开按钮且工作区全宽，随后无需退出 Zen 即恢复；窄栏显隐在 TUI、Shell、Git、设置标签切换间保持

#### Scenario: 移动端不展示任务状态窄栏

- **WHEN** 用户在 ≤767px 视口进入 Zen
- **THEN** 全局侧栏和任务状态窄栏均不展示，标签栏与退出按钮保持可见

#### Scenario: 退出后恢复普通布局

- **WHEN** 用户在网页全屏中点击 `out zen`
- **THEN** 全局侧栏和任务页头按进入前的普通布局恢复，既有侧栏折叠状态与宽度不变，下一次进入 Zen 时桌面任务状态窄栏恢复默认展示

### Requirement: 网页全屏的标签与快捷键行为

当前标签为 TUI、Shell 或 Git 时，系统 SHALL 支持通过 `palette-config` 中配置的工作台全屏热键切换网页全屏，包括焦点位于终端或当前工作区控件时。该热键的默认 wire 值为 `mod+shift+f`，默认 UI 展示为 `⌘⇧F / Ctrl+Shift+F`；保存成功后的自定义热键 MUST 在当前应用实例运行时生效。全屏期间用户 MUST 能在 TUI、Shell、Git 之间切换并保持全屏；无论通过何种工作台标签切换路径进入“设置”，系统 MUST 保持 Zen、任务轨显隐及固定 `out zen` 入口。普通布局的当前标签为“设置”时，全屏热键 MUST NOT 进入全屏；已经进入 Zen 的设置标签中，热键也不消费或切换状态。全屏功能 MUST NOT 截获裸 `Esc` 或将其作为退出信号，`Esc` 的既有终端、菜单、弹窗及其他应用行为保持不变。

#### Scenario: 默认热键切换全屏

- **WHEN** 当前标签为 TUI、Shell 或 Git 且使用默认配置，用户按 `Cmd+Shift+F`（macOS）或 `Ctrl+Shift+F`（Windows/Linux）
- **THEN** 系统在网页全屏与普通布局之间切换，并阻止本次已处理热键触发其他页面级重复操作

#### Scenario: 自定义热键运行时生效

- **WHEN** 用户在全局设置页将工作台全屏热键修改为另一合法热键并保存成功
- **THEN** 当前应用实例使用新热键切换网页全屏，旧热键不再触发全屏切换

#### Scenario: 合资格标签之间切换

- **WHEN** 网页全屏期间用户在 TUI、任一 Shell 与 Git 标签之间切换
- **THEN** 新激活的工作区保持网页全屏，标签栏和退出入口持续可见

#### Scenario: 进入设置保持 Zen

- **WHEN** 网页全屏期间当前标签通过点击或其他工作台标签切换路径变为“设置”
- **THEN** 系统保持全局侧栏和任务页头隐藏、任务轨显隐及固定 `out zen` 入口，展示设置内容

#### Scenario: 普通设置页不进入全屏

- **WHEN** 普通布局的当前标签为“设置”，用户按配置的工作台全屏热键
- **THEN** 系统保持普通布局，不进入网页全屏

#### Scenario: Esc 不退出全屏

- **WHEN** 网页全屏期间用户按裸 `Esc`
- **THEN** 全屏状态不因该按键改变，按键继续遵循当前终端或界面元素的既有行为

### Requirement: 网页全屏状态生命周期与工作内容保持

网页全屏开关状态 SHALL 仅属于当前任务工作台的当前会话，MUST NOT 写入 localStorage、sessionStorage、后端配置或其他持久化存储；独立的工作台全屏热键偏好按 `palette-config` 持久化，不受此限制。切换任务、离开任务工作台或刷新页面后 MUST 以普通布局进入后续页面。进入、保持及退出全屏 MUST NOT 重载页面、重建终端会话、重连终端 WebSocket、清空终端 scrollback 或丢失 Git 面板既有工作内容；非活动 TUI、Shell 和已访问 Git 工作区 MUST 继续保持既有常驻语义。进入和退出后，当前终端及 Git 工作区 MUST 随可用空间变化自动调整尺寸，无需用户刷新或重新连接。

#### Scenario: 切换任务不继承全屏

- **WHEN** 用户在某任务的网页全屏中通过任务状态窄栏或其他任务导航入口切换到另一任务
- **THEN** 新任务工作台以普通布局展示，前一任务的全屏及窄栏显隐状态均不被继承

#### Scenario: 离页与刷新恢复普通布局

- **WHEN** 用户从网页全屏离开任务工作台，或刷新当前页面
- **THEN** 后续页面以普通布局展示，且不存在可恢复的全屏持久化状态

#### Scenario: 全屏切换保持终端工作状态

- **WHEN** 用户进入再退出网页全屏
- **THEN** 既有 TUI 和 Shell 会话、WebSocket 连接及 scrollback 保持连续，当前终端自动适配新的可用尺寸

#### Scenario: 全屏切换保持 Git 工作状态

- **WHEN** 用户已访问 Git 标签并进入再退出网页全屏
- **THEN** Git 面板既有工作内容保持，当前 Git 工作区自动适配新的可用尺寸，无需刷新或重新打开面板

### Requirement: 亮/暗双主题体系

系统 SHALL 提供应用级亮/暗主题：`<html data-theme="light|dark">` 驱动全部 token 翻转；主题偏好 MUST 持久化于 localStorage（`od-theme` ∈ `system|light|dark`，缺省 `system` 跟随系统偏好）；主题设置 MUST 在首次绘制前同步应用（index.html 内联脚本）避免闪烁；设置页 MUST 提供跟随系统/浅色/深色分段控件。**终端配色 MUST 跟随应用主题**：暗色主题 MUST 使用深色终端 palette、亮色主题 MUST 使用浅色终端 palette；palette 覆盖容器背景、默认前景/背景、光标、选区与 ANSI 16 色；主题切换（含 `system` 模式下操作系统主题变化）时所有已挂载终端 MUST 原地更新配色，MUST NOT 重建 TermSession/xterm 实例、MUST NOT 重连 WebSocket，scrollback、焦点、触摸锁状态与连接状态 MUST 保持。CSS `--term-*` 变量与 xterm `ITheme` MUST 来自同一 light/dark palette resolver（单一事实来源）。组件级规则中语义色 MUST 由品牌 token 经 `color-mix(in oklch, …)` 派生，界面 MUST NOT 引入 token 之外的硬编码色值；token 定义层（`--success/--warn/--danger/--term-*` 等）允许直接 oklch 定义（见设计系统要求的派生边界）。自定义终端配色预设为后续扩展，本期 MUST NOT 出现在设置页。

#### Scenario: 切换主题立即生效

- **WHEN** 用户在设置页将主题从跟随系统切换为深色
- **THEN** 全部页面立即应用深色 token，刷新后保持深色

#### Scenario: 默认跟随系统

- **WHEN** 用户从未设置过主题
- **THEN** 界面按系统 prefers-color-scheme 渲染，系统主题变化时界面跟随

#### Scenario: 防闪烁

- **WHEN** 用户偏好深色并刷新页面
- **THEN** 首帧即为深色，不出现先亮后暗的闪烁

#### Scenario: 终端配色随主题翻转

- **WHEN** 已挂载终端的任务工作台处于亮色主题，用户切换为深色主题
- **THEN** 终端画布原地切换为深色 palette（容器/前景/背景/光标/选区/ANSI 16 色），不重建终端实例、不重连 WebSocket，scrollback 与输入焦点保持

#### Scenario: system 模式跟随 OS 变化

- **WHEN** 主题偏好为 `system` 且操作系统从浅色切到深色
- **THEN** 已挂载终端与全部页面同步切换为深色 palette

### Requirement: ⌘K 全局命令面板

系统 SHALL 提供由可配置唤起热键（wire 默认值 `mod+k`；`⌘K / Ctrl+K` 仅为 UI 展示文案，见 palette-config spec「命令面板配置读写 API」）唤出的全局命令面板：条目涵盖静态入口七项（指挥中心、项目管理、设置·终端外观、设置·环境变量、设置·opencode 配置、设置·AI 配置、设置·命令面板；明确静态入口不含通知子标签）、当前任务列表（跳转工作台）与全局操作（新建任务、注册项目）；MUST 支持关键词模糊匹配（含中文关键词）、↑↓ 移动、Enter 执行、Esc 关闭。命令面板 MUST NOT 引入第三方组件库。

**触发词快速新建**：触发词匹配是大小写不敏感的字面前缀匹配，MUST NOT 解释为正则。共享原语 `foldForMatch(s)` = ECMAScript `String.prototype.toLowerCase.call(s)` 的结果；MUST NOT 使用 `toLocaleLowerCase`、`Intl.Collator` 或 Unicode normalization。触发词解析固定为比较 `query.slice(0, triggerWord.length)` 的 fold 值与 triggerWord 的 fold 值是否 `===`；空白边界与余文切片使用原始 UTF-16 下标。`classifyMatch`、`rankByQuery`、唯一匹配预选全部对 fold 后字符串执行 `===`、`startsWith`、`indexOf`。空白字符集合统一定义为 ECMAScript WhiteSpace + LineTerminator 集合：U+0009–000D、U+0020、U+00A0、U+1680、U+2000–200A、U+2028、U+2029、U+202F、U+205F、U+3000、U+FEFF。触发词前缀解析、余文 trim 与 Go 触发词校验 MUST 共用该集合定义（Go 侧不得用 unicode.IsSpace 的更大集合）。当输入以配置的快速新建触发词（默认 `new`）后随空白字符开头时，面板 MUST 进入快速新建模式，即使余文为空（空余文等价于不预选、过滤词为空）。`triggerWord + 空白` 即进入快速新建模式。触发词后的整段剩余文本 MUST 整体作为项目名（项目名可包含空格，MUST NOT 按空格拆词）；余文去除首尾空白但保留内部空白。该模式下「新建任务」命令 MUST 置顶且始终可执行；Enter 执行后 MUST 打开指挥中心新建任务面板并聚焦任务名输入（项目预选规则见 command-center spec「指挥中心内联新建任务」）。非空余文且存在命中候选时，默认键盘高亮 MUST 位于首个项目候选（按「项目候选排序」首位），Enter 即以该候选执行快速新建（携带 `projectID` 与 `projectName`）；空余文、零命中 fallback 或无项目快照时默认键盘高亮 MUST 位于置顶「新建任务」命令；余文每次变化后默认高亮按同一规则重置；↑↓ 移动与 Esc 关闭行为不变。自由文本 Enter 只传 `projectName`；快速新建模式 Enter 在余文为空时 MUST 发送 `{ projectName: '' }`；候选点击同时传 `projectID` 与 `projectName`。允许携带 projectName；候选点击同时携带 projectID 与 projectName；projectID 不单独出现。候选列表 MUST 读取现有 `useProjects()` 共享快照（hooks.ts:215-241（useProjects 位于 :222）），MUST NOT 新建订阅、轮询或为打开面板额外 GET；订阅/轮询失败后保留上次成功快照（既有 store 语义）；首次尚无成功快照时按空项目列表处理、仅显示置顶命令，文本 Enter 仍可执行。候选条目 MUST 展示项目路径作为副文案。触发词模式 `new `（空余文）下置顶命令后展示全部项目候选，但 MUST NOT 自动预选。非空查询且排序结果为空时，展示全部项目作为候选，按同一名称确定序排序，点击候选仍携带 `projectID + projectName`。仅输入触发词而无尾随空白时 MUST 保持既有模糊匹配行为不变。

**指令触发词模式**：当输入以某个已启用指令触发词（`commandTriggers` 非空值）+ 空白字符开头时，面板 MUST 进入该指令的模式：置顶该指令为唯一条目、默认键盘高亮位于该条目、Enter 或点击执行该指令（action/href 既有语义，`register-project` 含聚焦信号链路）、余文 MUST 被忽略（不参与过滤、不报错）、MUST NOT 展示项目候选或任务条目（`projects` 指令例外，见「projects 指令项目参数」）；Esc 关闭、↑↓ 行为不变。**projects 指令项目参数**：`projects` 指令触发词的余文作为项目名查询（空余文视为空查询，展示全部项目候选）——置顶「项目管理」命令下方 MUST 展示按「项目候选排序」的项目候选（复用同一排序、缩写档位、零命中 fallback 与默认键盘高亮规则：非空余文且有命中时默认高亮首个项目候选，空余文/零命中时默认高亮置顶命令）；项目候选 Enter 或点击 MUST 导航 `#/projects#<projectID>`（既有深链选中语义）；置顶「项目管理」命令 Enter 在唯一精确命中、或 `matchMode=exact-then-substring` 下唯一子串命中时 MUST 导航至该项目深链（缩写档位 MUST NOT 参与该推断），否则导航 `/projects` 且不选中。触发词解析在「全局触发词（快速新建，余文为项目名）+ 已启用指令触发词（余文忽略）」集合上按最长前缀匹配（fold 比较，`触发词 + 空白` 即进入模式）；同长度前缀不可能冲突（配置校验禁止重复值）。仅触发词无尾随空白时保持既有模糊匹配行为不变。

**项目候选排序**：快速新建模式下，置顶命令下方 MUST 展示按匹配优先级排序的项目候选列表：精确匹配（忽略大小写）优先于前缀匹配，前缀匹配优先于子串匹配，子串匹配优先于缩写匹配（exact > prefix > substring > acronym）；同档位内子串起始位置靠前者优先；完全同分按名称确定序。缩写匹配（acronym 档位）：项目名的缩写串 `acronymOf(name)` 定义为——对原始项目名按 `-`、`_`、空白字符（同一 ECMAScript WhiteSpace + LineTerminator 集合）拆段（跳过空段），每段内再按 camelCase 边界拆子段（边界为前一字符不是 ASCII 大写字母且当前字符是 ASCII 大写字母），取每个非空子段首字符逐个经 `foldForMatch` 折叠后按序拼接；分段 MUST 在原始名称上进行（MUST NOT 先 fold 再分段）。非空查询 `q` 在 `acronymOf(name)` 非空且 `acronymOf(name).startsWith(foldForMatch(q))` 时为缩写命中（首字母串前缀匹配，如 `gaaa`/`ga` 命中 `go-ai-agent-app`，`aa` 不命中）；缩写档内无位置比较，按名称确定序、再输入顺序兜底；同一项目同时命中子串与缩写时按更高档子串计。名称确定序在 `foldForMatch(name)` 的结果上执行；比较其 UTF-16 code units：首个不同 UTF-16 code unit 较小者优先；共享部分完全相同（一方为另一方前缀）时长度较短者优先（前缀规则中的长度也是 fold 后字符串的 UTF-16 `.length`）；fold 后完全相同才按输入顺序稳定兜底；MUST NOT 使用原始名称或 `localeCompare`。该基准同时适用于正常排序、空查询全部项目与零命中 fallback 三处。该排序不受 `matchMode` 影响；`matchMode` 仅控制自动预选推断。缩写档位 MUST NOT 参与 `matchMode` 的自动预选推断（预选推断仍仅精确匹配与唯一子串匹配）；缩写命中计入非空查询的命中集合（零命中 fallback 不触发、默认高亮移至首个候选的规则随之生效）。选中某项目候选 MUST 等价于以该项目执行快速新建（预选该项目并聚焦任务名输入）。`classifyMatch` 空查询返回 null（判定层），`rankByQuery` 空查询返回全部项目按名称确定序（列表层例外）。`rankByQuery(items, '')` 是「排除不命中项」的唯一例外：空查询返回全部项目并按名称确定序排序；非空查询排除不命中项。非空查询且排序结果为空时，展示全部项目作为候选，按同一名称确定序排序，点击候选仍携带 `projectID + projectName`。零命中 fallback 按同一名称确定序。触发词模式 `new `（空余文）下置顶命令后展示全部项目候选，但 MUST NOT 自动预选。项目列表为空时 MUST 仅展示置顶的「新建任务」命令。

#### Scenario: 快捷键唤出与执行

- **WHEN** 用户在任意已认证页面按配置的唤起热键（wire 默认值 `mod+k`，UI 展示文案 `⌘K / Ctrl+K`），输入关键词后按 Enter
- **THEN** 面板打开并展示匹配条目，Enter 后执行首选项（导航或操作）并关闭面板

#### Scenario: 中文关键词匹配

- **WHEN** 用户输入"设置"或"任务"等中文关键词
- **THEN** 对应页面/任务条目被匹配并展示

#### Scenario: 触发词快速新建入口置顶

- **WHEN** 用户输入 `new 我的项目`（触发词为默认 `new`）
- **THEN** 「新建任务」命令置顶展示，其下方按匹配优先级展示项目候选列表

#### Scenario: 命中时候选默认高亮

- **WHEN** 用户输入 `new <项目名>`（非空余文）且存在命中候选
- **THEN** 默认键盘高亮位于首个命中候选，Enter 以该候选执行快速新建（携带 `projectID` 与 `projectName`）；输入为空余文或零命中时，默认键盘高亮位于置顶「新建任务」命令

#### Scenario: 缩写档位匹配

- **WHEN** 项目 `go-ai-agent-app`（或 `goAiAgentApp`，缩写均为 `gaaa`）存在，用户输入 `new gaaa` 或其前缀 `ga`
- **THEN** 该项目按缩写档位（exact > prefix > substring > acronym 第四档）进入候选列表且计入命中集合；输入 `aa` 不构成缩写命中（非首字母串前缀），按既有零命中 fallback 处理；缩写命中不参与 `matchMode` 自动预选推断

#### Scenario: 仅触发词不改变既有行为

- **WHEN** 用户仅输入 `new`（无尾随空白）
- **THEN** 面板按既有模糊匹配展示条目，不进入快速新建模式

#### Scenario: 触发词加空白即使余文为空也进入快速新建

- **WHEN** 用户输入 `new `（`triggerWord + 空白`，余文为空）
- **THEN** 面板进入快速新建模式；空余文等价于不预选、过滤词为空。快速新建模式 Enter 在余文为空时 MUST 发送 `{ projectName: '' }`

#### Scenario: 空余文展示全部项目候选

- **WHEN** 用户输入 `new `（空余文）且项目列表非空
- **THEN** 触发词模式 `new `（空余文）下置顶命令后展示全部项目候选，但 MUST NOT 自动预选；`rankByQuery(items, '')` 是「排除不命中项」的唯一例外：空查询返回全部项目并按名称确定序排序

#### Scenario: 触发词大小写不敏感字面前缀且非正则

- **WHEN** 用户输入 `NEW 我的项目`（配置触发词为 `new`）
- **THEN** 因触发词匹配是大小写不敏感的字面前缀匹配（MUST NOT 解释为正则），面板进入快速新建模式，`我的项目` 作为项目名

#### Scenario: 含空格项目名整体解析

- **WHEN** 用户输入 `new my cool project`
- **THEN** `my cool project` 整体作为项目名参与匹配，不按空格拆词；余文去除首尾空白但保留内部空白

#### Scenario: 候选点击同时传 projectID 与 projectName

- **WHEN** 用户在快速新建模式点击某项目候选
- **THEN** 发出初始化信号，同时传该候选的 `projectID` 与 `projectName`；允许携带 projectName；候选点击同时携带 projectID 与 projectName；projectID 不单独出现

#### Scenario: 非空查询零命中时展示全部项目候选

- **WHEN** 用户输入 `new zzzz` 且无任何项目命中
- **THEN** 非空查询且排序结果为空时，展示全部项目作为候选，按同一名称确定序排序，点击候选仍携带 `projectID + projectName`

#### Scenario: 自由文本 Enter 只传 projectName

- **WHEN** 用户在快速新建模式对置顶「新建任务」按 Enter
- **THEN** 发出初始化信号，只传 `projectName`；允许携带 projectName；projectID 不单独出现

#### Scenario: 指令触发词直接执行

- **WHEN** 指令触发词 `cc` 已启用，用户输入 `cc ` 或 `cc 任意余文` 后按 Enter
- **THEN** 面板置顶「指挥中心」为唯一条目且默认高亮，Enter 跳转指挥中心，余文被忽略

#### Scenario: 最长前缀优先

- **WHEN** 指令触发词 `p` 与 `pr` 同时启用（前缀重叠允许），用户输入 `pr `
- **THEN** 进入 `pr`（项目管理）模式而非 `p` 所属指令的模式

#### Scenario: projects 指令带项目名跳转选中

- **WHEN** 指令触发词 `pr` 已启用，项目 `ocdeck` 存在，用户输入 `pr ocdeck`
- **THEN** 置顶「项目管理」命令下方按「项目候选排序」展示命中项目且默认高亮首个命中候选，候选 Enter 或点击导航 `#/projects#<projectID>` 选中该项目；置顶命令 Enter 在唯一精确或（`matchMode=exact-then-substring` 下）唯一子串命中时同样导航该项目深链，零/多命中时导航 `/projects` 不选中；`pr `（空余文）与零命中行为同快速新建（展示全部候选、默认高亮置顶命令）

### Requirement: 路由收敛与旧链重定向

系统 SHALL 将路由收敛为：`#/`（指挥中心）、`#/parallel`（并行工作区）、`#/task/:id`（任务工作台，保留 `?from` 来源感知返回）、`#/projects`（项目管理，`#/projects#<projectID>` 深链选中项目）、`#/configs`（设置，`#appearance|#menu|#env|#opencode|#ai|#notifications|#palette|#tools|#branch-prefix` 深链子标签）。旧路由 MUST 重定向而非 404：`#/active` → `#/`；`#/ai-config` → `#/configs#ai`；`#/project/:id` → `#/projects#<id>`。非法深链 MUST 有恢复路径：`#/projects#<不存在的id>` 回退为不选中任何项目（展示项目列表与空详情占位）；`#/configs#<未知tab>` 回退为 `#appearance`；`#/task/<不存在的id>` 保留现有 notFound 页与返回列表入口。工作台 `?from` 来源感知 MUST 归一为单一映射：`?from ∈ {home, projects, parallel, active}`，其中 `active` 为 legacy 别名映射到 `home`（旧 `#/task/:id?from=active` 链接不断）；未知值/缺省 → `home`；返回链接由统一函数解析（`home → #/`、`projects → #/projects#<projectID>`、`parallel → #/parallel`）。

#### Scenario: 并行工作区直达

- **WHEN** 用户打开 `#/parallel`
- **THEN** 应用展示独立并行工作区，不重定向至指挥中心或单任务工作台

#### Scenario: 旧来源参数兼容

- **WHEN** 用户打开 `#/task/abc?from=active`
- **THEN** 工作台正常打开，返回链接指向 `#/`（指挥中心）

#### Scenario: 未知来源参数回退

- **WHEN** 用户打开 `#/task/abc?from=foobar`（任务 abc 存在）
- **THEN** 工作台正常打开，返回链接指向 `#/`

#### Scenario: 旧活跃会话链接重定向

- **WHEN** 用户打开历史书签 `#/active`
- **THEN** 应用重定向至 `#/`（指挥中心）

#### Scenario: 旧 AI 配置链接重定向

- **WHEN** 用户打开 `#/ai-config`
- **THEN** 应用重定向至 `#/configs#ai` 并选中 AI 子标签

#### Scenario: 旧项目详情链接重定向

- **WHEN** 用户打开 `#/project/abc`
- **THEN** 应用重定向至 `#/projects#abc` 并在项目管理页选中项目 abc

#### Scenario: 非法项目深链回退

- **WHEN** 用户打开 `#/projects#不存在的id`
- **THEN** 项目管理页正常打开，不选中任何项目，展示项目列表与空详情占位，不报错

#### Scenario: 非法设置子标签回退

- **WHEN** 用户打开 `#/configs#foobar`
- **THEN** 设置页打开并回退选中 `#appearance` 子标签，不报错

#### Scenario: 命令面板子标签深链

- **WHEN** 用户打开 `#/configs#palette`
- **THEN** 设置页打开并选中「命令面板」子标签

#### Scenario: 常用工具子标签深链

- **WHEN** 用户打开 `#/configs#tools`
- **THEN** 设置页打开并选中「常用工具」子标签

### Requirement: 设计系统与全站响应式

系统 SHALL 以单一设计系统样式表（token + 组件类）替换原 ad-hoc 全局样式：6 个品牌 token（`--bg/--surface/--fg/--muted/--border/--accent`）+ 固定墨色对（`--ink/--on-ink`）+ 语义色派生；徽章、按钮、告警条、表单、模态、行列表 MUST 使用设计系统组件类。**token 派生规则的边界**：组件级规则 MUST 经 `color-mix` 派生、MUST NOT 引入新色相字面量；token 定义层（`:root`/暗色块中的 `--success/--warn/--danger/--term-*` 等）是色彩值的唯一事实来源，允许直接 oklch 定义。全部页面 MUST 按断点适配：>1024px 完整布局、≤1024px 钻取/堆叠、≤767px 紧凑布局。触屏目标：主要操作控件（按钮/输入/锁钮/导航项）移动端 MUST ≥44px；行内密集辅助控件（tab 关闭/添加、行内图标按钮）与密集列表控件（tab 条目、命令面板条目）豁免，移动端 ≥32px 并以间距隔离。终端工程契约 MUST 保持不变：mobile.css 的 z 轴层级（终端 < 锁遮罩 < 浮动锁钮 < 连接状态遮罩）、IME 补偿、触摸锁与手势逻辑 MUST NOT 因换肤改变；Git diff 视图横向滚动所有权 MUST 仅属于 diff 容器。

#### Scenario: 移动端管理页可用

- **WHEN** 用户在 ≤767px 视口打开项目管理或设置页
- **THEN** 页面以紧凑布局完整可用，不出现桌面固定宽度的横向溢出

#### Scenario: 终端契约不受换肤影响

- **WHEN** 触屏设备打开任务工作台终端
- **THEN** 终端默认锁定、浮动锁钮与连接状态遮罩的层级与行为与改版前一致

#### Scenario: 无硬编码色值

- **WHEN** 审查改版后的样式表与组件
- **THEN** 除 token 定义外不存在新增硬编码 hex 色值，派生色均经 color-mix 生成

### Requirement: 版本未验证提示可关闭

全局「opencode 版本未验证」banner（`versionVerified === false` 触发）SHALL 提供「不再提示」关闭按钮。用户点击后系统 MUST 将该选择持久化于浏览器 localStorage（key：`ocdeck.versionNotice.dismissed`，值 `'1'`），此后该版本提示 MUST NOT 再展示——彻底关闭，opencode 版本变化后 MUST NOT 自动重新弹出，直至用户手动清除该存储项。关闭操作 MUST 仅作用于版本未验证提示，MUST NOT 影响 watchdog 降级告警的展示。localStorage 写入失败时 banner 当次仍然关闭（组件内状态），但不保证跨会话记住，且不阻塞其他功能。读取到任意非 `'1'` 值 MUST 视为未关闭；读取抛异常（如 `SecurityError`）MUST 捕获并视为未关闭，MUST NOT 向上抛出导致壳层渲染失败，banner 轮询与 watchdog 降级告警评估 MUST 照常进行。

#### Scenario: 点击不再提示

- **WHEN** 版本未验证 banner 展示中，用户点击「不再提示」
- **THEN** banner 立即消失并写入 localStorage；后续页面刷新、30s 轮询刷新、其他页面均不再展示版本未验证提示

#### Scenario: 彻底关闭不随版本复活

- **WHEN** 用户已关闭版本提示，之后 opencode 升级/降级为另一个未验证版本
- **THEN** 版本未验证提示仍不展示

#### Scenario: watchdog 告警不受影响

- **WHEN** 用户已关闭版本提示，且服务端进入 watchdog 降级状态
- **THEN** watchdog 降级告警照常展示

#### Scenario: 存储读取异常

- **WHEN** localStorage 读取抛异常（如 `SecurityError`）
- **THEN** 视为未关闭：版本未验证提示照常展示，组件不抛错，watchdog 告警评估不受影响

#### Scenario: 存储不可用

- **WHEN** localStorage 写入抛异常（如 SecurityError / quota 超限）
- **THEN** 本次点击仍关闭当前展示的 banner，不报错阻塞；下次会话可能重新展示

### Requirement: 侧栏任务导航后焦点落到终端

用户通过任务导航入口（侧栏任务项、工作台任务切换器、指挥中心任务行）导航到任务工作台后，系统 SHALL 将键盘焦点转移到该任务的终端输入，使后续键盘输入（含方向键）直接作用于 TUI 而非侧栏等导航元素。焦点转移 MUST 在终端就绪（可接收输入）后生效，且 MUST NOT 抢占用户已转移的输入焦点：焦点转移前若用户焦点已进入任何输入区（编辑器、提交框、文本框等），系统 MUST 取消本次焦点转移。终端处于锁定状态（见 `terminal-streaming` spec「触屏设备终端输入锁定」）时 MUST NOT 强制聚焦。对当前已打开任务的再次点击（同任务重复导航）MUST 与跨任务导航具有一致的焦点行为。普通断线重连 MUST NOT 触发焦点转移。

#### Scenario: 侧栏点击任务后方向键作用于 TUI

- **WHEN** 用户在侧栏点击某活跃任务导航到其工作台，终端渲染就绪
- **THEN** 键盘焦点位于终端，按上/下方向键直接操作 TUI（而非侧栏导航项）

#### Scenario: 再次点击当前任务同样聚焦终端

- **WHEN** 用户已在某任务工作台且焦点在侧栏，再次点击侧栏中该同一任务项
- **THEN** 键盘焦点转移到终端

#### Scenario: 不抢占用户输入焦点

- **WHEN** 任务导航后终端尚未就绪期间，用户已将焦点移入提交框等输入区
- **THEN** 终端就绪后 MUST NOT 抢夺焦点，用户输入不被打断

#### Scenario: 终端锁定时不强制聚焦

- **WHEN** 终端锁定能力启用且终端处于锁定状态，用户点击侧栏任务项
- **THEN** 系统 MUST NOT 聚焦终端 textarea，锁定状态保持

### Requirement: 侧栏宽度拖拽调整

应用侧栏 SHALL 支持拖拽调整宽度：侧栏右缘提供拖拽把手，拖动时侧栏宽度实时跟随；宽度 MUST 约束在 [180px, 480px]（默认 232px）。调整后的宽度 MUST 持久化于 localStorage（键 `ocdeck:sidebar-width`）并在刷新后恢复。侧栏折叠（⌘B 图标轨）与宽度调整互不干扰：折叠展开后 MUST 恢复用户调整后的宽度。

#### Scenario: 拖拽调整并持久化

- **WHEN** 用户拖拽侧栏右缘调整宽度后刷新页面
- **THEN** 侧栏以调整后的宽度渲染

#### Scenario: 折叠展开恢复自定义宽度

- **WHEN** 用户已自定义侧栏宽度，按 ⌘B 折叠为图标轨后再次展开
- **THEN** 侧栏恢复用户调整后的宽度而非默认宽度

### Requirement: 工作台页头分支展示（来源分支与当前分支）

任务工作台页头分支信息区 SHALL 按以下有序规则渲染。术语约定：「来源分支」= 任务 `base_ref` 的展示短名；「当前分支」= worktree 任务的 `branch` 字段，local-path 任务的文件系统当前 checkout 分支。MUST NOT 使用"目标分支"措辞。

1. dir 任务（gitless）：分支信息 span 整体不渲染，MUST NOT 新增路径或占位文本。
2. local-path 任务（repo 项目）：SHALL 展示文件系统当前 checkout 分支（单行仅当前分支，无来源行）；获取失败或分支为空（detached HEAD、git 异常）时不展示，静默降级，MUST NOT 展示占位文本。
3. worktree 任务：保留现有外层渲染条件（当前分支非空时才渲染分支信息区）。
4. worktree 且 `base_ref` 非空：两行展示——上行当前分支、下行来源分支（行序本身表达方向性，无箭头符号），来源分支视觉层级弱于当前分支（更小字号 + 更弱颜色 + 静态"派生自"图标）。
5. worktree 且 `base_ref` 为空串（历史任务或兼容性缺失）：仅展示当前分支单行，与现状完全一致，MUST NOT 展示"未知""-"等占位文本。

来源分支展示文本 SHALL 将全限定 ref 转换为短名：`refs/heads/<name>` → `<name>`；`refs/remotes/<name>` → `<name>`（保留 remote 段，如 `refs/remotes/origin/main` → `origin/main`）。「同名不去重」比较的是转换后的来源短名与当前分支名：两者相同仍正常两行各自展示，MUST NOT 做去重特判。展示分支名的完整未截断文本 SHALL 经 tooltip 可达。窄屏（页头分支信息区既有隐藏断点 ≤1024px）下分支信息随既有行为整段不展示，本期 MUST NOT 为窄屏新增展示。任务列表（指挥中心、项目管理、侧栏）MUST NOT 展示来源分支。

#### Scenario: worktree 任务两行展示当前与来源分支

- **WHEN** 打开 worktree 模式且 `base_ref` 为 `refs/heads/main`、当前分支为 `feature-x` 的任务工作台
- **THEN** 页头分支信息区两行展示：上行当前分支 `feature-x`（提亮）、下行来源分支 `main`（弱化 + 静态派生图标），tooltip 含两者完整文本

#### Scenario: 远端基线保留 remote 段

- **WHEN** 任务的 `base_ref` 为 `refs/remotes/origin/main`
- **THEN** 页头来源分支展示为 `origin/main`

#### Scenario: local-path 任务展示文件系统当前分支

- **WHEN** 打开 local-path 模式（repo 项目）任务的工作台，其路径当前 checkout 分支为 `feature-y`
- **THEN** 页头分支信息区单行展示当前分支 `feature-y`（无来源行）

#### Scenario: local-path 分支获取失败静默降级

- **WHEN** 打开 local-path 任务的工作台，当前分支获取失败（非 401 错误）或返回空串（如 detached HEAD）
- **THEN** 页头不渲染分支信息，不出现占位文本，不设置页面业务错误、不自动重试；401 响应沿用共享 API 客户端的既有认证失效流程，不受本降级语义约束

#### Scenario: dir 任务不渲染分支信息区

- **WHEN** 打开 dir 项目任务的工作台
- **THEN** 页头不渲染分支信息 span，不出现来源分支、路径替代文本或任何占位

#### Scenario: 历史任务 base_ref 空串降级

- **WHEN** 打开 worktree 模式但 `base_ref` 为空串的任务（如本特性上线前创建的历史任务）
- **THEN** 页头仅展示当前分支，与本特性上线前表现一致

### Requirement: 工作台页头分支名点击复制

任务工作台页头展示的每个分支名 SHALL 为独立的可复制控件：点击复制该控件自己显示的短名文本（所见即所得；显示被截断时仍复制完整名）。分支图标（⎇）与来源行的派生图标（↳）MUST 保持静态、不可点击。复制反馈 SHALL 经页面底部 toast 呈现：成功时 toast 含被复制的分支名（如 `已复制 feature-x`）；失败时 toast 指引 tooltip 兜底（如 `复制失败，完整分支名见悬浮提示`），MUST NOT 提供第三种失败 UI。每个分支控件 SHALL 有可发现性信号（复制指针、hover 提亮）与屏幕阅读器可辨的角色标注（aria-label 区分「复制来源分支」与「复制当前分支」）；tooltip SHALL 下沉到各分支控件并包含「点击复制」提示与完整分支文本。剪贴板 API 不可用时 SHALL 走既有降级链（execCommand 兜底）。`base_ref` 为空串时仅当前分支可复制，MUST NOT 渲染禁用态来源控件；来源与当前分支同名时两者 SHALL 照常各自独立可复制。窄屏（页头分支信息区既有隐藏断点 ≤1024px）下复制交互随展示一起不存在，本期无需处理。

#### Scenario: 复制来源分支成功

- **WHEN** 打开 `base_ref` 为 `refs/heads/main`、当前分支为 `feature-x` 的 worktree 任务工作台，点击来源分支 `main`
- **THEN** 剪贴板写入 `main`，页面底部 toast 显示「已复制 main」

#### Scenario: 复制当前分支成功

- **WHEN** 点击页头当前分支 `feature-x`
- **THEN** 剪贴板写入 `feature-x`，页面底部 toast 显示「已复制 feature-x」

#### Scenario: 复制失败反馈

- **WHEN** 点击分支名时剪贴板写入失败（Clipboard API 可用但写入被拒绝，或 API 不可用且 execCommand 降级失败）
- **THEN** 页面底部 toast 提示复制失败并指引 tooltip 兜底，tooltip 内含完整分支文本

#### Scenario: local-path 单分支复制

- **WHEN** 打开 local-path 任务的工作台（页头仅展示当前分支），点击该分支名
- **THEN** 剪贴板写入当前分支名，toast 反馈与双分支态一致

#### Scenario: 同名来源与当前分支各自复制

- **WHEN** 任务的来源短名与当前分支同名（如均为 `main`），分别点击两个分支控件
- **THEN** 两次均正常复制并各自 toast 反馈，不做去重特判

### Requirement: 工作台溢出菜单空态隐藏

任务工作台页头的「更多操作」溢出菜单入口 SHALL 仅在存在至少一个**可见**菜单项时渲染；当所有菜单项的既有显示条件均不满足时，整个菜单入口（按钮及其容器）MUST NOT 渲染，MUST NOT 以置灰占位项替代。菜单项的**可见性**仅由其显示条件决定（init 日志项仅 `init_status = failed` 时可见；删除项仅 `status ≠ active` 时可见，顺序保持"日志→删除"）；菜单项的禁用状态（如过渡状态下删除项 disabled）MUST NOT 参与入口显隐判定。可见菜单项集合随任务状态变化时，入口的显隐 MUST 随之动态更新（同一订阅数据驱动，无额外请求）。菜单项由非空变为空导致入口隐藏时 MUST 同时关闭展开状态；后续菜单项恢复时仅显示关闭的触发器，MUST NOT 自动展开菜单或调用任何操作回调。

#### Scenario: 无可见菜单项时入口隐藏

- **WHEN** 打开 `status = active` 且 `init_status ≠ failed` 的任务工作台
- **THEN** 页头不渲染「更多操作」溢出菜单入口

#### Scenario: 存在可见菜单项时入口出现

- **WHEN** 打开 `init_status = failed` 或 `status ≠ active` 的任务工作台
- **THEN** 页头渲染「更多操作」溢出菜单入口，点开可见满足条件的菜单项

#### Scenario: 过渡状态禁用项保留入口

- **WHEN** 任务处于过渡状态（`isTransitional` 集合：`creating`/`activating`/`suspending`/`deleting`）且 `init_status ≠ failed`
- **THEN** 「更多操作」入口保留渲染，菜单内删除项显示且处于禁用状态

#### Scenario: 状态迁移驱动入口动态显隐

- **WHEN** 当前任务由 `active` 迁移为 `suspended`（删除项变为可见）
- **THEN** 「更多操作」入口随订阅推送的数据更新而出现，无需手动刷新页面

#### Scenario: 展开中入口隐藏后恢复不自动展开

- **WHEN** 溢出菜单处于展开状态，期间可见菜单项变为空（入口隐藏），随后菜单项恢复（入口重新出现）
- **THEN** 恢复后的入口为关闭状态，菜单不自动展开，不调用任何操作回调

### Requirement: 任务设置页任务信息卡片

任务工作台的设置页签 SHALL 提供单卡片「任务信息」区块。展示态下字段连续排列（不区分只读区与编辑区）：项目、状态、基础分支（dir / local-path 任务显示路径替代）、worktree 路径、创建时间、任务名称、分支（gitless 任务 MUST NOT 渲染分支行）。卡片头部 SHALL 提供单一「编辑」按钮；点击进入编辑态：任务名称变为可编辑输入、分支 slug 变为可编辑输入（仅 worktree 模式任务；dir / local-path 任务编辑态不出现分支 slug 输入），其余字段保持只读展示，同时提供「取消」与「保存」。编辑态分支 slug 输入 SHALL 实时展示最终分支名预览（沿用该任务当前分支的原有前缀）。取消 MUST 放弃全部未保存修改回到展示态。

保存语义：任务名称与分支 slug 在同一次保存中提交，相互独立校验——两项均未修改时保存为幂等同值写（成功、无实际变更）；名称非法（trim 后为空）或 slug 非法/冲突时 MUST 展示服务端错误并保持编辑态，已确认的其他项修改 MUST NOT 落账（整次保存原子成功或失败）。保存时若分支 slug 发生变化，MUST 先弹出危险确认（说明旧分支名将废弃、worktree 路径与提交内容不变，复用既有危险确认 modal 模式），用户确认后才发起保存；仅名称变化时无需确认。保存成功回到展示态并展示新值。

#### Scenario: 展示态字段连续排列

- **WHEN** 用户打开任务工作台设置页签
- **THEN** 「任务信息」卡片以展示态连续列出项目、状态、基础分支（或路径）、worktree 路径、创建时间、任务名称、分支，卡片头部有「编辑」按钮

#### Scenario: 进入编辑态修改名称

- **WHEN** 用户点击「编辑」，修改任务名称后点击「保存」（分支 slug 未变）
- **THEN** 无需确认直接保存，成功后回到展示态并展示新名称

#### Scenario: 修改分支 slug 需危险确认

- **WHEN** 用户在编辑态修改分支 slug（预览显示新分支名）并点击「保存」
- **THEN** 弹出危险确认（说明旧分支名将废弃、worktree 路径与提交内容不变），确认后才发起保存；取消确认则留在编辑态

#### Scenario: 保存失败保持编辑态

- **WHEN** 保存因名称为空或 slug 非法/冲突被服务端拒绝
- **THEN** 展示错误信息，保持编辑态与用户输入，任务名称与分支均保持原值

#### Scenario: gitless 任务编辑态无分支输入

- **WHEN** 用户对 dir 项目或 local-path 模式任务点击「编辑」
- **THEN** 编辑态仅任务名称可编辑，不出现分支 slug 输入

#### Scenario: 取消放弃修改

- **WHEN** 用户在编辑态修改了名称或 slug 后点击「取消」
- **THEN** 回到展示态，全部字段展示原值，未发起任何保存请求

### Requirement: 任务详情页终端 tab 切换聚焦

用户在任务详情页点击「终端」或某个「shell N」标签页后，系统 SHALL 将键盘焦点转移到该标签页对应终端的输入，使后续键盘输入直接作用于该终端。重复点击已激活的终端标签页 MUST 同样产生聚焦。「Git」「设置」标签页以及非用户点击导致的程序性标签页切换 MUST NOT 产生聚焦。聚焦 MUST 在对应终端就绪（可接收输入）后生效；点击时终端未就绪的，聚焦在就绪后生效，但等待必须有界（超时放弃本次聚焦，参数见 design）。聚焦 MUST NOT 抢占用户已转移的输入焦点：聚焦生效前若用户焦点已进入任何输入区（编辑器、提交框、文本框等），系统 MUST 取消本次聚焦。目标终端处于锁定状态（见 `terminal-streaming` spec「触屏设备终端输入锁定」）时 MUST NOT 强制聚焦。等待就绪期间用户切换到其他标签页或离开任务详情页时，本次聚焦 MUST 取消。既有任务导航聚焦（见「侧栏任务导航后焦点落到终端」）行为 MUST 保持不变：shell 终端 MUST NOT 因任务导航入口（侧栏任务项、工作台任务切换器、指挥中心任务行）点击而被聚焦。

#### Scenario: 点击终端标签页聚焦 TUI

- **WHEN** 用户在任务详情页点击「终端」标签页，TUI 终端渲染就绪
- **THEN** 键盘焦点位于 TUI 终端输入，后续键盘输入直接作用于 TUI

#### Scenario: 点击 shell 标签页聚焦对应 shell

- **WHEN** 用户在任务详情页点击某个「shell N」标签页，该 shell 终端渲染就绪
- **THEN** 键盘焦点位于该 shell 终端输入，后续键盘输入直接作用于该 shell

#### Scenario: 重复点击已激活终端标签页仍聚焦

- **WHEN** 当前已是某终端标签页，用户焦点已移出终端（如点击了页面其他区域），再次点击该同一终端标签页
- **THEN** 键盘焦点重新转移到该终端输入

#### Scenario: 非终端标签页不聚焦

- **WHEN** 用户点击「Git」或「设置」标签页
- **THEN** 系统 MUST NOT 将键盘焦点转移到任何终端

#### Scenario: 不抢占用户输入焦点

- **WHEN** 用户点击终端标签页后终端尚未就绪期间，用户已将焦点移入提交框等输入区
- **THEN** 终端就绪后 MUST NOT 抢夺焦点，用户输入不被打断

#### Scenario: 终端锁定时不强制聚焦

- **WHEN** 终端锁定能力启用且目标终端处于锁定状态，用户点击其标签页
- **THEN** 系统 MUST NOT 聚焦终端 textarea，锁定状态保持

#### Scenario: 等待就绪期间离开则取消

- **WHEN** 用户点击终端标签页后终端尚未就绪，随后用户切换到其他标签页或离开任务详情页
- **THEN** 该次聚焦请求取消，终端后续就绪时 MUST NOT 聚焦

### Requirement: 并行工作区菜单可见性管理

系统 SHALL 在设置的「菜单管理」子标签中提供「显示『并行工作区』」开关，默认显示，并在当前浏览器持久化。隐藏时 MUST 从桌面侧栏、折叠导航与窄屏等价导航中移除入口及其键盘 Tab 顺序；重新开启后恢复原位置。该开关 MUST NOT 重定向当前页面、禁用 `#/parallel` 直达、清除并行布局、停止任务或断开终端。存储写入失败时 SHALL 保持原逻辑状态并告知用户，不得假装保存成功。

#### Scenario: 隐藏并恢复并行入口

- **WHEN** 用户在 `#/configs#menu` 关闭「显示『并行工作区』」
- **THEN** 并行导航入口立即从当前设备的所有导航形态消失，并在刷新后保持隐藏；重新开启后恢复到指挥中心之后

#### Scenario: 隐藏不妨碍工作区直达

- **WHEN** 并行导航入口被隐藏，用户直接打开 `#/parallel` 或从任务工作台返回并行工作区
- **THEN** 应用正常展示并行工作区及本机保存的栏位，不重定向、不停止任务，也不改写布局

#### Scenario: 菜单偏好保存失败

- **WHEN** 浏览器拒绝写入菜单可见性偏好
- **THEN** 设置页显示错误，开关逻辑状态和导航可见性保持原值，不伪造持久化成功

#### Scenario: 菜单管理子标签深链

- **WHEN** 用户打开 `#/configs#menu`
- **THEN** 设置页打开并选中「菜单管理」子标签

### Requirement: 并行工作区导航入口与页面壳层

全局导航 SHALL 提供「并行工作区」顶层入口，使用户能够进入独立的 `#/parallel` 页面；桌面端该入口 MUST 位于全局侧栏，窄屏在侧栏隐藏时 MUST 提供等价可达入口。并行工作区页面 SHALL 在应用壳层内使用可用的内容宽度与高度承载工作栏，不受管理页面定宽内容区约束。进入或离开并行工作区 MUST NOT 修改用户已有的侧栏折叠或侧栏宽度。并行工作区 MUST NOT 提供、继承或持久化任务工作台的 Zen 状态；现有任务工作台离开页面即重置 Zen 的生命周期契约 MUST 保持不变。

#### Scenario: 从侧栏进入并行工作区

- **WHEN** 用户在桌面全局侧栏点击「并行工作区」
- **THEN** 应用在不整页重载的情况下导航至 `#/parallel`，全局壳层与服务状态提示保持可用

#### Scenario: 窄屏入口可达

- **WHEN** 用户在窄屏打开全局导航
- **THEN** 用户可找到并进入「并行工作区」，无需先切换到桌面视口

#### Scenario: 工作区使用可用空间

- **WHEN** 用户从管理页面进入并行工作区
- **THEN** 工作栏使用内容区的可用宽度与高度，不被管理页定宽容器压缩

#### Scenario: 既有布局偏好不受影响

- **WHEN** 用户以自定义侧栏宽度和折叠状态进入再离开并行工作区
- **THEN** 既有侧栏偏好保持原值，并行工作区自身不出现 Zen 状态

#### Scenario: 任务 Zen 生命周期保持现状

- **WHEN** 用户从处于 Zen 状态的任务工作台离开并进入并行工作区
- **THEN** 该任务按既有离页规则结束 Zen 会话，并行工作区不继承或恢复该状态
