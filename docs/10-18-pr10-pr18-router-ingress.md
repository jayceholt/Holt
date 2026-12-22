# 10-18 · PR #10–#18：Router 入口骨架、路由解析与 Prompt 主链路前半段（`@holt/router`）

> **文档规范依据**：融合 **Google Software Engineering Design Doc**（Context / Goals & Non-Goals / Architecture / Alternatives & Trade-offs / Cross-Cutting Security / Testing & Rollback）、**Diátaxis 四象限分离原则**（Explanation / Reference / How-To）与 **Stripe API Reference 风格**（代码驱动零虚构签名、完整错误码矩阵、可直接复制运行的实战片段）。

| 元信息 | 内容 |
| :--- | :--- |
| **对应 PR 范围** | [#10](https://github.com/jayceholt/Holt/pull/10)–[#18](https://github.com/jayceholt/Holt/pull/18)（1 Commit = 1 PR，共 9 个堆叠 PR） |
| **所属模块** | `@holt/router`（[packages/router](../packages/router/)） |
| **上下游边界** | 上游：`@holt/ingress-adapter`（经 `DownstreamIngressPort<TResult>` 投递）；依赖端口：`RouteTableStore`、`TaskLedgerStore`、`ContextAssembler`、`RouterIntentLlmPort`、`WorkerSteerPort`；后续下游：`TaskCoordinator`、`CommandHandler`、`ScheduledWakeHandler` |
| **核心契约依赖** | 运行时仅依赖 `@holt/contracts` 与 `@holt/ingress-adapter`（零第三方运行时依赖）；`devDependencies` 仅用于真实 SQLite 集成测试（`@holt/state-store`、`@holt/bootstrap`） |
| **状态 / 风险** | 待人工 Review & 合并（PR `#10–#18` 全部 OPEN）· 中风险（97 项模块单测 / 全仓 273 项全绿，含真实 SQLite WAL 端到端验证，零 `t.mock`） |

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
| [#18](https://github.com/jayceholt/Holt/pull/18) | `...7-prompt-handler` ← `docs/router-route-prompt-chain` | *本 PR* | 将模块设计文档按序号范围增量演进为 `10-18-pr10-pr18-router-ingress.md` 并同步更新 [packages/router/README.md](../packages/router/README.md) | 与 PR `#10–#17` 全部符号、错误码、状态矩阵、安全防线、TODO 风险点与 97 项模块单测逐项对齐 |

---

## 二、背景与边界（Context, Goals & Non-Goals）

### 2.1 问题陈述（Problem Statement）
`@holt/ingress-adapter` 已将多端 Prompt（Web / 飞书）、显式任务控制指令与定时唤醒收敛为强类型三分类判别联合 `UnifiedIngressMessage`，通过 `DownstreamIngressPort.deliver(message)` 投递给 Router。

Router 在进入具体业务执行（派发后台 Worker、执行命令、触发主动唤醒）之前，需要依次解决两层核心架构问题：
1. **入口编排骨架（PR `#10–#14`）**：兼顾本地无登录开发（默认零守卫开销）与公网部署（随时挂载鉴权/白名单/限流钩子），不写死消息分类分支，并兼顾外层统一捕获（`RouterError`）与日志排障清晰度（子类 + `phase` + 处理器异常脱敏）。
2. **共享路由解析与 `prompt` 主链路前半段（PR `#15–#18`）**：
   - 把**纯确定性路由查表与防串台核对**下沉为轻量的 `RouteResolver`（供 `prompt` 与后续 `command` 链路复用），绝不与 LLM、ContextAssembler 或 Worker 进程耦合；
   - 根治多 Agent 场景下最致命的**跨任务上下文污染**（死任务漂移、`RouteEntry × TaskLedger` 错绑、单聊多活跃任务串台、LLM 幻觉跨会话 `taskId`）；
   - 平衡**长程任务保活**与**短私聊窗口防污染**，同时在 `RouterIntentLlmPort` 输出契约中预留**按任务内容分型（`taskKind` / `acceptanceCriteria` / `expectedHorizon`）**的扩展位。

### 2.2 目标与非目标（Goals & Non-Goals）

**Goals（当前阶段已完成）**
- **入口 5 步管线（`RouterOrchestrator`）**：最小 3 字段兜底校验 → 锁定路由元数据 → `IngressGuardRegistry`（先鉴权后查表）→ `RouterHandlerRegistry`（按类强收窄）→ 脱敏执行边界。
- **确定性路由守门人（`RouteResolver`）**：复用 `@holt/contracts` 的 `resolveFastPathRoute`，补齐 `TaskLedgerStore` 4 字段强一致核对、仅 `running` 态直通、快照防覆盖脏路由自愈、读写双侧 `sticky_dm` 多任务防污染、过期 DM 长程任务候选保留与受保护裁剪。
- **`prompt` 链路前半段编排（`PromptCategoryHandler`）**：
  - 命中运行中 `worker_task` → **免装 Context** 直接投递增量 `SteerMsg`（因为 Codex CLI / AGY / Pi 均在本地维护各自完整上下文）；
  - 命中显式不可用 `#taskId` → 明确拒绝不吞成新聊；
  - 其余（初聊 / `/new` / `router_session` 续聊 / `waiting_approval` 延迟 / 多任务 DM / 过期长程 DM）→ 携带 `activeTaskSummaries` 组装 `AssembledContext` → 调 `RouterIntentLlmPort` 分流 `quick_chat` / `dispatch_task` / `steer_task`（双闸门二次鉴权）。

**Non-Goals（当前阶段刻意不做什么）**
- **不做真实任务落盘与 Worker 拉起**：`dispatch_task` 输出结构化任务规格（含内容类型与验收标准），真实 `TaskCoordinator` 落盘 `task_ledger` 与 Agent Harness 启动 Worker 归下一里程碑。
- **不实现 `command` 与 `scheduled_wake` 处理器**：`command` 后续复用本阶段 `RouteResolver`；`scheduled_wake` 按决策暂不查路由表。
- **不接入真实 LLM SDK 或 `packages/contracts/src/memory.ts`**：通过 `ContextAssembler`、`RouterIntentLlmPort`、`WorkerSteerPort` 端口完全隔离。

---

## 三、整体架构与数据流（Architecture & Data Flow）

```mermaid
flowchart LR
  Adapter["@holt/ingress-adapter\nMessageAdaptationGateway"]

  subgraph EntrySkeleton["@holt/router · 入口骨架（PR #10-#13）"]
    Port["DownstreamIngressPort\ndeliver(message)"]
    Sanity["1. Minimal Sanity Check\n仅验 category / source / correlationId"]
    Guards["2. IngressGuardRegistry\nMap 守卫管线 · Fail-Fast / Fail-Closed"]
    Handlers["3. RouterHandlerRegistry\n按类强收窄查表 · 异常脱敏"]
  end

  subgraph PromptChain["@holt/router · 路由解析与 Prompt 前半段（PR #15-#17）"]
    PH["PromptCategoryHandler\n(category: prompt)"]
    RR["RouteResolver\n查 RouteTableStore\n4 字段核对 TaskLedgerStore"]
    FastSteer["Fast-Path Steer\n免装 Context 直接发增量 SteerMsg"]
    Reject["Explicit Reject\n不吞成新聊"]
    SlowCtx["Slow-Path Context\nContextAssembler\n携带 activeTaskSummaries"]
    SlowLlm["RouterIntentLlmPort\nquick_chat / dispatch_task / steer_task"]
    Gate["LLM Steer 双闸门\n预冻结 Map + 实时 Ledger 5 项复核"]
  end

  subgraph ExternalPorts["外接端口与持久化"]
    SQLite["@holt/state-store\nSQLite RouteTable & TaskLedger"]
    WorkerPort["WorkerSteerPort\n(未来接 TaskCoordinator / Harness)"]
    CtxPort["ContextAssembler\n(未来接 Skill & Memory)"]
    LlmPort["Foreground Router LLM"]
  end

  Adapter --> Port
  Port --> Sanity
  Sanity --> Guards
  Guards --> Handlers
  Handlers --> PH
  PH --> RR
  RR <--> SQLite
  RR -->|"steer_worker (running)"| FastSteer
  RR -->|"explicit_task_unavailable"| Reject
  RR -->|"needs_llm"| SlowCtx
  FastSteer --> WorkerPort
  SlowCtx <--> CtxPort
  SlowCtx --> SlowLlm
  SlowLlm <--> LlmPort
  SlowLlm -->|"steer_task"| Gate
  Gate --> WorkerPort
```

### 3.1 `PromptCategoryHandler.handle(message)` 执行时序

```mermaid
sequenceDiagram
  participant RO as RouterOrchestrator
  participant PH as PromptCategoryHandler
  participant RR as RouteResolver
  participant CA as ContextAssembler
  participant LLM as RouterIntentLlmPort
  participant TL as TaskLedgerStore
  participant WS as WorkerSteerPort

  RO->>PH: handle(UnifiedPromptMessage)
  PH->>RR: resolvePrompt(envelope)
  alt 命中 running Worker（Fast-Path）
    RR-->>PH: steer_worker(decision)
    Note over PH: 零 ContextAssembler · 零 LLM · 零 TaskLedger 复查
    PH->>WS: steer(frozen SteerMsg)
    WS-->>PH: WorkerSteerReceipt
    PH-->>RO: steered_worker / steer_rejected(worker_declined)
  else 显式 #taskId 不可用
    RR-->>PH: explicit_task_unavailable
    PH-->>RO: explicit_task_unavailable（零下游调用）
  else needs_llm（初聊 / /new / 续聊 / waiting_approval / 多任务或过期 DM）
    RR-->>PH: needs_llm(mode, reason, activeTasks)
    PH->>PH: 同步冻结 pre-LLM 授权候选 Map
    PH->>CA: assemble(foreground_router, sessionId, activeTaskSummaries)
    CA-->>PH: AssembledContext（严格零信任解码）
    PH->>LLM: decide(deep-frozen envelope, detached route, context)
    LLM-->>PH: quick_chat / dispatch_task / steer_task
    alt quick_chat 或 dispatch_task
      PH-->>RO: quick_chat / dispatch_task（含 taskKind & acceptanceCriteria）
    else steer_task（LLM 消歧指向运行中任务）
      PH->>PH: 闸门 1：候选 Map 精确大小写命中 & running（未命中零查账本）
      PH->>TL: 闸门 2：实时 get(taskId) 5 项一致性复核
      alt 复核通过
        PH->>WS: steer(frozen SteerMsg)
        WS-->>PH: WorkerSteerReceipt
        PH-->>RO: steered_worker(llm_slow) / steer_rejected(worker_declined)
      else 任意未授权或竞态漂移
        PH-->>RO: steer_rejected(target_unavailable)（不回显非法 taskId）
      end
    end
  end
```

---

## 四、详细设计与接口参考（Reference）

### 4.1 入口契约与边界端口（[types.ts](../packages/router/src/types.ts) & [ports.ts](../packages/router/src/ports.ts)）

| 类型 / 接口 | 所属文件 | 职责与关键字段 |
| :--- | :---: | :--- |
| `IngressMessageByCategory` / `RouterCategoryHandler<TCategory, TResult>` | `types.ts` | 三分类消息精确映射与强类型处理器协议（`strictFunctionTypes` 收窄） |
| `GuardVerdict` / `IngressGuardFn` / `IngressGuard` | `types.ts` | 安全守卫协议（函数或带自有 `check` 方法对象，返回 `{ allow: true }` 或 `{ allow: false, code, reason }`） |
| `ActiveTaskStatus` / `ActiveTask` | `ports.ts` | 逻辑活跃态严格限定 `"queued" \| "running" \| "waiting_approval"`（排除终态） |
| `PromptRouteOutcome` | `ports.ts` | 三分支判别联合：`steer_worker` / `needs_llm`（`new_session` \| `unmatched` \| `resume_session` + `activeTasks`）/ `explicit_task_unavailable` |
| `RouteDiagnosticEvent` | `ports.ts` | 结构化诊断事件：`stale_route_repaired`、`route_ledger_mismatch`、`sticky_dm_ambiguous_multi_task`（不含 Prompt 正文或上下文） |
| `WorkerSteerPort` & `WorkerSteerReceipt` | `ports.ts` | 异步增量投递端口 `steer(Readonly<SteerMsg>)`；`accepted: true` 严格禁止带 `reason`（`reason?: never`），`accepted: false` 必带 `reason` |
| `RouterIntentLlmPort` & `RouterIntentDecision` | `ports.ts` | 前台意图识别端口 `decide({ envelope, route, context })`；输出 `quick_chat`、`steer_task`（`interruptCurrentTool?: never`）或 `dispatch_task`（含 `taskKind`、`goal`、`constraints`、`acceptanceCriteria`、`expectedHorizon: "short" \| "long"`、`preferredEngine?`） |
| `PromptChainResult` | `ports.ts` | 五分支最终结果：`quick_chat`、`dispatch_task`、`steered_worker`、`steer_rejected`（`worker_declined` \| `target_unavailable`）、`explicit_task_unavailable` |
| `SessionBinding` | `ports.ts` | 路由写入契约：`permanent_session` / `permanent_thread` 禁传 `stickyUntil`；`sticky_dm` 必传未来过期时间 `stickyUntil` |

### 4.2 核心运行时类 API

#### 1) 入口骨架三件套（PR `#11–#13`）
- **`IngressGuardRegistry`**（[guard-registry.ts](../packages/router/src/guard-registry.ts)）：`register` / `unregister` / `has` / `listNames` / `evaluate`；基于 `Map`、`trim()` 归一、`Reflect.apply` 保留 `this`、冻结并发快照、严格校验裁决、`util.types.isPromise` + `Object.prototype.then` Fail-Closed。
- **`RouterHandlerRegistry<TResult>`**（[handler-registry.ts](../packages/router/src/handler-registry.ts)）：`register` / `get<TCategory>` / `has` / `unregister` / `listCategories`；支持普通对象与 `#private` 类实例、先形状后查重、返回冻结快照。
- **`RouterOrchestrator<TResult>`**（[orchestrator.ts](../packages/router/src/orchestrator.ts)）：实现 `DownstreamIngressPort<TResult>`；构造期严格校验配置与注册表真伪；`deliver(message)` 按「最小 3 字段校验 → 锁定元数据 → Guard 守卫 → 实时查表 → Handler 脱敏执行 + `assertSafeResult`」5 步顺序执行。

#### 2) `RouteResolver`（[route-resolver.ts](../packages/router/src/route-resolver.ts)，PR `#16`）
| 方法 | 行为说明 | 关键约束 |
| :--- | :--- | :--- |
| `resolvePrompt(envelope)` | 单次读取 `now()`，按 `/new` → 显式 `#taskId` → 隐式锚点优先级解析并核对 `TaskLedgerStore` | 同步确定性；4 字段校验早于终态修复；诊断回调异常全隔离 |
| `bindSession(binding)` | 创建/更新 `router_session` 绑定 | `sticky_dm` 须 `stickyUntil > now`；禁止覆写仍含活跃任务的受保护 DM 会话 |
| `bindWorkerTask(routeKey, taskId)` | 将已存在活跃路由绑定到活跃任务 | 核对 4 字段一致；`sticky_dm` 若会话活跃任务 `>1` 自动降级为 `router_session` 并发歧义诊断 |
| `clearTaskBinding(sessionId, taskId)` | 幂等解除指定会话下指向该 `taskId` 的全部 `worker_task` 指针 | 保留 `stickyUntil` 与其他绑定，重复调用返回 `0` |
| `unbindRoute(routeKey)` | 精确删除单条路由记录 | 不级联删除 `task_ledger` |
| `pruneExpired()` | 清理过期 `sticky_dm` 行 | 自动计算仍含活跃任务的过期 DM 最早 `stickyUntil` 作为严格 `<` 截断上限，保护长程任务上下文 |

**`RouteResolver` 逻辑状态解析矩阵（仅认 `task_ledger`，不直接探测物理进程）**

| `TaskLedgerStore` 状态 | 隐式路由命中（`client_session`/`thread`/`reply`/`sticky_dm`） | 显式 `#taskId` / `/steer #taskId` |
| :--- | :--- | :--- |
| `running`（4 字段一致） | 单活跃任务直通 `steer_worker`；`sticky_dm` 且活跃任务 `>1` 退回 `needs_llm`（`sticky_dm_ambiguous_multi_task`） | 直接 `steer_worker`（绕过 DM 多任务歧义） |
| `queued` / `waiting_approval`（4 字段一致） | `needs_llm / resume_session`（`task_not_running` + `activeTasks`） | `needs_llm / resume_session`（`task_not_running` + `explicitTaskId` + `activeTasks`） |
| `done` / `failed` / `cancelled`（4 字段一致） | 快照重读无变更则降级为 `router_session` + 发 `stale_route_repaired` + 返 `needs_llm` | `explicit_task_unavailable`（`terminal`），永不吞成新聊 |
| 任务缺失 | 快照重读无变更则降级自愈 + 发 `stale_route_repaired` + 返 `needs_llm` | `explicit_task_unavailable`（`not_found`） |
| 任意 4 字段漂移或未绑定 | 发 `route_ledger_mismatch` + 返 `needs_llm / unmatched / binding_mismatch`（**不覆写脏路由**） | 发 `route_ledger_mismatch` + 返 `explicit_task_unavailable`（`binding_mismatch`） |

#### 3) `PromptCategoryHandler`（[prompt-handler.ts](../packages/router/src/prompt-handler.ts)，PR `#17`）
- 构造参数 `PromptCategoryHandlerOptions`：必填 `routeResolver`、`taskLedger`、`contextAssembler`、`intentLlm`、`workerSteer`；可选 `createSessionId`（默认 `randomUUID`）、`createSteerId`（默认 `randomUUID`）、`now`（默认 `Date.now`）、`extractRecallKeywords`（默认 Unicode 分词去重截前 8 词）、`interruptCurrentTool`（默认 `false`，**仅受信任配置可控制**）。
- 实现 `RouterCategoryHandler<"prompt", PromptChainResult>`，无跨请求状态，可直接注册进 `RouterOrchestrator`。

### 4.3 分层错误体系与错误码参考（[errors.ts](../packages/router/src/errors.ts)）

| 子类 | 错误码（`code`） | `phase` | 专属字段 / `cause` | 典型触发场景 | 建议上游处理 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `RouterDispatchError` | `INVALID_CONFIG` | `"config"` | 可选 `cause` | 构造参数、守卫/处理器/解析器配置非法、代理对象或受保护 DM 覆写拒绝 | 启动期 Fail-Fast（`500`） |
| `RouterDispatchError` | `DUPLICATE_GUARD` | `"config"` | `details: [canonicalName]` | 重复注册同名守卫（含空白归一化碰撞） | 启动期 Fail-Fast（`500`） |
| `RouterDispatchError` | `DUPLICATE_HANDLER` | `"config"` | `category` | 重复注册同一 `IngressCategory` 处理器 | 启动期 Fail-Fast（`500`） |
| `RouterDispatchError` | `INVALID_MESSAGE` | `"ingress"` | 可选 `category` / `correlationId` / `cause` | 非普通对象、缺自有 `category`/`source`/`correlationId`、`(category, source)` 不匹配 | `400 Bad Request` |
| `RouterGuardError` | `GUARD_DENIED` | `"guard"` | `guardName`、`guardCode`、`reason` | 安全守卫明确返回 `{ allow: false, code, reason }` | `401` / `403` / `429` |
| `RouterGuardError` | `GUARD_ERROR` | `"guard"` | `guardName`、`cause`（无 `guardCode`/`reason`） | 守卫抛错/拒绝、非法裁决、伪造 `RouterGuardError`、或 `Object.prototype.then` 污染 | `503 Service Unavailable` |
| `RouterDispatchError` | `UNSUPPORTED_CATEGORY` | `"dispatch"` | `category`、`correlationId` | 守卫放行后对应 `category` 尚未注册业务处理器 | `501 Not Implemented` |
| `RouterDispatchError` | `HANDLER_FAILED` | `"handler"` | `category`、`correlationId`（**刻意不带 `cause`**） | 处理器抛错/拒绝、端口返回畸形 DTO、传输异常或恶意 `then` 返回值 | `500` / `502`（固定脱敏文案） |

---

## 五、备选方案与设计取舍（Alternatives Considered & Trade-Offs）

| 决策点 | 采纳方案 | 放弃的备选方案 | 放弃原因与取舍 |
| :--- | :--- | :--- | :--- |
| **`RouteResolver` 职责范围** | 保持为纯确定性路由服务（只依赖 `RouteTableStore` + `TaskLedgerStore`），编排交由 `PromptCategoryHandler` | 让 `RouteResolver` 直接调用 ContextAssembler、Router LLM 与 Worker | 避免把 `RouteResolver` 做成上帝对象；拆轻后 `prompt` 与后续 `command` 链路可直接共享同一个零 LLM 依赖的路由服务 |
| **Fast-Path 命中 `worker_task` 是否装 Context** | **不装全量 Context**，仅转发增量 `SteerMsg`；命中 `router_session`（无活跃 Worker）时仍装 Context 交前台 LLM | 所有路由命中都统一重跑 `ContextAssembler` | `Codex CLI`、`AGY`、`Pi` 在各自本地进程/会话文件维护完整执行上下文，重灌全量系统提示词既毁掉 Fast-Path 延迟优势又污染 Worker 上下文；SQLite 摘要账本仅用于崩溃重建与跨机 `reassign` |
| **Task 逻辑态 vs Worker 物理态** | 路由层仅认 SQLite `task_ledger` 逻辑权威态（仅 `running` 直通，`waiting_approval` 退前台 LLM）；投递层校验物理存活 | 查路由时同步 ping 远程 Worker 进程 | 路由查表必须是本地毫秒级纯确定性操作，不能被网络抖动拖垮；且 `waiting_approval` 期间用户普通消息不适合盲目灌入挂起 Worker |
| **长程任务与 `sticky_dm` 过期** | `permanent_session` / `permanent_thread` 永不过期；`sticky_dm` 保持短窗口，过期后保留仍活跃长程任务进入 `activeTaskSummaries` 交前台 LLM 消歧，`pruneExpired` 同步保护 | ① 把 `sticky_dm` 设成 24 小时超长 TTL；② 过期直接丢弃长程任务 | 超长 DM TTL 会导致无关闲聊污染长程代码任务，直接丢弃又会让长程任务失联；短窗口 + 过窗保留活跃候选给前台 LLM 兼顾两者 |
| **按任务内容分型与验收标准落点** | 落在 `RouterIntentDecision`（`dispatch_task` 带 `taskKind`、`acceptanceCriteria`、`expectedHorizon`），后续由 `TaskProfileRegistry` 消费 | 把业务任务类型和验收标准塞进 `IngressCategory` 或 `RouteResolver` | 传输层分类（`prompt/command/scheduled_wake`）与业务任务画像解耦；路由层只关心生命周期与一致性，任务分型与差异化验收完全开闭扩展 |
| **`scheduled_wake` 是否查路由表** | 现阶段明确不查路由表 | 所有链路一律先走 `RouteResolver` | 定时主动唤醒是系统独立事件，盲目查当前聊天路由容易串台注入到用户正在执行的代码任务中 |
| **`HANDLER_FAILED` 是否保留 `cause`** | 编排器边界剥离 `cause` + 固定安全文案 | 在 `RouterDispatchError` 透传下游 `cause` | 防止下游 LLM/工具/DB 异常携带密钥或伪造 `RouterGuardError` 经日志序列化泄漏；内部详情应由处理器内经 `@holt/core` `secret-guard` 脱敏落盘 |

---

## 六、安全与横切关注点（Security & Cross-Cutting Concerns）

| 威胁 / 隐患 | 防御机制 | 回归测试位置 |
| :--- | :--- | :--- |
| **错路由导致跨任务上下文污染（3 道硬防线）** | ① 写入+读取双侧：`sticky_dm` 会话活跃任务 `>1` 时禁止绑定/直通 `worker_task`；② 读取侧：`RouteResolver` 强制校验 `taskId`/`sessionId`/`nodeId`/`engine` 4 字段全一致（优先于终态修复），漂移即 Fail-Closed 并发 `route_ledger_mismatch`；③ 投递侧：`SteerMsg` 携带完整目标标识且回执强校验 `steerId`/`taskId`/`nodeId` 一致性 | `route-resolver.test.ts`、`prompt-handler.test.ts` |
| **LLM 幻觉跨会话 `taskId` 或存在性探测（Existence Oracle）** | `PromptCategoryHandler` 在首个 `await` 前冻结 `RouteResolver` 授权候选 `Map`；LLM 返回 `steer_task` 须先精确大小写命中该 `Map` 且为 `running`（未命中**零调用 `taskLedger.get`**），通过后再做实时 `taskLedger.get` 5 项二次核验；所有越权/失联/竞态统一返回脱敏 `target_unavailable`，绝不回显未授权 `taskId` | `prompt-handler.test.ts` |
| **LLM 篡改上下文或强制中断正在运行的工具** | 向 `intentLlm.decide` 传入深冻结 `detachEnvelope()` 与独立快照副本；`RouterIntentDecision` 明确禁止 `interruptCurrentTool`（`interruptCurrentTool?: never` + 闭集键校验），中断策略仅由受信任配置控制 | `ports.test.ts`、`prompt-handler.test.ts` |
| **未鉴权探测已注册类别（Registration Probing）** | `RouterOrchestrator.deliver` 强制先执行 `guards.evaluate()` 再查 `handlers.get()`，守卫拒绝或故障零触发查表；入口锁定元数据免疫守卫篡改 | `orchestrator.test.ts` |
| **原型链污染、代理陷阱与恶意 `then` 返回值** | 全链路使用空原型错误选项、`readOwnDataProperty` 零触发访问器、`!types.isProxy` 拒代理配置/DTO/数组、`util.types.isPromise` + `Object.prototype.then` Fail-Closed、以及 `assertSafeResult` 拦截有状态/代理 `then` 返回值 | `contracts.test.ts`、`guard-registry.test.ts`、`handler-registry.test.ts`、`orchestrator.test.ts`、`route-resolver.test.ts`、`prompt-handler.test.ts` |

> **安全边界假设（Explicit Threat-Model Boundary）**：本模块抵御不可信外部输入、LLM 幻觉/提示词注入与已存在的全局原型污染。若攻击者已在 Node.js 进程内拥有 RCE 能力并在异步挂起窗口注入“单次触发自销毁”的 `Object.prototype.then` getter，属于 V8 进程完整性失守，不在应用层防御范围内；同时并发写入场景下，当前 `RouteTableStore` 契约无原子 CAS，`RouteResolver` 已通过重读快照比较做尽最大努力防护，最终物理隔离仍需下游 Worker Harness 核验 `SteerMsg.taskId`。

---

## 七、实操指南（How-To Recipes）

### 7.1 本地无登录模式：零守卫直接对接 `@holt/ingress-adapter`

```ts
import { createDefaultMessageAdaptationGateway } from "@holt/ingress-adapter";
import { RouterOrchestrator } from "@holt/router";

const router = new RouterOrchestrator<{ accepted: boolean; summary: string }>();

router.registerHandler({
  category: "prompt",
  async handle(msg) {
    return { accepted: true, summary: `prompt:${msg.envelope.messageId}` };
  },
});

const gateway = createDefaultMessageAdaptationGateway(router);
await gateway.ingest({
  source: "web_prompt",
  payload: { messageId: "m-1", text: "帮我检查今天日志" },
});
```

### 7.2 公网云服务器模式：按需注册登录鉴权 / 白名单 / 只读守卫

```ts
import { RouterOrchestrator, isRouterGuardError, isRouterError } from "@holt/router";

const router = new RouterOrchestrator<string>();
const allowedSenders = new Set(["u-owner"]);

router.registerGuard("sender-whitelist", (msg) => {
  const senderId = msg.category === "command" ? msg.senderId : msg.envelope.senderId;
  return allowedSenders.has(senderId)
    ? { allow: true }
    : { allow: false, code: "FORBIDDEN_SENDER", reason: "Sender is not authorized" };
});

try {
  await router.deliver(unifiedMessage);
} catch (err) {
  if (isRouterGuardError(err)) {
    if (err.code === "GUARD_DENIED") {
      console.warn("[router:guard_denied]", err.guardName, err.guardCode, err.correlationId);
    } else {
      console.error("[router:guard_error]", err.guardName, err.correlationId, err.cause);
    }
  } else if (isRouterError(err)) {
    console.error(`[router:${err.phase}]`, err.code, err.category, err.correlationId);
  }
}
```

### 7.3 端到端装配：SQLite `HoltStateStore` + `RouteResolver` + `PromptCategoryHandler` + `RouterOrchestrator`

```ts
import { createDefaultMessageAdaptationGateway } from "@holt/ingress-adapter";
import { HoltStateStore } from "@holt/state-store";
import {
  PromptCategoryHandler,
  RouteResolver,
  RouterOrchestrator,
  type PromptChainResult,
  type RouterIntentLlmPort,
  type WorkerSteerPort,
} from "@holt/router";
import type { ContextAssembler } from "@holt/contracts";

const store = HoltStateStore.open("./data/holt.db");

// 1) 纯确定性路由解析器（可同时被后续 CommandHandler 复用）
const routeResolver = new RouteResolver({
  routeTable: store.routes,
  taskLedger: store.tasks,
  onDiagnostic(event) {
    console.warn("[router:diagnostic]", event.type, event.routeKey, event.taskId);
  },
});

// 2) 注入外接端口组装 PromptCategoryHandler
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

// 3) 注册到 RouterOrchestrator 并挂接 @holt/ingress-adapter
const router = new RouterOrchestrator<PromptChainResult>({
  handlers: [promptHandler],
});
const gateway = createDefaultMessageAdaptationGateway(router);

const { downstreamResult } = await gateway.ingest({
  source: "feishu_prompt",
  payload: { messageId: "m-9", openId: "u-1", chatId: "dm-1", text: "重构 router 并补齐单测" },
});
// downstreamResult.kind => "steered_worker" | "quick_chat" | "dispatch_task" | "steer_rejected" | "explicit_task_unavailable"
```

---

## 八、验证矩阵、回滚策略与决策记录（Testing, Rollback & ADR）

### 8.1 自动化验证覆盖（全量零 `t.mock`）

| 测试套件 | 用例数 | 核心覆盖场景 |
| :--- | :---: | :--- |
| [contracts.test.ts](../packages/router/src/contracts.test.ts) | 5 | `RouterDispatchError` 6 错误码与 `phase`、`RouterGuardError` 字段隔离、冻结 `details` / `cause`、revoked Proxy 安全谓词、空原型 `extractMessageMetadata`、编译期 `@ts-expect-error` |
| [guard-registry.test.ts](../packages/router/src/guard-registry.test.ts) | 12 | 同步/异步/对象守卫与 `this` 绑定、空白归一与 `"__proto__"`、并发快照隔离、`fn.call` 阴影、描述符重入、`Object.prototype.details` / `.then` 污染、循环 Proxy 与非 Promise thenable |
| [handler-registry.test.ts](../packages/router/src/handler-registry.test.ts) | 7 | 三分类普通对象与 `#private` 类实例、先形状后查重、getter 单读、对象与可调用 revoked Proxy、插入序快照、原型污染、编译期消息收窄 |
| [orchestrator.test.ts](../packages/router/src/orchestrator.test.ts) | 12 | 配置/共享引用/数组构造、伪造注册表与 Proxy 隐藏数组、4 组 `(category, source)` 零读载荷直通、先守卫后查表、动态增删与防篡改、falsy/`undefined` 返回值、有状态与代理 `then` 返回值全脱敏 `HANDLER_FAILED` |
| [ports.test.ts](../packages/router/src/ports.test.ts) | 1 | `ports.js` 运行时零值导出验证 + 预构造变量 `@ts-expect-error`（`accepted: true` 禁带 `reason`、`steer_task` 禁带 `interruptCurrentTool`、`SessionBinding` TTL 约束与五分支穷尽收窄） |
| [route-resolver.test.ts](../packages/router/src/route-resolver.test.ts) | 25 | 基于真实 SQLite `HoltStateStore` 跑通全部 6 状态+缺失×显式/隐式矩阵、`/new` 最高优先级、4 字段漂移先于终态校验（含无 `findByActiveTaskId` 场景）、全 4 类锚点快照防覆盖自愈、`sticky_dm` 读写双侧多任务保护、过期 DM 长程任务保活与 SQLite 严格 `<` 保护性裁剪、诊断故障隔离、Proxy/getter 构造拒绝 |
| [prompt-handler.test.ts](../packages/router/src/prompt-handler.test.ts) | 35 | Fast-Path 绕过 Context/LLM 与 `accepted: true/false` 回执、显式拒绝零调用、5 类 `needs_llm` 场景与深冻结 `envelope` 隔离、Unicode 召回词去重截断、LLM `steer_task` 预冻结授权 Map 与 6 类实时竞态、跨会话/大小写/非 `running` 零账本查询拦截、畸形 DTO 经 `RouterOrchestrator` 转 `HANDLER_FAILED`、以及真实 SQLite `RouteResolver + PromptCategoryHandler + RouterOrchestrator` 全链路 E2E |
| **合计（`@holt/router`）** | **97** | 全仓库 `npm run typecheck` + `npm test` 实测 **273 passed, 0 failed** |

### 8.2 回滚方案（Rollback Plan）
- `@holt/router` 全量改动均隔离在独立工作区包内，未修改 `@holt/contracts`、`@holt/state-store`、`@holt/ingress-adapter`、`@holt/web-mvp` 任何源码或 SQLite Schema。
- 回滚只需按逆序 `git revert` PR `#18` → `#17` → `#16` → `#15`（或整包回滚至 `#10`），零数据迁移风险。

### 8.3 决策记录与待决风险（ADR & Known TODOs）
- **ADR-001（2026-12-21）**：抽象基类 `RouterError` + `RouterGuardError` / `RouterDispatchError` 双子类，构造期自动推导 `phase`，兼顾统一捕获与可观测排障。
- **ADR-002（2026-12-21）**：`IngressGuardRegistry` 默认空表、`RouterHandlerRegistry` 基于 `Map` 动态注册，实现本地零登录与公网可插拔鉴权解耦。
- **ADR-003（2026-12-21）**：`HANDLER_FAILED` 在编排器边界剥离 `cause` 并输出固定脱敏文案。
- **ADR-004（2026-12-22）**：拆轻 `RouteResolver` 为纯确定性 SQLite 路由服务；Fast-Path `steer_worker` 不重装全量 Context（仅发增量 `SteerMsg`），`router_session` 续聊仍装 Context 走前台 LLM；`scheduled_wake` 暂不查路由表。
- **ADR-005（2026-12-22）**：在 `RouterIntentDecision`（`dispatch_task`）中引入按任务内容分型的 `taskKind`、`acceptanceCriteria`、`expectedHorizon`，为下一阶段可插拔 `TaskProfileRegistry` 与 `TaskCoordinator` 预留契约边界。

> [!WARNING]
> **显式待办与已知潜在坑（`TODO(router-llm-disambiguation)`）**
> 当前方案在 `sticky_dm` 过期长程任务恢复、以及单聊多活跃任务场景下，将“归属已有活跃任务/老会话（`steer_task`）还是开启新会话/新任务（`quick_chat` / `dispatch_task`）”交由前台 Router LLM 依据 `activeTaskSummaries` 进行意图消歧。
> **潜在风险**：即使对人类而言，跨时间间隔的口语追问也存在天然语义歧义，Router LLM 仍可能出现“误把新话题判成旧任务”或“误把追问判成新会话”的分类错误（虽已通过 `PromptCategoryHandler` 的预冻结授权 `Map` + 实时账本 5 项复核封死了越权跨会话投递，但**同一会话内是否该复用会话/任务**的语义准确度仍待实测验证）。
> **后续跟进**：在接入真实 Router LLM 后，需补充专门的消歧评测集（Eval），并对低置信度 `steer_task` 评估是否引入「先向用户发一句确认卡片 / 快捷按钮」的二次确认闭环。

---

**导航**：上一篇：[05-09 · PR #5–#9 `@holt/ingress-adapter`](./05-09-pr5-pr9-ingress-adapter.md) ｜ 总索引：[docs/README.md](./README.md) ｜ 下一篇：*待后续 `TaskCoordinator` / `CommandHandler` PR 追加*
