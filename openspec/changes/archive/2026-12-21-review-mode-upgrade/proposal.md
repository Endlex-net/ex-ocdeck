# Proposal: review 优先的 Git 面板重构（review-mode-upgrade）

## Why

ocdeck 的 Git 面板最初按「git 客户端」心智建造：staged/unstaged/untracked 拆行、行首 commit 勾选、常驻 commit 框。但实际使用中，commit/push 几乎全部由 AI agent 在 shell 中完成，人类在面板中的第一性动作是 **review agent 产物**。错位带来四个系统性硬伤：

1. **无审阅状态**：无法表达"此文件已审"，agent 多轮改动下漏审/重复审无法避免；
2. **暂存区假象反噬 review**：`staged` diff 实际是 HEAD vs 工作区（并非 Index），同路径 MM 拆两行制造认知负担；agent 中途 `git add` 导致已打批注从 diff 视图隐身、`git commit` 后文件从未提交列表蒸发、审阅进度清零；
3. **阅读导航薄弱**：无符号跳转、无文件内搜索（浏览器 Cmd+F 被 CM6 虚拟滚动废掉）、无 hunk 导航、复制代码与批注手势冲突；
4. **人机操作无同步**：人类行内编辑/撤销对 agent 完全不可见，agent 后续可能把人类改动改回去。

## What Changes

- **审阅状态机**：新增 reviewed 三态（unreviewed/reviewed/outdated），SQLite 持久化 + 双侧内容指纹（SHA256，blob 侧 OID/工作区流式哈希）+ PUT 携带 expectedFingerprint 的 409 乐观并发防过期盖章；`git add`/`git commit` 后内容未变指纹相等，已审状态自动保持。
- **视图模型重构**：消灭 staged/unstaged 拆行（每路径一行），删除 branch-diff 整组端点与 ref/untracked 参数；三视图——任务变更（merge-base→工作区自动基线，含降级链）、未提交（HEAD→工作区）、master 对比（master tip→工作区，自动选 ref）。
- **git 客户端外壳拆除**：行首 commit checkbox 与常驻 commit 框移除；push 收进溢出菜单；全部已审时收尾条「通知 AI 提交」（复用批注投递通道）。
- **人类改动同步机制**：diff_human_ops 折叠记账（行内编辑/单文件撤销），baseline zlib 快照 + 发送时逐行明细，随批注/通知提交自动附带「期间人类手动改动」，防止 agent 覆盖人类修改；单文件 discard（restore/delete + 原子三连 + 二次确认）。
- **文件屏蔽**：项目级 + 全局并集的 review-ignore 规则（gitignore 子集 glob），服务端过滤 status/files，前端过滤批注展示。
- **阅读导航**：LSP（gopls）旁路接入——语义高亮、Cmd+Click 定义/用法跳转（go/ast 读写分类、生成文件过滤、implementation 补齐）、hover 信息卡、状态灯；hunk 导航 + @codemirror/search；sticky diff 头部；批注胶囊手势（拖选→胶囊→点击才开卡，复制零干扰）；Material Deep Ocean 配色；GoLand 风格文件图标。
- **进程资源监控**：设置页资源监控（procmon ps 采集、opencode 归属限定、shell 命令按进程组归集、30s 后台采样 + 24h 趋势折线）。
- **持久化**：review UI 现场 localStorage 持久化（视图/筛选/选中/折叠），重启浏览器不丢。

## Capabilities

### New Capabilities

- `process-monitoring`：进程资源采集、归属归集、后台采样与趋势统计。
- `lsp-navigation`：LSP 进程池管理、语义 token/悬停/导航端点与前端手势交互。

### Modified Capabilities

- `git-operations`：工作区状态查询语义重构（每路径一行、三视图、reviewed 三态与指纹、discard/human-ops/review-ignore），删除 branch-diff 与暂存区拆行语义。

## Impact

- **代码**：`internal/`（git/task/api/store/lsp/procmon）与 `web/src/`（GitPanel 重写为单一 diff 状态机、nav/editor 新组件、DiffViewer/annotation-ext 手势重构）大范围变更；迁移 0021–0025。
- **API**：`git/diff` 参数形态变更（scope 替代 ref/untracked，破坏性）；删除 `git/branch-diff/*`；新增 `git/reviewed*`、`git/discard`、`git/human-ops`、`git/files`、`lsp/*`、`system/processes*`、`config/review-ignore`。
- **数据**：SQLite 新增 diff_reviewed_files、diff_human_ops、diff_review_submission_ops、review_ignore_patterns、resource_samples；迁移 0024 表重建修复存量库 CHECK 漂移（教训：迁移一经应用只能新增不能改写）。
- **UI**：Git 面板更名 Review；Material Deep Ocean 编辑器主题；设置页 Review 子标签（屏蔽规则+Diff 风格）与资源监控 tab。
- **依赖**：新增 `@codemirror/search`；LSP 依赖宿主 gopls（可选，未安装 fail-open 降级）。
