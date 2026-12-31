# M2 CardRouter & Command/Wake 工程权威设计文档

| 元信息 | 内容 |
| :--- | :--- |
| **模块范围** | `@holt/contracts` / `@holt/bootstrap` / `@holt/ingress-adapter` / `@holt/state-store` / `@holt/router` |
| **覆盖 PR 范围** | PR `#33`–`#39`（堆叠基线：`origin/docs/m1-task-card-design` / M1 PR `#26`–`#32`） |
| **SQLite Schema 版本** | Migration **v4**（`card_routing_schema`，严格顺延于 M1 v3 `task_card_inbox_schema` 之后） |
| **身份对齐** | 沿用 M1 `CardId = TaskId` 统一身份契约（零破坏 `artifact://` URI 与既有表结构） |
| **验证状态** | `npm run typecheck`（0 errors）+ `npm test`（**557 / 557 PASS**，真实双连接 SQLite WAL，零 `t.mock`） |
| **状态** | Active — M2 堆叠 PR `#33`–`#39` 待人工审核（全部保留 `OPEN`） |

> **30 秒速览**：M2 将 Holt Router 彻底演进为面向持久 `TaskCard` 的寻址与控制决策中心。显式 `cardId` 与硬证据（`#CardNo`、工作区精确路径/文件名、`artifact://` URI、飞书 Thread/Reply 锚点）**零 LLM 直达**；模糊自然语言经**白名单短摘要投影 + 零信任解码 + 90/65 确定性阈值 + 活跃/近 30 天历史查重**进入直投、新建或持久化 `pending_disambiguations` 点选；9 类快车道 `CardCommand` 与隔离的 `ScheduledWake` 全部通过 `PreparedRoute` 在单连接 `BEGIN IMMEDIATE` 事务（`SqliteRoutingCommitter`）内与 `ingress_inbox.status = 'done'`、`card_inbox`、`routing_events` 原子提交，Router 永远不直接触碰 `WorkerDriver`。

---

## 一、PR 演进映射（按开发顺序逐 PR 追踪）

| 序号 | PR | 分支（Stacked Base → Head） | 远端 Commit | 核心交付与验证增量 |
| :---: | :---: | :--- | :---: | :--- |
| M2-01 | `#33` | `docs/m1-task-card-design` → `feat/m2-1-contracts` | `5c12d2e` | `parseCardId`、`RouteAnchor.cardId`、`RoutingScope`/`makeScopeKey`、9 类 `CardCommand`、`CardChoice`/`CardIntentDecision`/`RoutingOutcome`、`ControlPlaneEvent` 增量、`adaptCardCommandPacket`、`card:` 车道寻址（458/458 PASS） |
| M2-02 | `#34` | `feat/m2-1-contracts` → `feat/m2-2-schema-v4-routing-store` | `5c922f8` | SQLite Schema **v4** 三张 `STRICT` 表（`card_route_anchors`、`pending_disambiguations`、`routing_events`）、5 索引、写校验触发器与 `sqlite_temp_master` 审计、`HoltStateStore.cardRouting`、`SqliteRoutingCommitter` 单事务 fencing + 可撤销 `RoutingTx` 门面（476/476 PASS） |
| M2-03 | `#35` | `feat/m2-2-schema-v4-routing-store` → `feat/m2-3-card-route-resolver` | `fe3fab0` | 确定性零 LLM 解析器 `DefaultCardRouteResolver`（显式 `cardId` / 受信任 `LegacyTaskLineagePort` / CJK `#CardNo` / 多 Workspace 路径不降级 / `artifact://` / 跨 Scope 锚点校验），标注旧版 `RouteResolver` 与 `resolveFastPathRoute` `@deprecated`（493/493 PASS） |
| M2-04 | `#36` | `feat/m2-3-card-route-resolver` → `feat/m2-4-llm-intent-dedup-prompt-v2` | `bd449b1` | 受限白名单投影 `buildCardIntentInput`、零信任解码 `decodeCardIntentDecision`、90/65 安全底线 `evaluateCardIntent`、NFKC+Bigram Dice 确定性查重 `checkCardDuplicate`、V2 `CardPromptCategoryHandler`（事务内重跑硬匹配 + 建卡二次查重 + 快照漂移拒绝）（514/514 PASS） |
| M2-05 | `#37` | `feat/m2-4-llm-intent-dedup-prompt-v2` → `feat/m2-5-command-handler` | `376721f` | `LifecycleApplyResult` / `NodeCapabilityPort` 契约增量、`CommandCategoryHandler` 完整覆盖 9 类指令与 `tx.withSavepoint` 保存点回滚、`pick_candidate` 原消息恢复（`originSeq = promptSeq`）与跨用户不可枚举保护（538/538 PASS） |
| M2-06 | `#38` | `feat/m2-5-command-handler` → `feat/m2-6-wake-and-v2-cutover` | `a8ee691` | `WakePolicy`/`WakePolicyPort`、`ScheduledWakeCategoryHandler`（零交互卡读取、完整 `triggerId` 去重）、真实 SQLite M1↔M2 事务桥接 `SqliteCardRoutingTxBridge`（`forTxScope` + `$holtMeta`）、V2 `CardRoutingConsumer`（无外部 `markDone`、严格重启恢复顺序与回执重放）及 5 大端到端场景实测（557/557 PASS） |
| M2-07 | `#39` | `feat/m2-6-wake-and-v2-cutover` → `docs/m2-card-router-design` | 本 PR | 本权威工程设计文档、更新 `docs/README.md`、`packages/router/README.md`、`packages/state-store/README.md` |

