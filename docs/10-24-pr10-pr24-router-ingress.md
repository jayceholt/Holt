# 10-24 · PR #10–#24：Router 入口骨架、路由解析、Prompt 主链路与 IngressInbox 分车道缓冲（`@holt/router`）

> **文档规范依据**：融合 **Google Software Engineering Design Doc**（Context / Goals & Non-Goals / Architecture / Alternatives & Trade-offs / Cross-Cutting Security / Testing & Rollback）、**Diátaxis 四象限分离原则**（Explanation / Reference / How-To）与 **Stripe API Reference 风格**（代码驱动零虚构签名、完整错误码矩阵、可直接复制运行的实战片段）。

| 元信息 | 内容 |
| :--- | :--- |
| **对应 PR 范围** | [#10](https://github.com/jayceholt/Holt/pull/10)–[#24](https://github.com/jayceholt/Holt/pull/24)（1 Commit = 1 PR，共 15 个堆叠 PR） |
| **所属模块** | `@holt/router`（[packages/router](../packages/router/)），并协同扩展 `@holt/contracts`、`@holt/bootstrap`、`@holt/state-store` 的 `IngressInbox` 持久化底座 |
| **上下游边界** | 上游：`@holt/ingress-adapter`（经 `DownstreamIngressPort<TResult>` 投递）；持久化底座：`HoltStateStore`（`routes` / `tasks` / `ingressInbox`）；外接端口：`ContextAssembler`、`RouterIntentLlmPort`、`WorkerSteerPort`；后续下游：`TaskCard & CardInbox`、`TaskCoordinator`、`CommandHandler`、`ScheduledWakeHandler` |
| **核心契约依赖** | 运行时仅依赖 `@holt/contracts` 与 `@holt/ingress-adapter`（零第三方运行时依赖）；`devDependencies` 仅用于真实 SQLite WAL 端到端集成测试（`@holt/state-store`、`@holt/bootstrap`） |
| **状态 / 风险** | 待人工 Review & 合并（PR `#19–#24` 全部 OPEN；`#10–#18` 已堆叠合入 `feat/router-7-prompt-handler`）· 中风险（`@holt/router` 140 项单测 / 全仓 357 项全绿，含真实 SQLite WAL 端到端验证，零 `t.mock`） |

---

## 一、PR 演进映射（按开发顺序逐 PR 追踪）

| PR | 分支（Base ← Head） | Commit | 核心交付 | 独立审查记录（`gpt-6.3-astra high`） |
| :---: | :--- | :---: | :--- | :--- |
| [#10](https://github.com/jayceholt/Holt/pull/10) | `main` ← `feat/router-1-contracts` | `3837636` | 建包脚手架、入口契约（[types.ts](../packages/router/src/types.ts)）、抽象基类 `RouterError` 与 `RouterGuardError` / `RouterDispatchError` 分层异常（[errors.ts](../packages/router/src/errors.ts)）及 5 项单测 | 初审抓出 3 项 Medium 隐患（ES2023 `GUARD_ERROR` 写入自有 `undefined` 属性、`isRouterGuardError` 判别联合收窄不足、`extractMessageMetadata` 原型污染），全部修复并补回归测试 |
| [#11](https://github.com/jayceholt/Holt/pull/11) | `...1-contracts` ← `feat/router-2-guard-registry` | `91b007f` | [IngressGuardRegistry](../packages/router/src/guard-registry.ts)（基于 `Map` 的可插拔守卫注册表、同步/异步 Fail-Fast + Fail-Closed 管线、快照隔离）及 12 项对抗单测 | 多轮对抗审计抓出 6 项深层隐患（`fn.call` 阴影劫持、描述符陷阱重入覆盖、`Object.prototype.details` 污染、原型遍历循环 Proxy 死循环、stateful `then` 二次读取、`Object.prototype.then` 翻转拒绝），改用 `Reflect.apply`、`nullOptions` 与 `util.types.isPromise` 全部收敛 |
| [#12](https://github.com/jayceholt/Holt/pull/12) | `...2-guard-registry` ← `feat/router-3-handler-registry` | `27f85e7` | [RouterHandlerRegistry](../packages/router/src/handler-registry.ts)（基于 `Map` 的分类处理器注册表、按类别泛型类型收窄、支持普通对象与 `#private` 类实例）及 7 项单测 | 初审抓出 1 项 Low 隐患（可调用撤销 Proxy 绕过 `Array.isArray` 丢失 `cause`），修复并主动同步空原型错误选项防御 |
| [#13](https://github.com/jayceholt/Holt/pull/13) | `...3-handler-registry` ← `feat/router-4-orchestrator` | `4c104fb` | [RouterOrchestrator](../packages/router/src/orchestrator.ts) 实现 `DownstreamIngressPort<TResult>`，串联 5 步入口编排、最小兜底校验、授权先于查表与处理器异常脱敏边界及 12 项对抗单测 | 两轮深度对抗审计抓出 7 项隐患（Proxy 抛伪造 `RouterDispatchError` 逃逸、伪造注册表/覆写方法绕过 `instanceof`、Proxy 包装数组 `.length` 隐藏守卫、处理器返回有状态/代理 `then` 对象绕过 `catch` 泄漏密钥、测试误用 `t.mock`），全部修复并补零 mock 回归单测 |
| [#14](https://github.com/jayceholt/Holt/pull/14) | `...4-orchestrator` ← `docs/router-ingress-skeleton` | `7dc5e13` | 首版入口骨架设计文档与 [packages/router/README.md](../packages/router/README.md) Diátaxis 入口（现增量演进为本文档） | 与 PR `#10–#13` 全部公开接口、错误码与 36 项单测逐项对齐 |
| [#15](https://github.com/jayceholt/Holt/pull/15) | `...ingress-skeleton` ← `feat/router-5-route-ports` | `fc49dc5` | 纯类型边界端口契约（[ports.ts](../packages/router/src/ports.ts)）：`PromptRouteOutcome`、`RouteDiagnosticEvent`、`WorkerSteerPort`、`RouterIntentLlmPort`（含内容分型字段与 `TODO` 标记）、`PromptChainResult`、`SessionBinding` 及 1 项契约/零导出单测 | 初审抓出 2 项结构赋值漏洞（预构造对象展开将 `reason` 带入 `accepted: true` 回执、或将 `interruptCurrentTool: true` 带入 `steer_task`）→ 补 `reason?: never` 与 `interruptCurrentTool?: never` 及预构造变量 `@ts-expect-error` 回归测试 |
| [#16](https://github.com/jayceholt/Holt/pull/16) | `...5-route-ports` ← `feat/router-6-route-resolver` | `22661f7` | [RouteResolver](../packages/router/src/route-resolver.ts)（纯确定性查表 + 4 字段防串台强核对 + 脏路由快照重读自愈 + `sticky_dm` 读写双侧多任务保护 + 长程过期任务保活与安全裁剪）及 25 项真实 SQLite 与故障注入单测 | 初审抓出 2 项真实边界缺陷（无 `findByActiveTaskId` 时显式终态任务先返 `terminal` 漏报会话内漂移绑定；构造器放行 Proxy 存储/回调与方法访问器）→ 全部修复并加固 `bindSession` 防止非 DM 绑定覆盖受保护活跃 DM 会话 |
| [#17](https://github.com/jayceholt/Holt/pull/17) | `...6-route-resolver` ← `feat/router-7-prompt-handler` | `53b213f` | [PromptCategoryHandler](../packages/router/src/prompt-handler.ts)（Fast-Path 免装 Context 直通 Worker / 显式任务拒绝 / 前台 Context 装配 + Router LLM 意图分流 + 预冻结授权 Map 与实时账本 5 项二次核验）及 35 项单元、对抗与真实 SQLite 端到端测试 | 初审抓出 2 项真实缺陷（构造器放行 Proxy 包装方法/工厂函数；传给 `intentLlm.decide` 的 `envelope` 浅拷贝允许篡改 `anchor`/`attachments`）→ 补 `!types.isProxy` 与深冻结 `detachEnvelope()`，并补齐 `explicit_task_unavailable` 闭集校验与真实 SQLite 端到端测试 |
| [#18](https://github.com/jayceholt/Holt/pull/18) | `...7-prompt-handler` ← `docs/router-route-prompt-chain` | `5974149` | 阶段二模块设计文档 `10-18-pr10-pr18-router-ingress.md` 与 `packages/router/README.md` 增量演进 | 与 PR `#10–#17` 全部符号、错误码、状态矩阵、安全防线与 97 项模块单测逐项对齐 |
| [#19](https://github.com/jayceholt/Holt/pull/19) | `feat/router-7-prompt-handler` ← `feat/ingress-inbox-1-contracts` | `fd1de24` | `@holt/contracts` 新增 [ingress-inbox.ts](../packages/contracts/src/ingress-inbox.ts)（`IngressInboxStore` 9 接口、含 `expectedAttempts` 围栏令牌与恢复契约）及浏览器安全零信任校验器 `validateIngressInboxEnqueueInput`（[validators.ts](../packages/contracts/src/validators.ts)），新增 19 项单测 | 5 轮审查 PASS：修外层 Proxy 异常、精确 JSON 转义体积计费（1 MiB 上限）、`Object.defineProperty` 免疫 `Array.prototype` setter/toJSON 污染、克隆快照可幂等重校验与 `createdAt` 安全整数约束 |
| [#20](https://github.com/jayceholt/Holt/pull/20) | `...1-contracts` ← `feat/ingress-inbox-2-schema` | `7d1fd37` | `@holt/bootstrap`（[init-data.ts](../packages/bootstrap/src/init-data.ts)）新增 `ingress_inbox STRICT` 表（`AUTOINCREMENT` 权威序号 + `UNIQUE(source_event_id)` + NUL-free JSON `CHECK`）、4 索引（含 `idx_inbox_processing_lane` 部分唯一锁）、`BEFORE/AFTER` 写触发器、老库升级校验与迁移 v2，新增 10 项真实 SQLite 测试 | 5 轮审查 PASS：拦截 SQLite `json_valid` NUL 截断绕过、老库升级改 `IS NOT TRUE` 防 NULL 三值漏检、补 `AFTER` 触发器与 `sqlite_sequence.seq` 高水位安全整数检查、启动刷新旧触发器 |
| [#21](https://github.com/jayceholt/Holt/pull/21) | `...2-schema` ← `feat/ingress-inbox-3-sqlite-store` | `89d6080` | `@holt/state-store` 新增 [SqliteIngressInboxStore](../packages/state-store/src/ingress-inbox-store.ts) 并挂至 `HoltStateStore.ingressInbox`（`BEGIN IMMEDIATE` 事务、双反连接严格队头 FIFO `claimNext`、`expectedAttempts` CAS 完结、单 UPDATE `recoverProcessing`），并升级 [sqlite.ts](../packages/state-store/src/sqlite.ts) 词法级 `verifySchema()`，新增 12 项真实 SQLite WAL 测试 | 8 轮审查 PASS：重写 SQLite 词法 `tokenizeSql()` 精确验 `BINARY` 排序/`AUTOINCREMENT`/部分索引 `WHERE`、写前先 `toRecord()` 验坏行（拒 `processing && attempts < 1`）、UTF-16 代理对安全 512 字符截断后再验非空白 |
| [#22](https://github.com/jayceholt/Holt/pull/22) | `...3-sqlite-store` ← `feat/ingress-inbox-4-lane-dispatcher` | `86ba087` | `@holt/router` 新增 [ingress-lane.ts](../packages/router/src/ingress-lane.ts)（`encodeURIComponent` 防分隔符注入、`snapshotIngressMessage`、`deriveIngressRoutingMeta`）、[IngressInboxDispatcher](../packages/router/src/ingress-inbox-dispatcher.ts)（独立 `fast(4)`/`normal(2)` 并发池、微任务让出、跨进程轮询、崩溃恢复、脱敏隔离）与 2 个 `enqueue` 错误码，新增 29 项测试 | 3 轮审查 PASS：引入每池 `POOL_CLAIM_BUDGET=16` 与 `MICROTASK_YIELD_THRESHOLD=32` 防饿死、外部轮询按 `drain()` 动态 `ref/unref`、`markDone`/`markFailed` 失败同步 `fault()`、异步观察者防自等待死锁、隔离载荷清空脱敏 |
| [#23](https://github.com/jayceholt/Holt/pull/23) | `...4-lane-dispatcher` ← `feat/ingress-inbox-5-buffered-orchestrator` | `22b8906` | `@holt/router` 新增 [BufferedRouterOrchestrator](../packages/router/src/buffered-orchestrator.ts)（实现 `DownstreamIngressPort<IngressEnqueueReceipt>`，串联「先深冻结校验 → 安全守卫拦截 → 处理器核验 → 落盘返回回执 → 后台分车道异步消费」），并抽离内部 `registry-brand.ts` / `promise-safety.ts` / `guard-eval.ts`，新增 14 项真实 SQLite 端到端与对抗测试 | 多轮深度审计修复全部真实隐患：`#private` 运行时私有槽 + 克隆注册表与注册期捕获 `handler.handle` 防启动后篡改、纯净原生 Promise 校验与恶意拒绝静默、5 条拒绝路径与 `stopping` 态零库操作实证、重启恢复脱敏与 `AbortSignal` 确定性清理（全仓 **357/357** 全绿） |
| [#24](https://github.com/jayceholt/Holt/pull/24) | `...5-buffered-orchestrator` ← `docs/ingress-inbox-design` | *本 PR* | 将权威设计文档按 PR 序号范围增量演进为 `10-24-pr10-pr24-router-ingress.md`，同步更新 [packages/router/README.md](../packages/router/README.md) Diátaxis 入口与快速上手示例 | 与 PR `#10–#23` 全部符号、SQLite Schema、错误码、车道规则、安全边界与全仓 357 项单测逐项对齐 |

---

## 二、背景与边界（Context, Goals & Non-Goals）

### 2.1 问题陈述（Problem Statement）
`@holt/ingress-adapter` 已将多端 Prompt（Web / 飞书）、显式任务控制指令与定时唤醒收敛为强类型三分类判别联合 `UnifiedIngressMessage`，通过 `DownstreamIngressPort.deliver(message)` 投递给 Router。

Router 在进入具体业务执行之前，依次解决了三层核心架构问题：
1. **入口编排骨架（PR `#10–#14`）**：兼顾本地无登录开发（默认零守卫开销）与公网部署（随时挂载鉴权/白名单/限流钩子），不写死消息分类分支，并兼顾外层统一捕获（`RouterError`）与日志排障清晰度（子类 + `phase` + 处理器异常脱敏）。
2. **共享路由解析与 `prompt` 主链路前半段（PR `#15–#18`）**：
   - 把**纯确定性路由查表与防串台核对**下沉为轻量的 `RouteResolver`（供 `prompt` 与后续 `command` 链路复用），绝不与 LLM、ContextAssembler 或 Worker 进程耦合；
   - 根治多 Agent 场景下最致命的**跨任务上下文污染**（死任务漂移、`RouteEntry × TaskLedger` 错绑、单聊多活跃任务串台、LLM 幻觉跨会话 `taskId`）；
   - 平衡**长程任务保活**与**短私聊窗口防污染**，同时在 `RouterIntentLlmPort` 输出契约中预留按任务内容分型（`taskKind` / `acceptanceCriteria` / `expectedHorizon`）的扩展位。
3. **入站持久化收件箱与逻辑分车道缓冲（`IngressInbox & LaneDispatcher`，PR `#19–#24`）**：
   - 前台 `Router LLM` 思考通常耗时数秒至十余秒，若 HTTP / 飞书 Webhook 同步等待整条链路，极易触发超时重试、并发重入建重卡、以及进程重启丢消息；
   - 在入口安全守卫与耗时业务处理器之间落盘 SQLite `ingress_inbox`，做到 **2ms 级落盘返回回执**、**`UNIQUE(source_event_id)` 幂等去重**、**按 `lane_key` 逻辑分车道严格 FIFO 串行 + 跨车道并行**、**快慢双独立并发池隔离**、以及 **崩溃重启自动恢复 + 围栏令牌防脑裂**。

### 2.2 目标与非目标（Goals & Non-Goals）

**Goals（当前阶段已完成）**
- **同步与缓冲双入口并存**：保留既有同步 `RouterOrchestrator`（PR `#13`）向后兼容；新增持久化缓冲编排器 `BufferedRouterOrchestrator`（PR `#23`），直接实现 `DownstreamIngressPort<IngressEnqueueReceipt>`。
- **四合一 `IngressInbox` 闭环（PR `#19–#23`）**：
  1. **持久化快速落盘与权威定序**：SQLite WAL 同库 `ingress_inbox STRICT` 表 + `AUTOINCREMENT inbox_seq`（不做客户端连续序号重排，零队头阻塞）；
  2. **入站幂等去重**：`UNIQUE(source_event_id)` 同车道/同类别返回 `deduplicated: true`，跨车道/跨类别冲突直接拒收；
  3. **逻辑分车道严格 FIFO + 快慢隔离**：`session:*`（同会话串行）/ `card:*`（同卡串行、多卡并行）/ `schedule:*`（独立定时车道），独立 `fast(4)` 与 `normal(2)` 并发池；
  4. **状态机、围栏与崩溃恢复**：`pending → processing → done | failed`，`expectedAttempts` 防重启脑裂、单条毒丸/抛错隔离脱敏、启动按租约自动回收。
- **确定性路由与 `prompt` 主链路前半段（PR `#15–#17`）**：`RouteResolver` 4 字段防串台核对 + `PromptCategoryHandler`（Fast-Path 免装 Context 直通 Worker / Slow-Path 装 Context 交 Router LLM 意图分流）。

**Non-Goals（当前阶段刻意不做什么）**
- **不做 `TaskCard & CardInbox`（任务卡收件箱）与 `TaskCoordinator / Attempt`**（归下一里程碑，与 `IngressInbox` 共用同一 `holt.db` 实现事务性收发箱）。
- **不实现 HTTP/SSE 控制面服务器、`CommandHandler` 与 `ScheduledWakeHandler`**（控制面后续直接挂在 `BufferedRouterOrchestrator` 上游并消费 `onProcessed` / `onError`）。
- **不接入真实 LLM SDK，也绝不读取或修改 `packages/contracts/src/memory.ts`**。

---

## 三、整体架构与数据流（Architecture & Data Flow）

```mermaid
flowchart LR
  Adapter["@holt/ingress-adapter\nMessageAdaptationGateway"]

  subgraph BufferedEntry["@holt/router · 缓冲入口与安全门禁（PR #10-#13, #23）"]
    Port["DownstreamIngressPort\ndeliver(message)"]
    Freeze["1. Snapshot & Lane Meta\n深冻结 + 预校验"]
    Guards["2. IngressGuard Pipeline\nFail-Fast / Fail-Closed（零写库）"]
    CheckHandler["3. Handler Check\n核验 category 已注册（零写库）"]
  end

  subgraph IngressInboxLayer["IngressInbox & 分车道调度引擎（PR #19-#22）"]
    SQLiteInbox[("SQLite WAL\ningress_inbox STRICT\nAUTOINCREMENT inbox_seq\nUNIQUE source_event_id")]
    Receipt["2ms 返回冻结回执\nIngressEnqueueReceipt"]
    FastPool["Fast Pool (default 4)\ncard:* / command"]
    NormalPool["Normal Pool (default 2)\nsession:* / schedule:*"]
  end

  subgraph PromptChain["@holt/router · 路由解析与 Prompt 前半段（PR #15-#17）"]
    PH["PromptCategoryHandler"]
    RR["RouteResolver\n4 字段核对 RouteTable × TaskLedger"]
    FastSteer["Fast-Path Steer\n免装 Context 直通 Worker"]
    SlowCtx["Slow-Path Context\nContextAssembler"]
    SlowLlm["RouterIntentLlmPort\nquick_chat / dispatch_task / steer_task"]
    Gate["LLM Steer 双闸门\n预冻结 Map + 实时 Ledger 5 项复核"]
  end

  Adapter --> Port
  Port --> Freeze --> Guards --> CheckHandler
  CheckHandler -->|"通过全部门禁后入箱"| SQLiteInbox
  SQLiteInbox -->|"同步返回"| Receipt
  SQLiteInbox -->|"双反连接队头 claimNext"| FastPool
  SQLiteInbox -->|"双反连接队头 claimNext"| NormalPool
  FastPool -->|"dispatchPersisted"| PH
  NormalPool -->|"dispatchPersisted"| PH
  PH --> RR
  RR -->|"steer_worker"| FastSteer
  RR -->|"needs_llm"| SlowCtx --> SlowLlm
  SlowLlm -->|"steer_task"| Gate --> FastSteer
```

### 3.1 `BufferedRouterOrchestrator.deliver(message)` 与后台消费时序

```mermaid
sequenceDiagram
  participant Caller as 上游网关 / ControlPlane
  participant BRO as BufferedRouterOrchestrator
  participant Guard as Guard Pipeline
  participant Store as SqliteIngressInboxStore
  participant Disp as IngressInboxDispatcher
  participant Handler as CategoryHandler (Prompt/Command)

  Caller->>BRO: deliver(UnifiedIngressMessage)
  BRO->>BRO: snapshotIngressMessage + deriveIngressRoutingMeta
  BRO->>Guard: runGuardPipeline(snapshot)
  alt 校验失败 / 守卫拒绝 / 守卫报错 / 未注册处理器 / 正在停机
    BRO-->>Caller: reject(RouterError)（对 SQLite 零次读写）
  else 全部门禁通过
    BRO->>Store: enqueue(sourceEventId, laneKey, priority, payload)
    Store-->>BRO: { record(inboxSeq), deduplicated }
    BRO-->>Caller: 2ms 返回冻结 IngressEnqueueReceipt
    Note over Disp,Handler: 后台独立微任务/事件循环按快慢双池异步消费
    Disp->>Store: claimNext(priority, excludeLanes)（双反连接队头）
    Store-->>Disp: record(status=processing, attempts=N)
    Disp->>Handler: dispatchPersisted(replayedSnapshot)
    alt 执行成功且返回值安全
      Disp->>Store: markDone(inboxSeq, expectedAttempts=N)
      Disp-->>Caller: detached onProcessed(record, result)
    else 抛错或恶意 thenable/Promise
      Disp->>Store: markFailed(inboxSeq, expectedAttempts=N, "ROUTER_ERROR:HANDLER_FAILED")
      Disp-->>Caller: detached onError(record, sanitizedError, cause)
    end
  end
```

---

## 四、详细设计与接口参考（Reference）

### 4.1 `IngressInbox` 持久化契约与 SQLite 表（PR `#19–#21`）

| 组件 | 文件路径 | 核心职责与关键约束 |
| :--- | :--- | :--- |
| **`IngressInboxStore`** | `packages/contracts/src/ingress-inbox.ts` | 9 个方法：`enqueue`、`getBySeq`、`getBySourceEventId`、`claimNext`、`markDone`、`markFailed`、`recoverProcessing`、`listByLane`、`listPending`；`markDone`/`markFailed` 强制带 `expectedAttempts` 围栏令牌 |
| **`validateIngressInboxEnqueueInput`** | `packages/contracts/src/validators.ts` | 浏览器安全纯 JS 零信任校验 + 深拷贝空原型快照（`MAX_DEPTH=32`、`MAX_NODES=4096`、`MAX_SERIALIZED_CHARS=1_048_576` 精确转义计费、零触发访问器、免疫 `Array.prototype` 污染） |
| **`ingress_inbox` 表 & 迁移 v2** | `packages/bootstrap/src/init-data.ts` | `STRICT` 表：`inbox_seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK(1..MAX_SAFE_INTEGER)`、`UNIQUE(source_event_id)`、NUL-free JSON 对象 `CHECK`；4 索引含 **`UNIQUE idx_inbox_processing_lane ON ingress_inbox(lane_key) WHERE status = 'processing'`**；`BEFORE/AFTER` 写校验触发器 + 老库无损升级检验 |
| **`SqliteIngressInboxStore`** | `packages/state-store/src/ingress-inbox-store.ts` | 挂在 `HoltStateStore.ingressInbox`；写操作统一 `BEGIN IMMEDIATE`；`claimNext` 双反连接确保“同车道无 processing 且无更早 pending”；写前 `toRecord()` 校验防洗白脏行；`lastError` 代理对安全 512 字符截断；`verifySchema()` 词法级防篡改 |

### 4.2 逻辑分车道派生规则（[ingress-lane.ts](../packages/router/src/ingress-lane.ts)，PR `#22`）

所有分段均经 `encodeLaneSegment`（拒绝空串、`\0` 与孤立代理项，再用 `encodeURIComponent` 编码），彻底杜绝分隔符 `:` 注入碰撞：

| 消息类型（`category`） | 判定条件 | 派生 `laneKey` | `priority` | 幂等键 `sourceEventId` |
| :--- | :--- | :--- | :---: | :--- |
| `prompt` | `envelope.anchor.explicitTaskId` 存在且合法 | `card:<explicitTaskId>` | **`fast`** | `prompt:<channel>:<messageId>` |
| `prompt` | 无显式任务锚点（全局对话） | `session:<channel>:<conversationKey>` | `normal` | `prompt:<channel>:<messageId>` |
| `command` | 带合法 `command.taskId`（`steer`/`stop`/`reassign`/`archive`） | `card:<taskId>` | **`fast`** | `command:<channel>:<correlationId>` |
| `command` | 无 `taskId`（仅允许 `new_session` / `status`） | `session:<channel>:<conversationKey>` | **`fast`** | `command:<channel>:<correlationId>` |
| `scheduled_wake` | 全部定时唤醒 | `schedule:<wake.triggerId>` | `normal` | `wake:<wake.wakeId>` |

### 4.3 调度引擎与缓冲编排器 API（PR `#22–#23`）

- **`IngressInboxDispatcher<TResult>`**（[ingress-inbox-dispatcher.ts](../packages/router/src/ingress-inbox-dispatcher.ts)）：
  - 状态机：`idle` → `starting` → `running` → `stopping` → `stopped`（或存储故障立即同步切入 `faulted`）；
  - 双独立并发池：`maxFastConcurrency`（默认 `4`）与 `maxNormalConcurrency`（默认 `2`），单轮每池预算 `POOL_CLAIM_BUDGET = 16`，连续微任务超 `32` 自动 `setImmediate` 让出事件循环；
  - 崩溃恢复：`start()` 按 `recoverOnStart`（默认 `true`）、`recoveryOlderThanMs`（默认 `0`，单实例独享启动立即全回收；多实例部署须传正租约窗口）与 `maxAttempts`（默认 `3`）回收 `processing` 行；
  - 外部阻塞唤醒：存在空槽但无本机可领任务且库中有 `pending` 时开启 `externalPollIntervalMs`（默认 `50ms`）低频轮询，按 `drain()` 等待者数量动态 `.ref()`/`.unref()`。
- **`BufferedRouterOrchestrator<TResult>`**（[buffered-orchestrator.ts](../packages/router/src/buffered-orchestrator.ts)）：
  - 直接实现 `DownstreamIngressPort<IngressEnqueueReceipt>`；
  - 构造期校验配置，将外部传入的 `IngressGuardRegistry` / `RouterHandlerRegistry` 与处理器函数克隆捕获进 ECMAScript `#private` 字段；
  - `registerGuard` / `unregisterGuard` / `registerHandler` / `unregisterHandler` 仅允许在 `idle` 态调用，启动后冻结（抛 `INBOX_NOT_ACCEPTING`）；
  - `deliver(message)` 强制先快照、验状态、跑守卫、查处理器，全部通过才调用 `enqueue()`；5 条拒绝路径保证对存储 **0 次调用**。

### 4.4 既有入口骨架、`RouteResolver` 与 `PromptCategoryHandler`（PR `#10–#17`）

- **入口骨架三件套**：`IngressGuardRegistry`（`Map` 可插拔守卫管线，共享 `guard-eval.ts` 纯净原生 Promise 防护）、`RouterHandlerRegistry<TResult>`（`Map` 分类处理器注册表）、同步 `RouterOrchestrator<TResult>`（保留向后兼容）。
- **`RouteResolver`**（[route-resolver.ts](../packages/router/src/route-resolver.ts)）：`resolvePrompt` / `bindSession` / `bindWorkerTask` / `clearTaskBinding` / `unbindRoute` / `pruneExpired`；仅认 SQLite `task_ledger` 逻辑权威态（仅 `running` 直通，4 字段强一致核对优先于终态修复，`sticky_dm` 读写双侧多任务保护与过期长程任务保活）。
- **`PromptCategoryHandler`**（[prompt-handler.ts](../packages/router/src/prompt-handler.ts)）：命中运行中 `worker_task` 免装 Context 直通 `WorkerSteerPort`；显式不可用 `#taskId` 直接拒绝不吞成新聊；其余组装 `AssembledContext` 调 `RouterIntentLlmPort` 分流 `quick_chat` / `dispatch_task` / `steer_task`（预冻结授权 `Map` + 实时账本 5 项复核双闸门）。

### 4.5 分层错误体系与错误码参考（[errors.ts](../packages/router/src/errors.ts)）

| 子类 | 错误码（`code`） | `phase` | 专属字段 / `cause` | 典型触发场景 | 建议上游处理 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `RouterDispatchError` | `INVALID_CONFIG` | `"config"` | 可选 `cause` | 构造参数、守卫/处理器/调度器/解析器配置非法、伪造注册表或代理对象 | 启动期 Fail-Fast（`500`） |
| `RouterDispatchError` | `DUPLICATE_GUARD` | `"config"` | `details: [canonicalName]` | 重复注册同名守卫（含空白归一化碰撞） | 启动期 Fail-Fast（`500`） |
| `RouterDispatchError` | `DUPLICATE_HANDLER` | `"config"` | `category` | 重复注册同一 `IngressCategory` 处理器 | 启动期 Fail-Fast（`500`） |
| `RouterDispatchError` | `INVALID_MESSAGE` | `"ingress"` | 可选 `category` / `correlationId` / `details` / `cause` | 非普通对象、缺必填字段、`(category, source)` 不匹配、非法路由分段或超限载荷 | `400 Bad Request` |
| `RouterGuardError` | `GUARD_DENIED` | `"guard"` | `guardName`、`guardCode`、`reason` | 安全守卫明确返回 `{ allow: false, code, reason }` | `401` / `403` / `429` |
| `RouterGuardError` | `GUARD_ERROR` | `"guard"` | `guardName`、`cause`（无 `guardCode`/`reason`） | 守卫抛错/拒绝、非法裁决、伪造/恶意 Promise 或原型污染 | `503 Service Unavailable` |
| `RouterDispatchError` | `INBOX_NOT_ACCEPTING` | `"enqueue"` | 可选 `category` / `correlationId` | 编排器/调度器处于 `stopping` / `stopped` / `faulted` 时投递，或启动后修改守卫/处理器 | `503 Service Unavailable` |
| `RouterDispatchError` | `INBOX_ENQUEUE_FAILED` | `"enqueue"` | `category`、`correlationId`、`cause` | SQLite 写入失败、`source_event_id` 跨车道/跨类别冲突或底层存储异常 | `500` / `503`（可重试） |
| `RouterDispatchError` | `UNSUPPORTED_CATEGORY` | `"dispatch"` | `category`、`correlationId` | 守卫放行后对应 `category` 尚未注册业务处理器 | `501 Not Implemented` |
| `RouterDispatchError` | `HANDLER_FAILED` | `"handler"` | `category`、`correlationId`（**刻意不带 `cause`**） | 处理器抛错/拒绝、端口返回畸形 DTO、或恶意 `then`/Promise 返回值（落盘固定码 `ROUTER_ERROR:HANDLER_FAILED`） | `500` / `502`（固定脱敏文案） |

---

## 五、备选方案与设计取舍（Alternatives Considered & Trade-Offs）

| 决策点 | 采纳方案 | 放弃的备选方案 | 放弃原因与取舍 |
| :--- | :--- | :--- | :--- |
| **入站消息定序方式** | SQLite `AUTOINCREMENT inbox_seq` 生成服务端权威到达序 + `source_event_id` 幂等去重 | 客户端维护连续递增序号 `1,2,3`，服务端缓存缺号等待补齐 | 一旦中间某条消息因网络或校验丢失，客户端连续序号重排会造成整条会话“队头阻塞”永久卡死；服务端自增序号 + 发送端等 2ms 回执串行发下一条，既保序又永不卡死 |
| **快慢车道并发控制** | 独立 `fast(4)` 与 `normal(2)` 两个并发池 + 每池每轮最多领 16 条 + 微任务让出 | 单一共享并发上限，只靠 SQL `ORDER BY priority` 排优先级 | 共享池被 2 个耗时 10 秒的慢速大模型请求占满后，后来的急停指令哪怕排 SQL 第 1 位也必须干等；物理拆分并发槽位才能真正做到快慢隔离 |
| **崩溃重启防脑裂覆盖** | `markDone`/`markFailed` 强制校验 `expectedAttempts` 围栏令牌（CAS） | 仅按 `WHERE inbox_seq = ? AND status = 'processing'` 更新 | 挂起后突然苏醒的旧 Worker 若直接按 `inbox_seq` 完结，会误覆盖新 Worker 刚重领的第 2 次执行；`expectedAttempts` 让旧执行自然失效 |
| **安全守卫与落盘顺序** | 先校验、先跑守卫、先验处理器，全部通过后再写 SQLite `ingress_inbox` | 先无脑落盘 `ingress_inbox`，后台消费时再跑鉴权与校验 | 先落盘会让未鉴权扫描和非法请求填满持久化队列、制造毒丸消息并白耗后台重试槽位；前置拦截确保入箱数据 100% 干净 |
| **存储引擎选择** | 复用同一个 `holt.db` SQLite WAL 库 + `BEGIN IMMEDIATE` 写事务 | 单独引入 Redis / RabbitMQ 或拆第二个 SQLite 文件 | 同库为下一阶段 `IngressInbox → CardInbox` 的单事务 Transactional Inbox 铺平道路，同时坚持 Holt 本地零外部中间件依赖 |
| **`RouteResolver` 与 Fast-Path Context** | `RouteResolver` 保持纯确定性；命中运行中 `worker_task` 免装全量 Context 直接发增量 `SteerMsg`；`scheduled_wake` 暂不查路由表 | 把 LLM/Context 揉进 `RouteResolver`，或所有命中都重装全量 Context | 拆轻后供多链路复用；Codex/AGY/Pi 本地持有完整会话，重灌全量 Context 既慢又污染；定时唤醒跳过路由表防插队污染代码任务 |

---

## 六、安全与横切关注点（Security & Cross-Cutting Concerns）

| 威胁 / 隐患 | 防御机制 | 回归测试位置 |
| :--- | :--- | :--- |
| **毒丸消息写入收件箱 / 停机竞态漏写** | `BufferedRouterOrchestrator.deliver` 在 5 条拒绝路径（含 `stop()` 在途 `stopping` 状态）全部拦在 `enqueue()` 之前，经全方法插桩间谍实证对存储 **0 次调用** | `buffered-orchestrator.test.ts` |
| **SQLite `json_valid` NUL 截断与手工篡改表结构** | 表 `CHECK` 与 `BEFORE/AFTER` 触发器双侧验 `instr(..., char(0)) = 0`；`verifySchema()` 采用 SQLite 词法分析器精确核对 `BINARY` 排序、`AUTOINCREMENT` 与部分唯一索引 `WHERE status = 'processing'`；写前先 `toRecord()` 验坏行 | `bootstrap.test.ts`、`ingress-inbox-store.test.ts` |
| **车道分隔符注入与跨会话串车** | `encodeLaneSegment` 拒绝空串/NUL/孤立代理项并做 `encodeURIComponent` 编码；SQLite 唯一部分索引 `idx_inbox_processing_lane` + 双反连接从存储与调度双层锁死同车道串行 | `ingress-lane.test.ts`、`ingress-inbox-store.test.ts` |
| **启动后篡改注册表、处理器或调度器原型** | `BufferedRouterOrchestrator` 构造期验证 `WeakSet` 构造品牌与精确原型，将守卫/处理器条目与 `handler.handle` 一次性克隆捕获进 ECMAScript `#private` 字段，并通过捕获的 `Reflect.apply` / `Map.prototype` / `IngressInboxDispatcher.prototype` 方法调用 | `buffered-orchestrator.test.ts` |
| **恶意 thenable、伪造 Promise 与错误堆栈密钥泄漏** | `promise-safety.ts` + `guard-eval.ts` 仅允许纯净原生 Promise 进入异步等待，拒绝非 Promise thenable 与伪造/子类 Promise 并安全静默其拒绝（不泄漏 `unhandledRejection` 且不永久篡改调用方对象）；落盘 `last_error` 与 `onError` 仅暴露白名单安全码 `ROUTER_ERROR:HANDLER_FAILED` | `guard-registry.test.ts`、`ingress-inbox-dispatcher.test.ts`、`buffered-orchestrator.test.ts` |
| **错路由与 LLM 幻觉跨会话投递** | `RouteResolver` 4 字段强一致核对 + `sticky_dm` 读写双侧多任务保护；`PromptCategoryHandler` 预冻结授权 `Map` + 实时账本 5 项复核双闸门 | `route-resolver.test.ts`、`prompt-handler.test.ts` |

> **显式威胁模型边界（Explicit Threat-Model Boundary）**：本模块抵御不可信外部输入、LLM 幻觉/提示词注入、畸形或恶意回调返回值以及常规对象/原型篡改。若攻击者已具备 Node.js 同进程任意代码执行（RCE）能力，并冻结一个带不可配置自有恶意 `constructor` getter 的已拒绝 Promise（ECMA-262 27.2.5.4 规范边界）或全局篡改 V8 内建原型/挂载 `v8.promiseHooks.onInit` 冻结共享原型，则属于进程完整性失守范畴，不在应用层无限堆砌运行时防御。

---

## 七、实操指南（How-To Recipes）

### 7.1 推荐生产模式：使用 `BufferedRouterOrchestrator` + SQLite `IngressInbox`（PR `#19–#23`）

```ts
import { initDataDir } from "@holt/bootstrap";
import { createDefaultMessageAdaptationGateway } from "@holt/ingress-adapter";
import { HoltStateStore } from "@holt/state-store";
import {
  BufferedRouterOrchestrator,
  PromptCategoryHandler,
  RouteResolver,
  type PromptChainResult,
  type RouterIntentLlmPort,
  type WorkerSteerPort,
} from "@holt/router";
import type { ContextAssembler } from "@holt/contracts";

// 1) 初始化数据目录与 SQLite WAL（含迁移 v2 ingress_inbox 表）
const { paths } = initDataDir("./data");
const store = HoltStateStore.open(paths.dbFile);

// 2) 组装确定性路由解析器与 Prompt 处理器
const routeResolver = new RouteResolver({
  routeTable: store.routes,
  taskLedger: store.tasks,
});

declare const contextAssembler: ContextAssembler;
declare const intentLlm: RouterIntentLlmPort;
declare const workerSteer: WorkerSteerPort;

const promptHandler = new PromptCategoryHandler({
  routeResolver,
  taskLedger: store.tasks,
  contextAssembler,
  intentLlm,
  workerSteer,
});

// 3) 组装缓冲编排器（先守卫后落盘，后台快慢双池异步消费）
const router = new BufferedRouterOrchestrator<PromptChainResult>({
  store: store.ingressInbox,
  maxFastConcurrency: 4,
  maxNormalConcurrency: 2,
  handlers: [promptHandler],
  onProcessed(record, result) {
    console.log("[inbox:done]", record.inboxSeq, record.laneKey, result.kind);
  },
  onError(record, sanitizedError) {
    console.error("[inbox:failed]", record.inboxSeq, record.laneKey, sanitizedError);
  },
});

// 可在 start() 之前按需挂载公网鉴权/白名单守卫（本地默认零守卫）
// router.registerGuard("auth", (msg) => ...);

// 4) 启动恢复崩溃遗留任务并开始消费
const recovered = await router.start();
console.log("[inbox:recovered]", recovered);

// 5) 接入统一入站适配网关：2ms 落盘立刻拿到冻结回执
const gateway = createDefaultMessageAdaptationGateway(router);
const { downstreamResult: receipt } = await gateway.ingest({
  source: "feishu_prompt",
  payload: { messageId: "m-101", openId: "u-1", chatId: "dm-1", text: "帮我重构 router 并补齐单测" },
});
// receipt => { accepted: true, inboxSeq: 1, laneKey: "session:feishu:dm-1", priority: "normal", status: "pending", deduplicated: false }

// 6) 优雅停机（关闭新准入并等待所有在途任务落盘完结）
await router.drain();
await router.stop();
store.close();
```

### 7.2 轻量同步模式（保留兼容）：`RouterOrchestrator`

```ts
import { createDefaultMessageAdaptationGateway } from "@holt/ingress-adapter";
import { RouterOrchestrator, isRouterGuardError, isRouterError } from "@holt/router";

const router = new RouterOrchestrator<string>();
router.registerGuard("sender-whitelist", (msg) => {
  const senderId = msg.category === "command" ? msg.senderId : msg.envelope.senderId;
  return senderId === "u-owner"
    ? { allow: true }
    : { allow: false, code: "FORBIDDEN_SENDER", reason: "Sender is not authorized" };
});
router.registerHandler({
  category: "prompt",
  async handle(msg) { return `ok:${msg.envelope.messageId}`; },
});

const gateway = createDefaultMessageAdaptationGateway(router);
try {
  await gateway.ingest({ source: "web_prompt", payload: { messageId: "m-1", text: "hello" } });
} catch (err) {
  if (isRouterGuardError(err)) console.warn("[router:guard]", err.code, err.guardName);
  else if (isRouterError(err)) console.error(`[router:${err.phase}]`, err.code);
}
```

---

## 八、验证矩阵、回滚策略与决策记录（Testing, Rollback & ADR）

### 8.1 自动化验证覆盖（全量零 `t.mock`）

| 测试套件 | 所属包 | 用例数 | 核心覆盖场景 |
| :--- | :---: | :---: | :--- |
| [ingress-inbox.test.ts](../packages/contracts/src/ingress-inbox.test.ts) | `@holt/contracts` | 19 | 全部入箱字段校验、空原型克隆与重校验、精确转义 1 MiB 限额、深度/节点上限、Proxy/getter 零触发、`Array.prototype` setter/toJSON 污染免疫 |
| [bootstrap.test.ts](../packages/bootstrap/src/bootstrap.test.ts)（`ingress_inbox` 子集） | `@holt/bootstrap` | +10 | `STRICT` 表与 `AUTOINCREMENT` 永不复用、表约束与纯触发器双路径拦截 NUL 截断 JSON、安全整数上下界、Phase 0 老库原地升级迁移 v2 与脏存量行拒绝 |
| [ingress-inbox-store.test.ts](../packages/state-store/src/ingress-inbox-store.test.ts) | `@holt/state-store` | 12 | 真实 SQLite WAL 幂等去重与跨车道冲突拒绝、双反连接严格队头 FIFO、`expectedAttempts` 防脑裂、512 字符代理对安全截断、`recoverProcessing` 租约与防死循环、词法级 `verifySchema()` 防篡改 |
| [contracts.test.ts](../packages/router/src/contracts.test.ts) | `@holt/router` | 5 | 全部 10 个错误码（含 `enqueue` 阶段）、`RouterGuardError` 字段隔离、冻结 `details`、revoked Proxy 安全谓词 |
| [guard-registry.test.ts](../packages/router/src/guard-registry.test.ts) | `@holt/router` | 12 | 同步/异步/对象守卫、并发快照隔离、`fn.call` 阴影、重入覆盖、`Object.prototype.details` / `.then` 污染、循环 Proxy 与非 Promise thenable |
| [handler-registry.test.ts](../packages/router/src/handler-registry.test.ts) | `@holt/router` | 7 | 三分类普通对象与 `#private` 类实例、先形状后查重、revoked Proxy、插入序快照、编译期类型收窄 |
| [orchestrator.test.ts](../packages/router/src/orchestrator.test.ts) | `@holt/router` | 12 | 同步编排器构造/配置/先守卫后查表/防篡改与有状态 `then` 返回值脱敏 `HANDLER_FAILED` |
| [ports.test.ts](../packages/router/src/ports.test.ts) | `@holt/router` | 1 | `ports.js` 运行时零值导出 + 预构造变量 `@ts-expect-error` 边界收窄 |
| [route-resolver.test.ts](../packages/router/src/route-resolver.test.ts) | `@holt/router` | 25 | 真实 SQLite 6 状态×显式/隐式矩阵、4 字段漂移、快照防覆盖自愈、`sticky_dm` 多任务保护与长程任务保活裁剪 |
| [prompt-handler.test.ts](../packages/router/src/prompt-handler.test.ts) | `@holt/router` | 35 | Fast-Path 绕过 Context/LLM、显式拒绝、5 类 `needs_llm`、深冻结 `envelope`、预冻结授权 `Map` + 实时账本 5 项复核与真实 SQLite E2E |
| [ingress-lane.test.ts](../packages/router/src/ingress-lane.test.ts) | `@holt/router` | 8 | 全 3 类消息×显式/全局锚点车道与优先级派生、`encodeURIComponent` 防 `:` 注入、深冻结快照、超限与非法字符拦截 |
| [ingress-inbox-dispatcher.test.ts](../packages/router/src/ingress-inbox-dispatcher.test.ts) | `@holt/router` | 21 | 同车道 FIFO 与多车道并发、快慢双池防阻塞、微任务让出、外部进程占车道轮询与 `drain()`、崩溃恢复与租约、单条毒丸/抛错隔离、存储故障同步 `fault()`、观察者防死锁 |
| [buffered-orchestrator.test.ts](../packages/router/src/buffered-orchestrator.test.ts) | `@holt/router` | 14 | 全 5 条拒绝路径零库操作实证、`stopping` 态停机竞态、跨库重启恢复脱敏、真实 `PromptCategoryHandler + RouteResolver + SQLite` 端到端、`#private`/原型不可变/注册表克隆/处理器锁定、恶意 Promise 静默与 `AbortSignal` 确定性清理 |
| **合计** | **全仓库** | **357** | 其中 `@holt/router` **140 项**、本次 `IngressInbox` 新增 **84 项**；`npm run typecheck && npm test` 实测 **357 passed, 0 failed** |

### 8.2 回滚方案（Rollback Plan）
- PR `#19–#24` 完全以 1 Commit = 1 PR 线性堆叠，未改动既有同步 `RouterOrchestrator`、`RouteResolver`、`PromptCategoryHandler` 及 Phase 0 五张业务表的结构与逻辑。
- 如需回滚 `IngressInbox`，按逆序 `git revert` `#24` → `#23` → `#22` → `#21` → `#20` → `#19` 即可无损还原；若本地开发库已执行迁移 v2，仅需删除 `ingress_inbox` 表与 `schema_migrations` 中 `version = 2` 行，零业务数据损失。

### 8.3 决策记录与待决风险（ADR & Known TODOs）
- **ADR-001（2026-12-21）**：抽象基类 `RouterError` + `RouterGuardError` / `RouterDispatchError` 双子类，构造期自动推导 `phase`，兼顾统一捕获与可观测排障。
- **ADR-002（2026-12-21）**：`IngressGuardRegistry` 默认空表、`RouterHandlerRegistry` 基于 `Map` 动态注册，实现本地零登录与公网可插拔鉴权解耦。
- **ADR-003（2026-12-21）**：`HANDLER_FAILED` 在编排器边界剥离 `cause` 并输出固定脱敏文案。
- **ADR-004（2026-12-22）**：拆轻 `RouteResolver` 为纯确定性 SQLite 路由服务；Fast-Path `steer_worker` 不重装全量 Context（仅发增量 `SteerMsg`），`router_session` 续聊仍装 Context 走前台 LLM；`scheduled_wake` 暂不查路由表。
- **ADR-005（2026-12-22）**：在 `RouterIntentDecision`（`dispatch_task`）中引入按任务内容分型的 `taskKind`、`acceptanceCriteria`、`expectedHorizon`，为后续可插拔 `TaskProfileRegistry` 与 `TaskCoordinator` 预留契约边界。
- **ADR-006（2026-12-26）**：采用服务端 SQLite `AUTOINCREMENT inbox_seq` 权威定序 + `UNIQUE(source_event_id)` 幂等去重，放弃客户端连续序号重排缓冲，彻底消除中途丢消息导致的队头阻塞。
- **ADR-007（2026-12-26）**：逻辑分车道（`card:*` / `session:*` / `schedule:*`）配合 SQLite 部分唯一索引 + 双反连接队头 SQL + 独立 `fast(4)`/`normal(2)` 双并发池，实现同车道严格串行、跨车道并行与快慢隔离。
- **ADR-008（2026-12-26）**：新增 `BufferedRouterOrchestrator` 强制「先校验与安全守卫、后落盘返回回执、后台异步消费」；同步 `RouterOrchestrator` 保留向后兼容。

> [!WARNING]
> **显式待办与已知演进点（`TODO(card-inbox-and-disambiguation)`）**
> 1. **路由演进**：下一里程碑将在 `IngressInbox` 下游落地 `TaskCard & CardInbox`（任务卡元数据 + 卡收件箱）与 `CardRouter`（点卡显式直投 / 确定性硬匹配免 LLM + Router LLM 降权输出透明回执与多候选点选），取代“直接绑定易失 Worker 实例”的初版路由假设。
> 2. **LLM 消歧评测**：接入真实前台 Router LLM 后，需补充消歧评测集（Eval）量化误判率，并通过前端“候选点选 + 撤回/改投”形成闭环。

---

**导航**：上一篇：[05-09 · PR #5–#9 `@holt/ingress-adapter`](./05-09-pr5-pr9-ingress-adapter.md) ｜ 总索引：[docs/README.md](./README.md) ｜ 下一篇：*待后续 `TaskCard & CardInbox` / `ControlPlane` PR 追加*
