## ADDED Requirements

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

## MODIFIED Requirements

### Requirement: 路由收敛与旧链重定向

系统 SHALL 将路由收敛为：`#/`（指挥中心）、`#/parallel`（并行工作区）、`#/task/:id`（任务工作台，保留 `?from` 来源感知返回）、`#/projects`（项目管理，`#/projects#<projectID>` 深链选中项目）、`#/configs`（设置，`#appearance|#env|#opencode|#ai|#notifications|#palette|#tools` 深链子标签）。旧路由 MUST 重定向而非 404：`#/active` → `#/`；`#/ai-config` → `#/configs#ai`；`#/project/:id` → `#/projects#<id>`。非法深链 MUST 有恢复路径：`#/projects#<不存在的id>` 回退为不选中任何项目（展示项目列表与空详情占位）；`#/configs#<未知tab>` 回退为 `#appearance`；`#/task/<不存在的id>` 保留现有 notFound 页与返回列表入口。工作台 `?from` 来源感知 MUST 归一为单一映射：`?from ∈ {home, projects, active}`，其中 `active` 为 legacy 别名映射到 `home`（旧 `#/task/:id?from=active` 链接不断）；未知值/缺省 → `home`；返回链接由统一函数解析（`home → #/`、`projects → #/projects#<projectID>`）。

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
