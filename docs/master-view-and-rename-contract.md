# Master 对比视图 + Review 重命名（契约增量，冻结）

基础契约：`docs/review-centric-refactor-contract.md`，本文件为其增量，冲突时以本文件为准。

## M1. 「与 master 对比」第三视图

### M1.1 语义

- 基线 = **master 类分支的当前 tip**（two-dot 语义：`masterTip → 工作区`），随 master 移动，**不做主动 fetch**。
- 用途：pre-merge 体检——master 侧演进与本任务改动叠加后的真实差异。

### M1.2 基线解析（自动选择，冻结优先级）

依次取第一个解析成功的 ref：
1. `refs/remotes/origin/master`
2. `refs/heads/master`
3. `refs/remotes/origin/main`
4. `refs/heads/main`

- 全部失败 → 该视图不可用：视图分段中的「master」选项**禁用**并带 tooltip「仓库无 master/main 分支」，前端据此不发起请求。
- 可用性判定：`GET git/status?view=master` 在基线不可解析时返回 `invalid_state`（文案「仓库无 master/main 分支」）；前端首次收到后缓存并禁用该选项。**更优替代（推荐实现）**：status 响应增加可选字段 `viewAvailable` 或在 working/task 响应中带 `masterAvailable bool`——实现任选其一，保持单一端点语义简单即可，报告中说明选择。
- unborn master ref 不存在之外的异常（如仓库无 remote）按上述优先级自然回退。

### M1.3 视图行为

- 列表、diff、reviewed 三态、discard、级联、屏蔽过滤与 task/working 完全同构：每路径一行、指纹 `(masterTip blob, 工作区)`。
- **scope 新增 `'master'`**：`diff_reviewed_files` CHECK 约束扩展为 `('task','working','master')`——直接改 0021 迁移（未发布）。三视图审阅状态互相独立。
- **discard 在 master 视图下禁用**：two-dot 基线的 restore 语义是"把文件改成 master 的样子"——这会销毁任务在 merge-base 之上的合法改动，与用户预期（撤销=回到任务应有的状态）严重不符。行 ⋯ 菜单不展示撤销项（不是 disable 理由文案，直接不渲染）。
- **committedAhead 在 master 视图恒为 false 或不返回**（无意义）。
- `GET git/diff?scope=master`、PUT/DELETE/batch reviewed 的 scope 同步扩展。
- 头部显示实际解析到的基线 ref 与短 OID（如 `origin/master@a1b2c3d`），让用户知道对比的是哪个状态、有多久没更新——**只读展示，不提供 fetch 按钮**（用户决策：不主动 fetch）。

### M1.4 性能约束

- 复用 `viewBase` 同源解析；status 固定调用次数不变（raw+numstat+porcelain），master 视图无 committedAhead 额外调用。
- fpNow 只对已有 master scope 记录的路径计算。

## M2. Git → Review 重命名（用户可见层）

### M2.1 必改（用户可见）

- tab 标签 `Git` → `Review`（TaskWorkbenchPage.tsx:799）。
- 面板内用户可见文案中作为产品概念出现的「Git」：面板标题/空态文案/错误提示等（逐一 grep 判断；**git 作为技术概念**的文案——如「git 仓库」「非 git 任务」错误提示——保留不改）。
- 浏览/变更分段、hunk 导航等已有中文文案不受影响。

### M2.2 不改（内部实现，避免无价值 churn）

- API 路由 `/git/*`、表名 `diff_*`、Go 包/符号、TS 类型/函数名（`GitPanel`/`gitStatus` 等）、CSS 类名 `git-*`、localStorage 键、GIT_TAB 常量值 `'git'`（注意：若该值持久化在用户的 tab 状态/URL/localStorage 中，改动会破坏存量用户现场，**必须保持 `'git'` 值不变**——先核实持久化点再决定，默认不改）。
- 组件文件名 GitPanel.tsx 等。

### M2.3 验证

- 前端测试中新旧断言同步更新；构建+全量测试绿；Go 零改动（本增量纯前端+后端 scope 扩展）。

## M4. 全局屏蔽规则（用户决策修订版，冻结）

> 本节为修订版：用户明确「放在全局设置里」，推翻最初的项目级单一作用域与任务级设置区方案。

### M4.1 作用域模型

- **生效规则 = 全局 ∪ 项目**（并集，任一命中即屏蔽；项目只能增加不能减去全局规则）。
- 全局级：存储 `<dataDir>/review-ignore.json`（`{"patterns":[...]}`，原子 rename，0600，损坏降级为空+日志），API `GET/PUT /api/v1/config/review-ignore`，形状 `{"patterns":[...]}`，校验与项目级完全一致（200 条/256 字符/非法 glob 422/根锚定）。
- 项目级：原有 `GET/PUT /projects/{id}/review-ignore` 不变，GET 只返回项目自身规则（不返回并集），便于编辑。
- 匹配器与校验在共享包 `internal/infrastructure/reviewignore`（`Compile`/`Normalize`/`Matcher.Ignored`）。

### M4.2 前端

- **全局编辑器**：SettingsPage 新增「Review」子标签（路由 configs tab `review`），共享组件 `ReviewIgnoreEditor`（逐行编辑+作用域文案+三类示例常驻+保存反馈），文案「全局生效，应用于所有项目的 review 列表」。
- **项目级编辑器**：Review 面板 ⋯ 菜单「屏蔽规则…」保留，标题「屏蔽规则（项目级）」，文案「与全局规则叠加生效，仅影响本项目」。
- GitPanel 加载时并行拉取全局+项目两端点，展示层过滤（ReviewPanel/角标/收尾统计）与服务端列表过滤都用并集。
- 不做实时跨页同步；GitPanel 激活/保存时自行刷新。
- 三类示例常驻文案（解决"不知道能配文件夹/文件类型"）：文件类型 `*_test.go`/`*.snap`；文件夹 `docs/**`/`vendor/**`/`**/fixtures/**`；根锚定 `/go.sum`。
- 行级「屏蔽此文件模式…」入口保留（写入项目级）。

## M3. 分工建议

- 后端 lane：M1 全部（scope 扩展、基线解析优先级、status/diff/reviewed 扩展、discard scope 排除 master）。M4 零后端改动。
- 前端 lane：M1.3 前端部分（第三分段、基线 ref 展示、master 视图禁用态、discard 菜单隐藏）+ M2 全部 + M4 全部。
