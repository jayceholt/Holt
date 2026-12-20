# Holt 入站消息格式适配层（`@holt/ingress-adapter`）技术设计文档

> **文档规范依据**：融合 **Google Software Engineering Design Doc**（Context / Goals & Non-Goals / Proposed Design / Alternatives & Trade-offs / Cross-Cutting Security / Testing & Rollback）、**Diátaxis 四象限分离原则**（Explanation / Reference / How-To 分层清晰不混写）以及 **Stripe API Reference 风格**（代码驱动精度、可直接复制运行的实战片段、完整错误码表）。

| 元信息 | 内容 |
| :--- | :--- |
| **模块包名** | `@holt/ingress-adapter`（`packages/ingress-adapter`） |
| **状态（Status）** | Implemented & Verified（58 项单测全绿，无外部运行时依赖） |
| **上下游边界** | 上游：`ControlPlane`（Web / 飞书）、`TriggerScheduler`；下游：`RouterOrchestrator`（经 `DownstreamIngressPort`） |
| **核心契约依赖** | `@holt/contracts`（`InboundEnvelope`、`ScheduledWake`、`RouteAnchor`、`validateInboundEnvelope`、`isValidSegmentId`） |
| **最近更新** | 2026-12-20 |

---

## 一、背景与边界（Context & Scope）

### 1.1 问题陈述（Problem Statement）
Holt 需要同时承接三类异构入站流量：
1. **多端用户 Prompt**：Web 工作台（`/v1/chat`、`/v1/messages`）与飞书机器人 Webhook（携带 `@_user_N` 提及占位符、话题线程 ID、回复消息 ID 与附件）。
2. **显式任务操控指令**：用户在任务卡片/抽屉发出的 `steer`、`stop`、`reassign`、`archive`、`new_session`、`status` 控制命令。
3. **定时主动唤醒事件**：`TriggerScheduler` 经过零成本 Script Gate 后下发的 `ScheduledWake`。

如果把这三类异构协议的字段解析、清洗、边界防御与格式归一化直接写进 `RouterOrchestrator`，会导致路由核心层与外部渠道协议强耦合，每新增一个终端渠道（如 Telegram / CLI）都要侵入修改 Router 主链路。

### 1.2 目标与非目标（Goals & Non-Goals）

**Goals（本模块解决什么）**
- **单一入口多态适配**：所有上游请求发往同一个入口接口 `MessageIngressPort.ingest(packet)`，由 `MessageAdaptationGateway` 按 `source` 路由到对应的 `InboundMessageAdapter` 实现类完成格式统一。
- **下游零渠道感知**：面向下游暴露统一端口 `DownstreamIngressPort.deliver(message)`，确保下游只消费通过 `@holt/contracts` 契约验证且不可变（null-prototype + `Object.freeze`）的 `UnifiedIngressMessage`。
- **零信任边界防御**：在进入业务编排前拦截原型链污染、恶意 getter 访问器、稀疏/超大数组、跨 realm rejected Promise、非法路径段 ID 与下游错误密钥泄漏。
- **开闭原则可扩展**：新增渠道或来源只需实现 `InboundMessageAdapter` 并调用 `gateway.register()`，无需修改网关或下游代码。

**Non-Goals（本模块刻意不做什么）**
- **不做路由决策**：不查 `RouteTableStore`，不执行 Fast-Path / Slow-Path 路由（归 `RouteResolver`）。
- **不做状态持久化**：不读写 SQLite `task_ledger` / `mailbox_events` / `nodes`（归 `@holt/state-store` 与 `TaskCoordinator`）。
- **不做网络鉴权与 Webhook 验签**：HTTP Token 校验、飞书签名校验与文件流上传归 `ControlPlane`。
- **不耦合 Memory 规范**：不读取、不依赖任何 `MemoryProvider` 定义（待 Memory 规范定稿后由 `ContextAssembler` 边界承载）。

---

## 二、整体架构与数据流（Architecture & Data Flow）

