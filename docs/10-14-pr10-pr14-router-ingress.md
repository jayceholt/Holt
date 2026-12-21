# 10-14 · PR #10–#14：Router 入口编排骨架与安全守卫扩展层（`@holt/router`）

> **文档规范依据**：融合 **Google Software Engineering Design Doc**（Context / Goals & Non-Goals / Architecture / Alternatives & Trade-offs / Cross-Cutting Security / Testing & Rollback）、**Diátaxis 四象限分离原则**（Explanation / Reference / How-To）与 **Stripe API Reference 风格**（代码驱动零虚构签名、完整错误码矩阵、可直接复制运行的场景示例）。

| 元信息 | 内容 |
| :--- | :--- |
| **对应 PR 范围** | [#10](https://github.com/jayceholt/Holt/pull/10)–[#14](https://github.com/jayceholt/Holt/pull/14)（1 Commit = 1 PR，共 5 个堆叠 PR） |
| **所属模块** | `@holt/router`（[packages/router](../packages/router/)） |
| **上下游边界** | 上游：`@holt/ingress-adapter`（经 `DownstreamIngressPort<TResult>` 投递）；下游：可插拔 `RouterCategoryHandler`（后续逐条接入 `prompt` / `command` / `scheduled_wake` 业务链路） |
| **核心契约依赖** | `@holt/ingress-adapter`（`DownstreamIngressPort`、`IngressCategory`、`UnifiedIngressMessage`、`isPlainRecord`、`isNonEmptyText`、`readOwnDataProperty`）；零第三方运行时依赖 |
| **状态 / 风险** | 待人工 Review & 合并（PR `#10–#14` 全部 OPEN）· 中风险（36 项模块对抗单测 / 全仓 212 项全绿，零 mock） |

---

## 一、PR 演进映射（按开发顺序逐 PR 追踪）

| PR | 分支（Base ← Head） | Commit | 核心交付 | 独立审查记录（`gpt-6.3-astra high`） |
| :---: | :--- | :---: | :--- | :--- |
| [#10](https://github.com/jayceholt/Holt/pull/10) | `main` ← `feat/router-1-contracts` | `3837636` | 建包脚手架、入口契约（[types.ts](../packages/router/src/types.ts)）、抽象基类 `RouterError` 与 `RouterGuardError` / `RouterDispatchError` 分层异常（[errors.ts](../packages/router/src/errors.ts)）及 5 项单测 | 初审抓出 3 项 Medium 隐患（ES2023 `GUARD_ERROR` 写入自有 `undefined` 属性、`isRouterGuardError` 判别联合收窄不足、`extractMessageMetadata` 原型污染），全部修复并补回归测试 |
| [#11](https://github.com/jayceholt/Holt/pull/11) | `...1-contracts` ← `feat/router-2-guard-registry` | `91b007f` | [IngressGuardRegistry](../packages/router/src/guard-registry.ts)（基于 `Map` 的可插拔守卫注册表、同步/异步 Fail-Fast + Fail-Closed 管线、快照隔离）及 12 项对抗单测 | 多轮对抗审计抓出 6 项深层隐患（`fn.call` 阴影劫持、描述符陷阱重入覆盖、`Object.prototype.details` 污染、原型遍历循环 Proxy 死循环、stateful `then` 二次读取、`Object.prototype.then` 翻转拒绝），改用 `Reflect.apply`、`nullOptions` 与 `util.types.isPromise` 全部收敛 |
| [#12](https://github.com/jayceholt/Holt/pull/12) | `...2-guard-registry` ← `feat/router-3-handler-registry` | `27f85e7` | [RouterHandlerRegistry](../packages/router/src/handler-registry.ts)（基于 `Map` 的分类处理器注册表、按类别泛型类型收窄、支持普通对象与 `#private` 类实例）及 7 项单测 | 初审抓出 1 项 Low 隐患（可调用撤销 Proxy 绕过 `Array.isArray` 丢失 `cause`），修复并主动同步空原型错误选项防御 |
| [#13](https://github.com/jayceholt/Holt/pull/13) | `...3-handler-registry` ← `feat/router-4-orchestrator` | `4c104fb` | [RouterOrchestrator](../packages/router/src/orchestrator.ts) 实现 `DownstreamIngressPort<TResult>`，串联 5 步入口编排、最小兜底校验、授权先于查表与处理器异常脱敏边界及 12 项对抗单测 | 两轮深度对抗审计抓出 7 项隐患（Proxy 抛伪造 `RouterDispatchError` 逃逸、伪造注册表/覆写方法绕过 `instanceof`、Proxy 包装数组 `.length` 隐藏守卫、处理器返回有状态/代理 `then` 对象绕过 `catch` 泄漏密钥、测试误用 `t.mock`），全部修复并补零 mock 回归单测 |
| [#14](https://github.com/jayceholt/Holt/pull/14) | `...4-orchestrator` ← `docs/router-ingress-skeleton` | *本 PR* | 沉淀模块设计文档（本文档）与 [packages/router/README.md](../packages/router/README.md) Diátaxis 入口 | 与全部公开接口、错误码、执行时序及 36 项模块单测逐项对齐 |

---

## 二、背景与边界（Context, Goals & Non-Goals）

### 2.1 问题陈述（Problem Statement）
`@holt/ingress-adapter` 已将多端 Prompt（Web / 飞书）、显式任务控制指令与定时唤醒收敛为强类型三分类判别联合 `UnifiedIngressMessage`，通过 `DownstreamIngressPort.deliver(message)` 向下游投递。

在进入具体业务链路（路由查表、意图识别、Context 组装、Task 派发）之前，Router 入口层必须先解决三个横切架构问题：
1. **部署形态兼容（本地零登录 vs 公网强鉴权）**：本地开发与单机部署阶段没有登录态，不能强行引入鉴权负担；但未来部署到公网云服务器后，必须能在统一入口无缝挂载登录校验、用户白名单、限流、只读模式与危险指令拦截，而不改动上游适配层或下游业务链路。
2. **业务链路开闭扩展**：当前有 `prompt` / `command` / `scheduled_wake` 三条链路，后续可能新增事件类型；入口编排器不应写死 `switch` 分支，而应通过注册表按需插拔。
3. **统一异常捕获与清晰排障日志的平衡**：外层网关需要单一基类（`RouterError`）做统一错误拦截，但运维排查日志时又必须一眼区分“被哪个安全守卫拒绝”“守卫自身故障”“消息结构非法”“类别未注册”还是“业务处理器崩溃”，且绝不能把下游密钥泄漏给外层。

### 2.2 目标与非目标（Goals & Non-Goals）

**Goals（本阶段骨架解决什么）**
- **零摩擦衔接上游**：`RouterOrchestrator<TResult>` 直接实现 `DownstreamIngressPort<TResult>`，可直接传入 `createDefaultMessageAdaptationGateway(orchestrator)`。
- **最小兜底校验，不重复适配层工作**：仅校验自有数据属性 `category`、匹配的 `source` 与非空 `correlationId`，不重复解析 `envelope` / `command` / `wake` / `receivedAt` 载荷。
- **可插拔安全守卫注册表（`IngressGuardRegistry`）**：默认空表零开销放行；支持同步/异步守卫按注册顺序 Fail-Fast、异常 Fail-Closed，且**强制先鉴权后查路由**，杜绝未认证请求探测内部已注册类别。
- **可插拔分类处理器注册表（`RouterHandlerRegistry`）**：基于 `Map` 实现，提供编译期强类型收窄（`prompt` Handler 绝不可能收到 `UnifiedCommandMessage`），支持普通对象与带 `#private` 字段的类实例。
- **分层异常与脱敏边界**：抽象基类 `RouterError` + `RouterGuardError` / `RouterDispatchError` 子类，自带 `phase` 阶段标签；处理器崩溃统一脱敏为固定文案 `HANDLER_FAILED`（不附 `cause`、不回显原始异常）。

**Non-Goals（本阶段刻意不做什么）**
- **不实现三条业务链路内部逻辑**：`RouteResolver`、`ContextCoordinator`、`ForegroundResponder`、`TaskCoordinator`、`ApprovalGateManager`、`MailboxRelay` 将在后续 PR 逐条作为 `RouterCategoryHandler` 插件接入。
- **不内置默认登录/鉴权实现**：默认守卫表为空；登录态与危险指令规则将在引入账号体系后按需注册进 `IngressGuardRegistry`。
- **不触碰 Memory 契约与持久化**：不读取 `packages/contracts/src/memory.ts`，不直接操作 SQLite。

---

## 三、整体架构与数据流（Architecture & Data Flow）

```mermaid
flowchart LR
  Adapter["@holt/ingress-adapter\nMessageAdaptationGateway"]

  subgraph RouterPkg["@holt/router（Router 入口编排骨架）"]
    Port["DownstreamIngressPort\ndeliver(message)"]
    Sanity["1. Minimal Sanity Check\n仅验 category / source / correlationId"]
    Capture["2. Capture Metadata\n异步前锁定 category & correlationId"]
    Guards["3. IngressGuardRegistry\nMap<string, IngressGuardFn>\n顺序 Fail-Fast · 异常 Fail-Closed"]
    Handlers["4. RouterHandlerRegistry\nMap<IngressCategory, Handler>\n鉴权后实时查表"]
    Boundary["5. Sanitized Execution Boundary\n保留 this/message/TResult\n异常收敛为脱敏 HANDLER_FAILED"]
  end

  subgraph FutureChains["后续逐条接入的业务链路插件"]
    H1["PromptHandler\n(category: prompt)"]
    H2["CommandHandler\n(category: command)"]
    H3["WakeHandler\n(category: scheduled_wake)"]
  end

  Adapter --> Port
  Port --> Sanity
  Sanity --> Capture
  Capture --> Guards
  Guards --> Handlers
  Handlers --> Boundary
  Boundary -.-> H1
  Boundary -.-> H2
  Boundary -.-> H3
```

### 单次 `deliver(message)` 强制 5 步执行时序

```mermaid
sequenceDiagram
  participant GW as IngressAdapter / Caller
  participant RO as RouterOrchestrator
  participant GR as IngressGuardRegistry
  participant HR as RouterHandlerRegistry
  participant HD as CategoryHandler

  GW->>RO: deliver(message)
  RO->>RO: 1. validateEntryMessage(message)（仅查自有 category/source/correlationId）
  alt 非法消息 / 代理陷阱
    RO-->>GW: throw RouterDispatchError("INVALID_MESSAGE")（零触发守卫与查表）
  end
  RO->>RO: 2. 提前锁定 { category, correlationId }
  RO->>GR: 3. await evaluate(message)（冻结快照顺序执行）
  alt 守卫拒绝或故障
    GR-->>RO: throw RouterGuardError("GUARD_DENIED" | "GUARD_ERROR")
    RO-->>GW: 原样透传 RouterGuardError（零触发 handlers.get）
  end
  RO->>HR: 4. get(category)（使用第 2 步锁定的 category 实时查表）
  alt 类别未注册
    RO-->>GW: throw RouterDispatchError("UNSUPPORTED_CATEGORY")
  end
  RO->>HD: 5. await handler.handle(message) + assertSafeResult(result)
  alt 正常返回
    HD-->>RO: result (TResult)
    RO-->>GW: 原样返回 result（含 0 / false / "" / null / undefined）
  else 处理器抛出任意异常或恶意 thenable 返回值
    RO-->>GW: throw RouterDispatchError("HANDLER_FAILED")（固定脱敏文案，无 cause）
  end
```

---

## 四、详细设计与接口参考（Reference）

### 4.1 公开类型契约（[types.ts](../packages/router/src/types.ts)）

| 类型 / 接口 | 职责 | 定义签名 |
| :--- | :--- | :--- |
| `IngressMessageByCategory` | 类别到强类型统一消息的精确映射 | `{ readonly prompt: UnifiedPromptMessage; readonly command: UnifiedCommandMessage; readonly scheduled_wake: UnifiedWakeMessage }` |
| `GuardVerdict` | 安全守卫裁决判别联合 | `{ readonly allow: true } \| { readonly allow: false; readonly code: string; readonly reason: string }` |
| `IngressGuardFn` | 函数形态入站守卫 | `(message: UnifiedIngressMessage) => GuardVerdict \| Promise<GuardVerdict>` |
| `IngressGuard` | 支持裸函数或对象形态守卫 | `IngressGuardFn \| { readonly check: IngressGuardFn }` |
| `RouterCategoryHandler<TCategory, TResult>` | 单类别强类型业务处理器 | `{ readonly category: TCategory; readonly handle: (message: IngressMessageByCategory[TCategory]) => Promise<TResult> }` |
| `AnyRouterCategoryHandler<TResult>` | 三分类处理器的判别联合 | `{ [C in IngressCategory]: RouterCategoryHandler<C, TResult> }[IngressCategory]` |
| `RouterPort<TResult>` | 下游入口端口语义别名 | `DownstreamIngressPort<TResult>` |

### 4.2 核心运行时类 API

#### `IngressGuardRegistry`（[guard-registry.ts](../packages/router/src/guard-registry.ts)）
| 方法 | 行为说明 | 异常语义 |
| :--- | :--- | :--- |
| `register(name: string, guard: IngressGuard): void` | 按 `trim()` 归一化名称（区分大小写，安全支持 `"__proto__"`）；对象守卫仅接受自有数据属性 `check` 并以 `Reflect.apply` 绑定 `this`；校验重复早于探查且写入前二次防重入 | 空名/非法守卫抛 `INVALID_CONFIG`；重名抛 `DUPLICATE_GUARD`（`details: [canonical]`） |
| `unregister(name: string): boolean` | 按归一化名称移除守卫；非法或不存在返回 `false` | 不抛错 |
| `has(name: string): boolean` | 按归一化名称判断是否存在；非法返回 `false` | 不抛错 |
| `listNames(): readonly string[]` | 返回插入顺序的全新冻结快照 | 不抛错 |
| `evaluate(message: UnifiedIngressMessage): Promise<void>` | 同步冻结当前注册表快照并顺序执行；空表或全部 `{ allow: true }` 解析为 `undefined` | 合法拒绝抛 `GUARD_DENIED`；异常/非法裁决/污染 `Object.prototype.then` 抛 `GUARD_ERROR` |

#### `RouterHandlerRegistry<TResult = unknown>`（[handler-registry.ts](../packages/router/src/handler-registry.ts)）
| 方法 | 行为说明 | 异常语义 |
| :--- | :--- | :--- |
| `register(handler: AnyRouterCategoryHandler<TResult>): void` | 校验非空非数组对象、合法精确 `category` 与可调用 `handle`（允许原型链方法与 `#private` 类实例）；先形状后查重，原引用存储 | 非法形状/撤销 Proxy/getter 抛错转 `INVALID_CONFIG`；重复类别抛 `DUPLICATE_HANDLER` |
| `get<TCategory>(category: TCategory)` | 返回收窄为 `RouterCategoryHandler<TCategory, TResult> \| undefined` 的原始引用；非法类别返回 `undefined` | 不抛错 |
| `has(category: IngressCategory): boolean` | 判断类别是否已注册 | 不抛错 |
| `unregister(category: IngressCategory): boolean` | 注销指定类别处理器；不存在或非法返回 `false` | 不抛错 |
| `listCategories(): readonly IngressCategory[]` | 返回插入顺序的全新冻结快照 | 不抛错 |

#### `RouterOrchestrator<TResult = unknown>`（[orchestrator.ts](../packages/router/src/orchestrator.ts)）
| 方法 | 行为说明 | 异常语义 |
| :--- | :--- | :--- |
| `constructor(options?: RouterOrchestratorOptions<TResult>)` | 省略/`undefined` 创建独立空表；传入真实 `IngressGuardRegistry` / `RouterHandlerRegistry` 按引用复用；传入数组则逐项调用 `register` 且不持有外部数组引用 | 非普通对象、访问器、稀疏/非普通/Proxy 数组、伪造注册表、元组长度 `!== 2` 抛 `INVALID_CONFIG`；保留 `DUPLICATE_GUARD` / `DUPLICATE_HANDLER` |
| `registerGuard` / `unregisterGuard` / `listGuards` | 代理操作内部 `IngressGuardRegistry` | 同 `IngressGuardRegistry` |
| `registerHandler` / `unregisterHandler` / `listCategories` | 代理操作内部 `RouterHandlerRegistry` | 同 `RouterHandlerRegistry` |
| `deliver(message: UnifiedIngressMessage): Promise<TResult>` | 按 5 步严格顺序执行（最小校验 → 锁定元数据 → Guard → 实时查表 → Handler 脱敏执行） | 依次抛出 `INVALID_MESSAGE` → `RouterGuardError` → `UNSUPPORTED_CATEGORY` → `HANDLER_FAILED` |

### 4.3 分层错误体系与错误码参考（[errors.ts](../packages/router/src/errors.ts)）

所有异常均继承自抽象基类 `RouterError`（自带 `code`、`phase`、`category?`、`correlationId?`、冻结的 `details: readonly string[]` 与可选 `cause`），并提供安全谓词 `isRouterError(v)` 与 `isRouterGuardError(v)`（返回判别联合 `AnyRouterGuardError`）：

| 子类 | 错误码（`code`） | `phase` | 专属字段 / `cause` | 典型触发场景 | 建议 HTTP / 上游处理 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `RouterDispatchError` | `INVALID_CONFIG` | `"config"` | 可选 `cause` | 构造参数、守卫名/守卫对象、Handler 配置非法或代理探查抛错 | 启动期 Fail-Fast（`500`） |
| `RouterDispatchError` | `DUPLICATE_GUARD` | `"config"` | `details: [canonicalName]` | 重复注册同名守卫（含首尾空白归一化碰撞） | 启动期 Fail-Fast（`500`） |
| `RouterDispatchError` | `DUPLICATE_HANDLER` | `"config"` | `category` | 重复注册同一 `IngressCategory` 处理器 | 启动期 Fail-Fast（`500`） |
| `RouterDispatchError` | `INVALID_MESSAGE` | `"ingress"` | 可选 `category` / `correlationId` / `cause` | 非普通对象、缺自有 `category`/`source`/`correlationId`、`(category, source)` 不匹配 | `400 Bad Request`（协议错误勿重试） |
| `RouterGuardError` | `GUARD_DENIED` | `"guard"` | `guardName`、`guardCode`、`reason`（必有） | 某个安全守卫明确返回 `{ allow: false, code, reason }` | `401` / `403` / `429`（按 `guardCode` 映射） |
| `RouterGuardError` | `GUARD_ERROR` | `"guard"` | `guardName`、`cause`（必有，无 `guardCode`/`reason`） | 守卫抛错/异步拒绝、返回非法裁决、伪造 `RouterGuardError`、或检测到 `Object.prototype.then` 污染 | `503 Service Unavailable`（Fail-Closed，告警排查） |
| `RouterDispatchError` | `UNSUPPORTED_CATEGORY` | `"dispatch"` | `category`、`correlationId` | 守卫放行后对应 `category` 尚未注册业务处理器 | `501 Not Implemented` |
| `RouterDispatchError` | `HANDLER_FAILED` | `"handler"` | `category`、`correlationId`（**刻意不带 `cause`**） | 处理器抛错/异步拒绝、返回恶意 `then` 结果或伪造 `RouterError` | `500` / `502`（固定脱敏文案，由处理器内部经 `secret-guard` 记日志） |

---

## 五、备选方案与设计取舍（Alternatives Considered & Trade-Offs）

| 决策点 | 采纳方案 | 放弃的备选方案 | 放弃原因与取舍 |
| :--- | :--- | :--- | :--- |
| **异常体系粒度** | 抽象基类 `RouterError` + `RouterGuardError` & `RouterDispatchError` 两个子类，配合 `phase` 字段 | 单一扁平 `RouterError` 承载全部错误码 | 兼顾“外层一套 `if (isRouterError(err))` 统一拦截”与“日志/监控按子类和 `phase` 快速定位”，同时在类型层面确保 `guardCode`/`reason` 只在 `GUARD_DENIED` 上存在 |
| **`HANDLER_FAILED` 是否保留 `cause`** | 刻意剥离 `cause`（不保留、不字符串化、不做 `instanceof`），仅输出固定文案 + 路由元数据 | 像 `GUARD_ERROR` 一样保留原始 `cause` | `IngressGuard` 属于受控的轻量基础设施插件，保留 `cause` 利于定位配置/鉴权组件故障；而下游 Handler 会执行任意 LLM/工具/SQL 逻辑，极易抛出含密钥、Token 或伪造 `RouterGuardError` 的异常——在编排器边界彻底剥离 `cause` 可杜绝 `console.error` 序列化泄漏与伪造鉴权错误（内部细节应由 Handler 自身经 `@holt/core` `secret-guard` 脱敏落盘） |
| **入口校验深度** | 仅做 3 字段最小兜底校验（`category` / `source` / `correlationId`） | 在 Router 内重复执行全量 `validateInboundEnvelope` | `@holt/ingress-adapter` 已在出口完成全量契约校验与冻结；Router 重复校验只会制造双份维护成本，而完全不校验又会在绕过网关单测或直接调用时引发运行时 `TypeError`，最小 3 字段校验兼顾解耦与健壮性 |
| **守卫与查表顺序** | 强制 `validateEntryMessage → guards.evaluate → handlers.get` | 先查 `handlers.get` 不存在就提前返回 `UNSUPPORTED_CATEGORY` | 先查表会让未登录/被封禁的攻击者在鉴权前探测出哪些类别已开启（Registration Probing）；授权先于查表彻底消除该信息侧信道，同时支持在异步守卫期间动态生效新注册的 Handler |
| **注册表数据结构** | 两个独立的 `Map` 注册表类（`IngressGuardRegistry` & `RouterHandlerRegistry`） | 在 `RouterOrchestrator` 内直接维护普通对象字典 `{}` 或 `switch` 语句 | `Map` 天然免疫 `"__proto__"` 键名冲突、保序可预测、支持独立组装和按引用共享，未来增减消息类别或挂载公网鉴权无需改动编排器核心代码 |

---

## 六、安全与横切关注点（Security & Cross-Cutting Concerns）

| 威胁 / 隐患 | 防御机制 | 回归测试位置 |
| :--- | :--- | :--- |
| **未鉴权探测已注册类别（Registration Probing）** | `deliver()` 强制先运行 `guards.evaluate()`，守卫拒绝或故障直接抛出且零调用 `handlers.get()` | `orchestrator.test.ts` |
| **守卫执行期间篡改消息路由元数据** | 入口校验后在首个 `await` 前同步锁定 `category` 与 `correlationId`；后续 `handlers.get(category)` 与错误元数据均使用锁定值 | `orchestrator.test.ts` |
| **原型链污染（`Object.prototype.details` / `.then` / `.correlationId`）** | `extractMessageMetadata` 与全部错误构造参数均采用 `Object.create(null)` 空原型对象；守卫管线用 `util.types.isPromise` 避开同步返回值 `await` 并在异步守卫 `await` 前后检测 `Object.hasOwn(Object.prototype, "then")` Fail-Closed；`assertSafeResult` 检查返回值原型链 `then` 描述符 | `contracts.test.ts`、`guard-registry.test.ts`、`handler-registry.test.ts`、`orchestrator.test.ts` |
| **恶意代理、伪造异常与伪造注册表** | 探查外部配置/消息时隔离 `try/catch` 防止代理抛伪造 `RouterDispatchError` 逃逸；构造器用 `!types.isProxy` + 自有 `types.isMap` 内部槽 + 必备方法校验拦截伪造注册表与 `.length` 隐藏守卫的代理数组；守卫对象调用使用 `Reflect.apply` 绕过被篡改的 `fn.call` | `guard-registry.test.ts`、`handler-registry.test.ts`、`orchestrator.test.ts` |
| **重入注册与并发快照竞争** | `IngressGuardRegistry.register` 在规范化后二次复检防描述符陷阱重入覆盖；`evaluate()` 首个 `await` 前拷贝 `[...this.guards.entries()]` 快照 | `guard-registry.test.ts` |
| **处理器返回恶意 `then` 对象绕过 `catch` 泄漏密钥** | `assertSafeResult` 在 `try` 块内检查返回对象原型链（拒绝 `then` 访问器、可调用 `then`、循环原型及 `types.isProxy`），阻止在 `async deliver()` 最终 Promise 解析阶段逃逸 | `orchestrator.test.ts` |

> **安全边界假设（Explicit Threat-Model Boundary）**：本模块可防外部不可信输入与已存在的全局原型污染（同步/异步守卫均 Fail-Closed）。若攻击者已在 Node.js 进程内获得任意代码执行（RCE）并在单个 `async` 守卫挂起窗口注入“单次触发后自销毁”的 `Object.prototype.then` getter，属于 V8 进程完整性已失守，不在应用层运行时防御范围内。

---

## 七、实操指南（How-To Recipes）

### 7.1 本地无登录模式：零守卫直接对接 `@holt/ingress-adapter`

```ts
import { createDefaultMessageAdaptationGateway } from "@holt/ingress-adapter";
import { RouterOrchestrator } from "@holt/router";

interface RouteReceipt {
  readonly accepted: boolean;
  readonly summary: string;
}

// 1) 创建编排器：默认 guards 为空表，本地模式零鉴权开销直接放行
const router = new RouterOrchestrator<RouteReceipt>();

// 2) 按类别注册业务链路 Handler（参数自动收窄为 UnifiedPromptMessage 等）
router.registerHandler({
  category: "prompt",
  async handle(msg) {
    return { accepted: true, summary: `prompt:${msg.envelope.messageId}` };
  },
});

router.registerHandler({
  category: "command",
  async handle(msg) {
    return { accepted: true, summary: `command:${msg.command.op}` };
  },
});

// 3) 直接作为 DownstreamIngressPort 注入适配层网关
const gateway = createDefaultMessageAdaptationGateway(router);

const { downstreamResult } = await gateway.ingest({
  source: "web_prompt",
  payload: { messageId: "m-1", text: "帮我检查今天日志" },
});
// downstreamResult => { accepted: true, summary: "prompt:m-1" }
```

### 7.2 公网云服务器模式：按需注册登录鉴权 / 白名单 / 只读守卫

```ts
import { RouterOrchestrator, isRouterGuardError, isRouterError } from "@holt/router";

const router = new RouterOrchestrator<string>();
const allowedSenders = new Set(["u-owner"]);

// 同步守卫：校验发送者白名单（函数形态）
router.registerGuard("sender-whitelist", (msg) => {
  const senderId = msg.category === "command" ? msg.senderId : msg.envelope.senderId;
  if (!allowedSenders.has(senderId)) {
    return { allow: false, code: "FORBIDDEN_SENDER", reason: "Sender is not authorized" };
  }
  return { allow: true };
});

// 异步守卫：对象形态（this 绑定自动保留）
router.registerGuard("token-session", {
  async check(msg) {
    // 未来可在此查询 Session Store / JWT 签名
    return msg.correlationId.startsWith("anon:")
      ? { allow: false, code: "UNAUTHENTICATED", reason: "Login required" }
      : { allow: true };
  },
});

// 外层统一捕获并按子类 / phase 精确映射状态码与日志
try {
  await router.deliver(unifiedMessage);
} catch (err) {
  if (isRouterGuardError(err)) {
    if (err.code === "GUARD_DENIED") {
      // 精确类型收窄：err.guardCode / err.reason 必为 string
      console.warn("[router:guard_denied]", err.guardName, err.guardCode, err.correlationId);
    } else {
      console.error("[router:guard_error]", err.guardName, err.correlationId, err.cause);
    }
  } else if (isRouterError(err)) {
    console.error(`[router:${err.phase}]`, err.code, err.category, err.correlationId);
  }
}
```

### 7.3 复用独立注册表实现热插拔与测试隔离

```ts
import { IngressGuardRegistry, RouterHandlerRegistry, RouterOrchestrator } from "@holt/router";

const guards = new IngressGuardRegistry();
const handlers = new RouterHandlerRegistry<void>();
const router = new RouterOrchestrator({ guards, handlers });

// 外部注册表与 router 共享引用，可在运行期动态启停只读维护守卫
guards.register("maintenance-readonly", (msg) =>
  msg.category === "command"
    ? { allow: false, code: "READ_ONLY", reason: "Router is in maintenance mode" }
    : { allow: true },
);

// 维护结束一键卸载
guards.unregister("maintenance-readonly");
```

---

## 八、验证矩阵、回滚策略与决策记录（Testing, Rollback & ADR）

### 8.1 自动化验证覆盖（全量零外部 mock 依赖）

| 测试套件 | 用例数 | 核心覆盖场景 |
| :--- | :---: | :--- |
| [contracts.test.ts](../packages/router/src/contracts.test.ts) | 5 | `RouterDispatchError` 全部 6 错误码与 `phase` 映射、`RouterGuardError` 拒绝/异常字段隔离（`Object.hasOwn` 断言）、冻结 `details` 与 `cause` 语义、revoked Proxy 安全谓词、空原型 `extractMessageMetadata` 抗原型污染、编译期 `@ts-expect-error` 类型收窄 |
| [guard-registry.test.ts](../packages/router/src/guard-registry.test.ts) | 12 | 空表/同步/异步/对象守卫顺序执行与 `this` 绑定、空白归一化与 `"__proto__"` 安全、非法守卫零触发 getter、并发执行快照隔离、显式拒绝与各类抛错/伪造拒绝 Fail-Closed、恶意 `fn.call` 阴影、描述符重入注册、`Object.prototype.details` / `.then` 污染、循环原型 Proxy 与非 Promise thenable |
| [handler-registry.test.ts](../packages/router/src/handler-registry.test.ts) | 7 | 三分类普通对象与 `#private` 类实例注册、先形状后查重、非法句柄/类别零污染、getter 精确单读、对象与可调用 revoked Proxy 保留 `cause`、插入序冻结快照、`Object.prototype.details` 污染、编译期类别消息收窄 |
| [orchestrator.test.ts](../packages/router/src/orchestrator.test.ts) | 12 | 缺省/共享引用/数组构造、伪造注册表/覆写方法/Proxy 隐藏数组/伪造异常陷阱拦截、4 组 `(category, source)` 零读载荷直通、非法消息零触发守卫与查表、`GUARD_DENIED` / `GUARD_ERROR` 原样透传且零查表、异步守卫期间动态增删与元数据防篡改、保留 `#private` 与 falsy/`undefined` 返回值、同步/异步/伪造错误/密钥错误/有状态与代理 `then` 返回值全收敛脱敏 `HANDLER_FAILED` |
| **合计（`@holt/router`）** | **36** | 全仓库 `npm run typecheck` + `npm test` 实测 **212 passed, 0 failed** |

### 8.2 回滚方案（Rollback Plan）
- `@holt/router` 为纯增量独立工作区包，仅在根 [tsconfig.json](../tsconfig.json) 新增一条 project reference，未修改 `@holt/contracts`、`@holt/state-store`、`@holt/ingress-adapter`、`@holt/web-mvp` 任何运行代码或数据库 Schema。
- 如需回滚，按逆序 `git revert` PR `#14` → `#13` → `#12` → `#11` → `#10` 即可无损撤回，零数据迁移风险。

### 8.3 决策记录与后续演进（ADR）
- **ADR-001（2026-12-21）**：采用抽象基类 `RouterError` 搭配 `RouterGuardError` / `RouterDispatchError` 双子类，并在构造时自动推导 `phase`，兼顾统一捕获与可观测排障。
- **ADR-002（2026-12-21）**：`IngressGuardRegistry` 默认空表、`RouterHandlerRegistry` 基于 `Map` 动态注册，确保本地无登录开发零负担、公网部署可无侵入挂载安全策略、新增消息类别零改造编排器。
- **ADR-003（2026-12-21）**：`HANDLER_FAILED` 在编排器边界剥离 `cause` 并使用固定安全文案，以“安全脱敏默认开启、详细栈由 Handler 内部经 `secret-guard` 记录”作为硬边界。
- **Next Milestone**：待本批 PR `#10–#14` 合并后，将按“先 `command` / `prompt` / `scheduled_wake` 逐条打通”的策略，以独立 `RouterCategoryHandler` 插件接入 `RouteResolver`、`ContextCoordinator`、`ForegroundResponder`、`TaskCoordinator` 与 `MailboxRelay`。

---

**导航**：上一篇：[05-09 · PR #5–#9 `@holt/ingress-adapter`](./05-09-pr5-pr9-ingress-adapter.md) ｜ 总索引：[docs/README.md](./README.md) ｜ 下一篇：*待后续业务链路 PR 追加*
