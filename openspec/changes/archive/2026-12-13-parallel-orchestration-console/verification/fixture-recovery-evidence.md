# Pass 2 fixture 恢复证据（isolated scratch，非真实用户数据）

范围：隔离 ocdeck 服务（`127.0.0.1:8799`）与四个既有 active 任务的 fixture 恢复。未新建项目/任务，未修改产品源码，未提交。令牌未记录于本文件。

## 1. 背景

- 原服务 PID `43844` 消失；日志无 panic/fatal/shutdown 行。
- 以 `python3 subprocess.Popen(start_new_session=True, stdin=DEVNULL)` 重新启动，PID `47209`（`ppid=1`，独立 session）。
- 启动期 reconcile（`kill_immediate`，`internal/task/reconcile.go` `reconcileKill`）杀掉全部 `ocdeck-*` 会话，并把四个任务收敛为 `suspended`（`last_error="kill mode reconcile"`）。旧 Shell `shell-1` 与 fixture 进程随之消失。

## 2. 恢复步骤

1. `POST /api/v1/tasks/{id}/activate` 顺序对四个任务调用，全部 HTTP 204，轮询均为 `active`（每个 1 次轮询即 active）。
2. 观察：`GET /api/v1/tasks/{id}` 不返回 `runtime_instance_id`；`GET /api/v1/projects` 快照返回该字段。以快照为准。
3. 每个任务 `POST /api/v1/tasks/{id}/terminals` 一次（HTTP 201），新 Shell 为 `shell-2`，证明计数跨重启持久、未复用 `shell-1`。
4. 注入：`tmux -L ocdeck send-keys -t "=<terminal_id>:" "node <verification/fixture.mjs>" Enter`，目标需尾随冒号。

## 3. 结果快照

| 任务 | task_id | status | runtime_instance_id | 新 terminal_id | 旧 terminal_id（历史） |
|---|---|---|---|---|---|
| p2-alpha | 36a74a26a68db9abcf6d2b8b00cfc6e5 | active | 1794991682490-9ae12d | ocdeck-36a74a26a68db9abcf6d2b8b00cfc6e5-shell-2 | ...-shell-1 |
| p2-beta | 3e569b7bc5eb548e3ef508391210dd35 | active | 1794991790648-f09ee7 | ocdeck-3e569b7bc5eb548e3ef508391210dd35-shell-2 | ...-shell-1 |
| p2-gamma | 840f17dbeb98c4ef9402007c3c409d4f | active | 1794991791008-0d9348 | ocdeck-840f17dbeb98c4ef9402007c3c409d4f-shell-2 | ...-shell-1 |
| p2-delta | a16447c92954a32ce9e7094b52318c09 | active | 1794991791170-505d3e | ocdeck-a16447c92954a32ce9e7094b52318c09-shell-2 | ...-shell-1 |

服务状态：`GET /api/v1/server/status` HTTP 200，`watchdogState=running`，`shutdownPolicy=kill_immediate`，PID `47209`。

## 4. 输出递增证据（`capture-pane -p -S -2000`，取最后一个 6 位序号）

| Shell | t0 | t+5s |
|---|---|---|
| p2-alpha shell-2 | 001171 | 001680 |
| p2-beta shell-2 | 001172 | 001681 |
| p2-gamma shell-2 | 001172 | 001680 |
| p2-delta shell-2 | 001173 | 001681 |

约 509 行/5s，符合 100 行/s。四路同步，原因是同一确定性生成器同时注入。

## 5. 已知事项

- 旧 `shell-1` 会话与 fixture 进程不可恢复，已在 `session.json` 的 `history` 中保留证据。
- `runtime_instance_id` 仅出现在 `GET /api/v1/projects` 快照中，`GET /api/v1/tasks/{id}` 与任务列表不返回。
- 启动日志中的 `migration import: ... 来源标记读取失败`（四条）为启动期非致命告警，未深入处理。

## 6. 第二次刷新：UX-1 web build 二进制（2026-11-18 18:17）

