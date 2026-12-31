# M4 ApprovalGateManager 审批闸门与安全执行围栏工程权威设计文档

| 元信息 | 内容 |
| :--- | :--- |
| **模块范围** | `@holt/contracts` / `@holt/bootstrap` / `@holt/state-store` / `@holt/approval-gate` / `@holt/task-coordinator` |
| **覆盖 PR 范围** | PR `#47`–`#53`（堆叠基线：`origin/docs/m3-task-coordinator-design` @ `37c7b69`，基线 674 / 674 PASS） |
| **SQLite Schema 版本** | 中央库 Migration **v6**（`approval_gate_v1`，严格顺延于 M1 v3、M2 v4、M3 v5） |
| **身份与依赖对齐** | 沿用 `CardId = TaskId` 与 M1 `AttemptId`；M4 36 字符执行租约令牌命名为 `ApprovalRunFence`（与 M3 `RunFence` 零 TS2308 冲突）；`@holt/approval-gate` 生产源码零 `node:sqlite` / `@holt/state-store` / `@holt/bootstrap` / `@holt/task-coordinator` 依赖 |
| **验证状态** | `npm run typecheck`（0 errors）+ `npm test`（**805 / 805 PASS**，净增 131 项 M4 测试，零 `t.mock`，真实多进程 `node:child_process` SQLite WAL 竞态与 10,000 行超时泵压测） |
| **状态** | Active — M4 堆叠 PR `#47`–`#53` 全部保留 `OPEN` 待人工审核 |

> **30 秒速览**：M4 为 Holt 的高风险外部工具调用建立了「**一表（`approval_requests`）、两列（`task_ledger.active_attempt_id` / `run_fence`）、两道独立 CAS（决议 CAS + 执行认领 CAS）、双时限解耦（24h 无人值守审批期限 + 60s 热会话宽限期）**」的安全执行围栏。任何 L2/L3 工具调用在执行前必须先通过 `SecretGuard` 脱敏/拦截（明文密钥永不入库、永不进通知），再由 `ApprovalGateManager` 生成规范化 `SafeToolProposal` 与 SHA-256 `proposal_hash` 原子挂起任务并落盘出站审批卡片；决议阶段通过单事务 `BEGIN IMMEDIATE` CAS 保证人工审批与 24h 超时策略（`auto_cancel` / `downgrade` / `keep_waiting`）互斥收敛；执行阶段由 `SqliteApprovalExecutionStore` 与 `TaskCoordinatorApprovalBridge` 协调 60s 热续跑与冷恢复高优插队，并通过三元围栏防止重复执行、旧 Attempt 越权或旧租约回写；后台由单 Timer、默认 `.unref()` 的 `ApprovalDeadlinePump` 驱动超时扫描，崩溃重启由带所有权校验与确定性游标分页的 `ApprovalRecovery` 恢复 `pending`/`ready` 并将孤儿 `started` 隔离为 `uncertain` 严禁盲目重放外部副作用。

---

## 一、PR 演进映射（按开发顺序逐 PR 追踪）