```mermaid
flowchart LR
  subgraph Upstream["上游异构输入源"]
    U1["WebClient\n(web_prompt)"]
    U2["FeishuBot\n(feishu_prompt)"]
    U3["Task Control UI / CLI\n(command)"]
    U4["TriggerScheduler\n(scheduled_wake)"]
  end

  subgraph AdapterLayer["@holt/ingress-adapter（消息格式适配层）"]
    PortIn["MessageIngressPort\ningest(packet)"]
    GW["MessageAdaptationGateway\n按 source 查表路由 · 输出二次守卫 · 安全异常封装"]

    subgraph Impls["InboundMessageAdapter 实现类"]
      A1["WebPromptAdapter"]
      A2["FeishuPromptAdapter"]
      A3["CommandAdapter"]
      A4["ScheduledWakeAdapter"]
    end

    PortOut["DownstreamIngressPort\ndeliver(UnifiedIngressMessage)"]
  end

  Router["下游 RouterOrchestrator\n（仅消费已验证的统一不可变消息）"]

  U1 --> PortIn
  U2 --> PortIn
  U3 --> PortIn
  U4 --> PortIn
  PortIn --> GW
  GW --> A1
  GW --> A2
  GW --> A3
  GW --> A4
  A1 --> PortOut
  A2 --> PortOut
  A3 --> PortOut
  A4 --> PortOut
  PortOut --> Router
```

### 执行时序（单次 `ingest(packet)` 生命周期）
1. **入站包头检查**：校验 `packet` 为普通对象（`isPlainRecord`）且 `source` 为非空自有数据属性；否则抛 `INVALID_PACKET`。
2. **适配器查表**：按 `source` 在注册表中精确匹配唯一 `InboundMessageAdapter`（不探测其他适配器）；未注册则抛 `UNSUPPORTED_SOURCE`。
3. **支持度与同步适配**：保持 `this` 绑定精确调用一次 `adapter.supports(packet)`（要求严格字面量 `true`），再精确调用一次同步 `adapter.adapt(packet)`。
4. **输出契约二次守卫（防自定义适配器缺陷）**：网关独立校验适配器返回的 `UnifiedIngressMessage`（`source`/`category` 一致性、公共元数据、分类专属字段、`validateInboundEnvelope`）。任何异常或 Promise/thenable 均在投递前被拦截为 `VALIDATION_FAILED`。
5. **安全投递下游**：精确调用一次 `downstream.deliver(message)`，将下游抛出的任何异常统一包装为固定安全文案的 `DOWNSTREAM_FAILED`（原错误保留在 `cause`），最后返回冻结的 `IngressForwardResult`。

---

## 三、详细设计与接口参考（Reference）

### 3.1 核心边界接口（`src/types.ts`）

| 接口 | 位置 | 职责 | 关键方法签名 |
| :--- | :--- | :--- | :--- |
| `MessageIngressPort<TResult>` | 上游统一入口 | 接收任意原始请求包，返回统一消息与下游回执 | `ingest(packet: unknown): Promise<IngressForwardResult<TResult>>` |
| `InboundMessageAdapter<TSource>` | 适配策略接口 | 按来源把原始载荷归一化为对应类别的 `UnifiedIngressMessage` | `readonly source: TSource`<br>`readonly supports: (packet: unknown) => packet is RawIngressPacket<TSource>`<br>`readonly adapt: (packet: RawIngressPacket<TSource>) => IngressMessageBySource[TSource]` |
| `DownstreamIngressPort<TResult>` | 下游统一出口 | 承接适配完成且通过校验的统一消息 | `deliver(message: UnifiedIngressMessage): Promise<TResult>` |

### 3.2 来源、实现类与统一输出映射表

| `source` | 适配器实现类 | 输出 `category` | 统一输出类型 | 核心归一规则 |
| :--- | :--- | :--- | :--- | :--- |
| `"web_prompt"` | `WebPromptAdapter` | `"prompt"` | `UnifiedPromptMessage` | `channel = "web_client"`；缺省 `senderId = "web_user"`、`conversationKey = clientSessionId ?? "web:default"`；提取行首 `/new`、`/status`、`/cancel`、`#taskId`、`/steer #taskId` 锚点 |
| `"feishu_prompt"` | `FeishuPromptAdapter` | `"prompt"` | `UnifiedPromptMessage` | `channel = "feishu"`；`openId → senderId`、`chatId → conversationKey`、`threadId → feishuThreadId`；**单遍最长优先字面量匹配**剥离 `@_user_N` 提及占位符（保留换行符，限最多 128 条 mentions） |
| `"command"` | `CommandAdapter` | `"command"` | `UnifiedCommandMessage` | 支持 6 类显式操作（见 3.3），**严格字段白名单**拒绝与当前 `op` 不兼容的残留字段；`correlationId` 优先取 `packet.correlationId`，次取 `payload.commandId`（两者至少提供一个以保障重试幂等） |
| `"scheduled_wake"` | `ScheduledWakeAdapter` | `"scheduled_wake"` | `UnifiedWakeMessage` | 同时输出结构化 `wake` 与路由可读的 `envelope`（`text = "[trigger:<id>] <summary>\nGoal: <goal>"`）；默认 `channel = "cli"`、`senderId = "system:trigger"`；强制校验 `receivedAt >= createdAt` 且禁止载荷覆盖 `attachments`/`anchor`/`receivedAt` |