---

## 二、Context / Goals & Non-Goals

### 2.1 背景与核心痛点
在 M1（PR `#26`–`#32`）落地 `TaskCard`、`TaskAttempt` 与 `CardInbox` 之后，系统虽已将底层消息队列持久化，但上层路由与控制仍存在四类架构错位：
1. **旧表语义耦合**：`route_entries` 同时绑定 `session_id + node_id + engine + active_task_id`，导致 Worker 结束、Attempt 切换或跨引擎 `reassign` 时外部线程锚定失效，且 `sticky_dm` 单槽位无法支持多 Card 并发工作。
2. **Router LLM 权限过大**：旧版 LLM 接收全量 `TaskRecord` / `AssembledContext`，并直接输出 `steer_task` / `dispatch_task` 等执行级动作，既增加成本与上下文污染风险，也缺乏低置信度消歧与并发建卡查重护栏。
3. **完成围栏未覆盖业务副作用**：若先写 `CardInbox` 再独立调用 `IngressInboxStore.markDone()`，在恢复重领竞态下旧消费者仍可能写入幽灵副作用。
4. **控制指令与定时巡检未隔离**：缺乏统一的 9 类快车道原子控制面，且定时巡检若复用普通会话路由容易误闯用户活跃代码卡。

### 2.2 Goals（目标）
- **Card 级永久寻址**：所有普通消息与控制指令以 `CardId`（沿用 M1 `CardId = TaskId`）为永久寻址目标，Attempt / Engine / Worktree 变更对寻址透明。
- **快慢路径严格分离**：显式 `cardId` 与唯一硬证据 0 LLM 直达；模糊输入仅向 LLM 暴露白名单短摘要（`title ≤ 16`、`brief ≤ 32` 码点），并由确定性代码执行 90/65 阈值、消歧与查重。
- **单事务原子 Fencing**：`ingress_inbox` 完成 CAS、业务写库（`card_inbox` / `task_cards` / `card_route_anchors` / `pending_disambiguations`）与 `routing_events` 回执落盘在同一个 `BEGIN IMMEDIATE` 事务中原子提交。
- **零侵入 M1 兼容**：Schema v4 仅新增 3 张独立表，不改写 M1 v3 表结构；通过 `SqliteCardRoutingTxBridge` 同连接复用 M1 `task_ledger` / `task_cards` / `task_attempts` / `card_inbox`。

### 2.3 Non-Goals（明确边界）
- 不在 M2 直接调用 `WorkerDriver`、`WorkerSteerPort` 或管理进程/Worktree 生命周期（执行层下沉至 `CardInbox` 之后）。
- 不删除旧版 V1 `RouteResolver`、`PromptCategoryHandler`、`IngressInboxDispatcher`、`BufferedRouterOrchestrator` 及 `route_entries` 表（保留历史数据与既有测试兼容）。
- 不新增 v5 Schema 迁移，不读取或修改 `packages/contracts/src/memory.ts`，不改动 `package-lock.json`。

---

## 三、架构与数据流图

### 3.1 M2 端到端路由与控制总览

