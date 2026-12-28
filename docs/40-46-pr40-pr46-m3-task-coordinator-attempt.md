# M3 TaskCoordinator & Attempt 调度器工程权威设计文档

| 元信息 | 内容 |
| :--- | :--- |
| **模块范围** | `@holt/contracts` / `@holt/bootstrap` / `@holt/state-store` / `@holt/router` / `@holt/task-coordinator` |
| **覆盖 PR 范围** | PR `#40`–`#46`（堆叠基线：`origin/docs/m2-card-router-design` @ `a182c3a`，基线 557 / 557 PASS） |
| **SQLite Schema 版本** | 中央库 Migration **v5**（`task_coordinator_schema`，严格顺延于 M1 v3 与 M2 v4）+ 节点本地独立库 `local_attempt_owners` |
| **身份对齐** | 沿用 M1 / M2 统一契约 `CardId = TaskId`，分离 `TaskCard`（业务身份）、`TaskAttempt`（执行身份）、`RunEpoch`（单次执行授权） |
| **验证状态** | `npm run typecheck`（0 errors）+ `npm test`（**674 / 674 PASS**，零 `t.mock`，真实双进程/双连接 SQLite WAL + 真实临时 Git 仓库 16 步 E2E） |
| **状态** | Active — M3 堆叠 PR `#40`–`#46` 全部保留 `OPEN` 待人工审核 |

> **30 秒速览**：M3 将 Holt 的任务执行层收敛为「**TaskCard 是稳定业务身份，TaskAttempt 是可替换执行身份，RunEpoch 是单次执行授权**」三层解耦模型。增量 `steer` 在同 Attempt / 同 Worktree / 同热会话上无损续接；大改方向、换引擎或跨节点迁移通过原子 `supersede_and_restart` 切换当前 Attempt，保留旧产物并标记 `superseded`；并发槽位严格按物理占用 `slot_phase <> 'free'` 计算（`starting / held / draining` 均占槽，租约过期或热审批超时只转 `draining` 并下发 `attempt.stop`，必须收到节点确认停写才释放槽位）；审批支持「热槽位原位唤醒」与「热超时后 `priority = 1` 高优插队冷恢复」双路径；节点端由零 shell 的 `GitWorktreeManager` + 本地 WAL 所有权表 `LocalAttemptOwnerStore` + `NodeSupervisor` 组成第二道防脑裂与物理隔离围栏。

---

## 一、PR 演进映射（按开发顺序逐 PR 追踪）

| 序号 | PR | 分支（Stacked Base → Head） | 远端 Commit | 核心交付与验证增量 |
| :---: | :---: | :--- | :---: | :--- |
| M3-S1 | `#40` | `docs/m2-card-router-design` → `feat/m3-1-contracts` | `4acb48f` | `packages/contracts/src/task-coordinator.ts` 双层状态机（`AttemptStatus`、`SlotPhase`、`QueuePriority`、`canRequeueCard`、`canTransitionAttemptStatus`、`CoordinatorTaskCard`、`CoordinatorAttempt`、`RunFence`、`FencedAttemptReceipt`、`CoordinatorCommand`、`TaskCoordinatorPort`、`AttemptRuntimePort`、`TaskApprovalBinding`、`SchedulerLimit`、`DEFAULT_COORDINATOR_POLICY` 与零信任校验器）、`control-plane.ts` 兼容扩展、新建 `@holt/task-coordinator` 包（564 / 564 PASS，+7） |
| M3-S2 | `#41` | `feat/m3-1-contracts` → `feat/m3-2-schema-v5` | `8744b8d` | `worktreesDir` 路径解析（`overrideWorktreesRoot > HOLT_WORKTREES_DIR > root/worktrees`）、中央库 Schema **v5** 6 张 `STRICT` 表（含 `task_attempt_schedules` `STRICT, WITHOUT ROWID` 与 1:1 复合外键伴生表设计）、7 索引、不可变/反 REPLACE/序列上限触发器、`verifyTaskCoordinatorSchema`、`SqliteCoordinatorStore` 挂载至 `HoltStateStore.coordinator`、`SqliteTaskLedgerStore.transition` 受管卡片写保护（578 / 578 PASS，+14） |
| M3-S3 | `#42` | `feat/m3-2-schema-v5` → `feat/m3-3-coordinator-commands` | `b5f7d9a` | `SqliteAttemptStore`、`CoordinatorCommandError`、`computeCommandRequestHash`（剥离瞬态 `ingressFence`）、`SqliteCoordinatorCardInboxTx`（含 fail-closed `checkInboxOwner` 与 `applying_at IS NOT NULL` 放弃处理）、`dispatchCard` / `steerCard` / `supersedeAndRestartCard` / `cancelCard`、`route_entries` 投影同步（不延长 `sticky_until`）、`applyCompletionReceipt`、`TaskCoordinator` 与 `CardSteerAdapter`（596 / 596 PASS，+18） |
| M3-S4 | `#43` | `feat/m3-3-coordinator-commands` → `feat/m3-4-scheduler-queue` | `4c87393` | `SqliteSchedulingStore`（`registerNode`、`heartbeatNode`、`recomputeQueuePositions`、`reserveNextSlot` 内联老化排序与原子槽位 CAS、`confirmStarted` 幂等识别）、`TaskScheduler`（事务外调用 `runtime.start/stop` 并兜底确认异常）、双独立子进程 WAL 槽位竞争测试 `scheduling-race.test.ts`（608 / 608 PASS，+12） |
| M3-S5 | `#44` | `feat/m3-4-scheduler-queue` → `feat/m3-5-node-supervisor-worktree` | `8bd8b7c` | 节点本地 `LocalAttemptOwnerStore`（`local_attempt_owners` `STRICT` 表、7 态所有权、`repo_root = NULL` 墓碑与首次绑定、`starting_stopping` 防启动期跨 Supervisor 抢占、`archiveToken` 防清理 ABA）、零 shell `GitWorktreeManager`（祖先/目标 symlink 拦截、同仓与分支唯一占用验证、丢失目录无损重挂既有分支、含忽略文件的脏检查）、`NodeSupervisor implements AttemptRuntimePort` 与根 `npm test` glob 引号修复（636 / 636 PASS，+28） |
| M3-S6 | `#45` | `feat/m3-5-node-supervisor-worktree` → `feat/m3-6-approval-recovery` | `071a15d` | 零信任审批决策快照与热/冷双路径恢复（`requestApproval` / `resolveApproval` / `edit_args` Guard 复核与防伪造重审参数传递 / `beginExecutingApproval` / `closeApproval`）、广义 `applyAttemptReceipt`（`done / failed / blocked`）、单调 `heartbeatAttempt`、`sweepExpiredLeasesAndHot`、`markDrainingForSessionLost`、`confirmStopped`（`executing` 态 fail-closed）、`verifyAndRepairOnStartup`、`CoordinatorLifecycle` 串行隔离 Mailbox 重放与 16 步双连接双 Git 端到端验收测试（674 / 674 PASS，+38） |
| M3-Docs | `#46` | `feat/m3-6-approval-recovery` → `docs/m3-task-coordinator-design` | 本 PR | 本权威工程设计文档、更新 `docs/README.md`、新建 `packages/task-coordinator/README.md`、更新 `packages/state-store/README.md` 与 `packages/router/README.md` |

