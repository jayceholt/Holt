# M5 EngineGateway 与 MailboxRelay 工程权威设计文档

| 元信息 | 内容 |
| :--- | :--- |
| 模块范围 | `@holt/engine-gateway`、`@holt/mailbox-relay`，衔接 contracts、bootstrap、state-store、task-coordinator、approval-gate 与 Web |
| PR 映射 | #54 契约 → #55 存储 → #56 检查点 → #57 审批恢复 → #58 驱动 → #59 中继 → #60 文档 |
| 版本 | `docs/m5-engine-gateway-mailbox-relay`，实现基线 `b4eabed`，SQLite v7 `worker_runtime_v1` |
| Linux 验收 | 类型检查零错误，Web MVP 构建通过，**1057 / 1057 PASS** |

> **30 秒速览**　[调度器](./40-46-pr40-pr46-m3-task-coordinator-attempt.md) 分配 Attempt 与运行代际。Gateway 在绑定的工作树中驱动一轮执行，把工具调用交给[审批闸门](./47-53-pr47-pr53-m4-approval-gate.md)。Relay 先保存回执，再核验产物、结算和汇报。Web 用户显式确认后才消费消息。已有构建时，在仓库根目录执行 `node --test packages/mailbox-relay/dist/e2e.test.js` 可走通完整链路。

## 一、PR 演进映射

按堆叠顺序列出本地提交，父基线为 M4 `f7f8beb`。

| PR | Commit SHA | 交付 |
| :--- | :--- | :--- |
| #54 | `6abde0cab7dd8bf3e0350bef6d4bf9def3c3efb2` | 围栏 Worker session 与 receipt 契约 |
| #55 | `bf311719bc4d810e7fce7e20da5358da924b3d51` | Worker run 持久绑定及幂等回执结算 |
| #56 | `e730a8e954814bb24af3b37eac70f990f810d85f` | 卡片路由接入调度 attempt 和围栏 checkpoint |
| #57 | `da7a53456e669b3fca8a1ef1792c02726fde6a18` | 审批执行围栏同步与失联 Worker 替换 |
| #58 | `7121a022908a2ad6345a3fd19861f1b31c40ebf3` | Pi、Codex CLI、Agy CLI 适配器 |
| #59 | `b4eabedb3588d96373f6f194aeb2e181c9ac4118` | Receipt relay、人工 ACK、统一恢复及 E2E |
| #60（预计） | 本 PR，尚无提交 | 权威文档、总索引和两个包入口 |

## 二、Context / Goals & Non-Goals

**Context**　一个 Attempt 可经历多代运行，每代又有多个检查点。CLI 断流、审批迟到和接收后崩溃都可能让旧结果抵达新会话。只按任务 ID 判重会吞掉合法进度，也可能把旧结果写入新代。

**Goals**　把执行权限绑定到代际，把回执身份细化到轮次。分开接收、结算、汇报和人工确认，使每个恢复点都能从持久证据判断下一步。

**Non-Goals**　不替宿主提供凭证、进程沙箱、Pi SDK 或节点封存服务。不承诺网络只交付一次，也不自动重试结果未知的外部副作用。

## 三、架构与数据流

```mermaid
flowchart TD
  A["CardRouter 与 CardInbox"] --> B["TaskCoordinator 分配 Attempt 和 RunFence"]
  B --> C["EngineGateway 检查点与工具桥"]
  C --> D["Pi / Codex CLI / Agy CLI"]
  D --> E["单轮结果与工具请求"]
  E --> F["ApprovalGate 决议与执行认领"]
  F --> C
  E --> G["Gateway 提交 Worker 回执"]
  G --> H["MailboxRelay 持久化 mailbox_events 与 worker_receipts"]
  H --> I["节点验证封存产物"]
  I --> J["事务结算与卡片推进"]
  J --> K["终态等待 draining → free"]
  K --> L["ReportPump 生成并保存报告"]
  J --> M["进度回执"]
  M --> L
  L --> N["工作区快照与 SSE receipt.ready"]
  N --> O["人工 ACK 更新消费证据"]
```