### 3.3 `CommandAdapter` 操作字段白名单矩阵

所有 `command` 载荷均须包含公共必填字段 `op`、`channel`、`senderId`、`conversationKey`（可选公共字段 `sessionId`、`commandId`、`receivedAt`）。在此之外，每个 `op` 仅允许下表字段，任何多余字段或 Symbol 键一律拒绝：

| `op` | 必填专属字段 | 可选专属字段 | 归一化规则 |
| :--- | :--- | :--- | :--- |
| `"steer"` | `taskId`（安全段 ID）、`text`（非空） | `mode`（`"steer" \| "followup"`） | `text` 去首尾空白；缺省 `mode = "steer"` |
| `"stop"` | `taskId`（安全段 ID） | 无 | `taskId` 原样保留 |
| `"reassign"` | `taskId`（安全段 ID） | `engine`（`"pi" \| "codex" \| "agy"`）、`note`（非空） | `note` 去首尾空白；允许 `engine` 与 `note` 均缺省 |
| `"archive"` | `taskId`（安全段 ID） | 无 | `taskId` 原样保留 |
| `"new_session"` | 无 | `engine`（`"pi" \| "codex" \| "agy"`） | 缺省属性不写入输出对象 |
| `"status"` | 无 | `taskId`（安全段 ID） | 缺省属性不写入输出对象 |

### 3.4 统一错误码参考（`IngressAdaptationError`）

所有边界错误均抛出 `IngressAdaptationError`，携带 `code`、`message`（安全定长文案）、可选 `source`、冻结的 `details: readonly string[]` 与可选 `cause`：

| 错误码（`code`） | 典型触发条件 | 上游调用方建议处理（如 HTTP 状态映射） |
| :--- | :--- | :--- |
| `INVALID_PACKET` | `packet` 非普通对象、`source` 缺失/为空/为 getter、`adapter.supports()` 未返回字面量 `true` | `400 Bad Request`（客户端协议错误，勿重试） |
| `UNSUPPORTED_SOURCE` | `source` 为非空字符串但未在网关中注册对应适配器 | `400 Bad Request` 或 `501 Not Implemented` |
| `VALIDATION_FAILED` | 字段缺失/非法、超出白名单、`receivedAt < createdAt`、适配器返回异步 Promise 或非法输出、配置 getter 抛错 | `422 Unprocessable Entity`（返回结构化 `details`） |
| `DUPLICATE_ADAPTER` | 向同一 `MessageAdaptationGateway` 重复注册相同 `source` 的适配器（注册失败且不污染原表） | 启动期配置错误（Fail Fast） |
| `DOWNSTREAM_FAILED` | `DownstreamIngressPort.deliver()` 抛出任意异常（原错误保存在 `cause`，`message` 永不拼接用户输入或密钥） | `502 Bad Gateway` / `503 Service Unavailable`（按业务决定重试） |

---

## 四、备选方案与设计取舍（Alternatives Considered & Trade-Offs）

| 决策点 | 采纳方案 | 放弃的备选方案 | 放弃原因与取舍 |
| :--- | :--- | :--- | :--- |
| **适配层放置位置** | 独立工作区包 `@holt/ingress-adapter` | 直接写在 `RouterOrchestrator` 或 `ControlPlane` 内部 | 独立包保持零运行时依赖、单测耗时 `< 20ms`，可同时被 Web 网关、飞书 Webhook 服务与本地测试复用，避免渠道协议污染 Router 核心 |
| **统一输出结构** | 三分类判别联合 `UnifiedIngressMessage`（`prompt` / `command` / `scheduled_wake`） | 强行把所有指令与唤醒都塞进 `InboundEnvelope` 字符串里再让 Router 二次正则解析 | 显式控制指令（如 `reassign` 带 `engine` + `note`）和 `ScheduledWake` 具有强类型语义，直接通过判别联合透传给下游可避免“先拼字符串再解析”的脆弱性和歧义，同时为 `scheduled_wake` 附带标准 `envelope` 兼顾统一消费 |
| **自定义适配器防线** | 网关在 `adapt()` 返回后再次执行输出契约守卫（`validateOutput`） | 信任已注册适配器一定返回合法对象 | 网关是下游 Router 的唯一入口防线；二次校验确保未来第三方或新渠道适配器即使有 bug 或误写 `async adapt()`，也绝不会把脏数据放行进 Router 与 SQLite |
| **属性读取策略** | 统一通过 `readOwnDataProperty` + 严格字段白名单 + 冻结 null-prototype 输出 | 直接对象解构 `const { a, b } = payload` | 牺牲极少量样板代码，彻底消灭原型链污染注入、未信任 getter 执行副作用以及验证后被下游篡改的整类边界漏洞 |