| 序号 | PR | 分支（Stacked Base → Head） | 远端 Commit | 核心交付与验证增量 |
| :---: | :---: | :--- | :---: | :--- |
| M4-S1 | `#47` | `docs/m3-task-coordinator-design` → `feat/m4-1-contracts-policy` | `593ec37` | 扩展 `@holt/contracts`（`guard.ts`、`ledger.ts` 合法化 `waiting_approval → queued`、`control-plane.ts` 拆分为 3 个具名 `ApprovalResolvedEvent` 接口并新增 `ApprovalOverdueEvent`、新建 `approval.ts`）；新建零第三方依赖包 `@holt/approval-gate` 及确定性风险/超时策略、原型污染安全快照 `snapshotToolArgs`、规范化 JSON 与 SHA-256 `computeProposalHash`（687 / 687 PASS，+13） |
| M4-S2 | `#48` | `feat/m4-1-contracts-policy` → `feat/m4-2-schema-v6` | `5c8682f` | 中央库 Schema **v6**（`approval_gate_v1`）：`task_ledger` 增量新增 `active_attempt_id` / `run_fence` 两列；新建 `approval_requests` `STRICT, WITHOUT ROWID` 表、5 个局部/排序索引（含每任务单阻塞唯一索引 `idx_approval_one_blocking_per_task` 与超时队列索引 `idx_approval_due`）、4 个防篡改触发器（`approval_no_replace`、`approval_resolution_once`、`approval_identity_immutable`、`approval_phase_transition`）及 `verifyApprovalSchema`（含 `main.` 限定防 temp shadow 绕过）（712 / 712 PASS，+25） |
| M4-S3 | `#49` | `feat/m4-2-schema-v6` → `feat/m4-3-approval-store` | `03950e3` | `@holt/state-store` 新增 `SqliteApprovalStore` 并挂载至 `HoltStateStore.approvals`：单事务原子挂起与出站事件写入（`createRequest`）、锁内采样时钟的人工/超时/作废第一道 CAS（`resolve`）、`keep_waiting` 单次逾期标记（`markOverdue`）、旧 Attempt 审批作废（`invalidateAttemptApprovals`）、奇异内建对象/无原型对象防御与跨进程 WAL 写竞争测试（723 / 723 PASS，+11） |
| M4-S4 | `#50` | `feat/m4-3-approval-store` → `feat/m4-4-approval-gate-manager` | `19eeda2` | `@holt/approval-gate` 新增 `ApprovalGateManager`（实现 `WorkerPreToolPort`）、`ports.ts` 与 `formatApprovalCardReceipt`：SecretGuard 优先编排（含外部标识检查与二次改写拒绝）、`approve`/`edit_args` 提审前全量复核（防范围/版本/风险漂移）、显式时区偏移审批卡片文案、外部异常脱敏与生产源码零存储/协调器依赖校验（733 / 733 PASS，+10） |
| M4-S5 | `#51` | `feat/m4-4-approval-gate-manager` → `feat/m4-5-coordinator-bridge` | `74b26e3` | `SqliteApprovalExecutionStore`（挂载至 `HoltStateStore.approvalExecution`）实现热宽限释放、冷恢复幂等入队、单事务双 UPDATE 第二道执行认领 CAS（失配通过私有哨兵回滚）、三元围栏完成、`started → uncertain` 隔离、在途禁取消与出口错误脱敏（`ApprovalExecutionStorageError`）；强化 `SqliteTaskLedgerStore.transition()` 禁止绕过围栏；`@holt/task-coordinator` 新增零 SQLite 依赖的 `TaskCoordinatorApprovalBridge`（热唤醒、边界滑落自动冷兜底、旧围栏记忆 `knownFences`、有界退避重试）（768 / 768 PASS，+35） |
| M4-S6 | `#52` | `feat/m4-5-coordinator-bridge` → `feat/m4-6-deadline-pump-e2e` | `08544d3` | `ApprovalDeadlinePump` / `createManagerDeadlinePump`（单 Timer、默认 `.unref()`、32/批 + 5ms 让出 + 30s 空闲上限、generation 非重入与 `drain()`）、`ApprovalRecovery`（所有权守卫 + 确定性游标分页 `listPending`/`listReady`/邮箱 + `started → uncertain` + 稳定 `eventId` 幂等重投）、`shutdownApprovalSystem`（严格 6 步优雅停机）、10,000 行 WAL 泵压测与多进程 `INV-01..INV-15` 全量验收套件（805 / 805 PASS，+37） |
| M4-Docs | `#53` | `feat/m4-6-deadline-pump-e2e` → `docs/m4-approval-gate-design` | 本 PR | 本权威工程设计文档、更新 `docs/README.md` 总索引、新建 `packages/approval-gate/README.md`（Diátaxis Compass） |

---

## 二、Context / Goals & Non-Goals

### 2.1 背景与核心痛点
Holt 接入可写外部资源的高权限工具（代码仓远端推送、工单/邮件发送、生产配置变更等）后，若仅靠提示词软约束或内存态审批队列，会立即暴露五类安全与可靠性风险：
1. **高危越权与密钥外泄**：若工具参数未经 `SecretGuard` 清洗即落盘或发送审批卡片，原始凭据会永久滞留在 SQLite 与聊天通道日志中；若人工 `edit_args` 不重跑 `SecretGuard`、风险分类与影响范围校验，单次 L2 审批可能被提权为 L3 操作。
2. **审批与超时双重裁决**：人工点击与 24h 超时扫描跨连接并发到达时，若无单事务 CAS 与不可逆触发器，可能出现「既自动取消又执行工具」的脑裂。
3. **热宽限与冷恢复的资源/双执行冲突**：等待审批若无期限占用 Worker 并发槽位会迅速拖垮全局吞吐；而 60s 后释放槽位进入冷恢复时，若无第二道执行认领 CAS 与 `run_fence` 围栏，旧热会话的迟到唤醒与新冷 Worker 可能并发执行同一外部写入两次。
4. **重启后外部副作用重放**：若进程在工具开始执行（`started`）后崩溃，重启盲目重放会导致不可逆的重复发信/重复扣款/重复部署。
5. **海量待审批的内存与定时器雪崩**：为每条待审批请求创建独立 `setTimeout` 或常驻引用 Timer，会在万级积压下引发内存膨胀与进程无法优雅退出。

### 2.2 Goals（目标）
- **零旁路 Pre-Tool 门禁**：所有工具调用经过 `SecretGuard` 优先评估与风险定级（`L0/L1` 放行或静默改写；`L2/L3` 强制挂起人工审批；任意异常 fail-closed 为 `deny_silent`）。
- **两道独立 SQLite CAS + 不可逆约束**：第一道 CAS 决定唯一决议（`pending → ready | void`），第二道 CAS 决定唯一执行消费者（`ready → started | done`），叠加数据库 `STRICT, WITHOUT ROWID` 与 4 个防篡改触发器守底。
- **双时限彻底解耦**：24h 审批期限仅管理无人值守策略（`auto_cancel` / `downgrade` / `keep_waiting`），60s 热宽限期仅管理并发槽位回收与 `waiting_approval → queued` 高优冷恢复，且冷恢复复用原 `Attempt`、引擎与 Worktree。
- **单向零泄漏依赖边界**：`@holt/approval-gate` 与 `@holt/task-coordinator` 生产源码严禁直接引入 `node:sqlite`、`@holt/state-store`、`@holt/bootstrap` 或互相循环依赖，全部通过 `@holt/contracts` 端口解耦。
- **O(1) 后台超时扫描与确定性重启恢复**：全局至多 1 个默认 `.unref()` Timer + 确定性游标分页崩溃恢复 + 15 条验收不变量（`INV-01..INV-15`）全部通过真实多进程 WAL 测试证明。

