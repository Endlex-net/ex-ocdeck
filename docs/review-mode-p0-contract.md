# Diff Reviewed 三态 — P0 实现契约（冻结）

> 来源：2026-12-17 review-mode-upgrade 设计迭代，经 architect 两轮评审 + 用户拍板。
> 本文档是 P0 实现的**唯一契约来源**。未列入本文档的内容（since-last-review 快照表、Tier1 符号跳转、行首级联圆圈）已明确**砍掉**，不得实现。

## 0. 已证实的代码事实（实现必须遵守）

- `staged` 条目 diff 真实语义 = **HEAD vs 工作区**（非 Index）：`internal/task/gitops.go:169-184`，`ref=HEAD` 时旧侧读 HEAD blob，新侧**始终** `ReadWorktreeSideContent`。
- `unstaged` 条目 = Index vs 工作区（`ref=''`）；`untracked` = 空 vs 工作区。
- `branch`（已提交）条目 = merge-base blob vs HEAD blob（`gitops.go` `GitBranchDiffFile`，两侧均 blob）。
- porcelain v2 已解析但**丢弃** `hO`(HEAD blob OID)/`iO`(Index blob OID)/`mH`/`mI`/`mW`：`internal/infrastructure/git/parser_status.go:152-167`（`FileStatus` 无这些字段）。
- `.diff-toolbar` 只在 merge 形态渲染（二进制/子模块/预览态无工具栏）；`.git-diff-header` 右侧空闲。**标记已审按钮必须放 `.git-diff-header`**。
- GitPanel 仅在面板激活时拉一次 status，无 agentBusy 边沿触发刷新。
- `GitPanel` 已接收 `agentBusy` prop（`GitPanel.tsx:159`）。
- 既有 localStorage 键风格：`ocdeck:git-side-width` 等。

## 1. 数据模型

### 1.1 迁移 `0021_diff_reviewed_files.sql`

```sql
CREATE TABLE diff_reviewed_files (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('working','branch')),
  path TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, scope, path)
);
```

- **每个 key 只存一个 fingerprint**（最近一次盖章的）。撤销回原内容自动恢复已审是「指纹按内容相等派生」的自然结果，不需要多指纹。
- `scope` 只有两种。staged/unstaged/untracked 不拆键——继承靠内容指纹相等性自然发生。

### 1.2 指纹格式（精确契约）

```
fingerprint = hex(SHA256( "ocdeck-diff-fp-v1" + "\x00" + sideFP(old) + "\x00" + sideFP(new) ))
sideFP(side) = existsFlag("0"|"1") + "\x00" + mode + "\x00" + digest
```

digest 规则：
- **blob 侧**（HEAD/Index/merge-base/branch-HEAD）：digest = **git blob OID 十六进制原文**（零额外读取）。
- **工作区侧**：digest = hex(SHA256(原始字节))：
  - regular file → 文件**原始字节**（不做 UTF-8/CRLF 规范化、不受 512KiB 截断限制、流式读取）
  - symlink → 链接目标文本字节
  - gitlink（子模块目录）→ `OID文本 + "\x00" + dirtyFlag("0"|"1")`，复用 `readGitlinkSide` 同款判定
  - 其他非 regular（fifo/socket/device）→ 视为不存在（existsFlag="0"），与 `ReadWorktreeSideContent` 语义一致
- mode 用 git 八进制 mode 字符串（`100644`/`100755`/`120000`/`160000`），与工作区侧 `Lstat` 推导规则同源于 `ReadWorktreeSideContent`。

### 1.3 状态派生规则（后端实时计算，不落库状态）

对每个待标注的条目 `(scope, path, entryKind)`：
1. 计算该条目**自己视图语义**的当前指纹 `fpNow`（条目语义见 §0）：
   - staged → (HEAD blob OID, worktree digest)
   - unstaged → (Index stage-0 blob OID, worktree digest)
   - untracked → (不存在, worktree digest)
   - branch → (merge-base blob OID, HEAD blob OID)
2. 查 `diff_reviewed_files` 该 `(task_id, scope, path)`：
   - 无记录 → `unreviewed`
   - 有记录且 `fpStored == fpNow` → `reviewed`
   - 有记录且不等 → `outdated`

**关键推论**：`git add` 前后，unstaged 条目指纹 (iO, wt) 与 staged 条目指纹 (hO, wt) 的 worktree 侧不变；若用户审的内容对没变，fpNow 不变 → 已审状态自动跨条目继承，零特殊代码。部分暂存（MM）导致某条目侧内容真变 → 该条目 outdated（fail-safe 正确）。