---

## 五、安全与横切关注点（Security & Cross-Cutting Concerns）

所有安全红线均经过 `gpt-6.3-astra (high)` 独立对抗性审查并沉淀为永久回归单测：

| 威胁 / 隐患 | 防御机制 | 回归测试位置 |
| :--- | :--- | :--- |
| **原型链污染（Prototype Pollution）** | 入口 `isPlainRecord` 拦截 `__proto__` 与非普通原型；只读自有数据属性；输出对象统一采用 `Object.create(null)` + `Object.freeze`，即使全局 `Object.prototype` 被污染也不会注入可选字段 | `contracts.test.ts`、`prompt-adapters.test.ts`、`command-adapter.test.ts`、`scheduled-wake-adapter.test.ts` |
| **恶意 Getter / 撤销代理（Revoked Proxy）** | `readOwnDataProperty` 检查描述符 `Object.hasOwn(desc, "value")`，绝不触发访问器；`constructor`/`register` 捕获配置 getter 抛错统一转 `VALIDATION_FAILED`；`isIngressAdaptationError` 安全包裹 `instanceof` 防止 revoked Proxy 击穿异常边界 | `contracts.test.ts`、`gateway.test.ts` |
| **ReDoS 与重叠加提及截断** | 飞书提及剥离禁绝从用户输入构造 `RegExp`，改为按 `key.length` 降序的单遍字面量扫描（避免 `@_user_1` 截断 `@_user_10`） | `prompt-adapters.test.ts` |
| **稀疏/超大数组资源耗尽（DoS）** | 校验数组严格为 `Array.prototype` 并按数字下标遍历自有属性（拒绝重写 `.entries()` 或稀疏洞）；飞书 `mentions` 硬上限 128 条、错误收集上限 16 条 | `contracts.test.ts`、`prompt-adapters.test.ts` |
| **跨 Realm Rejected Promise 导致进程崩溃** | 网关用 `util.types.isPromise` 识别同/跨 `node:vm` realm 的 Promise，以 `Promise.prototype.catch.call(v, () => {})` 吸收拒绝后再同步抛错，杜绝 `unhandledRejection` | `gateway.test.ts` |
| **下游异常泄漏敏感信息** | 下游抛出的任何异常统一封装为固定文案 `"Downstream delivery failed"`（不拼接用户输入或底层报错文本），原错误仅通过 `cause` 供服务端内部诊断 | `gateway.test.ts` |

---

## 六、实操指南（How-To Recipes）

### 6.1 接入默认网关并统一处理三类请求

```ts
import {
  createDefaultMessageAdaptationGateway,
  type DownstreamIngressPort,
} from "@holt/ingress-adapter";

const downstream: DownstreamIngressPort<string> = {
  async deliver(msg) {
    return `${msg.category}:${msg.correlationId}`;
  },
};

const gateway = createDefaultMessageAdaptationGateway(downstream);

// 1) Web Prompt
await gateway.ingest({
  source: "web_prompt",
  payload: { messageId: "m-1", text: "帮我检查订单慢查询", clientSessionId: "s-1" },
});

// 2) 显式任务控制指令
await gateway.ingest({
  source: "command",
  payload: {
    commandId: "cmd-9",
    op: "reassign",
    channel: "web_client",
    senderId: "u-1",
    conversationKey: "s-1",
    taskId: "task-42",
    engine: "codex",
    note: "改由 Codex 补齐单测",
  },
});

// 3) 定时唤醒事件
await gateway.ingest({
  source: "scheduled_wake",
  payload: {
    wakeId: "wk-1",
    triggerId: "cron_vps_expiry",
    eventSummary: "VPS 7 天后到期",
    suggestedGoal: "提醒确认续费或降配",
    createdAt: 1797652800000,
  },
});
```

