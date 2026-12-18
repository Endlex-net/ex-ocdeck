# Review-Centric Git 面板重构 — 实现契约（冻结）

> 来源：2026-12-18 review-centric 方向重构。用户拍板：「不需要 git 客户端能力，git 的真正用途是 review」「直接重构，不保留兼容」「分支对比合并为任务变更主视图」「人类改动需要明细（哪些行改了）并同步给 AI」。
> 本文档是本轮重构的**唯一契约来源**，覆盖并取代 `docs/review-mode-p0-contract.md` 中与之冲突的部分（P0 中未被推翻的机制继续有效，见 §1 继承清单）。
> 已拍板不做：since-last-review 快照表、Tier1/LSP 符号跳转、行首级联审阅圆圈、键盘快捷键、staged/unstaged 拆行、行首 commit checkbox、常驻 commit 框、partial staging、worktree 标记文件/AGENTS.md 注入、操作即推送、自动重盖章、操作历史时间线/撤销回收站、重命名 UI。

## 0. 已证实的代码事实

- P0 已交付（未 commit）：reviewed 三态 + 指纹 + 409 + 目录聚合 + 浏览双模式 + hunk 导航 + @codemirror/search + agentBusy 边沿静默刷新。细节见 `docs/review-mode-p0-contract.md`。
- staged 条目 diff 语义 = HEAD vs 工作区（`internal/task/gitops.go:169-184`）；unstaged = Index vs 工作区。
- 批注按 `(path, ref, untracked)` 三元组过滤（`web/src/components/diff/review-utils.ts:18-22`）——agent `git add` 后 ref 从 `''` 变 `'HEAD'`，**批注从 diff 视图隐身**（现存 bug，本契约修复）。
- 批注投递闭环完整：`diff_annotations` + `diff_review_submissions` + scheduler（2s tick）+ `(id, revision)` CAS 清理 + `delivery_unknown` 不自动重投。
- 已提交（branch）条目被硬编码只读门控：不传 `annotations/onCreateAnnotation/editIO`（`GitPanel.tsx` `renderCommittedDiff`）。
- `POST /git/file` 编辑写回有 baseHash 乐观锁，409 保留人类草稿；**但对 agent 完全无记录**。
- `git.Commit` 后端执行 `git add -- <paths>` + `git commit -m`；全栈无 stage/unstage/discard 接口。
- numstat 现状双计失真：ops.go 将 `--cached` 与工作区 numstat 相加。
- PromptPort 每次调用触发一轮真实 LLM 执行；无 noReply 静默注入；用户日常在 tmux TUI 直接指挥 AI（ocdeck 无法拦截 TUI 对话）。
- `git diff --raw --no-abbrev -z <tree-ish>`（单 tree-ish，无第二 ref）输出该 tree 与**工作区**的净差异；`--no-renames` 保证与单文件按新路径读取语义一致。

## 1. 从 P0 继承的机制（不重新设计，继续有效）

- 指纹字节格式：`SHA256("ocdeck-diff-fp-v1"+\x00+sideFP(old)+\x00+sideFP(new))`，`sideFP = existsFlag+\x00+mode+\x00+digest`；工作区侧 digest = 原始字节流式 SHA256（symlink=目标文本、gitlink=OID+dirty、非 regular=不存在）；blob 侧 digest = blob OID 原文。
- stat 快路（dev/ino/size/mtime_ns/mode，mtime<2s racy 强制重算）、GitlinkStatusDigest 零 fork 派生。
- PUT 携带 expectedFingerprint 不匹 409；batch skipOutdated 默认 true。
- 前端圆圈规则：unreviewed 点击=打开、reviewed/outdated 点击=取消；标记按钮在 `.git-diff-header` 右端。
- 目录溢出菜单批量盖章+二次确认+跳过 outdated；「变更 | 浏览」双模式与隔离规则；hunk 导航；@codemirror/search；agentBusy true→false 边沿静默刷新（「谁是最新序号谁负责清理 loading」）。

## 2. 列表与视图模型重构