1. 调度确认启动后才允许产生副作用。检查点先认领队头，再以同一绑定和 token 进入 applying。受阻时不能跳过队头。只有匹配的 applying 认领可以随结算推进消息。
2. 工具调用按轮隔离。审批停泊后，热恢复与冷恢复竞争同一执行权。恢复后重新检查绑定，已开始但结果未知的执行进入隔离。
3. 接收事务提交后才做耗时验证。此时崩溃可从 `received` 继续。Gateway 等待期间只重交同一检查点。相同身份但载荷冲突时保留证据并隔离。
4. 终态结算与停机事件保持原子性。停机事件冲突导致整笔回滚。槽位释放后才能生成终态报告。报告租约允许失败后接管，模型调用在 SQLite 事务外完成。

## 四、接口参考

以下按 `b4eabed` 的接口核查清单列出签名和调用形式。表中仅给方法名的条目用于定位能力。

### 4.1 会话与端口

| 类型或入口 | 调用形式 | 语义 |
| :--- | :--- | :--- |
| `WorkerRunBinding` | `fence`、`turnNo`、`approvalRunFence` | 区分调度代际、轮次和审批执行权 |
| `WorkerDriverV2` | `engine`、`probe(): Promise<EngineCapabilities>`、`open(input: DriverLaunch, tools: DriverToolPort): Promise<EngineSession>` | 探测能力后注入工具通道 |
| `EngineSession` | `step(input: DriverStepInput): Promise<DriverStepResult>`、`stop(): Promise<"stopped" \| "unconfirmed">` | `DriverStepPhase` 取 `progress`、`done`、`blocked`、`failed`。`DriverToolResult` 分 `result`、`denied`、`parked` |
| `WorkerCheckpointPort` | `claim(binding, leaseMs): CardClaimToken \| undefined`、`beginApply(binding, token): boolean` | 契约层认领和应用 |
| `FencedCheckpointPort` | `claimWithGuidance(binding, engine, leaseMs)`、`beginApply(binding, engine, token): boolean` | 前者区分 `claimed`、`empty`、`blocked_head`、`stale_fence` |
| `EngineGateway` | `new EngineGateway(options)`、`probe(engine)`、`createSession(input): Promise<EngineSessionHandle>` | handle 的 `wake(reason)` 得到 `accepted` 或 `session_lost`，`stop()` 得到 `stopped` 或 `unconfirmed` |
| `defaultDrivers(options = {})` | Pi、Codex CLI、Agy CLI | Pi 注入 `PiHostPort`，Codex 按 `thread_id` 恢复，Agy 使用持久流 |
| 工具身份 | `toolCallFingerprint(toolName: string, args: ToolArgs): string` | 规范化参数参与 SHA-256 指纹。审批入口 `binding` 可选 |

### 4.2 接收、存储与报告

| 入口 | 约定 |
| :--- | :--- |
| `workerReceiptId(fence, turnNo)` | 生成 `wr1.<attemptId>.<runEpoch>.<turnNo>`。`parseWorkerReceiptId(eventId)` 返回三项身份或 `undefined` |
| `WorkerReceiptSinkPort.submit(envelope): Promise<ReceiptSubmitResult>` | 可信通道调用 `IntakePorts.authorize(envelope)`。`MailboxRelay.submit(input: unknown)` 分离入口结构检查与完整 envelope 校验，后者拒绝重复 artifact URI |
| `ArtifactOwnershipPort.verify({ fence, refs }): Promise<Verification>` | `verified` 提供 `recheck()` 和 `read(index)`。`unavailable` 保留待验记录并退避，`invalid` 隔离，过期围栏按 `stale` 处理 |
| `SqliteWorkerRunStore` | 记录运行、查询活动围栏和审批运行（`getApprovalRun`）、认领工具调用、标记停止 |
| `SqliteWorkerReceiptStore` | `persistReceipt` 保存，`settleReceipt` 结算，另管报告租约、保存、分页和 ACK。重复结算可返回 `already_settled` |
| `MailboxRelay.recoverReceived()` | 扫描接收后尚未结算的回执，恢复时复核当前身份 |
| `ReportPump` 与 `ReceiptEvents` | 前者提供 `project`、`replay`、`start`、`run`，后者提供 `subscribe`、`deliver`。重放只恢复投递 |

区分单轮 phase 与持久 outcome。`received` 表示已接收，`progress` 表示推进，`continue_card_inbox` 保留待处理指导供下一轮认领。`settled` 记录结算版本，`invalid` 和 `stale` 不能完成任务。`blocked` 在任务结算时按失败处理。

### 4.3 错误码与故障处理