### 6.2 在 HTTP / Webhook 边界把错误映射为结构化响应

```ts
import { IngressAdaptationError } from "@holt/ingress-adapter";

try {
  const { downstreamResult } = await gateway.ingest(rawBody);
  return { status: 200, body: downstreamResult };
} catch (err) {
  if (err instanceof IngressAdaptationError) {
    const statusMap = {
      INVALID_PACKET: 400,
      UNSUPPORTED_SOURCE: 400,
      VALIDATION_FAILED: 422,
      DUPLICATE_ADAPTER: 500,
      DOWNSTREAM_FAILED: 502,
    } as const;
    return {
      status: statusMap[err.code],
      body: { code: err.code, message: err.message, details: err.details },
    };
  }
  throw err;
}
```

### 6.3 替换或自定义某来源的适配器

```ts
import {
  MessageAdaptationGateway,
  WebPromptAdapter,
  type InboundMessageAdapter,
} from "@holt/ingress-adapter";

// 只需实现 InboundMessageAdapter<TSource> 并注册到网关
const gateway = new MessageAdaptationGateway({
  downstream,
  adapters: [new WebPromptAdapter()],
});
```

---

## 七、验证矩阵与回滚策略（Testing & Rollback）

### 7.1 自动化验证覆盖（全量零外部 mock 依赖）

| 测试套件 | 用例数 | 核心覆盖场景 |
| :--- | :---: | :--- |
| `src/contracts.test.ts` | 9 | `IngressAdaptationError` 冻结、`isPlainRecord` / 原型污染、自有属性访问器拦截、篡改 `.entries()` 与稀疏数组、时间戳/关联 ID 空值语义、编译期 `@ts-expect-error` 类型收窄 |
| `src/adapters/prompt-adapters.test.ts` | 13 | Web/飞书正常路径、`/new`·`/steer #id`·Windows 保留名锚点、重叠提及 `@_user_1`/`@_user_10`、10,000 稀疏提及数组防 OOM、原型陷阱与深冻结、不可变输入 |
| `src/adapters/command-adapter.test.ts` | 18 | 全部 6 类 `op`、关联 ID 与时间戳优先级、严格白名单拒多余字段与 Symbol 键、非法 `taskId`、显式 `undefined`/`null` 拒绝、getter 零触发 |
| `src/adapters/scheduled-wake-adapter.test.ts` | 7 | 默认路由与自定义覆盖、`receivedAt < createdAt` 拦截、非法 `triggerId`、禁止覆盖 `attachments`/`anchor`/`envelope`、冻结 null-prototype 输出 |
| `src/gateway.test.ts` | 11 | 4 适配器全链路 E2E、6 类指令全通过、重复注册保护、故障自定义适配器拦截、同/跨 `node:vm` realm rejected Promise 无 `unhandledRejection`、配置 getter 抛错封装、revoked Proxy、下游密钥不泄漏 |
| **合计（`@holt/ingress-adapter`）** | **58** | 全仓库 `npm run typecheck` + `npm test` 实测 **225 passed, 0 failed** |

### 7.2 回滚方案（Rollback Plan）
- 本模块为纯增量独立包，未改动任何数据库 Schema、未修改现有 `@holt/contracts` / `@holt/state-store` / `@holt/web-mvp` 运行逻辑。
- 回滚仅需按逆序 `git revert` 对应 PR（或移除根 `tsconfig.json` 中 `packages/ingress-adapter` 引用并删除该目录），**零数据迁移风险，无损回滚**。

---

## 八、决策记录与待决事项（Decision Log & Open Questions）

- **ADR-001（2026-12-20）**：`CommandAdapter` 拒绝自动生成随机 UUID 作为 `correlationId`，强制上游提供 `packet.correlationId` 或 `payload.commandId`，确保网络重试时具备确定性幂等键。
- **ADR-002（2026-12-20）**：`ScheduledWakeAdapter` 强制 `triggerId` 满足 `isValidSegmentId`，防止定时触发器 ID 被用于日志或路径拼接时产生穿越风险。
- **Open Question**：后续接入 Telegram 或 CLI 交互入口时，可扩展 `IngressSource` 联合类型并新增 `TelegramPromptAdapter` / `CliPromptAdapter` 注册进 `createDefaultMessageAdaptationGateway`，保持现有下游 `DownstreamIngressPort` 零改动。