### 2.3 Non-Goals（明确边界）
- 不实现具体业务侧 `SecretGuardPort` 正则/DLP 引擎或 `RiskClassifierPort` 规则库（通过端口注入，保证审批闸门与检测实现解耦）。
- 不实现审批卡片的前端交互 UI 或外部通道（Telegram / Slack / WebSocket）发送器（本模块只负责规范化 `formatApprovalCardReceipt` 与出站 `mailbox_events` 持久化及幂等重投契约）。
- 不读取、不引入、不修改禁区文件 `packages/contracts/src/memory.ts`，不改动 `package-lock.json`，不新增任何第三方运行时依赖。

---

## 三、架构与数据流图

### 3.1 模块单向依赖与运行时拓扑

```mermaid
flowchart LR
  subgraph Contracts["@holt/contracts (纯类型与状态机)"]
    CAppr["approval.ts / guard.ts / ledger.ts / control-plane.ts"]
  end

  subgraph Gate["@holt/approval-gate (零 SQLite 依赖)"]
    Pol["policy.ts (风险/超时/规范化快照/SHA-256)"]
    Mgr["ApprovalGateManager (WorkerPreToolPort)"]
    Rcpt["formatApprovalCardReceipt"]
    Pump["ApprovalDeadlinePump (单 unref Timer)"]
    Rec["ApprovalRecovery / shutdownApprovalSystem"]
  end

  subgraph Coord["@holt/task-coordinator (零 SQLite 依赖)"]
    Bridge["TaskCoordinatorApprovalBridge (ApprovalCoordinatorPort)"]
  end

  subgraph Persist["@holt/bootstrap + @holt/state-store (SQLite WAL v6)"]
    Sch["approval-schema.ts (v6 DDL + Triggers + Verify)"]
    AStore["SqliteApprovalStore (决议 CAS #1)"]
    EStore["SqliteApprovalExecutionStore (认领 CAS #2 + 围栏)"]
    LStore["SqliteTaskLedgerStore (防绕过保护)"]
    MB["SqliteMailboxStore (outbound 审批事件)"]
  end

  Mgr --> Pol
  Mgr --> CAppr
  Pump --> Mgr
  Rec --> Mgr
  Rec --> CAppr
  Bridge --> CAppr
  AStore --> CAppr
  EStore --> CAppr
  Sch --> Persist
  Mgr -. "ApprovalStore / ApprovalCoordinatorPort" .-> AStore
  Mgr -. "onApprovalWaiting / onApprovalResolved" .-> Bridge
  Bridge -. "ApprovalExecutionStore" .-> EStore
  Rec -. "ApprovalStore / ApprovalExecutionStore / MailboxPort" .-> Persist
```

### 3.2 审批两道 CAS 状态机（`approval_requests.phase` × `task_ledger.status`）

```mermaid
stateDiagram-v2
  [*] --> pending: createRequest()\n(task: running -> waiting_approval\n+ outbound approval.requested)

  pending --> ready: CAS #1: approve / edit_args / reject\n或 timeout downgrade\n(+ outbound approval.resolved)
  pending --> void: CAS #1: timeout auto_cancel\n或 task invalidated\n(task: -> cancelled, run_fence=NULL)
  pending --> pending: keep_waiting 到期\nmarkOverdue() 仅一次\n(+ outbound approval.overdue)

  ready --> started: CAS #2 (hot <60s 或 cold queued)\napprove / edit_args\n(task: -> running, 绑定/续用 run_fence)
  ready --> done: CAS #2 一步终结\nreject / downgrade\n(写入标准 result_json, 不调工具)
  ready --> void: cancelWaitingTask() / invalidateAttemptApprovals()\n(保留历史 outcome, task -> cancelled)

  started --> done: completeApprovedExecution()\n三元围栏校验通过 + 写 result_json
  started --> uncertain: markStartedUncertain()\n进程崩溃重启隔离\n(task: -> failed, run_fence=NULL)

  done --> [*]
  void --> [*]
  uncertain --> [*]
```

---

## 四、详细设计与接口参考（Reference）

### 4.1 中央库 SQLite Schema v6（`packages/bootstrap/src/approval-schema.ts`）

- **迁移元数据**：`APPROVAL_SCHEMA_VERSION = 6`、`APPROVAL_SCHEMA_NAME = "approval_gate_v1"`。
- **`task_ledger` 增量扩展（不重建 M1–M3 已有表）**：
  - `active_attempt_id TEXT`（非空且无 NUL）
  - `run_fence TEXT`（严格 36 字符、无首尾 ASCII 空白、无 NUL，且仅在 `active_attempt_id IS NOT NULL` 时允许非空）