```mermaid
flowchart LR
  subgraph Ingress["入站适配与分车道持久化"]
    Web["Web / Feishu Prompt"] -->|"card:ID (fast) / session:... (normal)"| Inbox["ingress_inbox"]
    Cmd["9 类 CardCommand"] -->|"card:ID (fast)"| Inbox
    Sched["Scheduler Wake"] -->|"schedule:triggerId (normal)"| Inbox
  end

  subgraph Consumer["CardRoutingConsumer (V2)"]
    Inbox -->|"claimNext (fast / normal 独立并发池)"| Dispatch["Category Dispatch"]
    Dispatch --> PromptH["CardPromptCategoryHandler"]
    Dispatch --> CmdH["CommandCategoryHandler"]
    Dispatch --> WakeH["ScheduledWakeCategoryHandler"]
  end

  subgraph FastSlow["Prompt 快慢路径 (事务外)"]
    PromptH --> Resolver["DefaultCardRouteResolver (0 LLM)"]
    Resolver -->|"direct / ambiguous / unavailable"| Prep["PreparedRoute"]
    Resolver -->|"needs_llm"| LLM["CardIntentLlmPort (白名单短摘要)"]
    LLM --> Eval["decode + 90/65 策略"]
    Eval --> Prep
  end

  CmdH -->|"0 LLM / 0 Worker"| Prep
  WakeH -->|"WakePolicyPort (0 交互卡 / 0 LLM)"| Prep

  subgraph Commit["SqliteRoutingCommitter (单连接 BEGIN IMMEDIATE)"]
    Prep --> Fence["1. ingress_inbox attempts CAS -> done"]
    Fence -->|"0 rows"| Lost["ROLLBACK -> lost_claim"]
    Fence -->|"1 row"| Apply["2. 事务内重验 / 二次查重 / Savepoint"]
    Apply --> Bridge["SqliteCardRoutingTxBridge (M1 表)"]
    Apply --> V4["SqliteCardRoutingStore (v4 表)"]
    Apply --> Evt["3. INSERT routing_events -> COMMIT"]
  end

  Evt -->|"onReceipt + markDelivered"| CP["Control Plane / 渠道回执"]
```

### 3.2 多候选消歧与 `pick_candidate` 原子时序

```mermaid
sequenceDiagram
  participant User as 客户端
  participant Consumer as CardRoutingConsumer
  participant PromptH as CardPromptCategoryHandler
  participant CmdH as CommandCategoryHandler
  participant Commit as SqliteRoutingCommitter (SQLite WAL)

  User->>Consumer: Prompt (inboxSeq=1827, "修 retry.ts")
  Consumer->>PromptH: handle(prompt)
  PromptH->>Commit: commit(claim=1827, PreparedRoute)
  Commit->>Commit: BEGIN IMMEDIATE + fencing CAS (1827->done)
  Commit->>Commit: INSERT pending_disambiguations(prompt_seq=1827, state='open')
  Commit->>Commit: INSERT routing_events(inbox_seq=1827, pending_disambiguation)
  Commit-->>Consumer: COMMIT (不占用 lane / 不创建 Worker)
  Consumer-->>User: 展示候选卡片 (5 分钟有效)

  User->>Consumer: Command pick_candidate(promptSeq=1827, cardId=T-42, inboxSeq=1851)
  Consumer->>CmdH: handle(command)
  CmdH->>Commit: commit(claim=1851, PreparedRoute)
  Commit->>Commit: BEGIN IMMEDIATE + fencing CAS (1851->done) + SAVEPOINT
  Commit->>Commit: pending.pick CAS (scope + deadline + membership)
  Commit->>Commit: 读取原 inbox(1827) + 校验归属/sourceEventId/revision
  Commit->>Commit: card_inbox INSERT (originSeq=1827, cardId=T-42)
  Commit->>Commit: INSERT routing_events(inbox_seq=1851, delivered via user_pick)
  Commit-->>Consumer: COMMIT (校验失败则回滚 SAVEPOINT，1827 仍保持 open)
```

---

## 四、详细设计与接口参考（Reference）

### 4.1 SQLite Schema v4（`packages/bootstrap/src/card-routing-schema.ts`）