### 2.1 主视图：任务变更（merge-base → 工作区）

- **定义**：文件列表 = `git diff --raw --no-renames --no-abbrev -z <mbOID>`（merge-base tree vs 工作区）+ untracked 枚举的**并集**，**每路径唯一一行**，无 staged/unstaged 拆分、无 committed/uncommitted 区分。
- numstat 同源单次：`git diff --numstat -z <mbOID>`；删除旧的 cached+worktree 双调用相加逻辑。
- baseRef 来源：任务的 `base_ref`（与现有 branch 视图输入语义一致）；mbOID = merge-base(baseRef, HEAD)。**无 baseRef / unborn HEAD / 无 merge-base 时自动降级为「HEAD → 工作区」**（unborn 时 HEAD 侧全空 = 全部按新增）。
- **次级视图「未提交」保留**：HEAD → 工作区（单 raw 调用同款）。两个视图共用一个分段切换「任务变更 | 未提交」，与「变更 | 浏览」正交。原「未提交 | 分支对比」分段与 base 手动输入框**删除**。
- 手动指定 base 的高级入口：**不做**。任务 baseRef 是唯一基线来源。

### 2.2 reviewed 模型简化

- scope 收敛为 `'task' | 'working'` 两种（迁移重写：0021 未发布，直接改 DDL，`CHECK (scope IN ('task','working'))`；废弃记录不迁移）。
  - `task` 视图条目：fpNow = (merge-base blob OID 或不存在, worktree digest)
  - `working` 视图条目：fpNow = (HEAD blob OID 或不存在, worktree digest)
- **删除**：`primaryWorkingFingerprint`/MM 保守聚合/`workingReviewState` 双视图逻辑、`fpStaged/fpUnstaged` 双路、PUT 对 staged-or-unstaged 双匹配的容忍。PUT 只对当前打开条目的单一 fpNow 比对。
- **删除 `ReadIndexSideContent` 在审阅链路的全部依赖**（diff 读取本身若不再需要也可一并删——实现时确认没有其他调用方）。
- **继承语义变化（用户可感知，需文案）**：agent commit 后，working 视图文件消失（预期）；**task 视图文件不消失**——merge-base blob 与工作区字节均未变 → fpNow 不变 → 已审自动保持。这是本重构的核心收益。
- batch/PUT/DELETE/409 响应形状沿用 P0，仅 scope 值域变化。`base` 字段删除（基线不再由用户输入，来自任务 baseRef）。

### 2.3 diff 读取语义统一

- 单文件 diff 新侧**永远 = 工作区**（task 视图与 working 视图一致），旧侧分别为 merge-base blob / HEAD blob。
- 原 branch-diff 双 blob（merge-base vs HEAD）端点**废除**（`GET git/branch-diff/*` 整组删除）；「任务变更」复用 `GET git/diff` 扩展 `scope` 参数或等价形态——具体路由形状实现自定，但必须：**一个端点服务两个视图，参数正交，utracked 组合约束沿用**。
- 已提交文件批注/编辑门控**解除**：所有条目统一传 `annotations/onCreateAnnotation/editIO`（新侧=工作区活文件，天然可编辑可批注）。

### 2.4 Git 客户端外壳拆除

- **删除**：行首 commit checkbox、`.git-commit-box`（计数/全选/textarea/提交按钮）、`POST /git/commit` 的前端调用、`viewRef/baseAppliedRef/invalidateCommittedCache` 等 commit 同步状态税、`committedSel/committedDiff/branchFocus` 双 diff 状态机（合并为单一 diff 状态）。
- **后端 `POST /git/commit` 与 `POST /git/push` 保留**（低频兜底+人类门控），前端：push 收进面板工具栏 `⋯` 溢出菜单（新增），commit 不出现在 UI。
- 行首布局定稿：`[审阅圆圈] [文件名(颜色)] … [批注计数] [+adds/−dels]`。

## 2.4.1 API 精确形状（冻结——两 lane 并行实现的对接面，不得偏离）