---

## 二、Context / Goals & Non-Goals

### 2.1 背景与核心痛点
M1（PR `#26`–`#32`）建立了 `TaskCard` / `TaskAttempt` / `CardInbox`，M2（PR `#33`–`#39`）把 Router 收敛为仅写 `CardInbox` 与卡片路由表的决策面，但执行调度层仍面临五类结构性缺口：
1. **并发控制失真**：若按 `status = 'running'` 计数，会遗漏正在启动（`starting`）、热审批占槽（`waiting_approval + held`）以及已过期但进程尚未停写（`draining`）的物理执行者，导致并发超卖或双写脑裂。
2. **指令与换引擎冲突**：增量 `steer` 应留在当前热会话与当前 Worktree 内消化，而更换引擎/仓库基线/大改方向必须原子作废旧 Attempt 并新建隔离 Worktree，同时拒绝旧 Attempt 迟到的完成回执。
3. **审批槽位两难**：审批若一直死占槽位会拖垮全局并发，若直接释放又不高优插队则会饿死审批通过的任务；且 `edit_args` 若绕过 Guard 或丢失二次审批参数会引发权限越界。
4. **节点侧无第二道围栏**：仅靠中央 SQLite 租约无法阻止网络分区节点上已启动的旧进程继续写同一目录，且缺乏零 shell 的 Git Worktree 隔离与脏区/忽略文件保护。
5. **崩溃恢复脆弱**：无条件 `running -> queued + free` 会直接破坏写隔离与外部副作用一致性（特别是已进入 `executing` 的高风险外部写操作）。

### 2.2 Goals（目标）
- **三层身份与双层状态机**：`TaskCard`（稳定业务态）、`TaskAttempt`（含 `superseded` 终态）与 `SlotPhase`（`free / starting / held / draining`）严格解耦，受控回队由 `canRequeueCard()` 限定为 `approval_resume` / `supersede_and_restart` / `confirmed_recovery` 三种合法路径。
- **零侵入 Schema v5 演进**：完整保留 M1 v3（`task_cards / task_attempts / card_inbox`）与 M2 v4 表结构、触发器及测试契约，通过 1:1 复合外键伴生表实现 M3 全部调度约束。
- **原子槽位准入与公平队列**：多节点能力/仓库授权/心跳过滤 + 全局与节点限额 CAS + 审批恢复高优插队（`priority = 1`）+ 普通任务老化防饥饿 + 仅对排名变化卡片增量广播。
- **双层防脑裂与零 shell Git 隔离**：中央 `RunFence` + 节点本地 `local_attempt_owners` + `execFile("git", ..., { shell: false })` Worktree 隔离。
- **确定性崩溃恢复与 6 项数据库不变量**：启动按固定顺序校验并修复队列/失效认领、重放未确认 Mailbox、保留 `starting/held/draining` 供节点对账，并对 `executing` 外部动作严格 fail-closed。