| 表名 | 主键 / 唯一约束 | 索引 | 关键不变量与触发器 |
| :--- | :--- | :--- | :--- |
| `card_route_anchors` (`STRICT`) | `PRIMARY KEY(scope_key, anchor_kind, anchor_id)` | `idx_card_anchor_target(card_id)` | `anchor_kind IN ('thread','reply')`；`binding_token` 使用 `randomUUID()` 防 ABA；仅显式绑定/迁移写入，LLM 直投绝不自动建锚 |
| `pending_disambiguations` (`STRICT`) | `prompt_seq PRIMARY KEY REFERENCES ingress_inbox(inbox_seq) ON DELETE RESTRICT`；`picked_seq UNIQUE` | `idx_disambiguation_expiry(expires_at, prompt_seq) WHERE state='open'`；`idx_disambiguation_scope(scope_key, prompt_seq) WHERE state='open'` | `choices_json` 为长度 `>= 2` 的合法 JSON 数组；终态 `picked`/`expired` 不可逆；时间边界严格 `now < expires_at` 可点选、`now >= expires_at` 超时 |
| `routing_events` (`STRICT`) | `event_seq PRIMARY KEY AUTOINCREMENT`；`UNIQUE(inbox_seq, event_kind)` | `idx_routing_events_scope(scope_key, event_seq)`；`idx_routing_events_pending(event_seq) WHERE delivered_at IS NULL` | `event_kind IN ('result','expired')`；`delivered_at >= created_at`；支持客户端游标补读与重启仅重放回执 |

- `verifyCardRoutingSchema(db)` 同时审计 `sqlite_master` 与 `sqlite_temp_master`，拒绝缺失/篡改的触发器、索引及任何企图拦截路由表的 `TEMP` 触发器。

### 4.2 核心导出符号与契约清单

| 包 | 文件 | 核心导出符号 | 职责 |
| :--- | :--- | :--- | :--- |
| `@holt/contracts` | `card-command.ts` | `CardCommand`（9 类）、`LifecycleCommand`、`CardRef`、`validateCardCommand`、`parseCardCommand` | 9 类控制指令严格判别联合与零信任解析 |
| `@holt/contracts` | `card-routing.ts` | `RoutingScope`、`makeScopeKey`、`CardRouteProjection`、`FastCardRoute`、`CardIntentInput`/`Decision`、`CARD_ROUTING_POLICY`、`CardChoice`、`RoutingOutcome`、`validateRoutingOutcome`、`WakePolicy`/`WakePolicyPort`/`validateWakePolicy` | M2 领域路由契约、回执校验与受信任唤醒策略 |
| `@holt/contracts` | `routing-store.ts` | `CardAnchorStore`、`DisambiguationStore`、`RoutingReceiptStore`、`CardInboxTx`、`CardLifecycleTx`、`LifecycleApplyResult`、`NodeCapabilityPort`、`RoutingTx`、`PreparedRoute`、`RoutingCommitPort` | 同步事务端口与单事务提交边界 |
| `@holt/contracts` | `control-plane.ts` | `IngressAcceptedResponse`、`RoutingResultEvent`、`RoutingExpiredEvent`（并入 `ControlPlaneEvent`） | 异步接收响应与控制面路由事件 |
| `@holt/ingress-adapter` | `command.ts` | `normalizeCardCommand`、`adaptCardCommandPacket` | 控制指令封包零信任适配 |
| `@holt/state-store` | `card-routing-store.ts` | `SqliteCardRoutingStore`、`SqliteRoutingCommitter`、`RoutingFaultStage` | v4 三表存储与单连接 fencing 原子提交器 |
| `@holt/state-store` | `card-routing-tx-bridge.ts` | `SqliteCardRoutingTxBridge` | M1 真实表（`task_ledger`/`task_cards`/`task_attempts`/`card_inbox`）到 M2 `RoutingTx` 的同连接作用域安全桥接 |
| `@holt/router` | `card-route-resolver.ts` | `DefaultCardRouteResolver`、`WorkspacePathConfig`、`LegacyTaskLineagePort` | 零 LLM 确定性快路径解析器 |
| `@holt/router` | `card-intent.ts` | `buildCardIntentInput`、`decodeCardIntentDecision`、`evaluateCardIntent`、`resolveCardRoutingPolicy`、`buildFallbackDraft` | 白名单投影、零信任解码与 90/65 策略求值 |
| `@holt/router` | `card-dedup.ts` | `normalizeSummary`、`summarySimilarity`、`checkCardDuplicate` | NFKC + Bigram Dice 确定性建卡查重 |
| `@holt/router` | `card-prompt-handler.ts` | `CardPromptCategoryHandler` | V2 双入口 Prompt 处理器（含事务内硬匹配重验与二次查重） |
| `@holt/router` | `command-category-handler.ts` | `CommandCategoryHandler` | 9 类快车道原子控制指令处理器（Savepoint 回滚） |
| `@holt/router` | `scheduled-wake-handler.ts` | `ScheduledWakeCategoryHandler`、`InspectionCardLookupPort` | 完全隔离的定时巡检处理器（`report` / `inspection`） |
| `@holt/router` | `ingress-consumer.ts` | `CardRoutingConsumer` | V2 统一路由消费器（恢复顺序、回执重放、无外部 `markDone`） |