- **列表**：`GET /api/v1/tasks/{id}/git/status?view=task|working`（`view` 缺省 = `working`）。
  - 响应沿用现有 status 外壳，但 `files` 中**每路径唯一一行**（无 staged/unstaged 复制行），每条目：
    ```json
    {"path":"a/b.go","additions":12,"deletions":3,"isBinary":false,"reviewState":"unreviewed|reviewed|outdated","committedAhead":true}
    ```
  - `committedAhead`：HEAD blob 与 merge-base blob 对该路径是否不同（仅 `view=task` 有意义；`working` 视图恒 false 或省略）。计算允许每次刷新一次额外 `git diff --raw -z <mb> <head>` 调用（常数级，§7 的例外，仅此一处）。
  - untracked 文件照常并入（reviewState 可标记）；不再区分 staged/unstaged/untracked 行类别。
- **单文件 diff**：`GET /api/v1/tasks/{id}/git/diff?path=<p>&scope=task|working`。
  - `ref`/`untracked` 参数**删除**（传了按 invalid_input 或忽略均可，实现自定并报告）。
  - 响应沿用现有 `GitDiffResult` 八字段 + P0 的 `fingerprint`/`reviewState`。
- **reviewed**：`PUT/DELETE /git/reviewed`、`POST /git/reviewed/batch` 沿用 P0 形状，但 `scope` 值域 `task|working`，**`base` 字段删除**。
- **撤销**：`POST /api/v1/tasks/{id}/git/discard`，body `{"path":"a/b.go","scope":"task|working"}`（scope 决定 restore 基线=merge-base 或 HEAD）。
  - 200 响应：`{"mode":"restore|delete","clearedAnnotations":2}`。
  - 错误：path 非法→invalid_input；unmerged/gitlink→invalid_state；其他→git_error。
- **人类操作**：
  - `GET /api/v1/tasks/{id}/git/human-ops` →
    ```json
    {"ops":[{"path":"a/b.go","opType":"edit|discard","discardMode":""|"restore"|"delete","diffstat":"+12 −3","updatedAt":1737...}]}
    ```
    `diffstat` 为字符串（无法计算时为空串）。
  - `DELETE /api/v1/tasks/{id}/git/human-ops`：body 可选 `{"paths":["a/b.go"]}`；body 缺失或 paths 为空数组 = 清空全部。204 无响应体。
- **submissions**：`POST /api/v1/tasks/{id}/annotation-submissions` body 扩展：
  ```json
  {"type":"review|commit|human_ops","annotations":["id1"],"note":""}
  ```
  `type` 缺省 = `review`；`commit`/`human_ops` 类型允许 `annotations` 为空数组。响应形状不变。`type` 落库（`diff_review_submissions` 加列或入 payload 元数据，实现自定但查询历史时可区分）。

### 2.4.2 补充裁决（冻结）

- **numstat 与 raw 对齐**：`git diff --numstat -z --no-renames <mbOID>`（working 视图用 HEAD），与 raw 同参数集，保证逐路径可对齐。
- **列表条目不再携带** `staged/unstaged/x/y` 字段（删除）；前端不得依赖。
- **untracked 参数整体废除**：diff 端点不再有任何视图之外的模式开关。untracked 文件的 diff 自然成立（旧侧不存在、新侧工作区），无需特殊参数。
- **discard 无源情形**：scope=task 时若 merge-base 中该路径不存在（文件是 merge-base 之后新增的），restore 无基线 → **删除工作区文件**（mode 返回 `delete`）。同理 scope=working 时 HEAD 中不存在 → 删除。即 `restore` 仅当基线侧存在该路径，`delete` 为其余一切情形（含本就 untracked）。
- **批注 API 不加 scope 入参**：创建/列表均不带视图维度。`computeStale` 基线固定：**new 侧 = 工作区**（两视图天然一致）；**old 侧 = 任务 baseRef 可解析时为 merge-base blob，否则 HEAD blob**（即与 task 视图语义一致、自动降级）。创建请求中的 `ref`/`untracked` 字段不再被接受（或忽略写 `''`），store 写固定值。
- **`GET /git/human-ops` 为独立端点**（§2.4.1 已冻结形状），不并入 status。

