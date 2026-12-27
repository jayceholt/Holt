# `@holt/router`

Holt Router 入口编排、入站持久化缓冲与逻辑分车道调度（`IngressInbox & LaneDispatcher`）、确定性路由解析与 `prompt` 主链路前半段：直接实现 `@holt/ingress-adapter` 下游端口 `DownstreamIngressPort<TResult>`，提供先守卫后落盘的 `BufferedRouterOrchestrator`、独立快慢双池持久化调度引擎 `IngressInboxDispatcher`、可插拔守卫/处理器注册表、纯确定性 `RouteResolver` 与 `PromptCategoryHandler`。

---

## 文档导航（Diátaxis Compass）

| 你的目标 | 阅读入口 | 文档象限 |
| :--- | :--- | :--- |
| 按开发顺序查看本模块 PR `#10`–`#24` 演进与独立审查记录 | [PR #10–#24 演进映射](../../docs/10-24-pr10-pr24-router-ingress.md#一pr-演进映射按开发顺序逐-pr-追踪) | **History / PR Map** |
| 理解入口骨架、双 Inbox 解耦、逻辑分车道、快慢并发池与路由防串台取舍 | [设计文档与架构说明](../../docs/10-24-pr10-pr24-router-ingress.md#二背景与边界context-goals--non-goals) | **Explanation（Google Design Doc / RFC）** |
| 查询 `IngressInboxStore`、SQLite 表、车道派生规则、`BufferedRouterOrchestrator` 与全 10 个错误码 | [接口与错误码参考](../../docs/10-24-pr10-pr24-router-ingress.md#四详细设计与接口参考reference) | **Reference（Stripe-Style Spec）** |
| 3 分钟端到端串联 SQLite `HoltStateStore.ingressInbox`、`BufferedRouterOrchestrator` 与 `PromptCategoryHandler` | [实战接入与扩展指南](../../docs/10-24-pr10-pr24-router-ingress.md#七实操指南how-to-recipes) | **How-To / Quickstart** |
| 查看 140 项模块测试（全仓 357 项）验证矩阵、无损回滚方案与 ADR-001～008 | [验证、回滚与决策记录](../../docs/10-24-pr10-pr24-router-ingress.md#八验证矩阵回滚策略与决策记录testing-rollback--adr) | **Operations** |

---

## 30 秒快速上手（Quickstart — 推荐持久化缓冲模式）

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

const { paths } = initDataDir("./data");
const store = HoltStateStore.open(paths.dbFile);
const routeResolver = new RouteResolver({
  routeTable: store.routes,
  taskLedger: store.tasks,
});

declare const contextAssembler: ContextAssembler;
declare const intentLlm: RouterIntentLlmPort;
declare const workerSteer: WorkerSteerPort;

const router = new BufferedRouterOrchestrator<PromptChainResult>({
  store: store.ingressInbox,
  handlers: [
    new PromptCategoryHandler({
      routeResolver,
      taskLedger: store.tasks,
      contextAssembler,
      intentLlm,
      workerSteer,
    }),
  ],
  onProcessed(record, result) {
    console.log("[inbox:done]", record.inboxSeq, result.kind);
  },
  onError(record, sanitizedError) {
    console.error("[inbox:failed]", record.inboxSeq, sanitizedError);
  },
});

await router.start();
const gateway = createDefaultMessageAdaptationGateway(router);
const { downstreamResult: receipt } = await gateway.ingest({
  source: "web_prompt",
  payload: { messageId: "msg-1", text: "帮我重构 router 并补齐单测" },
});
console.log(receipt); // { accepted: true, inboxSeq: 1, laneKey: "session:web_client:...", priority: "normal", status: "pending", deduplicated: false }
```

---

## 本地验证命令

```powershell
npm run typecheck
npm test
```