### 4.3 业务拒绝码（`RoutingOutcome.kind === "rejected"`）参考表

| 错误码 | 触发模块 | 语义说明 |
| :--- | :--- | :--- |
| `invalid_target` | `DefaultCardRouteResolver` / `CardPromptCategoryHandler` | 非法 `cardId` / `artifact://` URI，或显式目标字段混用 |
| `target_unavailable` | Resolver / Prompt / Command | 目标卡不存在、无权访问、已归档、非交互卡或不可写 |
| `target_merged` | Prompt / Command | 目标卡已被合并（需明确指向规范根卡） |
| `stale_anchor` | `DefaultCardRouteResolver` | 线程/回复锚点指向已失效卡片且无其他有效硬证据 |
| `legacy_task_unmapped` | `DefaultCardRouteResolver` | 历史 `explicitTaskId` 未配置或未命中受信任 `LegacyTaskLineagePort` |
| `invalid_llm_decision` | `CardPromptCategoryHandler` | 模型返回非法 JSON、幻觉/重复/遗漏卡 ID、越界分数或控制字符 |
| `low_confidence` | `CardPromptCategoryHandler` | 所有候选评分均 `< 65`，拒绝静默投递 |
| `too_many_candidates` | `CardPromptCategoryHandler` | 消歧候选数超过 64 上限，拒绝静默截断 |
| `route_changed` | `CardPromptCategoryHandler` | 准备阶段与写事务之间活动目录版本发生漂移 |
| `unauthorized` | Command / Wake | Scope 不匹配或原始 Prompt 归属不匹配 |
| `unauthorized_or_not_found` | `CommandCategoryHandler` | 目标卡或待选记录不存在或属于其他主体（统一返回防跨用户枚举） |
| `revision_conflict` | `CommandCategoryHandler` | 卡片乐观锁 `expectedRevision` 不匹配 |
| `already_picked` / `pending_expired` / `invalid_candidate` | `CommandCategoryHandler` | `pick_candidate` 竞态失败、已过期（`now >= expiresAt`）或候选不在集合内 |
| `duplicate_appeared` | `CommandCategoryHandler` | 点选 `create` 时检测到等待期间新产生的相似卡，保存点回滚保持 `open` |
| `not_found` / `too_late` / `already_withdrawn` / `stale_message_revision` | `CommandCategoryHandler` / `SqliteCardRoutingTxBridge` | `withdraw_msg` / `reroute_msg` 队列状态与消息版本 CAS 失败 |
| `stale_attempt` / `card_busy` / `source_busy` / `already_archived` | `CommandCategoryHandler` / `SqliteCardRoutingTxBridge` | 生命周期前置条件冲突（旧 Attempt 停止、卡执行中或已归档） |
| `unsupported_node_capability` | `CommandCategoryHandler` | `reassign` 目标节点不支持指定 `WorkerEngine` |
| `target_archived` / `merge_cycle_or_non_root` / `invalid_merge` | `CommandCategoryHandler` | 归档合并目标未声明 `reopenTarget: true`、非根卡防环或自合并 |
| `trigger_disabled` | `ScheduledWakeCategoryHandler` | 服务端受信任 `WakePolicyPort` 未启用该 `triggerId` |

---

## 五、Alternatives Considered & Trade-offs