| 范围 | 代码或类别 | 处理 |
| :--- | :--- | :--- |
| 启动 | `WORKER_PREFIX_MISMATCH` | 停止使用不匹配的前缀，核查引擎与快照 |
| 工具请求 | `INVALID_TOOL_CALL`、`INVALID_TOOL_ARGS`、`TOOL_CALL_ID_CONFLICT` | 检查调用结构、参数和同 ID 指纹 |
| 授权 | `RUN_FENCE_REVOKED`、`APPROVAL_ALREADY_CONSUMED`、`TOOLS_DISABLED` | 终止当前调用，禁止沿用旧授权 |
| 决议 | `APPROVAL_VERDICT_MISMATCH`、`INVALID_VERDICT` | 拒绝执行。`deny_silent` 还可采用 verdict 的 `reason`，调用方需处理未知代码 |
| 执行 | `TOOL_RESULT_UNKNOWN` | 保留证据，先核实外部结果 |
| 会话 | `ProtocolFault` 对应 `protocol_fault`，另有 `session_lost` 通知 | 进入停止对账，确认后再替换 |
| 产物 | `artifact_identity`、`unavailable` | 区分身份失败与暂时无法验证，两者都禁止发布未经验证的内容 |
| 存储 | `WorkerReceiptConflictError`、`WorkerReceiptSettlementError` | 隔离冲突，检查事务及围栏。不可把结算失败当作成功 |

### 4.4 HTTP 与 SSE

`createReceiptHandler` 依赖宿主认证，所有路由均要求非空 session 与 actor。客户端不能通过请求体授予自己 Gateway 权限。

| 请求 | 行为 |
| :--- | :--- |
| `GET /v1/workspace` | 当前会话可见的工作区快照 |
| `GET /v1/events` | SSE 事件 `receipt.ready`，断线重放按 eventId 合并 |
| `GET /v1/receipts/:eventId/artifacts/:index` | 校验会话归属与产物身份，按索引读取验证快照 |
| `POST /v1/receipts/:eventId/ack` | 人工确认。检查 session 授权及存在时的 `Sec-Fetch-Site`。`acked`、`already_acked` 均返回 204，`forbidden_or_not_ready` 返回 403 |

未认证返回 401，未匹配路由或指定索引无可见产物时返回 404，发送响应头前发生异常返回 500。若 `eventId` 格式合法但对应回执不存在，下载返回 500，ACK 返回 403。打开快照、收到 SSE、下载或重连都不能代替 ACK。

### 4.5 SQLite Schema v7

`WORKER_SCHEMA_VERSION = 7`，迁移名 `worker_runtime_v1`。两表均为 `STRICT, WITHOUT ROWID`，约束与触发器保护不可逆状态。

| 表 | 身份与引用 | 一致性 |
| :--- | :--- | :--- |
| `worker_runs` | 主键 `(attempt_id, run_epoch)`，唯一 `gate_fence` | 停泊、卡片认领与时间字段互相约束。`stop_reason` 取 `approval_park`、`session_lost`、`lease_expired`、`terminal`、`superseded`、`cancelled`、`protocol_fault`，未停止时为空 |
| `worker_receipts` | 主键 `event_id` 引用 `mailbox_events`，复合外键 `(attempt_id, run_epoch)` 引用 `worker_runs`，唯一 `(attempt_id, run_epoch, turn_no)` | 保存载荷哈希、outcome、报告租约、重试及 ACK。`settled_revision` 非空当且仅当 outcome 为 `settled`。ACK 前必须已有报告 |

四个部分索引分别保证每 Attempt 至多一个未停止代际（唯一 `idx_worker_run_active`），支持待结算扫描（`idx_worker_receipt_received`）、到期报告（`idx_worker_receipt_report_due`）和未确认重放（`idx_worker_receipt_unacked`）。

## 五、备选方案与取舍

| 备选 | 放弃原因 | 采用方案与成本 |
| :--- | :--- | :--- |
| 用内存会话表判断失联 | 重启后本地句柄为空，旧进程可能仍在写 | 按代际和 owner token 对账，未知状态持续占槽 |
| 在接收事务内验证文件并生成摘要 | 节点或模型延迟会阻塞 SQLite 写者 | 先提交接收记录，再验证和按租约汇报，需要恢复扫描 |
| SSE 发出即消费 | 客户端可能在展示前断开 | 保存 ACK 证据，允许重复通知，客户端按身份合并 |
| 仅靠 CLI 协议声明禁用工具 | 文本流无法证明进程没有其他执行路径 | 宿主提供隔离和终止证明，缺少能力时牺牲可用性 |