## 2.5 文件屏蔽规则（review-ignore）

> 用户原话：「我需要支持一些文件的屏蔽，无论是文件列表，还是 review 列表都不展示，比如 go 的测试文件」

### 2.5.1 语义

- 命中屏蔽规则的路径：**不出现在**任务变更/未提交列表、浏览文件树、进度计数（已审 X/Y 的分母分子都不计）、目录聚合、批量盖章范围、待审筛选结果。
- 屏蔽是**纯展示与统计层过滤**：`diff_reviewed_files`/`diff_annotations`/`diff_human_ops` 既有记录**不删除**，解除屏蔽后原样恢复；diff 端点本身**不过滤**（直接 URL/导航仍可达，不阻断极端情况的人工检查）。
- 无反向否定语法、无目录-only 语义——保持最小规则集。

### 2.5.2 模式语法（gitignore 子集，冻结）

- 逐行一个 glob；空行与 `#` 开头行忽略。
- `*` 匹配段内任意字符（不跨 `/`）；`?` 匹配段内单字符；`**` 可跨目录；`[abc]` 字符类。
- **不含 `/` 的模式匹配任意层级目录下的 basename**（如 `*_test.go` 命中所有目录的 Go 测试文件）；含 `/` 的模式相对于仓库根匹配（如 `web/dist/**`）。
- 实现：后端用双星 glob 库或自实现匹配器（若引新依赖需在报告中说明；Go 标准库 `path.Match` 不支持 `**`，注意）。

### 2.5.3 存储与 API

**作用域模型（修订，以 `docs/master-view-and-rename-contract.md` M4 为准）：生效规则 = 全局 ∪ 项目（并集，任一命中即屏蔽；项目不能减去全局规则）。**

- 项目级（本节原始设计）：迁移 `0023_review_ignore_patterns.sql`：`review_ignore_patterns(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, pattern TEXT NOT NULL, position INTEGER NOT NULL, PRIMARY KEY (project_id, pattern))`。
  - `GET /api/v1/projects/{id}/review-ignore` → `{"patterns":["*_test.go", ...]}`（按 position 排序，**只返回项目自身规则，不含并集**）
  - `PUT /api/v1/projects/{id}/review-ignore` 整体替换，body 同 GET 形状；逐行校验（非法 glob/超 256 字符/超 200 条 → invalid_input）；空数组合法（清空）。
- 全局级（M4 新增）：存储 `<dataDir>/review-ignore.json`（`{"patterns":[...]}`，原子 rename，0600，损坏降级为空规则+日志，启动不失败）；API `GET/PUT /api/v1/config/review-ignore`，形状同项目级，校验完全一致。
- 匹配器与校验共享包 `internal/infrastructure/reviewignore`（`Compile`/`Normalize`/`Matcher.Ignored`），task/api/infra 三方共用。
- GitPanel 上下文是 task → project 归属关系后端解析，前端只需要 projectId（既有 props/路由已有，若无则实现时按现有任务详情取）。

### 2.5.4 过滤位置（硬约束：服务端）

- **服务端过滤**，不是前端隐藏：`GET git/status`（或其后继任务变更/未提交列表端点）与 `GET git/files` 在组装响应前按**全局 ∪ 项目并集**过滤。
- 过滤不得引入逐路径 git 调用（纯字符串匹配，零成本；全局规则为内存快照零 I/O）。
- 屏蔽规则变更后前端重新拉取列表即可，无缓存失效复杂度。

### 2.5.5 前端

- 面板工具栏 `⋯` 溢出菜单新增「屏蔽规则…」→ 弹窗：textarea 逐行编辑 + 示例占位（`*_test.go`、`*.snap`、`package-lock.json`、`web/dist/**`）+ 保存（PUT 整体替换）后刷新列表。
- 文件行 `⋯` 菜单新增「屏蔽此文件模式…」→ 预填该文件 basename 模式（如 `_test.go` 后缀文件预填 `*_test.go`，普通文件预填精确路径）进同一弹窗，用户确认后保存。
- 屏蔽规则非空时，面板底部或工具栏显示轻量指示（如 `已屏蔽 N 条规则`），避免"文件去哪了"的困惑；点击可打开规则弹窗。