- **新增表 `approval_requests`（`STRICT, WITHOUT ROWID`）**：
  - 主键：`approval_id TEXT PRIMARY KEY`（36 字符非空白令牌）
  - 关键字段：`task_id`（外键关联 `task_ledger(task_id)`）、`attempt_id`、`tool_call_id`、`session_id`、`node_id`、`tool_name`、`risk_level`（`L2_EXTERNAL_WRITE | L3_HIGH_SENSITIVE`）、`proposal_json`（合法 JSON 对象且含 `$.args` 对象）、`proposal_hash`（64 位小写 hex）、`requested_at`、`expires_at`（严格 `= requested_at + 86_400_000`）、`timeout_policy`（`keep_waiting | auto_cancel | downgrade`，`L3` 禁止 `downgrade`）、`overdue_at`、`phase`（`pending | ready | started | done | void | uncertain`）、`outcome`（`approve | edit_args | reject | auto_cancel | downgrade | invalidated`）、`decided_by`、`decided_at`、`edited_args_json`、`result_json`。
- **5 个索引**：
  - `idx_approval_call_key`（`UNIQUE(task_id, attempt_id, tool_call_id)` — 保证 `INV-02`）
  - `idx_approval_one_blocking_per_task`（`UNIQUE(task_id) WHERE phase IN ('pending','ready','started')` — 保证 `INV-03`）
  - `idx_approval_due`（`(expires_at, approval_id) WHERE phase = 'pending' AND overdue_at IS NULL` — 支撑 O(1) 单 Timer 泵）
  - `idx_approval_ready`（`(decided_at, approval_id) WHERE phase = 'ready'` — 支撑启动恢复冷重放游标分页）
  - `idx_approval_started`（`(task_id, attempt_id) WHERE phase = 'started'` — 支撑重启隔离 `uncertain`）
- **4 个防篡改触发器**（安装与 `verifyApprovalSchema` 均显式限定 `main.` 防止 temp shadow 绕过）：
  - `approval_no_replace`：拒绝 `INSERT` 绕过 `pending` 初态或提前携带终态字段。
  - `approval_resolution_once`：一旦 `OLD.outcome IS NOT NULL`，永久禁止覆写 `outcome / decided_by / decided_at / edited_args_json`（保证 `INV-04`）。
  - `approval_identity_immutable`：禁止修改 `approval_id / task_id / attempt_id / tool_call_id / session_id / node_id / tool_name / risk_level / proposal_json / proposal_hash / requested_at / expires_at / timeout_policy`。
  - `approval_phase_transition`：严格校验有向阶段流转图（禁止回退、禁止终态后修改 `overdue_at`、禁止 `done/void/uncertain` 复活）。

### 4.2 核心模块与导出 API 清单

| 包 | 文件 | 核心导出符号 | 职责 |
| :--- | :--- | :--- | :--- |
| `@holt/contracts` | `approval.ts`、`guard.ts`、`ledger.ts`、`control-plane.ts` | `ApprovalRunFence`、`WorkerPreToolInput`、`WorkerPreToolVerdict`、`PendingApproval`、`SafeToolProposal`、`ApprovalRecord`、`ApprovalStore`、`PendingApprovalCursor`、`ReadyApprovalCursor`、`ApprovalExecutionStore`、`ApprovalCoordinatorPort`、`ApprovalResumeIntent`、`ApprovalResolvedEvent`、`ApprovalOverdueEvent` | 审批领域契约、三分支决议事件与两阶段存储/桥接端口 |
| `@holt/bootstrap` | `approval-schema.ts` | `APPROVAL_SCHEMA_VERSION`（`6`）、`APPROVAL_SCHEMA_NAME`、`APPROVAL_SCHEMA_DDL`、`installApprovalSchema`、`installApprovalContractChecks`、`verifyApprovalSchema` | Schema v6 增量迁移、触发器安装与严格结构审计 |
| `@holt/state-store` | `approval-store.ts`、`approval-execution.ts`、`task-ledger-store.ts` | `SqliteApprovalStore`、`SqliteApprovalExecutionStore`、`DEFAULT_HOT_GRACE_MS`（`60_000`）、`ApprovalExecutionStorageError`、`invalidateInTx` | 挂载于 `HoltStateStore.approvals` / `approvalExecution`；同步 `BEGIN IMMEDIATE` 两道 CAS、游标查询、错误脱敏与账本防绕过 |
| `@holt/approval-gate` | `policy.ts`、`ports.ts`、`receipt.ts`、`manager.ts` | `APPROVAL_TTL_MS`（`86_400_000`）、`APPROVAL_HOT_GRACE_MS`（`60_000`）、`evaluateApprovalPolicy`、`resolveTimeoutPolicy`、`snapshotToolArgs`、`canonicalJson`、`computeProposalHash`、`ApprovalGateManager`、`formatApprovalCardReceipt` | 风险/超时策略、防污染参数快照、Pre-Tool 门禁、人工审批复核与中文审批卡片回执 |
| `@holt/approval-gate` | `deadline-pump.ts`、`recovery.ts` | `ApprovalDeadlinePump`、`createManagerDeadlinePump`、`APPROVAL_PUMP_IDLE_MS`（`30_000`）、`APPROVAL_PUMP_YIELD_MS`（`5`）、`APPROVAL_PUMP_BATCH_LIMIT`（`32`）、`ApprovalRecovery`、`ApprovalOutboundMailboxPort`、`MailboxRecoveryCursor`、`shutdownApprovalSystem` | 单 Timer 后台超时泵、所有权守卫 + 游标分页崩溃恢复与 6 步优雅停机 |
| `@holt/task-coordinator` | `approval-bridge.ts` | `TaskCoordinatorApprovalBridge`、`HotSessionHandle`、`HotSessionRegistryPort`、`ColdResumeQueuePort`、`ToolExecutionRequest` | 实现 `ApprovalCoordinatorPort`：60s 热宽限管理、边界滑落自动冷兜底、防替换围栏误清、有界退避重试与二次安全复检执行 |