## 六、安全威胁模型与跨切面约束

- **命令注入与旁路执行**　CLI 使用 `shell=false`，不为批处理脚本开启 shell。显式路径失效时不静默回退。每次探测核实可执行身份与宿主授权。Pi 需要全工具代理能力，CLI 需要可信 `verifyTextIsolation` 和可证明进程树终止的 `ProcessTreePort`。内置平台树的 `confirmedGone` 不足以给出证明。Linux 进程组、Windows 父进程退出或 `taskkill` 成功均不能单独授权释放。
- **迟到写入**　执行前复核围栏，停止未确认则继续计入并发。`draining → free` 需要对应 owner token 的进程树消失证明。计划审批停泊可冷恢复，确认意外失联后替换 Worker，拒绝旧代回写。
- **文件替换与资源耗尽**　`localArtifacts` 仅在 Linux 且 node 匹配时使用 `/proc/self/fd`。按 node、task、attempt 核对可信生产端预封存身份，拒绝越界路径、符号链接和替换 inode。读取前重检，按文件描述符大小限制读取并探测增长。单文件 **16 MiB**，单回执累计 **32 MiB**。其他平台需等价可信节点端口，不能用当前文件反推封存身份。
- **凭据泄漏**　汇报输入、模型输出和降级文本都先规范化并清除控制字符，再匹配敏感模式、执行宿主脱敏并检查结果。否则分隔的凭据可能在清洗后重新拼合。
- **伪造消费**　认证身份来自宿主。按会话授权下载和 ACK，原子保存确认人、确认时间与消费状态。报告生成租约和人工确认分别管理。

## 七、实操指南

### 7.1 在本地复现

在已安装工作区依赖、支持 `node:sqlite` 的项目 Node.js 环境中，从仓库根目录运行。集成测试需 Git、可写临时目录、子进程与回环监听权限。构建会写入产物。

```bash
npm run build
node --test packages/engine-gateway/dist/checkpoint-loop.test.js packages/engine-gateway/dist/tool-bridge.test.js
node --test "packages/engine-gateway/dist/adapters/*.test.js"
node --test "packages/mailbox-relay/dist/*.test.js"
```

重点检查终止确认后才可见的报告、重复 ACK 和接收后崩溃的 WAL 竞争。隔离 CLI 夹具通过仅说明测试路径可用。全仓验收执行以下命令。

```bash
npm run typecheck && npm run build:web-mvp && npm test
```

### 7.2 配置和恢复

1. 为 `HOLT_CODEX_BIN`、`HOLT_AGY_BIN` 配置经授权的可执行文件。Codex 兼容 `CODEX_CLI_PATH` 和 `PATH`。`HOLT_BUFFER_DIR` 可省略，默认使用 `tmpdir()`。缓冲根目录 `bufferRoot` 和 worktree 均须为绝对路径。`<bufferRoot>/holt-workers`、其解析后的物理路径及实际运行目录均须与 worktree 不同且互不包含。CLI 默认写入、单轮和退出超时依次为 10000、300000、5000 ms。
2. 注入隔离、进程树、认证、产物封存及脱敏能力。探测失败时先核实宿主能力。设置二进制路径本身无法启用驱动。
3. 使用同一规范 state 文件路径。`CoordinatorLock.acquire()` 异步返回布尔值，`owns()` 检查事务，`release()` 关闭连接。独占锁位于旁路 SQLite 文件 `.coordinator-lock`，不能替代跨节点所有权证明。
4. `startMailboxRuntime(p)` 校验 v7 和所有权，暂停调度及工具，调用 `p.reconcileOwnersAndRuns()` 对账所有权和运行状态（`reconcileNode` 是宿主可注入的辅助函数）。随后按顺序执行恢复流程：恢复 `received` → `started`（审批恢复第一阶段）→ 停机对账 → 超时扫描 → 修复队列和认领记录 → `remaining`（审批恢复第二阶段）→ 重放出站邮箱。最后启动调度、心跳、截止时间处理与报告。失败调用 shutdown。停机时等待返回对象的 `stop()` 完成，再关闭存储。
5. 若终态报告未出现，依次检查接收状态、验证能力、停机证明与报告租约。若已展示却持续重投，检查 ACK 的会话和响应码。禁止手改 `consumed`。