### 2.3 Non-Goals（明确边界）
- 不实现具体 LLM 引擎 CLI 进程驱动（Pi / Codex / Agy 的具体子进程适配由上层接入 `SessionFactory`）。
- 不实现跨主机 RPC/HTTP 远程传输服务器（通过 `AttemptRuntimePort` 与 `resolveRuntime(nodeId)` 抽象注入）。
- 不读取或修改禁区文件 `packages/contracts/src/memory.ts`，不运行 `npm ci` 或修改 `package-lock.json`。
- 不在 `@holt/task-coordinator` 运行时引入 `@holt/state-store` 或 `@holt/bootstrap` 依赖（严格依赖反转，运行时仅依赖 `@holt/contracts` 与 Node.js 内置模块）。

---

## 三、架构与数据流图

### 3.1 中央协调与多节点执行总览

```mermaid
flowchart LR
  subgraph Upstream["上游入口 (M2 Router / Control Plane)"]
    Router["CardRouter / CardSteerAdapter"]
    Human["Approval API / Human Decision"]
  end

  subgraph Core["@holt/task-coordinator (运行时仅依赖 @holt/contracts)"]
    Coord["TaskCoordinator"]
    Sched["TaskScheduler"]
    Life["CoordinatorLifecycle"]
  end

  subgraph CentralDB["holt.db (SQLite WAL Schema v5)"]
    Ledger["task_ledger + task_cards"]
    Att["task_attempts + task_attempt_schedules"]
    CardS["task_card_schedules"]
    Queue["task_queue"]
    Lim["scheduler_limits + nodes"]
    Appr["task_approval_bindings"]
    Idem["task_command_results"]
    MB["mailbox_events (outbound)"]
    CI["card_inbox"]
  end

  subgraph Nodes["执行节点 (1..N)"]
    Sup["NodeSupervisor (AttemptRuntimePort)"]
    LocalDB["local_attempt_owners (节点本地 WAL)"]
    WT["GitWorktreeManager (execFile shell:false)"]
    Sess["ManagedSessionHandle"]
  end

  Router -->|"dispatch / steer / supersede / cancel"| Coord
  Human -->|"resolveApproval (approve/edit_args/reject)"| Coord
  Coord -->|"BEGIN IMMEDIATE"| CentralDB
  Sched -->|"reserveNextSlot / confirmStarted"| CentralDB
  Life -->|"sweep / replay / recoverOnStartup"| CentralDB
  Life -->|"attempt.start / wake / stop"| Sup
  Sup --> LocalDB
  Sup --> WT
  Sup --> Sess
  Sess -->|"heartbeat / requestApproval / FencedAttemptReceipt"| Life
  Sess -->|"FencedAttemptReceipt"| Coord
```

### 3.2 审批热恢复 vs 热超时冷恢复高优插队时序

```mermaid
sequenceDiagram
  participant W as Worker (RunFence E1)
  participant C as TaskCoordinator / SqliteAttemptStore
  participant L as CoordinatorLifecycle / SqliteSchedulingStore
  participant N as NodeSupervisor (Git Worktree)

  W->>C: requestApproval(fence=E1, turn=1)
  C-->>W: waiting_approval + held (hot_until = T0 + approvalHotMs)
  Note over W,C: 热窗口内允许 heartbeatAttempt 续租 lease_until，但绝不延长 hot_until

  alt 路径一：热窗口内审批通过 (now < hot_until && now < lease_until)
    C->>C: BEGIN IMMEDIATE -> binding='ready', status='running', hot_until=NULL, turn_no=2
    C->>L: outbound attempt.wake(fence=E1, reason='approval_resolved', turnNo=2)
    L->>N: wake(E1, 'approval_resolved')
    Note over N: 同 Attempt / 同 RunEpoch(E1) / 同 Worktree 原位继续
  else 路径二：热超时后审批通过 (now >= hot_until)
    L->>L: sweepExpiredLeasesAndHot -> slot_phase='draining' + attempt.stop(E1)
    L->>N: stop(E1) -> "stopped"
    L->>L: confirmStopped(E1) -> slot_phase='free' (其他排队任务 C 可占槽)
    C->>C: resolveApproval(approve) -> binding='ready', status='queued', task_queue(priority=1)
    Note over C,L: 队列重算：A 插队到普通任务 D 之前 (queuePosition=1)
    L->>L: 下一可用槽位 reserveNextSlot -> E2 (run_epoch=2)
    L->>N: start(E2) -> 复用原 Worktree (保留未提交修改)
  end
```

---

## 四、详细设计与接口参考（Reference）

### 4.1 中央库 SQLite Schema v5（`packages/bootstrap/src/task-coordinator-schema.ts`）