### 4.3 返回值与错误码语义参考（Stripe-Style Spec）

| 边界 | 返回类型 / 错误类 | 关键判别值 / 错误码 | 触发场景与调用方处理建议 |
| :--- | :--- | :--- | :--- |
| Pre-Tool 门禁 | `WorkerPreToolVerdict` | `allow` / `allow_with_modified_args` / `deny_silent` / `require_human_approval` | `deny_silent` 仅返回白名单安全原因码（绝不回显原始密钥）；`require_human_approval` 仅返回脱敏摘要 `PendingApproval`（不含原始 `args`） |
| 第一道 CAS（决议） | `SubmitApprovalResult` | `applied` / `replayed` / `conflict` / `expired` / `invalid` / `unavailable` | 同人同参数（规范化 JSON 相等）重试返回 `replayed`；异人/异决策返回 `conflict`；到点人工提交原子落盘超时策略并返回 `expired`；越权或不存在统一返回 `unavailable` 防枚举 |
| 第二道 CAS（执行认领） | `ClaimApprovedExecutionResult` | `{ ok: true, phase: "started" \| "done", ... }` / `{ ok: false, reason: "stale_or_ineligible" \| "already_claimed" }` | `approve`/`edit_args` 推进为 `started` 并返回 `effectiveArgs`；`reject`/`downgrade` 直接终结为 `done` 返回标准 `result` 且不调工具；第二条 UPDATE 失配自动回滚整笔事务并返回 `already_claimed` |
| 执行存储异常 | `ApprovalExecutionStorageError` | `code: "STORAGE_BUSY" \| "STORAGE_ERROR"` | 屏蔽底层 SQLite 触发器文本、表名与损坏 JSON 解码详情；`STORAGE_BUSY` 可由调用方或桥接层退避重试 |
| 协调器桥接回执 | `ApprovalResumeReceipt` | `resumed_hot` / `queued_fast` / `cancelled` / `ignored(stale_attempt \| already_consumed \| terminal \| not_eligible \| stale_fence)` | `stale_fence` 保护替换围栏不被延迟/重复回调清除；热唤醒边界滑落时 `claimAndExecute` 返回 `{ kind: "fallback_cold", intent }` 自动转入冷队列 |

---

## 五、Alternatives Considered & Trade-offs

| 决策点 | 采用方案 | 放弃的备选方案 | 放弃原因与权衡 |
| :--- | :--- | :--- | :--- |
| **执行租约契约命名** | 在 `approval.ts` 导出 `ApprovalRunFence = string`（36 字符 UUID） | 复用或重定义 `RunFence` 名称 | M3 `task-coordinator.ts` 已导出结构化接口 `RunFence`，同名会导致根 barrel 产生 TS2308 冲突；区分命名保持 M3 与 M4 零冲突共存 |
| **审批事件联合类型设计** | 将 `ApprovalResolvedEvent` 拆分为 3 个具名 `interface`（`HumanApprovalResolvedEvent`、`TimeoutApprovalResolvedEvent`、`TaskApprovalResolvedEvent`） | 使用匿名对象字面量交叉类型 | `packages/web/src/http.ts` 依赖 `Record<string, unknown> & ControlPlaneEvent` 类型收窄，匿名交叉类型会破坏既有 Web 编译；具名接口保持 100% 向后兼容 |
| **超时扫描机制** | 单 Timer `ApprovalDeadlinePump`（默认 `.unref()`、32/批、5ms 让出、30s 空闲上限，驱动索引查询 `idx_approval_due`） | 为每条 `pending` 审批创建独立 `setTimeout` + 全量内存 Map | 万级待审批下每记录独立 Timer 会造成 O(N) 内存与调度抖动；单 Timer + SQLite 索引实现 O(1) 内存、重启零状态丢失且不阻塞进程退出 |
| **审批与执行分离** | 两道独立 `BEGIN IMMEDIATE` CAS（决议 CAS 与执行认领 CAS），认领即置 `started`，崩溃重启置 `uncertain` | 单阶段审批通过即由 API 线程同步调用工具 | 同步执行会阻塞控制面、破坏并发槽位限额，且无法隔离崩溃后的未知外部副作用；两道 CAS 将控制面裁决与数据面槽位/围栏解耦 |
| **启动恢复扫描方式** | 基于 `(expires_at, approval_id)` / `(decided_at, approval_id)` / `(created_at, event_id)` 的确定性游标分页 | 固定 `LIMIT 10000` 单次全拉 | 固定上限在超大积压或首条投递失败时会截断或饿死尾部记录；游标分页叠加 `seen` 防环守卫确保全量遍历且兼容未实现游标的旧端口 |

---

## 六、安全威胁模型与跨切面约束