### 1.4 性能约束（硬）

- `GET /git/status` 与 `GET /git/branch-diff/files` **不得为无 reviewed 记录的路径计算任何指纹**。只处理 `diff_reviewed_files` 中有记录的路径（通常远少于变更文件数）。
- blob 侧**禁止** fork `git show`/`ls-tree` 逐文件取 OID：
  - working scope：`git status --porcelain=v2` 解析保留 `hO`/`iO`（扩展 `FileStatus` 加字段，非破坏）。
  - branch scope：`git diff --raw --no-renames -z <mergeBase> <head>` 一次性拿全部条目双侧 `(mode, oid)`（`--no-renames` 保证与单文件接口按新路径读取语义一致）。
- 工作区侧 digest：stat 快路——`(dev,ino,size,mtime_ns,mode)` 与盖章时存的 stat 完全一致则跳过哈希直接复用 digest；不一致或 mtime 距今 <2s（racy-stat 兜底）则流式重算。stat 快照需存（可放 fingerprint 行内新列或 JSON，实现自定，但必须在契约评审中说明）。
- 以上计算必须复用 status/branch-diff 已有的单次 git 调用结果，**不得新增 fork 次数随已审文件数线性增长的调用**。

## 2. API 契约

### 2.1 扩展现有响应（非破坏）

- `GET /api/v1/tasks/{id}/git/diff` 与 `GET /api/v1/tasks/{id}/git/branch-diff/file` 响应新增：
  - `fingerprint: string` — 当前该条目视图的指纹
  - `reviewState: "unreviewed"|"reviewed"|"outdated"`
- `GET /api/v1/tasks/{id}/git/status` 文件条目新增 `reviewState`（仅 DB 有记录的路径参与计算，其余恒 `unreviewed` 零成本）。
- `GET /api/v1/tasks/{id}/git/branch-diff/files` 条目同上。

### 2.2 新端点

```
PUT    /api/v1/tasks/{id}/git/reviewed        {"scope":"working"|"branch","path":"...","expectedFingerprint":"...","base":"...(scope=branch 时必填)"}
DELETE /api/v1/tasks/{id}/git/reviewed?scope=...&path=...
```

- **scope=branch 时 `base` 必填**（词法校验同 `GET branch-diff/files?base=`，空 → invalid_input）；merge-base 由服务端按 base 现场解析。base 仅是**计算输入**，不进入表键——`(task_id, scope, path)` 不变，因为 `(oldOID, newOID)` 已完整编码内容身份，换 base 后受影响的文件指纹自然不等 → outdated。

- PUT 单文件标记**必须**带 `expectedFingerprint`；与当前 fpNow 不等 → **409**（透传现有 operror 冲突风格），body 含当前 `reviewState`/`fingerprint` 供前端刷新。
- 级联批量标记（见 §3.4）走单独端点 `POST /git/reviewed/batch {"scope","paths":[...],"base":"...(scope=branch 时必填)"}`，**不带** expectedFingerprint（这些文件没打开过，无 V1 基准），逐路径 upsert 当前 fpNow；响应返回逐路径结果。**outdated 路径默认跳过**（`skipOutdated:true` 默认）。
- DELETE 不需要指纹（取消已审无过期风险）。
- unmerged 路径（`ErrUnmergedPath` 同款判定）→ 拒绝标记，与 diff 一致。

### 2.3 浏览模式支撑端点（补充契约，前端联调已确认必需）

```
GET /api/v1/tasks/{id}/git/files → {"files":[{"path":"...",}...]}
```

- 数据源：`git ls-files -z`（已跟踪文件，天然尊重 .gitignore）+ 未跟踪非忽略文件（`--others --exclude-standard`），单条 git 调用内完成，合并且排序。
- 只读、无内容读取；仅返回路径列表（前端自行建树）。`..`/绝对路径/NUL 不存在于输出（git 保证），但服务端仍按 `ValidateDiffPath` 同源规则逐条过滤防御。
- 文件内容读取复用现有 `GET /git/file?path=`（编辑读取接口，前端只读展示，不新增端点）。
- 该端点不携带 reviewState（浏览模式无审阅语义）。

## 3. 前端契约

### 3.1 行首布局（flat 与 tree 一致）

`[审阅圆圈] [commit checkbox] [文件名(git状态色)] ... [+adds −dels]`