- 构建：`npm --prefix web run build` 通过；`go build -o $TMPDIR/ocd-par2-server-next ./cmd/ocdeck-server`；`mv` 原子替换为 `ocd-par2-server`（sha256 前缀 `43411dc0d81c7b1e`，旧 `b45e8cd0…`）。新二进制内嵌 `index-yFXI4v67.js`/`index-D1OSEVZY.css`，`GET /` 已引用同一资源。
- 停止：对 PID `47209`（命令路径已校验）发送 SIGTERM。日志出现 `shutdown: 1 sessions remain after kill`、`runtime not clean (residualSessions=true debtRemaining=true)`、`persist orphan debts: list existing: context deadline exceeded`。随后 watchdog 清理，隔离 tmux 无服务，8799 已关闭，真实用户进程 `21752`、`22260` 未触碰。
- 重启：`python3 start_new_session=True`，stdin=DEVNULL，env 与原隔离配置一致；PID `62219`，`ppid=1`，`pgid=自身`，watchdog `62231` 运行，`GET /api/v1/server/status` HTTP 200。
- 激活（`POST /api/v1/tasks/{id}/activate`，顺序，四次 HTTP 204）：四个任务均在 1 次轮询内 `active`，无 `last_error`。
- Shell（`POST .../terminals`，HTTP 201）：
  - p2-alpha `ocdeck-36a74a26a68db9abcf6d2b8b00cfc6e5-shell-3`
  - p2-beta `ocdeck-3e569b7bc5eb548e3ef508391210dd35-shell-3`
  - p2-gamma `ocdeck-840f17dbeb98c4ef9402007c3c409d4f-shell-3`
  - p2-delta `ocdeck-a16447c92954a32ce9e7094b52318c09-shell-3`
  - 编号均为 3，大于上一轮 `shell-2`，无复用。
- runtime_instance_id（`GET /api/v1/projects` 快照）：alpha `1794993467741-eeeb18`，beta `1794993468320-513845`，gamma `1794993468593-283d4e`，delta `1794993468721-45556b`。
- 注入：`tmux -L ocdeck send-keys -t "=<terminal_id>:" "node <fixture.mjs>" Enter`，四个均成功。
- 输出递增（最后一个 6 位序号）：alpha 000306→000819，beta 000307→000820，gamma 000308→000822，delta 000308→000822（t0 与 t+5s），约 100 行/s。
- 历史：`session.json` 的 `history` 保留 `shell-1`、`shell-2`，当前 `terminalId` 为 `shell-3`，tmux target 为 `=<id>:`。

## 7. D11 恢复（2026-11-18 20:51，暂停后恢复）

- 构建：仅 `go build -o $TMPDIR/ocd-par2-server-next ./cmd/ocdeck-server`，`mv` 原子替换为 `ocd-par2-server`（sha256 前缀 `b368e3fa9b4a`）。未重跑 web build，`web/dist` 为设计师构建（`index-D6oVqu1Q.js`、`index-DwAUcyWb.css`），二进制内嵌同一资源，`GET /` 已引用。
- 启动：`python3 start_new_session=True`，stdin=DEVNULL，env 与原隔离配置一致。PID `95311`，`ppid=1`，独立 session。`GET /api/v1/server/status` HTTP 200。日志：`watchdog spawned (kill_immediate)`、`HTTP listening on 127.0.0.1:8799`，无 panic/fatal。
- 启动 reconcile：四个任务为 `suspended`（`last_error="kill mode reconcile"`），符合预期。
- 激活（`POST /api/v1/tasks/{id}/activate`，顺序，四次 HTTP 204）：全部在 1 次轮询内 `active`。
- Shell（`POST .../terminals`，HTTP 201）：四个均为 `shell-4`（大于此前 `shell-3`，无复用；与 DB 计数器 4 一致）：
  - p2-alpha `ocdeck-36a74a26a68db9abcf6d2b8b00cfc6e5-shell-4`
  - p2-beta `ocdeck-3e569b7bc5eb548e3ef508391210dd35-shell-4`
  - p2-gamma `ocdeck-840f17dbeb98c4ef9402007c3c409d4f-shell-4`
  - p2-delta `ocdeck-a16447c92954a32ce9e7094b52318c09-shell-4`