| 表名 | 存储模式与主外键 | 索引 | 核心不变量与触发器 |
| :--- | :--- | :--- | :--- |
| `task_attempt_schedules` | `STRICT, WITHOUT ROWID`；`PK(attempt_id)`；`FK(task_id, attempt_id) -> task_attempts(card_id, attempt_id)` | `idx_attempt_one_active(task_id) WHERE status IN ('queued','running','waiting_approval')`（UNIQUE）；`idx_attempt_one_slot_per_card(task_id) WHERE slot_phase <> 'free'`（UNIQUE）；`idx_attempt_node_slots(node_id, slot_phase) WHERE slot_phase <> 'free'`；`idx_attempt_lease(lease_until) WHERE slot_phase IN ('starting','held')`；`idx_attempt_hot(hot_until) WHERE hot_until IS NOT NULL` | `(run_epoch = 0) = (node_id IS NULL)`；`slot_phase IN ('starting','held') = (lease_until IS NOT NULL)`；`(status='waiting_approval' AND slot_phase='held') = (hot_until IS NOT NULL)`；4 个防篡改触发器：`protect_attempt_insert_replace`、`protect_attempt_delete`、`protect_attempt_identity`（锁死 `engine/workspace_ref/base_oid`/已绑定 `node_id`/单调 `run_epoch` 与跨行唯一性）、`protect_terminal_attempt`（终态不可复活） |
| `task_card_schedules` | `STRICT`；`PK(task_id) REFERENCES task_cards(card_id)`；`FK(task_id, current_attempt_id) -> task_attempt_schedules(task_id, attempt_id)` | — | 强绑定卡片当前 Attempt 同卡归属，且被 `SqliteTaskLedgerStore.transition()` 用于阻断外部直写受管卡片 |
| `task_queue` | `STRICT`；`ticket INTEGER PRIMARY KEY AUTOINCREMENT`；`attempt_id UNIQUE` | `idx_task_queue_order(priority DESC, ticket ASC)` | `priority IN (0, 1)`；`ticket BETWEEN 1 AND 9007199254740990`；`validate_task_queue_seq_cap`（含处理 SQLite 省略主键时 `NEW.ticket = -1` 占位符，防 `INSERT OR IGNORE` 溢出序列） |
| `scheduler_limits` | `STRICT`；`PK(scope_id)`（`'*'` 或合法 `nodeId`） | — | `initDataDir` 默认预置 `('*', 3, '[]')` 与 `('local', 2, '["personal-agent"]')` |
| `task_approval_bindings` | `STRICT`；`PK(approval_id)`；`attempt_id FK -> task_attempt_schedules` | `idx_attempt_open_approval(attempt_id) WHERE state IN ('pending','ready','executing')`（UNIQUE） | `state IN ('pending','ready','executing','closed','void')`；`pending` 必无 `decision_json`，`ready/executing` 必有合法 JSON 对象 `decision_json` |
| `task_command_results` | `STRICT`；`PK(source_event_id)`；`FK(task_id, attempt_id) -> task_attempt_schedules` | — | `request_hash` 为 64 位小写 SHA-256 hex，实现跨 Ingress 重试的幂等返回与冲突检测 |

- 节点本地独立库表 `local_attempt_owners`（`packages/task-coordinator/src/node/owner-schema.ts`）：`STRICT` 表，`PK(attempt_id)`，`worktree_path UNIQUE`，`state IN ('starting','starting_stopping','live','stopping','stopped','archiving','archived')`，`CHECK(state = 'stopped' OR repo_root IS NOT NULL)`。

### 4.2 核心模块与导出 API 清单

| 包 | 文件 | 核心导出符号 | 职责 |
| :--- | :--- | :--- | :--- |
| `@holt/contracts` | `task-coordinator.ts` | `AttemptStatus`、`SlotPhase`、`QueuePriority`、`RequeueReason`、`canRequeueCard`、`canTransitionAttemptStatus`、`isTerminalAttemptStatus`、`DEFAULT_COORDINATOR_POLICY`、`validateCardSpec`、`validateRunFence`、`validateAttemptScopedArtifactRefs`、`validateFencedAttemptReceipt`、`validateCoordinatorCommand`、`isAttemptIdHex`、`isGitOid` | 领域契约、双层 FSM 与零信任校验器 |
| `@holt/bootstrap` | `paths.ts`、`task-coordinator-schema.ts`、`init-data.ts` | `DataPaths.worktreesDir`、`TASK_COORDINATOR_SCHEMA_DDL`、`installTaskCoordinatorContractChecks`、`verifyTaskCoordinatorSchema` | Worktree 根目录解析与中央库 Schema v5 迁移/严格审计 |
| `@holt/state-store` | `coordinator-store.ts`、`attempt-store.ts`、`scheduling-store.ts` | `immediate`、`SqliteCoordinatorStore`、`SqliteAttemptStore`、`SqliteSchedulingStore`、`SqliteCoordinatorCardInboxTx`、`CoordinatorCommandError`、`computeCommandRequestHash`、`checkInboxOwner` | 同步 `BEGIN IMMEDIATE` 事务存储层（挂载于 `HoltStateStore.coordinator`） |
| `@holt/router` | `card-steer-adapter.ts` | `CardSteerAdapter`（实现 `WorkerSteerPort`） | 将既有 `SteerMsg` 适配为 `TaskCoordinatorPort.submit({ kind: "steer" })`，业务拒绝映射 `accepted: false`，DB 错误抛出供 Ingress 重试 |
| `@holt/task-coordinator` | `coordinator.ts`、`scheduler.ts`、`lifecycle.ts`、`ports.ts` | `TaskCoordinator`、`newAttemptId`、`TaskScheduler`、`CoordinatorLifecycle`、全部 Port 类型 | 协调命令入口、槽位调度器与生命周期恢复/Mailbox 解复用重放器 |
| `@holt/task-coordinator` | `node/owner-schema.ts`、`node/worktree.ts`、`node/supervisor.ts` | `LocalAttemptOwnerStore`、`LOCAL_ATTEMPT_OWNERS_DDL`、`GitWorktreeManager`、`worktreeLocation`、`parseWorktreeListPorcelainZ`、`WorktreeIsolationError`、`NodeSupervisor`、`SupervisorError` | 节点本地所有权围栏、零 shell Git Worktree 隔离与 `AttemptRuntimePort` 监督器 |