## 3. 批注锚点重构

- **ref 维度废弃**：`diff_annotations.ref` 不再参与身份匹配。批注身份 = `(task_id, path, side)` + 行范围 + 快照窗口。
- 迁移：既有 `ref` 列保留但写入时统一写 `''`（或 scope 语义化值，实现自定但**必须唯一**），`filterByTriple` 改为 `(path, side)` 匹配；untracked 维度同理废弃（task/working 视图同路径只有一行）。
- **效果**：agent `git add`/`git commit` 不再导致批注隐身；视图切换（task↔working）批注不串扰——同 path+side 在两视图共享（同一工作区文件的正确语义）。
- 快照窗口惰性 stale 机制不变（`computeStale` 仍按当前视图内容比对——视图语义统一为新侧工作区后，old 侧批注的 stale 比对基线=对应视图的旧侧 blob，实现时需固定取当前激活视图语义）。

## 4. 单文件撤销（discard）

- 入口：文件行 `⋯` 菜单（与批量盖章同菜单）→「撤销此文件的变更」→ 二次确认弹窗。
- 语义：tracked → `git restore` 工作区（基线 = **当前视图的旧侧**：task 视图恢复到 merge-base 版本、working 视图恢复到 HEAD 版本——实现按激活视图确定）；untracked → 删除文件。
  - **边界**：task 视图下「恢复到 merge-base」意味着 HEAD 中已提交的改动也被回滚。若文件在工作区无改动但 HEAD 与 merge-base 不同（纯已提交条目），撤销 = 把工作区写回 merge-base 内容——这是用户的明确意图表达，允许，但确认弹窗必须明示「该文件的改动包含已提交部分，撤销将同时回滚」。
- 后端 `POST /git/discard`（新端点）：词法校验同 diff path；拒绝 unmerged/gitlink（invalid_state）；symlink 按链接本身处理；`agentBusy=true` 不拒绝但前端弹窗加警告文案。
- **成功后原子三连**：① upsert human_op(discard)（§5）② 删除 `diff_reviewed_files` 该 (task_id, path) 全部 scope 记录 ③ 删除 `diff_annotations` 该路径未提交批注（在途/历史快照不动）。
- 确认弹窗文案必须动态包含：批注清除数量（N>0 时）、agentBusy 警告、已提交回滚提示（如适用）。

## 5. 人类改动明细与同步（核心新机制）

### 5.1 用户诉求（原文，设计最高优先级）

> 「我仅仅只需要一个 上次提交给 AI 到我现在目前为止 没有提交给 AI 但是产生于人类的改动的明细，那些行改了，就可以」

### 5.2 数据模型：迁移 `0022_diff_human_ops.sql`

```sql
CREATE TABLE diff_human_ops (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  op_type TEXT NOT NULL CHECK (op_type IN ('edit','discard')),
  discard_mode TEXT NOT NULL DEFAULT '',   -- '' | 'restore' | 'delete'
  baseline_zlib BLOB,                       -- 首次未同步编辑前（或撤销前）的文件完整内容 zlib 压缩；空文件/不存在=空
  before_hash TEXT NOT NULL DEFAULT '',
  after_hash TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1,
  first_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, path)
);

CREATE TABLE diff_review_submission_ops (
  submission_id INTEGER NOT NULL REFERENCES diff_review_submissions(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  op_type TEXT NOT NULL,
  discard_mode TEXT NOT NULL DEFAULT '',
  op_revision INTEGER NOT NULL,
  diffstat TEXT NOT NULL DEFAULT '',        -- 发送时刻固化的 "+x −y" 摘要
  PRIMARY KEY (submission_id, path)
);
```