| 决策议题 | 最终方案 | 放弃的备选方案 | 取舍原因 |
| :--- | :--- | :--- | :--- |
| **外部线程锚定存储** | 新增 `card_route_anchors`（Schema v4），冻结旧 `route_entries` 主链写入 | `ALTER TABLE route_entries ADD COLUMN card_id` | 旧表强约束 `session_id/node_id/engine NOT NULL` 且绑定 `worker_task`，强行扩展会制造新旧目标冲突并迫使卡路由填充无意义执行字段 |
| **`CardId` 身份体系** | 沿用 M1 `CardId = TaskId` 并增加 `parseCardId` 校验 | 新造独立不兼容品牌 `CardId` | 避免撕裂 M1 `task_cards.card_id = task_ledger.task_id` 外键及 `artifact://<nodeId>/<taskId>/...` URI 规范 |
| **M1↔M2 事务桥接元数据** | 在 `task_cards.scope_summary` 中使用带 `$holtMeta: "holt.m2.card.v1"` 哨兵标签的 JSON，超 512 字符旧摘要无损溢写 `task_ledger.summary` | 新增 v5 Migration 修改 M1 `task_cards` 物理表结构 | 零侵入兼容 M1 v3 严校验触发器与 512 字符限制，同时阻断任意旧 JSON 伪造 `mergedInto` / `closedAt` |
| **巡检去重与隔离机制** | 完整 `triggerId` 持久化在 `static_inputs_ref = 'wake:' + triggerId`，通过 `InspectionCardLookupPort.listActiveByTrigger` 仅查 `task_kind='inspection'` | 回退调用 `tx.catalog.listActive` 按截断 16 字符标题比对 | 彻底杜绝巡检路径读取交互卡，并避免共享前 16 字符的不同触发器相互误抑制 |
| **V2 消费器切换方式** | 新增 `CardRoutingConsumer` 直接对接 `RoutingCommitPort`（零外部 `markDone`），保留 V1 `IngressInboxDispatcher` | 直接修改 V1 `IngressInboxDispatcher` 删除 `markDone` | 保持 PR `#19`–`#24` 全部既有单测与 V1 调用方零回归，同时确保 V2 主链具备严格单次原子完成语义 |

---

## 六、安全威胁模型与架构不变量（M2-I01..I13）

### 6.1 威胁模型与零信任边界
1. **Prompt 注入与上下文泄漏**：LLM 仅接收 `buildCardIntentInput` 白名单投影（无对象展开、无路径/产物/Worker 日志、`title ≤ 16` / `brief ≤ 32` 码点）；模型输出经 `decodeCardIntentDecision` 零信任解码，拒绝 Proxy、getter、控制字符（ANSI/BEL/NUL）、幻觉或遗漏卡 ID，且 `candidateScore` 锁定 `65`、`directScore` 仅允许在 `[90, 100]` 上调收紧。
2. **跨连接与跨作用域越权**：`SqliteRoutingCommitter` 通过 `getDbOwner` 强制所有 DB 参与者共享同一 `DatabaseSync` 连接；通过 `unwrapBridgeForScope(port, validatedScope)` 与固定参数转发防止多余参数或预绑定作用域对象逃逸；`tx.catalog` 强校 `makeScopeKey`；`CommandCategoryHandler` 对不存在与他人的待确认记录统一返回 `unauthorized_or_not_found` 防枚举，并在 `pick_candidate` 校验原始 Prompt 的 `sourceEventId` 溯源与归属。
3. **恶意 JS 对象与原型污染**：全链路输入、配置、端口返回值与数组均经过 `snapshot` / `denseArray` / `checkMethod`（阻断 `Object.prototype` 查找、Proxy trap、getter 重入、稀疏数组与 `toJSON` 劫持）。
4. **并发竞态与崩溃裂脑**：SQLite `BEGIN IMMEDIATE` + `attempts` fencing 阻止过期消费者写入副作用；`withSavepoint` 保证 `pick_candidate`、`archive`、`merge_cards` 业务失败精确回滚；`AsyncLocalStorage` 保证 `CardRoutingConsumer.stop()` 在回调内重入或多回调并发停止时零死锁。

### 6.2 13 条架构验收不变量对照表

| 编号 | 架构不变量 | M2 落实位置与验证证明 |
| :---: | :--- | :--- |
| M2-I01 | 普通任务消息永久寻址 `CardId` | `ingress-lane.ts`（`card:` 车道）、`DefaultCardRouteResolver`、`CardPromptCategoryHandler` |
| M2-I02 | 显式卡输入与唯一硬匹配零 LLM | `DefaultCardRouteResolver` + 集成场景 1（`LLM.calls === 0`） |
| M2-I03 | 多候选未经用户确认零投递 | `pending_disambiguations` 持久化 + 集成场景 2（过期零广播） |
| M2-I04 | Router LLM 永远无法直接调用 Worker | `CardIntentDecision` 四分类无执行动作，`CardRoutingConsumer` 零 `WorkerDriver` 依赖 |
| M2-I05 | 同一 `originSeq` 最多一条有效卡投递 | M1 `card_inbox` 唯一索引 + `pending.pick` CAS + `reroute` 原子转移 |
| M2-I06 | 旧 claim 无法产生任何持久化业务副作用 | `SqliteRoutingCommitter` 首句 `attempts` CAS + 集成场景 3（`lost_claim`） |
| M2-I07 | 路由业务结果、回执、Ingress 完成原子提交 | `SqliteRoutingCommitter` 单 `BEGIN IMMEDIATE` 事务 + 故障注入回滚测试 |
| M2-I08 | Worker 结束或 Attempt 切换不改变任务卡寻址 | `card_route_anchors` 仅绑定 `card_id` + 集成场景 4（`pi → codex` 锚点免重绑） |
| M2-I09 | 新建交互卡必须经过活跃卡及近期历史卡查重 | `checkCardDuplicate`（30 天窗口）+ `CardPromptCategoryHandler` / `pick_candidate` 事务内二次查重 |
| M2-I10 | Wake 永远不能隐式插入用户代码任务 | `ScheduledWakeCategoryHandler` 零 `listActive`/零锚点/零 LLM + 集成场景 5 |
| M2-I11 | 撤回、改投、合并不能重放已消费消息 | `withdrawQueued`/`rerouteQueued`/`moveQueuedForMerge` 严格 `status = 'queued'` CAS |
| M2-I12 | 一次 Attempt 对应一个 Worktree，热会话由执行层管理 | `SqliteCardRoutingTxBridge` `reassign`/`new_attempt`/`reopen` 均生成独立 `worktree_ref` |
| M2-I13 | 任务卡只保存规范重建元数据，不保存 KV Cache | `task_cards` 仅存短摘要/路径/前缀哈希，不持久化运行时会话状态 |