### 4.3 错误码参考表（Stripe-Style Spec）

#### 中央协调错误码（`CoordinatorCommandError.code`）

| 错误码 | `isBusinessRejection` | 触发场景与处理建议 |
| :--- | :---: | :--- |
| `invalid_command` | `true` | 命令结构、审批决策判别式（如 `approve`/`reject` 携带 `editedArgs`、原型污染键、`toJSON`、伪造 `__holtEditedAction`）、非法回执类型 |
| `idempotency_conflict` | `false` | 相同 `sourceEventId` 对应不同业务参数哈希（已剥离瞬态 `ingressFence`），拒绝覆盖 |
| `stale_ingress_claim` | `false` | `ingress_inbox` 行已非 `processing` 或 `attempts` 不匹配，交由 Ingress 恢复链路处理 |
| `card_not_found` | `true` | 目标 `taskId` 未在 `task_card_schedules` 中登记 |
| `card_terminal` | `true` | 目标卡片或当前 Attempt 已处于 `done / failed / cancelled / superseded` |
| `attempt_mismatch` | `true` | `supersede_and_restart` 的 `expectedAttemptId` 已过期或并发变更 |
| `unknown_external_action` | `false` | 当前 Attempt 存在 `state = 'executing'` 审批绑定时，拒绝 `supersede_and_restart`、`cancel`、`requestApproval` 与 `resolveApproval` |
| `stale_receipt` | `true` | 回执不满足当前 Attempt / `RunFence` / `turnNo` / `lease_until > now` |
| `approval_not_found` | `true` | `approvalId` 在 `task_approval_bindings` 中不存在 |
| `approval_conflict` | `true` | 重复审批携带不同决策、审批已被 `void`（如 supersede 后）、目标 Attempt 非 `waiting_approval`，或显式 `reapprovalId` 冲突 |
| `approval_expired` | `true` | `expires_at <= now`（含 `requestApproval` 传入已过期时间或 `resolveApproval` 超时） |
| `approval_denied` | `true` | `edit_args` 经 `ApprovalEditGuardPort` 评估返回 `deny_silent` |
| `approval_requires_reapproval` | `true` | 保留用于需要显式二次审批的错误语义（正常流程由 `mode: "reapproval_required"` + `reapprovalId` 返回） |

#### 节点隔离与监督错误码（`SupervisorError.code` / `WorktreeIsolationError.code`）

| 错误类 | 错误码 | 含义 |
| :--- | :--- | :--- |
| `SupervisorError` | `node_mismatch` | `RunFence.nodeId` 与本节点 `nodeId` 不一致 |
| `SupervisorError` | `stale_epoch` | 启动代次 `<=` 本地持久化 `run_epoch`，或启动期被跨 Supervisor 取消（`starting_stopping`） |
| `SupervisorError` | `active_owner_conflict` | 存在未确认退出的前任所有者、清理中预留（`archiving`）、跨进程未对账句柄、或清理时仓库/路径身份不匹配 |
| `SupervisorError` | `invalid_input` | `RunFence`、`attemptId`、`runEpoch` 或 `baseOid` 非法 |
| `WorktreeIsolationError` | `symlink_rejected` | `worktreesRoot`、`repoRoot`、目标目录或其受信任边界下任一祖先包含符号链接/非目录 |
| `WorktreeIsolationError` | `repo_mismatch` | 目标目录属于其他 Git 仓库（`--git-common-dir` 不一致） |
| `WorktreeIsolationError` | `branch_mismatch` | 目标目录 HEAD 或注册分支不是 `refs/heads/holt/a-<attemptId>` |
| `WorktreeIsolationError` | `unregistered_directory` | 目录未注册在 `git worktree list --porcelain -z`、条目为 `prunable`、存在重复分支占用、或为嵌套子目录 |
| `WorktreeIsolationError` | `invalid_base_oid` | `baseOid` 格式非法或在目标仓库中不是有效 commit |
| `WorktreeIsolationError` | `git_failed` | 底层 `execFile("git", ..., { shell: false })` 返回非零退出码 |