## 八、验证矩阵与验收不变量

### 8.1 Linux 宿主机实测基线

| 命令 | 基线结果 | 范围 |
| :--- | :--- | :--- |
| `npm run typecheck` | 0 errors | 工作区类型检查 |
| `npm run build:web-mvp` | 通过 | Web MVP 构建 |
| `npm test` | **1057 / 1057 PASS**，0 fail，0 skipped | 全仓，含 14 个 suite |

沿用 Linux 宿主机验收记录，测试总数与 S6 的 TAP 日志相符。文档阶段未重跑。`relay.test.ts` 的 I20 本地 artifact 用例在非 Linux 平台跳过。

### 8.2 I01–I20

| 编号 | 验收条件 | 观察点 |
| :--- | :--- | :--- |
| I01 | 所有 Worker 执行均具有 RunFence。 | 启动绑定 |
| I02 | 所有外部模型输出均不能自行授予执行权限。 | 工具桥拒绝越权 |
| I03 | 每个执行代际只有一个审批围栏。 | gate_fence唯一性 |
| I04 | 每个逻辑检查点最多一个回执。 | 轮次唯一键 |
| I05 | 同一回执最多成功结算一次。 | WAL双进程竞争 |
| I06 | 每个受管活动卡恰有一个当前 Attempt。 | 卡片接管 |
| I07 | 每个 cardId 最多一条 claimed。 | 队头竞争 |
| I08 | 每个 ingressSeq 最多一条 claimed/acted。 | 广播互斥 |
| I09 | 未 confirmStarted 的 Worker 不产生执行副作用。 | Supervisor启动 |
| I10 | task_ledger.status 始终等于当前 Attempt.status。 | 取消与冷恢复 |
| I11 | 每个 approvalId 最多一次实际工具执行。 | 审批重复唤醒 |
| I12 | 未确认停止的槽位始终计入并发。 | 租约过期排空 |
| I13 | 意外崩溃不复用旧 Worker 实例。 | 协议故障替换 |
| I14 | 每个 Attempt 只绑定一个 Worktree 和引擎身份。 | Git工作树隔离 |
| I15 | 任一 Adapter 都不能绕过声明的工具控制边界。 | 驱动能力探测 |
| I16 | CLI 启动始终 shell=false。 | CLI启动参数 |
| I17 | consumed=1 必须具有对应人工 ACK 证据。 | ACK事务 |
| I18 | 已落盘回执不会因进程重启而消失。 | 重启扫描 |
| I19 | 重投不得重复业务结算或重新执行工具。 | 报告重放 |
| I20 | 汇报只能引用已验证且归属正确的产物。 | 封存快照替换 |

E2E 覆盖真实 Git worktree、隔离 CLI、Gateway、Relay、确认停止、SSE 和人工 ACK。另测接收与结算之间崩溃后的双进程竞争、协议故障替换、审批重放，以及 10003 条同时间戳记录中损坏队头和投递失败时的分页推进。

### 8.3 零行 SQL

在恢复结束且系统稳定后，对同一个 SQLite 快照执行。以下按 E2E `invariants()` 的检查目标整理，前七项采用 M5 详设查询，后四项为补充完整性复核写法，未逐字比对测试源码。每条 SELECT 应返回零行。若命中，保留结果与现场快照，先核对代际、停机和 ACK 证据。