---

## 七、实操指南（How-To Recipes）

### 7.1 端到端组装 V2 `CardRoutingConsumer`（真实 SQLite WAL）

```ts
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore, SqliteCardRoutingTxBridge, SqliteRoutingCommitter } from "@holt/state-store";
import {
  CardPromptCategoryHandler,
  CardRoutingConsumer,
  CommandCategoryHandler,
  ScheduledWakeCategoryHandler,
} from "@holt/router";
import type { CardIntentLlmPort, RoutingScope, WakePolicyPort } from "@holt/contracts";

const { paths } = initDataDir("./data");
const store = HoltStateStore.open(paths.dbFile);

// 1. 构造同连接 M1<->M2 事务桥接与单事务提交器
const bridge = new SqliteCardRoutingTxBridge({ db: store.db });
const routingCommit = new SqliteRoutingCommitter({
  db: store.db,
  cardRouting: store.cardRouting,
  ingressInbox: store.ingressInbox,
  cards: bridge,
  cardInbox: bridge,
  catalog: bridge,
});

declare const llm: CardIntentLlmPort;
declare const policyPort: WakePolicyPort;
const resolveScope = (): RoutingScope => ({
  spaceId: "default",
  principalId: "user-1",
  channel: "web_client",
  conversationKey: "conv-1",
});

// 2. 组装 V2 消费器（仅接入 3 个 PreparedRoute Handler，零 Worker/旧路由表依赖）
const consumer = new CardRoutingConsumer({
  ingressInbox: store.ingressInbox,
  routingCommit,
  pending: store.cardRouting,
  receipts: store.cardRouting,
  resolveScope,
  handlers: [
    new CardPromptCategoryHandler({ catalog: bridge, anchors: store.cardRouting, llm, resolveScope }),
    new CommandCategoryHandler({ resolveScope, resolvePromptScope: resolveScope }),
    new ScheduledWakeCategoryHandler({ policyPort, inspectionCards: bridge }),
  ],
  onReceipt: async event => {
    console.log("[routing.event]", event.eventSeq, event.eventKind, event.payload);
  },
});

// 3. 按序启动：recoverProcessing -> expireBatch -> 重放未送达回执 -> 启动消费循环
await consumer.start();
```

### 7.2 显式绑定外部飞书线程锚点与 CAS 换绑

```ts
const scope = { spaceId: "default", principalId: "user-1", channel: "feishu", conversationKey: "chat-1" } as const;

// 初次绑定线程到任务卡（返回带 UUID bindingToken 的记录）
const anchor = store.cardRouting.create(scope, "thread", "om_thread_1", "card-42", Date.now());

// 换绑必须携带当前 bindingToken（防 ABA）
if (anchor) {
  store.cardRouting.rebind(scope, "thread", "om_thread_1", anchor.bindingToken, "card-43", Date.now());
}
```

---

## 八、验证矩阵、回滚策略与 ADR 日志

### 8.1 全量验证矩阵（2026-12-28 实跑基线）