| 威胁向量 | 防御机制 | 对应不变量 |
| :--- | :--- | :---: |
| **原始密钥经工具参数/外部标识/异常消息泄露** | `beforeToolCall` 优先经 `SecretGuard` 审查，外部标识（`taskId`/`attemptId`/`toolCallId`/`toolName`）与提案元数据均须通过 `clean` 复核；仅允许白名单 `reasonCode`；存储与定时器异常统一脱敏为稳定安全消息 | `INV-13` |
| **原型污染、Getter 副作用与奇异内建对象伪造参数** | `snapshotToolArgs` 与 `canonicalJson` 拦截 `Proxy`、访问器 getter、`__proto__/constructor/prototype/toJSON`、非有限数、NUL/孤立代理字符、以及无原型 `Map/Set/Date/RegExp/WeakRef/FinalizationRegistry/Iterator/JSON.rawJSON` | `INV-01` / `INV-13` |
| **人工 `edit_args` 暗渡陈仓提权或漂移范围** | `submitApproval` 强制以已鉴权 `authenticatedActorId` 与服务端时钟为准，并对 `edit_args` 重跑参数校验、`SecretGuard`、`RiskClassifier`（禁止超过原风险级别）及 `effectScope`/`toolRevision`/`policyRevision` 一致性核验 | `INV-01` |
| **热宽限边界竞态与替换围栏被延迟回调误清** | `SqliteApprovalExecutionStore.hotGraceMs` 作为存储与桥接唯一权威期限；桥接层通过 `knownFences` 持久化记忆审批原围栏 `F1`，防止重复回调在 `F1` 离线后以 `sessionLost: true` 误清替换围栏 `F2`；`cancelWaitingTask` 拒绝取消已进入 `running + started` 的在途执行 | `INV-05` / `INV-08` / `INV-10` |
| **跨进程 SQLite 锁竞争绕过审批或双重执行** | 所有写操作使用 `inImmediateTx` 并在获取 `BEGIN IMMEDIATE` 写锁后采样时钟；`SQLITE_BUSY` 映射为 fail-closed（`deny_silent` / `STORAGE_BUSY`），绝不降级放行 | `INV-01` / `INV-04` / `INV-05` / `INV-06` |
| **进程崩溃后重复触发已执行外部写入** | 认领批准后落盘 `started`，重启由 `ApprovalRecovery` 校验协调器所有权后直接转入 `uncertain` 并将任务标记 `failed`，禁止任何自动重放；已完成 `done` 调用直接复用持久化 `result` | `INV-11` / `INV-12` |
| **SQLite 临时表/触发器暗渡陈仓与账本直写绕过** | `verifyApprovalSchema` 显式检查 `main.` schema 并拒绝同名 temp shadow；`SqliteTaskLedgerStore.transition()` 拒绝直接改写存在 `active_attempt_id`、`run_fence` 或活跃审批的任务 | `INV-09` / `INV-10` |

---

## 七、实操指南（How-To Recipes）

### 7.1 组装完整的 M4 运行时（Gate + Bridge + Pump + Recovery + Shutdown）

```ts
import { initDataDir, verifyApprovalSchema } from "@holt/bootstrap";
import { HoltStateStore } from "@holt/state-store";
import {
  ApprovalGateManager,
  ApprovalRecovery,
  createManagerDeadlinePump,
  formatApprovalCardReceipt,
  shutdownApprovalSystem,
} from "@holt/approval-gate";
import { TaskCoordinatorApprovalBridge } from "@holt/task-coordinator";

// 1. 初始化并打开 SQLite WAL Schema v6 存储
const { paths } = initDataDir("./data");
const state = HoltStateStore.open(paths.dbFile);
verifyApprovalSchema(state.db);

// 2. 组装协调器审批桥接（热宽限 60s + 冷恢复高优插队）
const bridge = new TaskCoordinatorApprovalBridge({
  approvalStore: state.approvals,
  executionStore: state.approvalExecution,
  hotSessions, // 实现 HotSessionRegistryPort
  coldQueue,   // 实现 ColdResumeQueuePort（按 intent.eventId 幂等）
  secretGuard,
  riskClassifier,
});

// 3. 组装 ApprovalGateManager（Pre-Tool 门禁与人工审批入口）
const gate = new ApprovalGateManager({
  store: state.approvals,
  secretGuard,
  riskClassifier,
  proposalBuilder,
  coordinator: bridge,
});

// 4. 启动前校验所有权并执行确定性崩溃恢复
const recovery = new ApprovalRecovery({
  approvalStore: state.approvals,
  executionStore: state.approvalExecution,
  manager: gate,
  coordinator: bridge,
  verifyCoordinatorOwnership: () => true,
});
await recovery.recoverOnStartup();

// 5. 启动单 Timer 低开销超时扫描泵（默认 unref，服务常驻时可调用 .ref()）
const pump = createManagerDeadlinePump(gate);
pump.start();

// 6. 格式化发送给用户的中文审批卡片回执
function buildCard(pendingApproval: Parameters<typeof formatApprovalCardReceipt>[0]["approval"]) {
  return formatApprovalCardReceipt({
    approval: pendingApproval,
    channel: "cli",
    conversationKey: "session-1",
    replyId: `card:${pendingApproval.approvalId}`,
    nowMs: Date.now(),
    timeZoneOffsetMinutes: 480,
    timeZoneLabel: "UTC+8",
  });
}

// 7. 按 §3.7 六步顺序优雅停机
await shutdownApprovalSystem({
  stopAcceptingToolCalls: () => {},
  deadlinePump: pump,
  stopClaimingRecoveryTasks: () => {},
  releaseHotSessionsAndSlots: () => bridge.dispose(),
  closeStateStore: () => state.close(),
});
```