- **折叠规则**（写语义，服务端记账）：
  - `POST /git/file` 真实写回且 `newHash != baseHash`：无行→INSERT(baseline=baseHash 对应的内容快照，op_type=edit)；已有 edit 行→**保留 baseline 不动**，更新 after_hash、revision+1；`newHash` 对应内容 == baseline 内容（按 hash 比对）→ **DELETE 行**（自抵消）。已有 discard 行→转 edit，baseline 清空（避免误自抵消）。
  - `POST /git/discard` 成功：UPSERT op_type=discard，baseline=撤销前工作区内容快照（供「明细」展示被撤销了什么），覆盖同路径未同步 edit。
- **baseline 快照体积约束**：>512KiB 的文件不存 baseline（置空 + before_hash 仍在），明细降级为 stat；binary 不存。zlib 压缩后单行上限 256KiB，超限同上降级。
- **内容快照来源**：edit 的 baseline = `POST /git/file` 读响应已返回的完整内容（编辑读取本就拉全文，零额外成本）；discard 的 baseline = 撤销前服务端读一次工作区（单文件操作，成本可接受）。

### 5.3 明细生成（发送时刻）

- 对每个待同步 op 生成**逐行 diff 明细**：
  - edit：`diff(baseline, 当前工作区内容)`，unified 格式，**截断：单文件 diff 超过 200 行只保留前 200 行 + 截断标注**；baseline 缺失（大文件）→ 降级 `+x −y` stat。
  - discard：不展示被撤销内容全文，只展示「撤销了哪些行」的 stat 摘要（`restore`/`delete` + 撤销前存在的行数）+ 一句话说明。
- **AI 混入标注（必须）**：生成明细时若 `当前工作区内容 hash != after_hash`（即最后一次人类写回之后文件又被改动——大概率是 agent 或外部），在 payload 该文件节标注「⚠ 此文件在人类编辑后又有其他改动，以下 diff 可能包含非人类修改的行」。
- payload 组装为 `## 期间人类手动改动` 区块，附固定指令：「以工作区当前内容为准，勿覆盖或重新引入已被人类撤销/修改的内容」。

### 5.4 同步通道（复用批注队列，不新增投递机制）

- 三类提交共用 `diff_review_submissions`：`review`（批注+顺带 ops）、`commit`（通知 AI 提交+顺带 ops）、`human_ops`（纯同步）。
- 放宽 `len(Annotations)==0` 硬限制；`human_ops`/`commit` 类型可以零批注。
- 入队同事务写 `diff_review_submission_ops` 快照（含 diffstat）；防并发重复：`NOT EXISTS` 过滤在途同 revision；`sent` 时 `CompleteDiffReviewSentCleanup` 扩展按 `(path, op_revision)` 匹配清理 `diff_human_ops`；失败/撤回不动；`delivery_unknown` 不自动重投，提供手动出口。
- **不主动推送**。两个顺带 + 一个显式入口：
  - Git 面板在 `pendingOps > 0` 时显示单行提示条：`N 项手动改动未同步 · [同步给 AI] · [忽略]`。「同步给 AI」创建 human_ops 类型 submission；「忽略」调 `DELETE /git/human-ops` 清空（二次确认）。
- `GET /git/human-ops`（新端点）：返回未同步列表（path/op_type/discard_mode/diffstat 预览/updated_at），供提示条与预览弹窗。允许并入 status 响应以减少往返，实现自定。
- 会话挂起期间：ops 照常落库，不创建 submission（沿用 HasRuntime 准入）。

### 5.5 「通知 AI 提交」收尾条

- 触发条件：当前视图 `已审 == 全部 && outdated == 0 && 无待提交批注`（批注清零语义：无 unsubmitted annotations）。
- 位置：原 `.git-commit-box` 腾出的底部区域，轻量单行。
- 行为：创建 `commit` 类型 submission，文案固定模板（实现自定，含「请检查并提交当前改动」+ 附带 ops 明细）；确认弹窗显示「将附带 N 项手动改动明细」。
- **不自动审批、不阻塞**：pendingOps 不阻塞收尾条，反而由它顺路清空。

## 6. 前端结构调整