---

## 五、备选方案与权衡（Alternatives Considered & Trade-offs）

| 决策点 | 采用方案 | 备选方案 | 放弃备选原因 |
| :--- | :--- | :--- | :--- |
| **Schema v5 演进方式** | 新增 1:1 `STRICT, WITHOUT ROWID` 伴生表 `task_attempt_schedules` 与 `task_card_schedules`，通过复合外键挂接 M1 `task_attempts` / `task_cards` | `ALTER TABLE task_attempts ADD COLUMN ...` 直接改写 M1 v3 表 | M1 `verifyTaskCardSchema()` 逐 token 审计 `task_cards / task_attempts` 的精确规范 DDL，且既有测试使用位置参数 `INSERT INTO task_attempts VALUES (...)`。伴生表方案实现零侵入、零破坏 M1/M2 契约且支持 `WITHOUT ROWID` 阻止 `rowid` 绕过 `INSERT OR REPLACE` 触发器 |
| **并发槽位计量** | 独立 `slot_phase`（`free / starting / held / draining`），并发仅统计 `slot_phase <> 'free'` | 用 `status = 'running'` 计数，或在租约过期时直接置 `free` | 热审批（`waiting_approval + held`）和未确认停写（`draining`）均仍持有物理执行资源，按 `status = 'running'` 会超卖槽位并触发双写 |
| **老化优先级重排** | 在 `reserveNextSlot` SQL 的 `ORDER BY` 中内联计算老化权重 `CASE WHEN now - enqueued_at >= agingMs THEN 1 ELSE priority END` | 每次调度前先写库更新所有过期队列行的 `priority` 并广播事件 | 避免无槽位或未受影响排队卡片产生大量无效 `revision` 递增与噪声 `task.updated` 事件 |
| **节点本地清理防竞争** | 在 `local_attempt_owners` 引入持久 `archiving` 态 + 唯一随机 `archiveToken`（`beginArchive / finishArchive / abortArchive / recoverInterruptedArchive`） | 内存锁或在清理完成后才调用无条件 `markArchived` | 内存锁无法防多 Supervisor 进程并发；无 token 的 epoch 级恢复存在 ABA 竞争，可能导致延迟恢复误放新清理预留 |
| **重审参数持久化** | 在不改动 Schema v5（`pending` 态强制 `decision_json IS NULL`）前提下，将 `require_human_approval` 的已审阅参数编码进 `action_ref`（拒绝外部伪造 `__holtEditedAction`），并在 `beginExecutingApproval` 解码返回 `effectiveArgs` | 修改 Schema v5 为 `task_approval_bindings` 新增列，或仅把参数放进人类可读 `impactSummary` | 仅放 `impactSummary` 会让二次审批通过后执行器丢失权威参数；编码进受保护 `action_ref` 既零破坏 Schema v5 又确保执行器消费精确审阅快照 |

---

## 六、安全威胁模型与跨切面约束

1. **零信任输入与原型安全**：所有进入 `TaskCoordinator`、`SqliteAttemptStore` 与 `NodeSupervisor` 的外部输入均通过 descriptor 级快照校验，拒绝 Proxy、getter accessor、`__proto__ / constructor / prototype / toJSON` 键、NUL 字节、超深嵌套与非有限数。
2. **双层防脑裂（Split-Brain Fencing）**：
   - 中央库通过 `RunFence(taskId, attemptId, nodeId, runEpoch)` + `turnNo` + `current_attempt_id` + `lease_until > now` 拦截所有迟到心跳、迟到回执与迟到 stop ACK；
   - 节点本地通过 `local_attempt_owners` 持久化 `run_epoch`、未绑定 `repo_root = NULL` 墓碑与 `starting_stopping` 状态，确保 `stop` 先于 `start` 到达、跨 Supervisor 启动期取消、或网络分区时绝不产生第二个 Worktree 写入者。
3. **文件系统与 Git 隔离**：
   - 全程 `execFile("git", args, { shell: false })`，禁止任何 shell 字符串拼接；
   - `assertNoSymlinkedAncestors` 逐级校验 `worktreesRoot`、`repoRoot` 及 `a-<attemptId>` 目录非符号链接；
   - 严禁 `git worktree remove --force` 与生产代码递归删目录；清理前用 `git status --porcelain --untracked-files=all --ignore-submodules=none --ignored=matching` 保护含未提交或被 `.gitignore` 忽略文件（如 `.env`）的脏工作区。
4. **外部副作用 Fail-Closed**：审批动作进入 `executing` 后，禁止 `cancel`、`supersede_and_restart`、`requestApproval` 与 `resolveApproval`；若在 `executing` 期间崩溃或停写确认，`confirmStopped` 对任意非终态一律强制转为 `failed` 并保留 `executing` 记录供人工核对，绝不自动重放。
5. **Artifact 归属隔离**：`validateAttemptScopedArtifactRefs` 强制所有回执产物 URI 满足 `artifact://<nodeId>/<taskId>/attempts/<attemptId>/...`；`supersede_and_restart` 后旧产物文件不被删除，在 `listAttemptArtifacts()` 中标记 `superseded: true`，不会污染当前 `TaskCard.artifactRefs`。