### 7.2 本地验证命令

```bash
# 全仓类型检查（零错误、零 TS2308 冲突）
npm run typecheck

# 全仓构建与完整测试套件（805 / 805 PASS，含多进程 WAL 竞态与 10,000 行超时泵压测）
npm test
```

---

## 八、验证矩阵、15 条验收不变量、回滚策略与 ADR 日志

### 8.1 实测验证矩阵（`805 / 805 PASS`，零 `t.mock`）

| 测试文件 | 实测用例数 | 覆盖范围与关键断言 |
| :--- | :---: | :--- |
| `packages/approval-gate/src/policy.test.ts` | `13 / 13` | 风险合并、超时策略裁决（`L3` 禁 `downgrade`）、原型污染/奇异内建对象快照拒绝、`canonicalJson` 与 SHA-256 `proposalHash` 稳定性 |
| `packages/bootstrap/src/approval-schema.test.ts` | `25 / 25` | Schema v6 幂等升级、`task_ledger` 围栏列约束、`WITHOUT ROWID` / `STRICT` / 5 索引 / 4 触发器防篡改、`main.` temp shadow 拦截 |
| `packages/state-store/src/approval-store.test.ts` | `11 / 11` | 原子挂起与邮箱回滚、双连接重放/冲突、子进程锁内时钟观测、跨进程人工 vs 拒绝/超时竞态、精确到期边界、`keep_waiting` 单次逾期、作废保留历史决议 |
| `packages/approval-gate/src/manager.test.ts` | `10 / 10` | SecretGuard 优先拦截与单次改写、L2/L3 提案零明文、`edit_args` 全量复核、越权隐藏、`resolveDue` 限批与空队列优化、中文审批卡片、错误脱敏与依赖边界 |
| `packages/task-coordinator/src/approval-bridge.test.ts` | `35 / 35` | 59,999ms 热续跑 vs 60,000ms 冷恢复、双连接并发认领、边界滑落自动冷兜底、冷队列失败幂等重投、本地/对端静默取消精确单次释放、`knownFences` 保护替换围栏 `F2`、在途 `started` 禁取消、`SQLITE_BUSY` 退避重试、损坏 `proposal_json` 回滚与脱敏 |
| `packages/approval-gate/src/deadline-pump.test.ts` | `7 / 7` | 真实子进程默认 `unref()` 立即退出 vs `ref()` 保活、10,000 条 WAL 待审批 `async_hooks` 实测峰值 1 个 Timer + 32/批 + 5ms 让出、`drain()` 真实挂起等待与关库零访问、`keep_waiting` 单次逾期事件 |
| `packages/approval-gate/src/recovery.test.ts` | `12 / 12` | 所有权守卫零变更、>24h 离线三策略恢复、游标分页（含失败首事件不饿死后续页）、投递后崩溃未 ack 的 `eventId` 幂等重投、`INV-12` 计数工具隔离、6 步优雅停机与全包依赖边界断言 |
| `packages/state-store/src/approval-race.test.ts` | `17 / 17` | 真实多进程 `spawn`/`execFile` WAL 竞态（精确到期双锁序、4 进程冷认领抢占、WAL 写锁 fail-closed）及逐条命名的 `INV-01`..`INV-15` 全量验收 |
| `packages/contracts/src/lifecycle.test.ts`（增量） | `+1` | `waiting_approval → queued` 合法状态迁移契约断言 |
| 既有 M1–M3 全仓回归套件 | `674 / 674` | 零破坏、全量通过（总计 **805 / 805 PASS**） |

### 8.2 最终验收不变量核验表（M4 §5.1 `INV-01..INV-15`）