```sql
BEGIN;

-- 1 当前 Attempt 与账本状态一致
SELECT c.task_id
FROM task_card_schedules c
LEFT JOIN task_ledger l USING(task_id)
LEFT JOIN task_attempt_schedules a
  ON a.task_id = c.task_id
 AND a.attempt_id = c.current_attempt_id
WHERE a.attempt_id IS NULL
   OR l.status IS NOT a.status
   OR a.status = 'superseded';

-- 2 同卡不得双占槽
SELECT task_id
FROM task_attempt_schedules
WHERE slot_phase <> 'free'
GROUP BY task_id
HAVING COUNT(*) > 1;

-- 3 同一入站消息不得多次执行
SELECT ingress_seq
FROM card_inbox
WHERE status IN ('claimed','acted')
GROUP BY ingress_seq
HAVING COUNT(*) > 1;

-- 4 活跃运行代际与审批围栏一致
SELECT a.attempt_id
FROM task_attempt_schedules a
JOIN worker_runs r
  ON r.attempt_id = a.attempt_id
 AND r.run_epoch = a.run_epoch
JOIN task_ledger l ON l.task_id = a.task_id
WHERE a.slot_phase = 'held'
  AND r.stop_reason IS NULL
  AND (
       l.active_attempt_id IS NOT a.attempt_id
    OR l.run_fence IS NOT r.gate_fence
  );

-- 5 新 Worker 回执不得被提前消费
SELECT m.event_id
FROM mailbox_events m
JOIN worker_receipts r ON r.event_id = m.event_id
WHERE m.direction <> 'inbound'
   OR m.consumed <> (r.acked_at IS NOT NULL)
   OR (
     m.consumed = 1
     AND (
          r.acked_by IS NULL
       OR r.report_text IS NULL
     )
   );

-- 6 同一检查点不得有多条回执
SELECT attempt_id, run_epoch, turn_no
FROM worker_receipts
GROUP BY attempt_id, run_epoch, turn_no
HAVING COUNT(*) > 1;

-- 7 不得存在悬空的 Worker 回执
SELECT m.event_id
FROM mailbox_events m
LEFT JOIN worker_receipts r ON r.event_id = m.event_id
WHERE m.direction = 'inbound'
  AND m.event_id GLOB 'wr1.*'
  AND r.event_id IS NULL;

-- 8 held 槽缺少相同 attempt_id 和 run_epoch 的运行记录
SELECT a.attempt_id FROM task_attempt_schedules a LEFT JOIN worker_runs r USING(attempt_id,run_epoch)
  WHERE a.slot_phase='held' AND r.attempt_id IS NULL;

-- 9 回执缺少邮箱记录
SELECT r.event_id
FROM worker_receipts r
LEFT JOIN mailbox_events m ON m.event_id = r.event_id
WHERE m.event_id IS NULL;

-- 10 同卡多条认领
SELECT card_id FROM card_inbox
WHERE status = 'claimed'
GROUP BY card_id HAVING COUNT(*) > 1;

-- 11 审批围栏重复
SELECT gate_fence FROM worker_runs
GROUP BY gate_fence HAVING COUNT(*) > 1;

COMMIT;
```

## 九、Schema v7 回滚策略

**先判断是否已有新写入。** 仅撤回 #60 不影响运行数据。撤回运行时代码时，不把旧版本能打开 SQLite 文件视为兼容证明。旧代码可能在版本检查处拒绝启动，即使能打开，也不能依赖它维护 v7 双表、停止围栏、报告租约或未 ACK 消息。

1. **升级前**暂停写入，保留可验证的 v6 一致性备份、对应程序版本、工作树与产物清单。使用 SQLite 一致性备份，避免漏掉 WAL 中已提交的数据。
2. **切换前**停止新任务和工具入口，保留 v7 恢复能力。核对活动 run、审批执行、`received`、`draining`、报告租约及未 ACK 回执。待进程树确认退出，完成结算与人工确认，保存 v7 一致性备份和审计证据。无法确认时保持隔离。
3. **无新增业务写入和外部副作用**时，可在独立路径恢复升级前备份，用配套旧版验证账本、队列和审批，再单写者切换。保留原库以便返回 v7。
4. **已有新增写入**时，即使全部 ACK，恢复旧备份仍会丢失增量。优先保留 v7 并前向修复。没有经验证的反向迁移与逐笔对账就不能承诺无损降级。未确认回执须由兼容运行时继续投递，禁止删表、改版本号、伪造 ACK 或让新旧调度器同时写库。

## 十、核心 ADR

| 决策 | 理由 | 运维后果 |
| :--- | :--- | :--- |
| ADR-01 每代绑定审批围栏，每轮生成稳定回执 ID | 会话恢复与消息重试的身份粒度不同 | 排错同时记录 Attempt、epoch 与轮次 |
| ADR-02 接收先落盘，结算采用事务，报告异步生成 | 节点验证和模型调用可能跨越重启 | 分别监控待验积压和到期报告 |
| ADR-03 进程停止需正向证明 | 旧进程可能继续修改工作树 | 未确认时保留槽位和终态报告屏障 |
| ADR-04 人工 ACK 独立于 SSE | 传输成功无法证明用户已经确认 | 重投保留原事件身份，授权 ACK 可幂等重试 |
| ADR-05 从可信封存身份读取有界快照 | 路径可替换且文件可能增长 | 节点能力不足时延迟验证，禁止发布未经核验的内容 |