| 验证命令 / 测试文件 | 覆盖重点 | 实测结果 |
| :--- | :--- | :---: |
| `npm run typecheck` | 全仓 TypeScript Project References 严格编译 | **0 errors** |
| `packages/contracts/dist/card-routing.test.js` | `CardId`、`RoutingScope`/`makeScopeKey`、9 类 `CardCommand`、`RoutingOutcome`、原型隔离 | PASS |
| `packages/ingress-adapter/dist/command.test.js` | `adaptCardCommandPacket`、`normalizeCardCommand`、Proxy/getter 拦截 | PASS |
| `packages/router/dist/ingress-lane.test.js` | `card:` 快车道、9 类命令寻址、非法 `cardId` 拒绝降级、`scheduled_wake` 保留 | PASS |
| `packages/bootstrap/dist/card-routing-schema.test.js` | v4 幂等迁移、约束与触发器、`TEMP` 触发器阻断、不破坏 v3 表 | PASS |
| `packages/state-store/dist/card-routing-store.test.js` | 双连接 WAL 竞态、`binding_token` CAS、点选/超时 CAS、故障注入与 `tx` 撤销 | PASS |
| `packages/router/dist/card-route-resolver.test.js` | 显式目标、旧 Task 映射、CJK `#CardNo`、多 Workspace 路径不降级、SQLite 锚点、对抗输入 | PASS |
| `packages/router/dist/card-intent.test.js` & `card-dedup.test.js` & `card-prompt-handler.test.js` | 白名单投影、零信任解码、90/65 护栏、30 天查重、并发建卡事务内二次查重、快照漂移拒绝 | PASS |
| `packages/router/dist/command-category-handler.test.js` | 9 类指令全矩阵、`pick_candidate` 保存点回滚、`originSeq` 保留、恶意端口返回值拦截 | PASS |
| `packages/router/dist/scheduled-wake-handler.test.js` & `ingress-consumer.test.js` | 巡检零交互卡读取、16 字符同前缀触发器独立去重、重启恢复顺序、回调重入 `stop()` 无死锁 | PASS |
| `packages/router/dist/card-routing.integration.test.js` | M2 方案 5.7 节 **5 大端到端场景**（双连接 WAL、真 M1/M2 表、重启回执重放、作用域围栏） | PASS |
| **`npm test`（全仓总计）** | 包含全部既有 M0/M1 测试 + M2 新增 116 项测试，零 `t.mock` | **557 / 557 PASS** |

### 8.2 无损回滚策略
- PR `#33`–`#39` 严格按 1 Commit = 1 Stacked PR 组织，且全部为增量模块与增量 Schema v4（未修改/删除 M1 v3 表与 V1 路由代码）。
- 如需整体回滚 M2，按逆序 revert `#39 → #33` 即可无损恢复至 M1 基线 `docs/m1-task-card-design`；存量 SQLite 数据库中保留的 v4 三表不影响 M1 读取，可在下线后按需清理。

### 8.3 ADR 决策日志

| ADR 编号 | 决策结论 | 关键动因 |
| :--- | :--- | :--- |
| **ADR-M2-01** | 延续 M1 `CardId = TaskId`，不另立不兼容品牌类型 | 保持 M1 `task_cards` 主外键与 `artifact://` URI 零破坏对齐 |
| **ADR-M2-02** | SQLite Schema 版本顺延为 `v4`（`card_routing_schema`），独立三表不改 `route_entries` | 彻底解耦外部线程锚定与底层 Worker 执行槽位，保留历史表平滑兼容 |
| **ADR-M2-03** | `SqliteRoutingCommitter` 将 `ingress_inbox` 完成 CAS 与业务写入合并为单 `BEGIN IMMEDIATE` 事务 | 消除 `CardInbox` 已写但 `markDone` 失败或旧 claim 产生幽灵副作用的裂脑窗口 |
| **ADR-M2-04** | `candidateScore` 锁定 `65`、`directScore` 仅允许 `[90, 100]` 收紧，且 LLM 直投绝不自动建锚 | 防止配置漂移削弱竞争候选消歧护栏，避免一次误判固化为永久线程锚点 |
| **ADR-M2-05** | `ScheduledWake` 强制经由 `InspectionCardLookupPort` 按完整 `triggerId` 查询 `task_kind='inspection'` | 彻底消除交互卡读取路径，避免 16 字符截断标题导致不同巡检触发器误抑制 |
| **ADR-M2-06** | `SqliteCardRoutingTxBridge` 通过 `forTxScope` + `unwrapBridgeForScope` 绑定事务作用域，并以 `$holtMeta` 标签编码兼容 M1 `scope_summary` | 在不修改 M1 v3 表结构前提下实现真实单连接 WAL 端到端闭环与零跨作用域越权 |