---

## 七、实操指南（How-To Recipes）

### 7.1 端到端组装 Coordinator + Scheduler + NodeSupervisor + Lifecycle

```ts
import { initDataDir, verifyTaskCoordinatorSchema } from "@holt/bootstrap";
import { HoltStateStore, SqliteCoordinatorCardInboxTx } from "@holt/state-store";
import {
  CoordinatorLifecycle,
  GitWorktreeManager,
  LocalAttemptOwnerStore,
  NodeSupervisor,
  TaskCoordinator,
  TaskScheduler,
} from "@holt/task-coordinator";

const { paths } = initDataDir("./data");
const state = HoltStateStore.open(paths.dbFile);
const cardInbox = new SqliteCoordinatorCardInboxTx(state.db);

// 1. 注册节点能力与并发限额
state.coordinator.scheduling.registerNode({
  nodeId: "local",
  label: "Local Node",
  os: "linux",
  status: "online",
  engines: ["pi", "codex"],
  tags: ["default"],
  lastHeartbeatAt: Date.now(),
});
state.coordinator.setLimit({ scopeId: "*", maxSlots: 3, workspaceRefs: [] });
state.coordinator.setLimit({ scopeId: "local", maxSlots: 2, workspaceRefs: ["my-repo"] });

// 2. 初始化节点侧 Supervisor（本地所有权库 + Git Worktree 隔离）
const ownerStore = LocalAttemptOwnerStore.open("./data/local-owners.db");
const worktrees = new GitWorktreeManager({ worktreesRoot: paths.worktreesDir });
const supervisor = new NodeSupervisor({
  nodeId: "local",
  ownerStore,
  worktrees,
  resolveRepoRoot: () => "/path/to/my-repo",
  sessionFactory: {
    async createSession({ start, worktreeDir, branch }) {
      // 在隔离的 worktreeDir 与专属分支 branch 中启动具体 Worker 会话
      return {
        async wake(_reason) { return "accepted"; },
        async stop() { return "stopped"; },
      };
    },
  },
});

// 3. 组装 Coordinator / Scheduler / Lifecycle 并执行启动恢复
const coordinator = new TaskCoordinator({ store: state.coordinator, cardInbox });
const scheduler = new TaskScheduler({ store: state.coordinator });
const lifecycle = new CoordinatorLifecycle({
  coordinator,
  scheduler,
  store: state.coordinator,
  mailbox: state.mailbox,
  cardInbox,
  resolveRuntime: nodeId => (nodeId === "local" ? supervisor : undefined),
  verifySchema: () => verifyTaskCoordinatorSchema(state.db),
});

await lifecycle.recoverOnStartup();
```

### 7.2 审批热/冷双路径与回执结算

```ts
// Worker 请求高风险审批（进入 waiting_approval + held，固定 hotUntil）
coordinator.requestApproval({
  fence,
  turnNo: 1,
  actionRef: "git.push",
  request: {
    approvalId: "appr-1",
    taskId: fence.taskId,
    nodeId: fence.nodeId,
    riskLevel: "L2_EXTERNAL_WRITE",
    proposedAction: "git push origin feature",
    impactSummary: "Push branch to remote",
    requestedAt: Date.now(),
  },
});

// 人类批准（热窗口内 mode="hot" 原位 wake；超时后 mode="cold" priority=1 高优插队）
const res = await coordinator.resolveApproval({
  approvalId: "appr-1",
  decision: "approve",
  decidedBy: "owner",
  decidedAt: Date.now(),
});

// 消费审批进入 executing，完成后关闭
const exec = coordinator.beginExecutingApproval("appr-1", fence);
if (exec.ok) {
  // 执行外部动作（幂等键 = approvalId，参数取 exec.effectiveArgs ?? originalArgs）
  coordinator.closeApproval("appr-1", fence.attemptId);
}

// 推进周期清扫、Mailbox 重放与排队调度
await lifecycle.tick();
```

---

## 八、验证矩阵、6 项数据库不变量、回滚策略与 ADR 日志

### 8.1 全仓实测验证矩阵