- 圆圈三态：空（unreviewed）/ 绿 ✓（reviewed）/ 琥珀 ●（outdated，title「已变更·需重审」）。
- **点击行为**：unreviewed 态点击 = 打开该文件 diff（不直接盖章）；reviewed/outdated 态点击 = DELETE 取消标记。盖章只发生在 diff 头部按钮（§3.2）。
- 文件名颜色沿用现有 token，不新增 chip。

### 3.2 diff 头部（`.git-diff-header` 右端）

- 主按钮「标记已审」（reviewed 态变为「已审 ✓」点击取消；outdated 态显示「需重审」）。
- 点击 PUT 携带打开 diff 时响应的 `fingerprint` 作 `expectedFingerprint`；409 → 刷新 diff 与状态并提示「文件已变更，请重审」。
- 二进制/子模块/纯删除/预览态同样可标记（按钮在 header 不受 toolbar 缺失影响）。

### 3.3 树形态目录行（只读聚合 + 受限级联）

- 目录行：折叠箭头 + 目录名 + `n 个变更` + 右侧 `已审 n/m`；子树含 outdated 时计数前加琥珀 ●。
- **目录行无行首级联圆圈**（已砍）。级联入口在目录行右键/溢出菜单（hover 出现 `⋯`）：「将该目录下 N 个未审文件标记为已审」→ **二次确认弹窗**（列出将影响的文件数，明示 outdated 已跳过）→ `POST /git/reviewed/batch`。
- commit checkbox 的目录级联**保留现状语义**（architect 未反对，demo 已验证）；若现状无级联则不在 P0 新增。

### 3.4 变更/浏览双模式

- 侧栏顶部增加分段切换：`变更 | 浏览`（默认变更）。
- 变更模式 = 现状文件列表/树（含审阅圆圈）。
- 浏览模式 = 全仓文件树（全部文件，含未变更），点击文件以**只读**在主区打开（复用 `git/file` 读取或新增只读端点——实现时选成本低的，契约评审确认）；无圆圈/计数/勾选。
- 浏览模式打开的文件在 diff header 提供 `← 返回`（若在 review 流程中经跳转进入）。**导航栈最小版**：仅一级返回即可，不做完整历史栈（P1 再议）。

### 3.5 hunk 导航 + 文件内搜索

- `.git-diff-header` 或 toolbar 右端（择一，避免拥挤）加 `↑ n/m ↓`：在 `@codemirror/merge` 的 chunks 间跳转，滚动到目标 chunk 并自动展开包含它的折叠块（只展开目标块）。
- 编辑器接入 `@codemirror/search`（searchKeymap 不绑全局快捷键——用户明确不要快捷键交互，但 panel 可由 toolbar 搜索按钮打开）。
- 位置保持：diff↔其他切换的滚动锚点细化**不在 P0**（用户认为折叠展开已满足主要需求）；仅保证 hunk 跳转/大纲类跳转目标可见。

### 3.6 agentBusy 边沿自动刷新

- 监听 `agentBusy` prop `true → false` 边沿：触发一次**静默** `loadStatus` + 若当前打开 diff 则重取（沿用现有请求序号防乱序模型 `requestSeqRef`/`latestFileSeqRef`）。
- 不打断：正在编辑的文件不重置编辑态；diff 内容变化时显示非侵入提示条「文件已变更，点击刷新」（若实现成本高，P0 可降级为直接刷新 diff 但不重置滚动锚点——契约评审时定）。

## 4. 明确不做（P0 范围外，写了就是超范围）

- ❌ since-last-review 增量 diff / 任何快照表
- ❌ Tier1 符号跳转（Go AST / import 解析 / git grep 检索）——P1+
- ❌ 行首目录级联圆圈
- ❌ 键盘快捷键
- ❌ 批注反向定位（P1）
- ❌ diff/full 三态视图重构、Compartment 位置保持（用户判定现有折叠已够用）
- ❌ stat-cache 之外的性能奇技（OID 复用 + stat 快路已够）

## 5. 验证要求

- 后端 Go 测试（真实 git 仓库集成）：指纹失效矩阵——四类条目内容改动、撤销恢复、`git add` 继承、部分暂存 MM、chmod、symlink、unmerged 拒绝、409 路径、batch 跳过 outdated。
- 前端：圆圈点击行为、409 处理、目录级联确认弹窗、agentBusy 边沿刷新不炸编辑态。
- 完成后运行 `bash /Users/mendlex/workplace/opencode_ext/go-lint/lint.sh` 必须 exit 0。
