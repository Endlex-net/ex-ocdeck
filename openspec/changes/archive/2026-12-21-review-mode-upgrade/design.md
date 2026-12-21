# Design: review-mode-upgrade

> 本文件为事后补录的架构决策摘要。实施期间的冻结契约原文见 `docs/review-mode-p0-contract.md`、`docs/review-centric-refactor-contract.md`、`docs/master-view-and-rename-contract.md`（三者随代码入库，是逐字段级的事实来源）；本文件只记录跨契约的关键决策与理由。

## D1 审阅对象的重新定义：内容指纹而非 git 状态

核心洞察：用户审阅的本质对象是「某路径的 (oldSide, newSide) 差异内容」，不是它在暂存区里的搬运状态。因此 reviewed 键收敛为 `(task_id, scope, path)`（scope ∈ task|working|master），状态由「当前条目内容指纹 vs 已存指纹」**按内容相等性派生**——`git add` 后内容没变指纹相等，已审自动继承，零特殊继承代码；部分暂存内容真变了自然转 outdated（fail-safe）。指纹 = SHA256 覆盖双侧完整字节+存在性+mode，blob 侧复用 porcelain v2/raw 的现成 OID（零额外 fork），工作区侧全字节流式哈希（不受 512KiB 截断影响）。

## D2 消灭假暂存区

`staged` 行 diff 实际读 HEAD vs 工作区（gitops.go 实证），拆行是纯假象，且制造四个真实硬伤：MM 双行状态矛盾、目录计数双倍、numstat 失真、批注随 `git add` 隐身（filterByTriple 按 ref 匹配）。裁决：每路径一行，删除 ReadIndexSideContent/MM 特判/双指纹。批注身份收敛为 `(path, side)` 去 ref 维度。

## D3 merge-base→工作区主视图

「AI 自己 commit」世界成立的关键：agent 随意 commit/add，文件不消失、已审不丢、批注不断。降级链：无 baseRef/无 merge-base→HEAD；unborn→empty tree。代价（已接受）：commit 后又改已审文件时 diff 显示全量非增量——明确不回填 since-last-review 快照表（存储膨胀+与批注惰性 stale 模型冲突，成本远超价值）；若实测高频再单独立项。

## D4 409 乐观并发与「不能盲盖章」

expectedFingerprint 只在打开 diff 时返回——行首圆圈未审态点击=打开文件而非盖章，盖章主按钮在 diff 头部右端（二进制/gitlink/预览态无工具栏也能用）。目录级联标记从行首降级到溢出菜单+二次确认+skipOutdated（防"廉价盖章"反模式）。

## D5 人类改动同步：落库折叠+复用投递队列

定位「显式交接+显著降低踩踏概率」而非强一致锁（agent 有完整 shell 权限无法硬拦截）。按 `(task_id,path)` 折叠记账（编辑流合并一条、自抵消删除、discard 覆盖 edit、discard→edit rebaseline），baseline zlib 快照；复用 diff_review_submissions 队列与 revision CAS 清理（type=review|commit|human_ops 三型）；不主动推送，经批注/通知提交顺带+提示条手动同步。记账与写盘顺序：先记账后写盘+补偿回滚（假 op 可恢复，真改动丢失不可恢复）。

## D6 LSP 旁路增强层

可选、可随时熔断、非 IDE 化：(lang,canonicalRootDir) LRU 进程池 maxActive=2+10min 空闲+熔断；手写零依赖 stdio JSON-RPC client；独立异步 REST 端点绝不进 /git 同步路径、严禁跨 LSP RPC 持 tryLockTask；全链路 fail-open 200+status；未安装只提示绝不自动装。语义 token 走 StateEffect/StateField 叠加层（contentHash 校验+decorations.map，绝不重建 EditorView）。导航：声明/用法二合一单手势，go/ast 精确读写分类（行文本启发与 gopls 扩展均证伪），生成文件用官方头检测而非路径黑名单，过滤先于截断。库外目标守 resolveConfined 禁锢：不开站内读取，走信息卡+外部 IDE 行号唤起。

## D7 手势与复制解耦

拖选不再直接弹批注卡（140px 布局跳动+焦点劫持打断复制），改为「非空选区→浮动胶囊→点击才开卡」；行号 gutter 单击保留单行直达。Cmd+Click 严格 metaKey-only（Ctrl+Click 是右键菜单），mousedown preventDefault+5px 位移阈值+window.blur 清零；下划线用本地 semantic ranges 二分命中零 RPC。

## D8 进程监控归属归集

opencode 统计仅限 ocdeck 托管（argv 签名 `--port N --hostname 127.0.0.1`/`--server http://127.0.0.1:` + DB provider_runtime pid 兜底），排除用户个人实例。shell 命令以 pty daemon 为根 ppid 子树+同快照 pgid 闭包按组归集（实证：一命令一进程组、serve 退出 daemon 带走子进程）。口径声明：CPU 为 ps 生命周期均值、RSS 求和高估共享页、30s 采样盲区。

## 明确不做（范围纪律）

since-last-review 快照表、references 之外的 IDE 能力（diagnostics/completion/rename）、多语言 LSP、自动安装 gopls、worktree 标记文件/TUI 拦截、快捷键体系、跨请求 HEAD 一致性 token（P2 记账）、icls 标签体系对齐（自有 14 类契约+色值映射，未来导入走独立编译器）。
