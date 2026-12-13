## ADDED Requirements

### Requirement: Shell 序号在任务生命周期内不复用

同一任务的 `ocdeck-<taskID>-shell-<n>` 序号 n SHALL 按持久化分配记录发放，在该任务生命周期内 MUST NOT 复用。关闭全部 Shell、任务挂起后重新激活、服务端重启或持久模式恢复存活 Shell 后，新分配序号 MUST 大于此前已发放序号；分配失败后允许序号出现空洞，但 MUST NOT 为填补空洞而复用。升级前已存在存活 Shell 时，升级后的首次分配 MUST 先以存活 Shell 最大序号为下限，避免与存量会话冲突。

每次分配 MUST 在创建 tmux Shell 会话的副作用前完成持久化预留；预留失败 MUST 返回错误且不得创建 Shell 会话。预留成功后创建失败或进程崩溃允许消耗该序号。任务删除后的计数清理由任务持久化删除语义处理，不构成同任务生命周期内复用。

#### Scenario: 关闭全部 Shell 后不复用序号

- **WHEN** 某任务曾创建 `shell-1`，关闭全部 Shell 后再次新建 Shell
- **THEN** 新 Shell 使用大于 1 的序号，不再次创建 `shell-1`

#### Scenario: 挂起并重新激活后不复用序号

- **WHEN** 某任务挂起导致全部 Shell 终止，随后重新激活并新建 Shell
- **THEN** 新 Shell 序号大于该任务此前已发放的最大序号

#### Scenario: 服务端重启后继续分配

- **WHEN** 服务端重启，任务以持久模式恢复或重新激活后新建 Shell
- **THEN** 分配继续依据持久化记录与存活 Shell 下限推进，不从 `shell-1` 重新开始

#### Scenario: 预留失败零进程副作用

- **WHEN** Shell 序号持久化预留失败
- **THEN** 新建 Shell 请求返回错误，不创建 tmux Shell 会话，也不返回新的终端标签

#### Scenario: 创建失败允许序号空洞

- **WHEN** 序号已持久化预留但 tmux Shell 创建失败，用户随后重试新建
- **THEN** 重试使用新的未发放序号，允许前一序号永久空缺且不复用