- 视图分段合并：「变更 | 浏览」（侧栏模式）×「任务变更 | 未提交」（变更内子视图），二维正交；浏览模式行为沿用 P0（隐藏审阅控件/批注面板/收尾条）。
- 单一 diff 状态机：`selFile/diff/diffReqSeq/diffLoading` 一套，`committedSel/committedDiff/branchFocus/committedDiffLoading` 整组删除；X5（ref 单写源）、Y2（身份/序号门控、最新序号清理 loading）纪律沿用。
- 文件行新增批注计数角标（有未提交批注时显示 `💬n`，muted 色调）。
- 顶部进度条/计数沿用 P0 目录聚合；新增全局「已审 X/Y」+ 筛选「全部 | 待审」（待审 = unreviewed + outdated）。
- **阅读现场持久化（用户硬性诉求：重启浏览器/切换项目不丢进度）**：
  - reviewed 标记本身已在服务端 SQLite（无需处理）；此处持久化的是 **UI 现场**。
  - localStorage 键 `ocdeck:review-ui:<taskId>`（沿用既有 `ocdeck:` 前缀风格），JSON 存：`{view: 'task'|'working', filter: 'all'|'pending', selectedPath: string|null, collapsedDirs: string[], browseCollapsedDirs: string[]}`。
  - 恢复时机：GitPanel 激活且 status 首次加载完成后——view/filter/collapsed 直接应用；`selectedPath` 仅当该文件仍在当前视图列表中才恢复选中并打开 diff，否则清除该字段。
  - 写入时机：上述任一值变化时防抖写入（300ms）。
  - **明确不存**：滚动像素位置、编辑器光标、diff 内部状态——恢复文件级现场即可，行级位置不做。
- push 溢出菜单：面板工具栏 `⋯` →「推送到远端」（沿用现有 POST /git/push 与结果提示）。
- 编辑、批注手势、preview/单列/并排/换行、hunk 导航、搜索全部沿用现状。

## 7. 性能约束（硬）

- 列表刷新 git 调用数**与变更文件数无关**：task 视图 = 1×raw + 1×numstat + 1×porcelain（untracked 枚举与 gitlink 判定）+ 已审记录数有界的工作区哈希；无记录路径零成本。
- `POST /git/file` 热路径**不得新增 git fork**（记账为纯 DB upsert）。
- human-ops 明细生成只在 submission 组装时发生，不进列表/刷新路径。
- zlib 快照读写仅在编辑写回/撤销/组装三个时点。

## 8. 验证要求

后端（真实 git 集成）：
- task 视图：agent commit 后文件不消失且已审保持（盖章→git add+commit→列表仍在、reviewState=reviewed）；baseRef 缺失/无 merge-base/unborn 降级；纯已提交条目撤销的 merge-base 回滚。
- 批注锚点：git add 后批注仍挂载渲染；task↔working 切换批注不丢。
- human_ops：编辑折叠（30 次写回=1 行）、自抵消删除、先 edit 后 discard 覆盖、discard 三连清理（ops/reviewed/annotations）、revision CAS（发送期间再编辑不误删）、基线 diff 明细正确性（含行级增删）、AI 混入标注触发、大文件/binary 降级、zlib 往返。
- discard：tracked restore/untracked delete/拒绝 gitlink+unmerged/越界路径拒绝。
- 性能：100 变更文件+20 已审的 status 刷新 git fork 计数（用例断言调用次数或结构化证明）。

前端（vitest+jsdom）：
- 单一 diff 状态机在 task/working/浏览三模式切换的竞态（Y2 门控、loading 清理）；
- 行首无 checkbox、无 commit 框；push 在溢出菜单；
- 待审筛选、批注角标、收尾条出现条件与附带 ops 提示；
- human-ops 提示条三态（无记录隐藏/有记录显示/忽略后消失）；
- 撤销确认弹窗条件文案（批注数/agentBusy/已提交回滚）。

Go lint：`bash /Users/mendlex/workplace/opencode_ext/go-lint/lint.sh` exit 0 为硬门禁。