| 维度 | 测试文件 | 覆盖重点 | 实测结果 |
| :--- | :--- | :--- | :---: |
| 契约与双层 FSM | `packages/contracts/src/task-coordinator.test.ts` | `AttemptStatus`、`canRequeueCard`、Artifact 归属、零信任校验器、原型污染防护 | 7 / 7 PASS |
| Schema v5 与存储所有权 | `packages/bootstrap/src/task-coordinator-schema.test.ts`、`packages/state-store/src/coordinator-store.test.ts` | 新库/v4 升级幂等、6 表 7 索引触发器审计、反 `INSERT OR REPLACE` / `DELETE`、序列上限、旧 `TaskLedgerStore.transition` 受管卡片阻断 | 14 / 14 PASS |
| 卡片命令与幂等 | `packages/task-coordinator/src/coordinator.test.ts`、`packages/router/src/card-steer-adapter.test.ts` | 重复 `dispatch`、Ingress 重试去重、三态 `steer`、`supersede_and_restart` 与旧 `done` 竞态、旧产物失效视图、`CardSteerAdapter` 边界 | 18 / 18 PASS |
| 调度器与真实多进程竞态 | `packages/state-store/src/scheduling-race.test.ts`、`packages/task-coordinator/src/scheduler.test.ts` | 2 个独立 Node 子进程 × 5 轮竞争最后一个槽位、全局/节点限额、能力/仓库/心跳过滤、老化防饥饿、增量排名事件、`draining` 占槽 | 12 / 12 PASS |
| 节点监督与 Git Worktree | `packages/task-coordinator/src/node/supervisor.test.ts` | 并发编辑同文件互不干扰、冷恢复保留未提交修改、`stop`-before-`start` 墓碑与首次绑定、`starting_stopping` 跨进程取消、祖先 symlink 拒绝、重复分支占用拒绝、忽略文件（`.env`）保护、`archiveToken` 防 ABA | 28 / 28 PASS |
| 审批、回执与恢复 | `packages/task-coordinator/src/lifecycle.test.ts` | 热/冷审批双路径、`worker_threads` 双连接竞态、`edit_args` Guard 三分支与二次审阅参数传递、心跳单调不延 `hot_until`、`executing` fail-closed、单事件故障隔离 | 37 / 37 PASS |
| 16 步全链路 E2E 验收 | `packages/task-coordinator/src/e2e.test.ts` | 双真实 SQLite WAL 连接 + 双真实 Git `NodeSupervisor`，完整执行 ①–⑯ 并在每步后断言全部 6 项 SQL 不变量（+ 限额与审批一致性）= 0 行 | 1 / 1 PASS |
| **全仓回归总计** | `npm run typecheck && npm test` | 覆盖全仓 56+ 测试文件 / 14 suites（零 `t.mock`） | **674 / 674 PASS**（基线 557，净增 **+117**） |

### 8.2 6 项数据库不变量（每步必须返回 0 行）

1. **单活跃 Attempt**：每张卡最多 1 条 `status IN ('queued','running','waiting_approval')` 的 `task_attempt_schedules` 记录。
2. **单物理槽位**：每张卡最多 1 条 `slot_phase <> 'free'` 的 `task_attempt_schedules` 记录。
3. **卡片/账本/当前 Attempt 一致**：`task_card_schedules`、`task_cards`、`task_ledger` 与 `current_attempt_id` 对应行完整存在，`task_ledger.status IS task_attempt_schedules.status`，`artifact_refs_json` 一致，且当前 Attempt 绝不为 `superseded`。
4. **队列有效性与归属**：`task_queue` 每条记录都指向有效 `current_attempt_id` 且 `status = 'queued'` 且 `queue_position IS NOT NULL`。
5. **排队必入队**：所有当前 `queued` Attempt 均在 `task_queue` 中有对应记录。
6. **排名连续无重复**：`task_queue` 满足 `COUNT(*) = COUNT(DISTINCT queue_position)` 且 `COALESCE(MAX(queue_position), 0) = COUNT(*)`。

### 8.3 无损回滚策略
- M3 采用严格 **1 Commit = 1 PR** 线性堆叠（PR `#40`–`#46`），可在任意堆叠节点按逆序 `git revert` 回退。
- Schema v5 全部表均为增量新增（未修改 v1–v4 任意旧表结构），代码回退至 M2 基线（`a182c3a`）后，既有 M1/M2 功能与历史数据完全不受影响。

### 8.4 ADR 决策日志

- **ADR-M3-01（Schema v5 1:1 伴生表）**：采用 `task_attempt_schedules (STRICT, WITHOUT ROWID)` + `task_card_schedules` 与 M1 v3 表的 1:1 复合外键伴生设计，避免破坏 M1 规范 DDL 审计和既有位置参数插入测试，同时彻底堵住 `rowid` 绕过防覆盖触发器的路径。
- **ADR-M3-02（物理槽位状态机解耦）**：以 `slot_phase <> 'free'` 作为唯一并发计量口径，租约/热超时仅置 `draining` 并下发 `attempt.stop`，等待停写确认后再置 `free`，杜绝旧进程未退出时的新写入者抢占。
- **ADR-M3-03（双层节点围栏与 `archiveToken`）**：在节点本地维护 `local_attempt_owners`（含 `starting_stopping` 与 `archiving` 态），配合 `archiveToken` 令牌化预留与零 shell `GitWorktreeManager`，使多 Supervisor 并发、跨网络分区与清理竞争均 fail-closed。
- **ADR-M3-04（`executing` 外部动作永不自动重放）**：一旦高风险审批进入 `executing`，全链路禁止变更指令与审批重入，异常停机后无论原逻辑状态如何一律收口为 `failed` 并保留 `executing` 证据记录，防止外部不可逆写操作被静默重放。
