# 26-32 · PR #26–#32：M1 TaskCard & CardInbox 持久化任务卡、收件箱与单事务交接

> **文档规范依据**：融合 **Google Software Engineering Design Doc**（Context / Goals & Non-Goals / Architecture / Alternatives & Trade-offs / Cross-Cutting Security / Testing & Rollback）、**Diátaxis 四象限分离原则**（Explanation / Reference / How-To）与 **Stripe API Reference 风格**（代码驱动零虚构签名、完整错误码矩阵、可直接复制运行的实战片段）。

| 元信息 | 内容 |
| :--- | :--- |
| **对应 PR 范围** | [#26](https://github.com/jayceholt/Holt/pull/26)–[#32](https://github.com/jayceholt/Holt/pull/32)（6 个代码堆叠 PR + 1 个工程文档 PR，基于 `feat/ingress-inbox-5-buffered-orchestrator`） |
| **所属模块** | 跨包协同：`@holt/contracts`（契约与零信任校验）、`@holt/bootstrap`（Schema v3 增量迁移与词法校验）、`@holt/state-store`（`TaskCard` / `CardInbox` / `IngressCardHandoff` 存储实现）、`@holt/router`（路由与分发器切换至卡投递） |
| **上下游边界** | 上游：`@holt/ingress-adapter` → `BufferedRouterOrchestrator` → `IngressInbox`；持久化同库：`holt.db`（SQLite WAL + `STRICT` + `PRAGMA foreign_keys = ON`）；下游接口：`SqliteTaskCardStore`、`SqliteCardInboxStore`（供 M2 TaskCard Scheduler / Worker 消费端拉取执行） |
| **核心不变量与约束** | 零第三方运行时依赖；零 `t.mock`（全真实 SQLite WAL + 多子进程 IPC 竞态 + 真实 `SIGKILL` 崩溃恢复）；严禁触碰 `packages/contracts/src/memory.ts` 与 `package-lock.json` |
| **状态 / 风险** | 待人工 Review & 合并（PR `#26–#32` 全部 OPEN，绝不自动 Merge）· 中高风险（全仓 **441/441** 测试全绿，较基线新增 **84** 项单元、并发竞态、故障注入与端到端测试；6 条最终验收 SQL 不变量全部为 0 行） |

---

## 一、PR 演进映射（按开发顺序逐 PR 追踪）

| PR | 分支（Base ← Head） | Commit（Remote） | 核心交付 | 测试增量（累计全仓） | 独立复审记录（`gpt-6.3-astra high` 只读） |
| :---: | :--- | :---: | :--- | :---: | :--- |
| [#26](https://github.com/jayceholt/Holt/pull/26) | `...5-buffered-orchestrator` ← `feat/m1-1-contracts` | `500dfef` | `@holt/contracts` 新增 [task-card.ts](../packages/contracts/src/task-card.ts)、[card-inbox.ts](../packages/contracts/src/card-inbox.ts) 及 [index.ts](../packages/contracts/src/index.ts) 导出：定义 `TaskCard` / `TaskAttempt` / `CardInboxRecord` / `CardClaimToken` / `IngressFence` / `CardDeliveryPlan` / `IngressCardHandoffPort` / `CardInboxStore` 与 6 个零信任深冻结校验器 | +13（370/370） | Round 1 发现 5 项缺陷（Proxy/Accessor 绕过、数组原型污染、路径规范化与 `scopeSummary` 码点边界等），全部修复 → Round 2 `VERDICT: PASS` |
| [#27](https://github.com/jayceholt/Holt/pull/27) | `...1-contracts` ← `feat/m1-2-schema-v3` | `cbc4a18` | `@holt/bootstrap` 新增 [task-card-schema.ts](../packages/bootstrap/src/task-card-schema.ts)（Schema v3 增量三表 `task_cards` / `task_attempts` / `card_inbox`、10 索引、写触发器、防 `card_seq` 溢出与老库 v2→v3 幂等迁移）及共享词法校验 [sql-tokens.ts](../packages/bootstrap/src/sql-tokens.ts)；`@holt/state-store`（[sqlite.ts](../packages/state-store/src/sqlite.ts)）复用 `verifyTaskCardSchema()` | +11（381/381） | Round 1 发现 9 项缺陷（触发器与校验器口径漂移、老库脏行绕过等），收口为共享 `verifyTaskCardSchema()` → Round 2 定点补齐 Windows 保留设备名上标 `com¹..³`/`lpt¹..³` 与自环约束 `CHECK(parent_seq IS NULL OR parent_seq <> card_seq)` |
| [#28](https://github.com/jayceholt/Holt/pull/28) | `...2-schema-v3` ← `feat/m1-3-task-card-store` | `6af73b6` | `@holt/state-store` 新增 [transaction.ts](../packages/state-store/src/transaction.ts)（`inImmediateTx` 同步单事务包装）、[task-card-store.ts](../packages/state-store/src/task-card-store.ts)（`SqliteTaskCardStore`：只读视图、旧任务收编、Attempt 创建/就绪/原子切换与三层围栏写回），并在 [task-ledger-store.ts](../packages/state-store/src/task-ledger-store.ts) 阻断对托管卡的直接 `transition()` | +14（395/395） | Round 1 发现 5 项缺陷（托管保护、Attempt 阶段/节点校验、`done`/`cancelled` 收件箱检查等）→ Round 2 捕获 2 项 `inImmediateTx` 边界（`types.isAsyncFunction` 前置拦截 + 逃逸 Promise `.catch(() => {})` 防未处理拒绝），全部修复 |
| [#29](https://github.com/jayceholt/Holt/pull/29) | `...3-task-card-store` ← `feat/m1-4-card-inbox-store` | `5e2b742` | `@holt/state-store` 新增 [card-inbox-store.ts](../packages/state-store/src/card-inbox-store.ts)（`SqliteCardInboxStore` + `decodeCardInboxRow`：单卡 `claimNext` 与显式广播胜者收窄、原地 `claimEpoch+1` 租约回收、`applying_at` 不可逆执行门、`markActed`、`withdraw`、`reroute`）及多子进程 WAL 竞态套件 [card-inbox-race.test.ts](../packages/state-store/src/card-inbox-race.test.ts) | +14（409/409） | Round 1 发现 3 项缺陷（混合模式广播撤回、行解码跨字段不变量、真实 `SIGKILL` 与触发器回滚测试）→ Round 2 收紧胜者撤回同 `ingress_seq` 全部 `queued` 兄弟行并补全解码器不可能认领历史校验，3 组多子进程 × 3 轮 IPC 屏障并发测试全绿 |
| [#30](https://github.com/jayceholt/Holt/pull/30) | `...4-card-inbox-store` ← `feat/m1-5-ingress-card-handoff` | `a26b752` | `@holt/state-store` 新增 [ingress-card-handoff.ts](../packages/state-store/src/ingress-card-handoff.ts)（`SqliteIngressCardHandoff` + `CardHandoffError`：同库 `BEGIN IMMEDIATE` 单事务完成 `ingress_inbox` 围栏 CAS→`done` 与 `create`/`direct`/`explicit_broadcast` 落盘，内置 7 阶段故障注入钩子）与 [ingress-card-crash.test.ts](../packages/state-store/src/ingress-card-crash.test.ts) | +16（425/425） | **Round 1 一次 `VERDICT: PASS`**；完整覆盖 8 行故障注入矩阵与真实子进程 `SIGKILL`（`before_commit` 零污染回滚 / `after_commit` 全量落盘恢复）及 6 条最终验收 SQL 不变量 |
| [#31](https://github.com/jayceholt/Holt/pull/31) | `...5-ingress-card-handoff` ← `feat/m1-6-router-cutover` | `de0444c` | `@holt/contracts`（`ExplicitBroadcastAnchor` / `isExplicitBroadcastAnchor`）与 `@holt/router` 全链路切换：[card-delivery-plan.ts](../packages/router/src/card-delivery-plan.ts)、`RouteResolver`（托管卡目录与显式广播）、`PromptCategoryHandler`（零 `WorkerSteerPort.steer()` 调用，统一产出 `CardDeliveryPlanOutcome`）、`IngressInboxDispatcher` / `BufferedRouterOrchestrator`（单事务 `cardHandoff.commit`，绝不双调 `markDone()`） | +16（441/441） | Round 1 发现 6 项缺陷（畸形计划误走 `markDone`、`RangeError` 误标 `failed`、`expired_sticky_dm` 丢 `authorizedSessionId`、仅注入 resolver catalog 误拒 queued 卡、真实 WAL 回滚/陈旧认领/触发器测试与清除 `t.mock`）→ Round 2 修复非普通对象/Proxy 绕过，全仓 441/441 全绿 |
| [#32](https://github.com/jayceholt/Holt/pull/32) | `...6-router-cutover` ← `docs/m1-task-card-design` | *本 PR* | 新增权威设计文档 `docs/26-32-pr26-pr32-m1-task-card-inbox.md`、总索引 [docs/README.md](./README.md)，同步更新 [packages/router/README.md](../packages/router/README.md) 与 [packages/state-store/README.md](../packages/state-store/README.md) Diátaxis 入口 | 文档 PR | 与 PR `#26–#31` 全部真实导出符号、SQLite DDL、错误码与 441 项实测结果逐项核验 |

---

## 二、背景与边界（Context, Goals & Non-Goals）

### 2.1 问题陈述（Problem Statement）
在 PR `#10–#24` 完成后，Holt 已具备可靠的入站收件箱（`ingress_inbox`）和分车道调度能力，但下游执行模型仍存在三个结构性短板：
1. **对运行中 Worker 实例强耦合**：`PromptCategoryHandler` 直接调用 `WorkerSteerPort.steer()` 推送指令。当目标任务尚未启动（`queued`）、等待审批（`waiting_approval`）、正在切引擎/重做（Attempt 切换）或 Worker 短暂离线时，用户追问无法安全投递。
2. **缺少持久化的“任务规格 + 多尝试 + 独立卡收件箱”模型**：原有 `task_ledger` 只记录单条任务当前快照，无法承载同一任务多次 Attempt（不同 `nodeId` / `engine` / `model` / `worktreeRef` / 不可变静态前缀 `StaticPrefixSpec`）的演进历史，也无法防御旧 Worker 进程复活后覆写新 Attempt 状态（脑裂）。
3. **两步提交的裂脑窗口**：若先推消息给 Worker / 写业务表、再异步调用 `ingressInbox.markDone()`，进程在两步之间崩溃会导致“已投递但入站仍为 `processing` → 重启后重复投递”，或相反“已标记 `done` 但任务未建/消息丢失”。

### 2.2 目标与非目标（Goals & Non-Goals）

**Goals（M1 达成目标）**
- **面向 TaskCard 投递，彻底解耦运行态 Worker**：Router 永远只对持久化的 `TaskCard` 及其 `CardInbox` 投递指导，不关心目标卡当前处于 `queued`、`running` 还是 `waiting_approval`，也不直接调用 `WorkerSteerPort.steer()`。
- **单库原子交接（Transactional Outbox / Handoff）**：`ingress_inbox`、`task_ledger`、`task_cards`、`task_attempts`、`card_inbox` 全部落盘在同一 `holt.db`（WAL + `STRICT` + 外键开启），`SqliteIngressCardHandoff.commit()` 在单个 `BEGIN IMMEDIATE` 事务中原子完成“入站围栏 CAS 标记 `done`”与“创建卡 / 直投 / 显式广播写入 `card_inbox`”。
- **强一致状态机与多进程 CAS 并发安全**：
  - 每张卡最多 1 个活跃 Attempt（`phase <> 'superseded'`）、最多 1 条 `claimed` 消息；
  - 显式广播（`explicit_broadcast`）遵循“多卡入队、首个胜者认领时原子撤回同 `ingress_seq` 其余全部 `queued` 兄弟行”，任何情况下同一 `ingress_seq` 最多只有 1 条 `claimed`/`acted` 记录；
  - 租约过期回收采用原地 `claim_epoch + 1` 且仅在 `applying_at IS NULL` 时允许，防止已进入不可逆执行阶段的指令被重复执行。
- **零破坏渐进式升级**：基于 v2 `task_ledger` 增量新增 3 张表（Schema v3），不修改既有 `route_entries` 的 `"worker_task"` 字面量，并提供 `adoptLegacyTask()` 收编存量任务。

**Non-Goals（M1 明确不做）**
- **不实现 M2 调度与执行运行时**：不包含 TaskCard Scheduler 轮询、Worker 进程拉取 `card_inbox` 消费循环、心跳续约或工作树（worktree）磁盘管理。
- **不触碰 Memory 模块**：严禁读取或修改 `packages/contracts/src/memory.ts`。
- **不引入分布式锁或外部消息队列**：所有并发协调均基于单机 SQLite WAL + `BEGIN IMMEDIATE` + 部分唯一索引。
- **不自动触发广播**：`RouterIntentLlmPort` 严禁输出 `explicit_broadcast`，显式广播仅可由用户显式提供 `anchor.explicitBroadcast` 触发。

---

## 三、整体架构与数据流（Architecture & Data Flow）

```mermaid
flowchart LR
  subgraph Ingress["1. 入站门禁与缓冲（PR #19-#23）"]
    Msg["UnifiedPromptMessage\n(含 explicitTaskId / explicitBroadcast)"]
    Lane["deriveIngressRoutingMeta()\nexplicitTaskId → card:* (fast)\nexplicitBroadcast → session:* (normal)"]
    InboxTbl[("SQLite: ingress_inbox\npending → processing")]
  end

  subgraph Router["2. 无副作用路由与计划生成（PR #31）"]
    RR["RouteResolver\n(+ optional cardCatalog)"]
    PH["PromptCategoryHandler\n(零 WorkerSteerPort.steer 调用)"]
    Plan["CardDeliveryPlanOutcome\ncreate | direct | explicit_broadcast"]
  end

  subgraph Handoff["3. 同库单事务原子交接（PR #30）"]
    Disp["IngressInboxDispatcher\n校验 Plan / 拦截 Proxy"]
    Commit["SqliteIngressCardHandoff.commit()\nBEGIN IMMEDIATE 单事务"]
    Done["① UPDATE ingress_inbox → done\n(fence: inboxSeq + sourceEventId + expectedAttempts)"]
    Write["② create(task_ledger + task_cards)\n+ INSERT card_inbox(queued)"]
  end

  subgraph CardStore["4. 卡持久化与 CAS 消费底座（PR #27-#29）"]
    CardsTbl[("task_cards & task_attempts\nrevision / activeAttemptId 围栏")]
    CardInboxTbl[("card_inbox STRICT\nqueued → claimed → applying → acted")]
    Consumer["M2 Worker / Scheduler\nclaimNext → beginApply → markActed"]
  end

  Msg --> Lane --> InboxTbl
  InboxTbl -->|"claimNext"| Disp
  Disp -->|"dispatch()"| PH
  PH --> RR
  PH --> Plan --> Disp
  Disp -->|"不调 store.markDone()"| Commit
  Commit --> Done --> Write
  Write --> CardsTbl
  Write --> CardInboxTbl
  CardInboxTbl --> Consumer
  CardsTbl -->|"三层围栏写回"| Consumer
```

### 3.1 单事务交接与多卡显式广播胜者收窄时序

```mermaid
sequenceDiagram
  participant D as IngressInboxDispatcher
  participant H as SqliteIngressCardHandoff
  participant DB as holt.db (WAL · BEGIN IMMEDIATE)
  participant W1 as Worker A (Attempt A1)
  participant W2 as Worker B (Attempt B1)

  D->>H: commit({inboxSeq, sourceEventId, expectedAttempts}, explicit_broadcast[A,B], nowMs)
  H->>DB: BEGIN IMMEDIATE
  H->>DB: UPDATE ingress_inbox SET status='done' WHERE inbox_seq=? AND source_event_id=? AND status='processing' AND attempts=?
  alt changes !== 1 (租约已被回收/重认领)
    H->>DB: ROLLBACK
    H-->>D: { kind: "stale_claim" } (静默退出，不发 onProcessed)
  else changes === 1
    H->>DB: 校验 A/B 均存在、已托管(task_cards)、活跃态且同 session_id
    H->>DB: INSERT card_inbox (A, queued) & (B, queued)
    H->>DB: COMMIT
    H-->>D: { kind: "committed", deliveries: [rowA, rowB] }
    Note over D: 不再调用 store.markDone()，触发 onProcessed(record, CardPostedOutcome)
  end

  par 并发争抢同一显式广播
    W1->>DB: SqliteCardInboxStore.claimNext("A", "A1", now, lease)
    W2->>DB: SqliteCardInboxStore.claimNext("B", "B1", now, lease)
  end
  Note over DB: BEGIN IMMEDIATE 串行化写入<br/>先到者（如 W1）认领 rowA → status='claimed'<br/>同事务 UPDATE 撤回同 ingress_seq 的 rowB → status='withdrawn' (broadcast_lost)
  DB-->>W1: CardClaimToken { cardSeq, cardId:"A", attemptId:"A1", claimEpoch:1 }
  DB-->>W2: undefined（rowB 已被原子撤回，绝不双执行）
  W1->>DB: beginApply(token, now) → applying_at = now, lease_until = NULL
  W1->>DB: markActed(token, receiptId, now) → status = 'acted'
```

---

## 四、详细设计与接口参考（Reference）

### 4.1 领域契约与零信任校验器（`@holt/contracts`）

导出文件：[packages/contracts/src/task-card.ts](../packages/contracts/src/task-card.ts)、[card-inbox.ts](../packages/contracts/src/card-inbox.ts)、[channel.ts](../packages/contracts/src/channel.ts)、[validators.ts](../packages/contracts/src/validators.ts)。

| 类型 / 校验函数 | 关键字段与硬约束 |
| :--- | :--- |
| `EngineModel` / `validateEngineModel(input)` | `{ engine: "pi" \| "codex" \| "agy", model: string }`；拒绝 Proxy、访问器、`__proto__` 自有键、NUL/孤立代理对、纯空白 `model`，返回冻结副本 |
| `StaticPrefixSpec` / `validateStaticPrefixSpec(input)` | `{ staticPrefixHash, promptVersion, toolsetVersion, staticInputsRef }`；`staticPrefixHash` 严格匹配 `/^[0-9a-f]{64}$/`（小写 64 位 SHA-256 hex） |
| `TaskCardSpec` / `validateTaskCardSpec(input)` | `taskKind` 非空；`expectedHorizon` 为 `"short" \| "long"`；`scopeSummary` 首尾无空白、非空且 ≤ 512 Unicode 码点；`paths` 为无重复的规范仓内相对路径（`isCanonicalRepoRelativePath`）；`acceptanceCriteria` 非空数组；`fallbacks` 不得与 `preferred` 或彼此重复 |
| `TaskCard` / `TaskAttempt` / `TaskCardDigest` | `TaskCard` 聚合 `TaskCardSpec` + `task_ledger` 基础字段 + `revision` + 可选 `activeAttemptId`；`AttemptPhase = "preparing" \| "ready" \| "superseded" \| "closed"`；`TaskCardDigest` 仅暴露给 Router LLM 的最小摘要 5 字段（`cardId / sessionId / status / scopeSummary / paths`） |
| `validateAttemptArtifactRefs(input, cardId, nodeId)` | 强制所有 `artifact://<nodeId>/<taskId>/<relPath>` URI 与当前 Attempt 的 `nodeId` 和 `cardId` 精确匹配 |
| `CardInboxRecord` / `CardClaimToken` | `CardInboxStatus = "queued" \| "claimed" \| "acted" \| "withdrawn" \| "rerouted"`；`CardDeliveryMode = "direct" \| "explicit_broadcast"`；`WithdrawReason = "user" \| "broadcast_lost" \| "task_cancelled" \| "abandoned"`；`CardClaimToken = { cardSeq, cardId, attemptId, claimEpoch }` |
| `IngressFence` / `validateIngressFence(input)` | `{ inboxSeq, sourceEventId, expectedAttempts }`；`inboxSeq >= 1`、`expectedAttempts >= 1` 为安全正整数 |
| `CardDeliveryPlan` / `validateCardDeliveryPlan(input)` | 三态判别联合：`create`（`dispatch + spec + guidance`）、`direct`（`cardId + guidance`）、`explicit_broadcast`（至少 2 个去重合法 `cardIds` + `guidance`） |
| `ExplicitBroadcastAnchor` / `isExplicitBroadcastAnchor(value)` | `RouteAnchor.explicitBroadcast?: { readonly taskIds: readonly [TaskId, TaskId, ...TaskId[]] }`；与 `explicitTaskId`、`/new`、`/steer` 严格互斥 |

### 4.2 SQLite Schema v3（`@holt/bootstrap` & `@holt/state-store`）

定义于 [packages/bootstrap/src/task-card-schema.ts](../packages/bootstrap/src/task-card-schema.ts)，`initDataDir()` 自动将 v2 库无损迁移至 v3（`PRAGMA user_version = 3`），`HoltStateStore.open()` 通过共享的 `verifyTaskCardSchema(db)` + `tokenizeSql()` 对所有表定义、索引谓词、触发器及 `sqlite_sequence` 高水位执行启动期强核验。

#### 1. 新增三张 `STRICT` 表
- **`task_cards`**：`card_id TEXT PRIMARY KEY REFERENCES task_ledger(task_id) ON DELETE RESTRICT`、`revision`（`1..9007199254740991`）、`task_kind`、`expected_horizon`、`scope_summary`、`paths_json`、`acceptance_json`、`preferred_engine`、`preferred_model`、`fallbacks_json`、`static_prefix_hash`、`prompt_version`、`toolset_version`、`static_inputs_ref`。
- **`task_attempts`**：`attempt_id TEXT PRIMARY KEY`、`card_id REFERENCES task_cards(card_id)`、`card_revision`、`node_id`、`engine`、`model`、`worktree_ref`、`phase`、`prefix_json`、`artifact_refs_json`、`created_at`、`updated_at`、`UNIQUE(card_id, attempt_id)`、`UNIQUE(node_id, worktree_ref)`。
- **`card_inbox`**：`card_seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK(card_seq BETWEEN 1 AND 9007199254740990)`、`ingress_seq REFERENCES ingress_inbox(inbox_seq)`、`card_id REFERENCES task_cards(card_id)`、`parent_seq UNIQUE REFERENCES card_inbox(card_seq)`、`mode`、`guidance`、`status`、`claim_epoch`、`attempt_id`、`lease_until`、`applying_at`、`receipt_id`、`withdraw_reason`、`rerouted_to_card_id`、`created_at`、`updated_at`、组合外键 `FOREIGN KEY(card_id, attempt_id) REFERENCES task_attempts(card_id, attempt_id)` 以及 11 条跨列 `CHECK`（含防自环 `parent_seq <> card_seq`、禁止重路由到自身 `rerouted_to_card_id <> card_id`、`lease_until` 仅在 `status='claimed' AND applying_at IS NULL` 时非空等）。

#### 2. 10 个核心索引（含 6 个部分唯一索引强制物理不变量）

| 索引名 | 表 | 唯一性 | 列 | `WHERE` 谓词 | 守护的不变量 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `idx_attempt_current` | `task_attempts` | **UNIQUE** | `(card_id)` | `phase <> 'superseded'` | 每张卡最多 1 个当前/终态 Attempt |
| `idx_attempt_history` | `task_attempts` | 普通 | `(card_id, created_at, attempt_id)` | — | Attempt 演进历史有序查询 |
| `idx_ci_root_target` | `card_inbox` | **UNIQUE** | `(ingress_seq, card_id)` | `parent_seq IS NULL` | 同入站消息对同卡仅能根投递一次 |
| `idx_ci_direct_root` | `card_inbox` | **UNIQUE** | `(ingress_seq)` | `parent_seq IS NULL AND mode = 'direct'` | `direct` 模式同入站消息最多 1 条根记录 |
| `idx_ci_live_target` | `card_inbox` | **UNIQUE** | `(ingress_seq, card_id)` | `status IN ('queued','claimed','acted')` | 同入站消息在同卡上最多 1 条活跃/已执行记录 |
| `idx_ci_winner` | `card_inbox` | **UNIQUE** | `(ingress_seq)` | `status IN ('claimed','acted')` | **同一入站消息全局最多 1 个胜者** |
| `idx_ci_claimed_card` | `card_inbox` | **UNIQUE** | `(card_id)` | `status = 'claimed'` | **同一张卡同时最多 1 条执行中消息** |
| `idx_ci_open` | `card_inbox` | 普通 | `(card_id, card_seq)` | `status IN ('queued','claimed')` | 单卡严格 FIFO 队头扫描与终态门禁检查 |
| `idx_ci_ingress` | `card_inbox` | 普通 | `(ingress_seq, card_seq)` | — | 同 `ingress_seq` 兄弟行广播撤回查询 |
| `idx_ci_recovery` | `card_inbox` | 普通 | `(lease_until)` | `status = 'claimed' AND applying_at IS NULL` | 过期租约快速扫描 |

### 4.3 存储层 API（`@holt/state-store`）

`HoltStateStore`（[state-store.ts](../packages/state-store/src/state-store.ts)）在同一 `DatabaseSync` 实例上暴露全部 7 个子存储：`routes`、`tasks`、`cards`、`mailbox`、`ingressInbox`、`cardInbox`、`cardHandoff`。

| 组件 | 公开方法 | 事务与并发语义 |
| :--- | :--- | :--- |
| `inImmediateTx(db, fn)` | 同步事务包装器 | 拒绝 `async` 函数与返回 Thenable/Promise（并静默逃逸 Promise 拒绝），异常自动 `ROLLBACK` |
| `SqliteTaskCardStore` | `get(cardId)`、`listBySession(sessionId)`、`listActiveBySession(sessionId)`、`adoptLegacyTask(taskId, spec, nowMs)`、`getAttempt(attemptId)`、`getCurrentAttempt(cardId)`、`listAttempts(cardId)`、`createInitialAttempt(input)`、`markAttemptReady(cardId, attemptId, nowMs)`、`switchAttempt(input)`、`recordAttemptReceipt(cardId, attemptReceipt, nowMs)`、`transitionManagedTask(cardId, attemptId, toStatus, nowMs, patch?)` | `switchAttempt` 要求 `revision` 精确匹配 + 任务为 `queued/running` + `card_inbox` 无 `claimed` 消息，单事务完成 `revision+1`、旧 Attempt 置 `superseded`、新 Attempt 建 `preparing` 并同步刷新 `task_ledger` 与 `route_entries`；`done` 拒绝存在 `queued/claimed` 收件箱消息；`cancelled` 拒绝存在 `applying_at IS NOT NULL` 并在同事务撤回全部 `queued` 行（`task_cancelled`） |
| `SqliteTaskLedgerStore` | `transition(...)`（托管保护扩展） | 当目标 `taskId` 已在 `task_cards` 中托管时，直接抛错拒绝绕过围栏的状态流转，强制调用方走 `SqliteTaskCardStore` |
| `SqliteCardInboxStore` | `get(cardSeq)`、`listByCard(cardId, limit?)`、`claimNext(cardId, attemptId, nowMs, leaseMs)`、`reclaimExpired(token, nowMs, leaseMs)`、`beginApply(token, nowMs)`、`markActed(token, receiptId, nowMs)`、`withdraw(cardSeq, cardId, nowMs)`、`reroute(cardSeq, from, to, nowMs)` | **刻意不暴露通用 `enqueue()`**（唯一写入入口是 `SqliteIngressCardHandoff.commit()`）；`claimNext` 要求目标 Attempt 为 `preparing/ready` 且任务为 `queued/running`，选中最小 `card_seq` 置 `claimed` 并在同事务撤回同 `ingress_seq` 其余全部 `queued` 兄弟行（`broadcast_lost`）；`reclaimExpired` 原地 `claim_epoch + 1`（仅限 `applying_at IS NULL AND lease_until <= nowMs`）；`beginApply` 清空 `lease_until` 并写入不可逆 `applying_at`；`reroute` 原子标记旧行 `rerouted` 并在目标活跃卡下追加 `parent_seq` 子行 |
| `SqliteIngressCardHandoff` | `commit(fence, plan, nowMs)` | 单 `BEGIN IMMEDIATE` 事务：先 CAS `ingress_inbox` (`processing` & `attempts=expectedAttempts` → `done`)，若 `changes !== 1` 回滚返回 `{ kind: "stale_claim" }`；否则按计划执行 `create`/`direct`/`explicit_broadcast` 并返回冻结 `{ kind: "committed", deliveries }` |

### 4.4 路由器与分发器接口变更（`@holt/router`）

| 模块 | 新增 / 变更符号 | 核心行为 |
| :--- | :--- | :--- |
| [ports.ts](../packages/router/src/ports.ts) | `CardDeliveryPlanOutcome`、`CardPostedOutcome`、`RouterCardCatalogPort`、`ExplicitBroadcastOutcome`、`ExplicitTaskUnavailable.reason` 新增 `"unmanaged"` | `PromptChainResult` 纳入 `CardDeliveryPlanOutcome \| CardPostedOutcome` |
| [card-delivery-plan.ts](../packages/router/src/card-delivery-plan.ts) | `hasCardDeliveryPlanKind`、`isCardDeliveryPlanOutcome`、`buildDirectCardDeliveryPlan`、`buildExplicitBroadcastPlan`、`buildCreateCardDeliveryPlan` | 无副作用自有属性检查；`buildCreateCardDeliveryPlan` 默认按 Unicode 码点截取前 512 字符作 `scopeSummary` 并校验 Worker 独立 `StaticPrefixSpec` |
| [ingress-lane.ts](../packages/router/src/ingress-lane.ts) | `deriveIngressRoutingMeta` | `explicitTaskId` 路由至 `card:<encodedId>`（`priority: "fast"`）；`explicitBroadcast` 校验合法且无冲突命令后固定进入 `session:<channel>:<conversation>`（`priority: "normal"`） |
| [route-resolver.ts](../packages/router/src/route-resolver.ts) | `RouteResolverOptions.cardCatalog?` | `explicitBroadcast` 校验所有目标卡均活跃、已托管且归属同一 `sessionId`；启用 `cardCatalog` 时允许直投 `queued` / `waiting_approval` / `running` 托管卡，并在 `expired_sticky_dm` 中保留 `authorizedSessionId` 且按 `sessionId` 过滤 `activeCards` |
| [prompt-handler.ts](../packages/router/src/prompt-handler.ts) | `PromptCategoryHandlerOptions` 新增可选 `cardCatalog / createTaskId / defaultNodeId / defaultEngine / defaultModel / defaultWorkspaceRef / workerStaticPrefix` | **零 `WorkerSteerPort.steer()` 调用**；fast-path 与 slow-path 全部产出 `CardDeliveryPlanOutcome`；新建卡默认使用独立 `holt-worker-static-v1` 前缀哈希，绝不复用前台 Router 前缀 |
| [ingress-inbox-dispatcher.ts](../packages/router/src/ingress-inbox-dispatcher.ts) & [buffered-orchestrator.ts](../packages/router/src/buffered-orchestrator.ts) | `ProcessedResult<T>`、`options.cardHandoff?` | 识别 `hasCardDeliveryPlanKind(result)` → 拦截 Proxy/畸形计划走 `markFailed` → 调用 `cardHandoff.commit()`；**绝不额外调用 `store.markDone()`**；`stale_claim` 静默返回；仅 5 种业务型 `CardHandoffError` 走 `markFailed`，`RangeError` 与底层 SQLite 故障触发 `fault()` |

### 4.5 错误码与故障分类矩阵

| 错误类型 / Code | 触发来源 | 分发器处置策略 |
| :--- | :--- | :--- |
| `CardHandoffError("TARGET_NOT_FOUND")` | `SqliteIngressCardHandoff.commit`：目标 `task_id` 在 `task_ledger` 不存在 | 事务回滚；Dispatcher 调用 `ingressInbox.markFailed` 并触发 `onError` |
| `CardHandoffError("TARGET_UNMANAGED")` | 目标任务未在 `task_cards` 中托管 | 同上（业务错误标 `failed`） |
| `CardHandoffError("TARGET_TERMINAL")` | 目标任务为 `done` / `failed` / `cancelled` | 同上（业务错误标 `failed`） |
| `CardHandoffError("TARGET_SESSION_MISMATCH")` | `explicit_broadcast` 目标卡不属于同一 `session_id` | 同上（全事务回滚，无部分写入） |
| `CardHandoffError("DUPLICATE_DELIVERY")` | 同 `ingress_seq` 对同卡重复根投递（`ON CONFLICT DO NOTHING`） | 同上（业务错误标 `failed`） |
| `RangeError` / `TypeError`（非业务错误） | 契约参数非法、时钟异常、同步事务传入异步回调 | `IngressInboxDispatcher.fault()` 停机，不误标 `failed` |
| SQLite `SQLITE_ERROR` / `SQLITE_ABORT` / I/O 异常 | 触发器阻断、外键/约束冲突、磁盘故障 | 事务回滚；`IngressInboxDispatcher.fault()` 停机保护 |
| 畸形 `card_delivery_plan` / `Proxy` 返回值 / 缺失 `cardHandoff` | `dispatch()` 返回伪造或损坏的计划对象 | 阻断落入 `markDone()`，转 `settleFailed(..., "HANDLER_EXECUTION_FAILED")` |

---

## 五、备选方案与架构权衡（Alternatives Considered & Trade-offs）

| 决策点 | 选定方案 | 被放弃的备选方案 | 权衡与理由 |
| :--- | :--- | :--- | :--- |
| **1. Schema 演进方式** | Schema v3 保留 `task_ledger` 不动，增量外挂 `task_cards`、`task_attempts`、`card_inbox` 三张 `STRICT` 表 | 推倒重建 `task_ledger` 合并所有字段 | 保持 v2 既有读路径与外键零破坏；通过 `SqliteTaskLedgerStore.transition()` 托管检查 + `adoptLegacyTask()` 实现存量任务平滑迁移 |
| **2. 租约过期回收语义** | `reclaimExpired()` **原地递增 `claim_epoch + 1`**，保持 `status = 'claimed'` 并刷新 `lease_until` | 将过期行退回 `status = 'queued'` 重新排队 | 若退回 `queued`，在显式广播场景下会使已失利的兄弟行状态语义混乱，且失去单调递增的围栏代际；原地 `claim_epoch + 1` 可让旧持有人凭借旧 token 在 `beginApply`/`markActed` 中 100% CAS 失败 |
| **3. `CardInboxStore` 写入口设计** | `CardInboxStore` **刻意不暴露通用 `enqueue()`**，所有新投递必须经由 `SqliteIngressCardHandoff.commit()` | 在 `CardInboxStore` 上提供独立的 `enqueue()` 方法 | 从类型系统层面杜绝调用方“先写 `card_inbox` 再调 `ingressInbox.markDone()`”的两步裂脑写法，把单事务原子性变成唯一可编译路径 |
| **4. 不可逆执行阶段保护** | 引入 `applying_at` 执行门：`beginApply()` 写入 `applying_at` 并清空 `lease_until`，进入后禁止 `reclaimExpired()` 与任务 `cancelled` | 全生命周期依赖租约续期，超时即允许回收重跑 | Worker 一旦开始向外部代码库/命令产生副作用，强制回收重跑会导致双写与不可逆破坏；`applying_at` 在 SQLite `CHECK` 约束下物理禁止已进入执行门的消息被二次认领 |
| **5. `route_entries.target_kind` 兼容性** | 继续复用字面量 `"worker_task"` 指向 `TaskCard`（`activeTaskId === cardId`） | 新增 `"task_card"` 枚举并迁移全表与历史路由校验器 | 零 Schema 迁移成本，所有既有 fast-path 查表与测试无需双写适配，由 `RouteResolver` 注入 `cardCatalog` 决定是否按托管卡语义解析 |

---

## 六、安全威胁模型与跨切面约束（Security & Cross-Cutting）

### 6.1 防御纵深（Defense in Depth）
1. **零信任边界校验与深冻结（`@holt/contracts` & `@holt/router`）**：
   - 全部校验器先拦截 `types.isProxy()`、模块命名空间对象、原型链篡改（`__proto__` 自有键）、属性访问器（getter 副作用）、稀疏数组与 `Array.prototype` setter 污染，返回 `Object.freeze()` 后的全新快照；
   - `IngressInboxDispatcher.runClaimed()` 在识别 `card_delivery_plan` 前显式拒绝 `types.isProxy(result)`，且通过 `hasCardDeliveryPlanKind()` 确保任何带有该判别符的畸形对象都绝不会绕过校验跌落到 `store.markDone()`。
2. **SQLite 词法级 Schema 审计与触发器双保险（`@holt/bootstrap` & `@holt/state-store`）**：
   - `verifyTaskCardSchema()` 使用 `tokenizeSql()` 对建表 SQL、索引谓词和触发器正文做词法核验，防止手工改库绕过约束；
   - 写触发器在数据库层强制拦截 NUL 字节（防 SQLite `json_valid()` NUL 截断绕过）、孤立 UTF-16 代理对、Windows 保留设备名（含 `con/prn/aux/nul/com1..9/lpt1..9` 及上标 `com¹..³`/`lpt¹..³`）、路径穿越、重复 JSON 键、越界 `card_seq`（上限 `9007199254740990`）与 `parent_seq` 自环。
3. **三层围栏防脑裂（Fencing Tokens）**：
   - **入站层围栏**：`IngressFence { inboxSeq, sourceEventId, expectedAttempts }` 防止已超时回收的旧 Dispatcher 重复交接；
   - **任务卡/尝试层围栏**：`expectedRevision` + `activeAttemptId` + `task_ledger(node_id, engine)` 三方一致校验，阻断被 `superseded` 的旧 Attempt 回写状态或产物；
   - **收件箱层围栏**：`CardClaimToken { cardSeq, cardId, attemptId, claimEpoch }` 保护 `reclaimExpired` / `beginApply` / `markActed`，旧 epoch 写入严格返回 `false`。
4. **跨 Session 越权隔离**：
   - `explicitBroadcast` 在 `RouteResolver` 与 `SqliteIngressCardHandoff` 两层均强制校验所有目标卡归属同一 `sessionId`；
   - `expired_sticky_dm` 慢路径保留 `authorizedSessionId` 并按 `sessionId` 过滤 `activeCards`，`PromptCategoryHandler` 在签发 `direct` 计划前再次核验实时 `taskLedger` 与 `cardCatalog` 的 `sessionId` 一致性。
5. **前台/后台静态前缀物理隔离**：
   - 新建 TaskCard 时 `PromptCategoryHandler` 默认注入独立 `workerStaticPrefix`（`holt-worker-static-v1` 的 64 位 SHA-256），绝不复用前台 Router 的 `contextPrefixHash`，保障 Worker Prompt Cache 命中率与语义纯净。

### 6.2 M1 最终验收 6 条核心 SQL 不变量（任何时刻必须全部返回 0 行）

```sql
-- 1. 每张卡最多 1 个非 superseded 的 Attempt
SELECT card_id FROM task_attempts WHERE phase <> 'superseded' GROUP BY card_id HAVING count(*) > 1;

-- 2. 每张卡同时最多 1 条 claimed 消息
SELECT card_id FROM card_inbox WHERE status = 'claimed' GROUP BY card_id HAVING count(*) > 1;

-- 3. 同一入站消息全局最多 1 条 claimed 或 acted（显式广播最多 1 个胜者）
SELECT ingress_seq FROM card_inbox WHERE status IN ('claimed','acted') GROUP BY ingress_seq HAVING count(*) > 1;

-- 4. 同一入站消息在同一卡上最多 1 条活跃/已执行消息
SELECT ingress_seq, card_id FROM card_inbox WHERE status IN ('queued','claimed','acted') GROUP BY ingress_seq, card_id HAVING count(*) > 1;

-- 5. 一旦某 ingress_seq 出现胜者（claimed/acted），不得残存任何同 ingress_seq 的 queued 兄弟行
SELECT q.card_seq FROM card_inbox q JOIN card_inbox w USING (ingress_seq)
WHERE q.status = 'queued' AND w.status IN ('claimed','acted');

-- 6. rerouted 父行与子行必须严格 1:1 匹配且保持 ingress_seq / card_id / mode / guidance 一致
SELECT p.card_seq FROM card_inbox p LEFT JOIN card_inbox c ON c.parent_seq = p.card_seq
WHERE (p.status = 'rerouted') <> (c.card_seq IS NOT NULL)
   OR c.ingress_seq <> p.ingress_seq
   OR c.card_id <> p.rerouted_to_card_id
   OR c.mode <> p.mode
   OR c.guidance <> p.guidance;
```

---

## 七、实操指南（How-To Recipes）

### 7.1 端到端串联：持久化入口 → 路由器卡投递 → 单事务交接 → Worker 消费闭环

```ts
import { initDataDir } from "@holt/bootstrap";
import { computeStaticPrefixHash, type ContextAssembler } from "@holt/contracts";
import { createDefaultMessageAdaptationGateway } from "@holt/ingress-adapter";
import { HoltStateStore } from "@holt/state-store";
import {
  BufferedRouterOrchestrator,
  PromptCategoryHandler,
  RouteResolver,
  type PromptChainResult,
  type RouterIntentLlmPort,
} from "@holt/router";

// 1. 初始化 Schema v3 数据库并打开统一 HoltStateStore（同库 WAL + 外键）
const { paths } = initDataDir("./data");
const store = HoltStateStore.open(paths.dbFile);

// 2. 装配 RouteResolver 与 PromptCategoryHandler（启用 cardCatalog，无需 workerSteer）
const routeResolver = new RouteResolver({
  routeTable: store.routes,
  taskLedger: store.tasks,
  cardCatalog: store.cards,
});

declare const contextAssembler: ContextAssembler;
declare const intentLlm: RouterIntentLlmPort;

const handler = new PromptCategoryHandler({
  routeResolver,
  taskLedger: store.tasks,
  cardCatalog: store.cards,
  contextAssembler,
  intentLlm,
  workerStaticPrefix: {
    staticPrefixHash: computeStaticPrefixHash(["holt-worker-static-v1"]),
    promptVersion: "v1",
    toolsetVersion: "v1",
    staticInputsRef: "builtin://worker-static/v1",
  },
});

// 3. 启动 BufferedRouterOrchestrator，注入同库 cardHandoff 实现单事务结算
const router = new BufferedRouterOrchestrator<PromptChainResult>({
  store: store.ingressInbox,
  cardHandoff: store.cardHandoff,
  handlers: [handler],
  onProcessed(record, result) {
    if (result.kind === "card_posted") {
      console.log("[handoff:committed]", result.ingressSeq, result.deliveries);
    }
  },
  onError(record, code) {
    console.error("[inbox:failed]", record.inboxSeq, code);
  },
});

await router.start();
const gateway = createDefaultMessageAdaptationGateway(router);

// 4. 渠道消息入站 → 2ms 落盘 ingress_inbox → 后台单事务建卡并投递到 card_inbox
await gateway.ingest({
  source: "web_prompt",
  payload: { messageId: "msg-100", text: "帮我修复登录页重定向问题" },
});
await router.drain();

// 5. 下游 M2 Worker 认领并消费 card_inbox（带围栏令牌）
const [card] = store.cards.listBySession("session-1");
if (card) {
  const now = Date.now();
  const attempt = store.cards.createInitialAttempt({
    cardId: card.cardId,
    attemptId: "att-1",
    expectedRevision: card.revision,
    nodeId: "local",
    engine: card.preferred.engine,
    model: card.preferred.model,
    worktreeRef: "wt/att-1",
    nowMs: now,
  });
  store.cards.markAttemptReady(card.cardId, attempt.attemptId, now + 1);

  const token = store.cardInbox.claimNext(card.cardId, attempt.attemptId, now + 2, 30_000);
  if (token && store.cardInbox.beginApply(token, now + 3)) {
    store.cardInbox.markActed(token, "rcpt-1", now + 4);
  }
}

await router.stop();
store.close();
```

---

## 八、验证矩阵、回滚策略与决策记录（Testing, Rollback & ADR）

### 8.1 实测验证矩阵（`npm run typecheck && npm test`）

- **TypeScript 编译**：`npm run typecheck` **0 errors**。
- **全量测试结果**：**441 / 441 PASS**（0 fail, 0 skipped，零 `t.mock`；相对基线 357 项净增 **84** 项 M1 测试）。

| 层级 / 测试文件 | 新增覆盖的核心场景 |
| :--- | :--- |
| `packages/contracts/src/task-card.test.ts`（M1-01） | 6 个契约校验器、深冻结快照、Proxy/getter/原型污染对抗、`isCanonicalRepoRelativePath`、Unicode 码点边界 |
| `packages/bootstrap/src/task-card-schema.test.ts` & `packages/state-store/src/sqlite-v3.test.ts`（M1-02） | v2→v3 幂等升级、10 个索引与 `STRICT` 约束、NUL/Windows 上标保留名/自环触发器、`card_seq` 安全整数上限与词法篡改检测 |
| `packages/state-store/src/task-card-store.test.ts`（M1-03） | `inImmediateTx` 异步拒绝与回滚、`adoptLegacyTask`、`createInitialAttempt`/`switchAttempt` 乐观锁与路线同步、托管卡阻断直改 `task_ledger`、`done`/`cancelled` 收件箱门禁 |
| `packages/state-store/src/card-inbox-store.test.ts` & `card-inbox-race.test.ts`（M1-04） | 单卡串行认领、显式广播胜者收窄、原地 `claimEpoch+1` 回收、`applying_at` 不可逆执行门、`reroute`、`withdraw`、以及 **3 组多子进程 IPC 屏障 WAL 竞态 × 3 轮**（同卡并发争抢 / 跨卡广播争抢 / 租约并发回收）+ 真实 `SIGKILL` 与 `BEFORE UPDATE` 中止回滚 |
| `packages/state-store/src/ingress-card-handoff.test.ts` & `ingress-card-crash.test.ts`（M1-05） | 完整 **8 行故障注入矩阵**（`before_cas` / `after_cas` / `after_ledger_insert` / `after_card_insert` / `before_broadcast_second_target` / `before_commit` / `after_commit` / `stale_claim`）与 **真实子进程 `SIGKILL` WAL 崩溃恢复**（提交前零残余、提交后全量一致）+ 6 条最终 SQL 不变量核验 |
| `packages/router/src/card-delivery.test.ts` & `ingress-card-integration.test.ts`（M1-06） | 显式广播校验与单 `session:*` 泳道、无 getter/Proxy 触发守卫、真实 SQLite WAL 端到端建卡/快慢路径/离线与等待审批态投递/幂等广播（断言 `markDone` 0 调用、`WorkerSteerPort.steer` 0 调用）、5 种分发结算与 4 种真实 WAL 故障/回滚/陈旧认领 + 6 条最终 SQL 不变量核验 |

### 8.2 无损回滚策略（Rollback Plan）
1. **代码层回滚（PR #31 → #28）**：PR `#28–#31` 为纯增量存储实现与路由器切换（`cardCatalog` / `cardHandoff` 均为可选参数）；若发现问题可按堆叠逆序逐个 `git revert`，立即恢复至旧 `WorkerSteerPort` 路径。
2. **Schema v3 兼容回滚（PR #27）**：v3 仅新增三张独立表（`task_cards`、`task_attempts`、`card_inbox`），**未修改 v2 既有表的任何列定义或索引**；若需紧急回退到 v2 代码，只需在停机后确认无未消费 `card_inbox` 消息并备份 `holt.db`，旧 v2 表数据完全无损。
3. **上线前前置检查**：在生产环境开启 `cardHandoff` 流量切换前，必须确保 M2 下游 `card_inbox` 消费端（TaskCard Scheduler / Worker）已就绪，避免投递消息滞留在 `card_inbox(queued)`。

### 8.3 架构决策日志（ADR Log）

| ADR 编号 | 决策结论 | 状态 |
| :--- | :--- | :---: |
| **ADR-M1-01** | Schema v3 采用外挂三表（`task_cards` / `task_attempts` / `card_inbox`）而非重建 `task_ledger`，通过 `SqliteTaskLedgerStore` 托管保护收口写路径 | Accepted |
| **ADR-M1-02** | `SqliteCardInboxStore` 禁止暴露通用 `enqueue()`，强制所有新投递经由 `SqliteIngressCardHandoff.commit()` 在单 `BEGIN IMMEDIATE` 事务内与 `ingress_inbox -> done` 原子提交 | Accepted |
| **ADR-M1-03** | `card_inbox` 租约回收采用原地 `claim_epoch + 1`，并引入 `applying_at` 不可逆执行门，一旦进入执行阶段禁止二次认领与强制取消 | Accepted |
| **ADR-M1-04** | 显式广播（`explicit_broadcast`）仅允许由用户显式锚点触发，禁止 LLM 自发广播；入站独占单条 `session:*` 泳道，消费端通过部分唯一索引 `idx_ci_winner` 保证全局最多 1 个胜者 | Accepted |
| **ADR-M1-05** | `PromptCategoryHandler` 彻底移除运行态 `WorkerSteerPort.steer()` 调用，统一输出纯数据 `CardDeliveryPlanOutcome`，并为 Worker 卡绑定独立静态前缀（不复用前台 Router 前缀） | Accepted |
| **ADR-M1-06** | `IngressInboxDispatcher` 严格区分 5 种业务 `CardHandoffError`（走 `markFailed`）与 `RangeError`/存储异常（走 `fault()`），并前置拦截 Proxy 与畸形计划防止误调 `markDone()` | Accepted |