| 编号 | 验收不变量 | 保障机制 | 自动化测试证明 |
| :---: | :--- | :--- | :--- |
| `INV-01` | 未获得有效授权的 L2/L3 工具执行次数恒为 0 | `ApprovalGateManager` fail-closed + `claimApprovedExecution` 仅认领 `phase = 'ready'` + `STORAGE_BUSY` 拒绝 | `approval-race.test.ts` (`INV-01`)、`manager.test.ts` |
| `INV-02` | 每个逻辑工具调用最多对应一个审批请求 | `idx_approval_call_key UNIQUE(task_id, attempt_id, tool_call_id)` + `createRequest` 幂等返回 `existing` | `approval-race.test.ts` (`INV-02`)、`approval-schema.test.ts` |
| `INV-03` | 每张 TaskCard 同时最多一个阻塞审批 | `idx_approval_one_blocking_per_task UNIQUE(task_id) WHERE phase IN ('pending','ready','started')` | `approval-race.test.ts` (`INV-03`)、`approval-schema.test.ts` |
| `INV-04` | 每个审批最多一次有效决议 | 第一道 `BEGIN IMMEDIATE` CAS + `approval_resolution_once` 不可逆触发器 | `approval-race.test.ts` (`INV-04 INV-06`)、`approval-store.test.ts` |
| `INV-05` | 每个批准决议最多一次有效执行认领 | 第二道单事务双 UPDATE CAS（含私有回滚哨兵） | `approval-race.test.ts` (`INV-05` 4 进程并发)、`approval-bridge.test.ts` |
| `INV-06` | 超时扫描与人工点击无法产生双重决议 | 锁内采样时钟 + 精确到期双锁序串行化 + `mailbox_events` 唯一 `event_id` | `approval-race.test.ts` (`INV-04 INV-06`)、`approval-store.test.ts` |
| `INV-07` | 超时处理不会自动执行原高风险操作 | `auto_cancel → void`、`downgrade → done (effectiveArgs=null)`、`keep_waiting → pending` | `approval-race.test.ts` (`INV-07`)、`approval-bridge.test.ts` |
| `INV-08` | 超过热宽限期的待审批任务不占用并发槽位 | `releaseHotGrace` 在 `now >= requested_at + hotGraceMs` 时置 `run_fence = NULL` 并释放槽位 | `approval-race.test.ts` (`INV-08`)、`approval-bridge.test.ts` |
| `INV-09` | 旧 Attempt 的决议无法授权新 Attempt | 决议与执行认领均校验 `task_ledger.active_attempt_id = approval_requests.attempt_id` | `approval-race.test.ts` (`INV-09` pending & ready 双用例)、`approval-bridge.test.ts` |
| `INV-10` | 旧执行租约无法更新新运行状态 | `completeApprovedExecution` 与 `rotateRunFence` 三元围栏校验 + `task_ledger.transition` 防绕过 | `approval-race.test.ts` (`INV-10`)、`approval-bridge.test.ts` |
| `INV-11` | 任意提交后的待审批请求在进程重启后可恢复 | SQLite WAL 持久化 + `ApprovalRecovery` 游标分页恢复 `pending`/`ready` 与邮箱重投 | `approval-race.test.ts` (`INV-11`)、`recovery.test.ts` |
| `INV-12` | 未确认外部副作用的工具不会被自动重放 | `ApprovalRecovery` 将孤儿 `started` 置 `uncertain` 并将任务标记 `failed`；`done` 复用缓存结果 | `approval-race.test.ts` (`INV-12`)、`recovery.test.ts` (`INV-12`) |
| `INV-13` | 审批记录及通知不保存原始密钥 | `SecretGuard` 前置拦截/改写 + 元数据与外部标识清检 + 脱敏错误 | `approval-race.test.ts` (`INV-13`)、`recovery.test.ts` (`INV-13`)、`manager.test.ts` |
| `INV-14` | 审批恢复不创建额外 Worktree，不改变引擎 | 冷恢复复用原 `attempt_id` 对应的 `task_attempts` 记录（`engine` / `worktree_ref` 不变） | `approval-race.test.ts` (`INV-14`)、`approval-bridge.test.ts` |
| `INV-15` | `IngressInbox` 原有 FIFO、去重、租约及恢复行为保持不变 | Schema v6 增量扩展零改动 `ingress_inbox` 表结构与逻辑 | `approval-race.test.ts` (`INV-15`) + 全量既有回归 |

### 8.3 无损回滚策略
- **单 PR 粒度回退**：PR `#47`–`#53` 严格遵循 1 Commit = 1 PR 堆叠顺序，可从栈顶按逆序 `git revert` 任意子集而不破坏前序模块。
- **数据库降级注意**：Schema v6 仅对 `task_ledger` 增量追加可空列 `active_attempt_id` / `run_fence` 并新增独立表 `approval_requests`，不修改 M1–M3 已有表任何字段或数据；回滚应用代码前仅需确保无活跃 `waiting_approval` 审批记录即可平滑回退。

### 8.4 ADR 决策日志

| ADR | 决策 | 背景与理由 | 状态 |
| :---: | :--- | :--- | :---: |
| `ADR-M4-01` | 命名 `ApprovalRunFence` 与 3 个具名 `ApprovalResolvedEvent` 接口 | 避免与 M3 `RunFence` 导出冲突，同时兼容 `packages/web/src/http.ts` 既有事件收窄逻辑 | Accepted |
| `ADR-M4-02` | SQLite Schema 顺延为 v6，采用 `STRICT, WITHOUT ROWID` + 4 个防篡改触发器 | 与 M1(v3)/M2(v4)/M3(v5) 保持线性演进，在数据库层兜底决议不可逆、单任务单阻塞与 `main.` 防 temp shadow | Accepted |
| `ADR-M4-03` | `SqliteApprovalExecutionStore.hotGraceMs` 作为存储与协调器桥接唯一权威期限 | 消除双层独立配置漂移导致热宽限边界永久挂起的风险 | Accepted |
| `ADR-M4-04` | 桥接层持久化 `knownFences` 并在 `cancelWaitingTask` 拒绝取消 `started` 任务 | 阻断延迟重复回调误清替换围栏 `F2`，同时保护在途外部工具执行不被并发取消打断 | Accepted |
| `ADR-M4-05` | 启动恢复采用确定性游标分页与稳定 `eventId` 幂等重投 | 避免固定扫描上限在万级积压或单条投递故障时饿死尾部记录，满足崩溃前未 ack 精确一次外部语义 | Accepted |