- runtime_instance_id（`GET /api/v1/projects` 快照）：alpha `1795002723071-6f15a4`，beta `1795002723793-ddbff3`，gamma `1795002724169-7369ec`，delta `1795002724440-9d1b4e`。
- 注入：`tmux -L ocdeck send-keys -t "=<terminal_id>:" "node .../verification/fixture.mjs" Enter`，四个均成功，`fixture.mjs` 进程数 4。
- 输出递增（最后一个 6 位序号）：alpha 000308→000822，beta 000308→000821，gamma 000311→000822，delta 000312→000822（约 5s，约 100 行/s）。
- `session.json`：`serverPid` 95311，`previousServerPid` 62219，`serverStatus=running`；`history` 保留 shell-1/2/3。

## 8. 最终 D11 构建刷新（2026-11-18 21:14）

- 构建：仅 `go build -o $TMPDIR/ocd-par2-server-next ./cmd/ocdeck-server` 后 `mv` 原子替换为 `ocd-par2-server`（sha256 前缀 `d9b8ac111379`）。web 构建由设计师完成，本轮未重跑。
- 服务资源：`GET /` 引用 `index-CGpeXyJW.js` 与 `index-CS-TENRP.css`；经 HTTP 取回的字节与磁盘 `web/dist/assets` 一致（JS sha256 前缀 `cc5dd6b957278c29`，CSS `f8b35df59fbe6965`）。
- 停止旧进程：校验 PID `95311` 命令路径后仅 SIGTERM，约 5s 退出；日志为 `shutdown: 1 sessions remain` / `runtime not clean (residualSessions=true debtRemaining=false)`；watchdog 清理，8799 关闭。
- 重启：PID `2575`，`ppid=1`，`pgid=自身`，`start_new_session`，env 与原隔离配置一致。`GET /api/v1/server/status` HTTP 200，`watchdog spawned (kill_immediate)`，`listening 127.0.0.1:8799`。
- 激活：四个任务 reconcile 后为 `suspended`，顺序 `POST /activate` 四次 HTTP 204，各 1 次轮询即 `active`。
- 计数器（重启前 DB）：alpha 9（shell-4..8 存在，视觉评审额外空闲 Shell）；beta/gamma/delta 5（shell-4 存在）。
- 新 Shell（HTTP 201），每个断言大于重启前当前最大编号：
  - p2-alpha `ocdeck-36a74a26a68db9abcf6d2b8b00cfc6e5-shell-9`（> 8）
  - p2-beta `ocdeck-3e569b7bc5eb548e3ef508391210dd35-shell-5`（> 4）
  - p2-gamma `ocdeck-840f17dbeb98c4ef9402007c3c409d4f-shell-5`（> 4）
  - p2-delta `ocdeck-a16447c92954a32ce9e7094b52318c09-shell-5`（> 4）
  - 计数器更新为 alpha 10、其他 6。
- runtime_instance_id（projects 快照）：alpha `1795004064305-469922`，beta `1795004064842-f87a3c`，gamma `1795004065093-516993`，delta `1795004065221-590bec`。
- 注入 `verification/fixture.mjs`：四次 send-keys 成功，四个 `node fixture.mjs` 进程（非包装命令）。
- 输出递增（最后序号）：alpha 000302→000814，beta 000303→000816，gamma 000304→000817，delta 000305→000817（约 5s，约 100 行/s）。
- `session.json`：`serverPid` 2575，`previousServerPid` 95311，`serverStatus=running`，`finalBuild` 写入；alpha 历史保留 shell-1..4 及额外的 shell-4..8（共 9 条记录），beta/gamma/delta 历史保留 shell-1..4（各 4 条）。
