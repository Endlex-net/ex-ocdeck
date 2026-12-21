# Tasks: review-mode-upgrade

> 事后补录：全部任务已完成并入库（分支 ocdeck/review-mode-upgrade，commit 734d90c..aa1353c）。

## P0 reviewed 三态

- [x] 迁移 0021 diff_reviewed_files + 指纹计算（porcelain OID 复用+工作区流式哈希+stat 快路）
- [x] PUT/DELETE/batch reviewed 端点（409 乐观并发、skipOutdated）
- [x] 前端三态圆圈+diff 头部标记+目录只读聚合+级联溢出菜单+进度计数
- [x] hunk 导航+@codemirror/search+agentBusy 边沿静默刷新
- [x] Oracle 评审修复：MM 保守聚合、diffLoading 竞态、gitlink 零 fork 派生、unborn HEAD 盖章

## review-centric 重构

- [x] 消灭 staged/unstaged 拆行、删除 branch-diff 整组、scope task|working 收敛
- [x] 任务变更主视图（merge-base→工作区+降级链）+master 对比第三视图
- [x] 批注身份 (path,side) 去 ref 耦合+存量兼容
- [x] 砍 commit checkbox/commit 框、push 入溢出菜单、收尾条通知 AI 提交
- [x] discard 单文件撤销（restore/delete+原子三连+幂等重入）
- [x] human_ops 记账+明细+submission 三型+并发 claim 事务化+在途语义
- [x] review-ignore 项目级+全局并集屏蔽+展示层过滤
- [x] 浏览双模式+文件定位+阅读现场 localStorage 持久化
- [x] 迁移 0024 存量库 CHECK 漂移修复（branch→task 表重建）

## 阅读体验

- [x] sticky diff 头部+工具栏、批注胶囊手势重构、文件夹字级、图标双主题、路径点击复制
- [x] 锁冲突重试+占位排版、变更↔浏览切换文件定位
- [x] Material Deep Ocean 主题（icls 色值+struct 声明/引用区分+import 修复+编辑器背景中值+diff 行底独立变量）
- [x] diff scanLimit 误标修复、窄态视图分段「任务/工作区/master」

## LSP 接入

- [x] 进程池+手写 JSON-RPC client+探测链+生命周期接线
- [x] semantic-tokens 端点+前端叠加层（stride 4 联调对齐+CRLF 规范化+超时余量）
- [x] Oracle 修复：stdin 写停滞强杀、进程额度按真实计数、代际防回填、confined 有界读取
- [x] navigate 端点（定义/用法二合一+RWMutex+进程池误淘汰修复）
- [x] 前端手势+用法弹窗+导航栈+库外外部 IDE 唤起+行定位高亮
- [x] hover 信息卡+status 端点+右下角状态灯
- [x] go/ast usageKind 五值分类+生成文件过滤+implementation 补齐+弹窗分组重做

## 进程资源监控

- [x] procmon 采集+GET /system/processes+设置页资源 tab
- [x] opencode 归属限定（argv 签名+DB pid 兜底）+GB 单位+文案修正
- [x] 30s 后台采样+24h 趋势端点+前端总计大数字+SVG 折线+hover 十字线修复
- [x] shell 命令按进程组归集（pty daemon 子树+pgid 闭包）

## 工程基建

- [x] 测试基建：vite.config workers/timeout 配置+flake 逐个修复（gestures/language/path-copy/leave-guard/command-center）
- [x] 拆分提交 10+ commit（中文 conventional commits）
- [ ] 待办（后续 change 候选）：LSP hover tooltip UI（Phase1B）、批注反向定位、/btw 旁路提问接入、采样保留期 72h 对齐、指挥中心 blur 计时器、v1 fallback 清理、测试墙钟系统清理、LCS 4M 格上限调优、跨请求 HEAD 一致性 token
