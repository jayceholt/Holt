# `@holt/router`

Holt Router 入口编排、入站持久化缓冲与逻辑分车道调度（`IngressInbox & LaneDispatcher`）、确定性路由解析（`RouteResolver`）与面向持久化 `TaskCard` 的单事务投递链路：直接实现 `@holt/ingress-adapter` 下游端口 `DownstreamIngressPort<TResult>`，通过 `BufferedRouterOrchestrator`、`IngressInboxDispatcher`、`PromptCategoryHandler` 与同库 `IngressCardHandoffPort` 完成从入站消息到 `card_inbox` 的零裂脑交接。

---

## 文档导航（Diátaxis Compass）

| 你的目标 | 阅读入口 | 文档象限 |
| :--- | :--- | :--- |
| 查看 **M1 TaskCard & CardInbox** 路由器切换、显式广播与单事务交接（PR `#26`–`#32`） | [PR #26–#32 M1 设计文档](../../docs/26-32-pr26-pr32-m1-task-card-inbox.md) | **Explanation / Reference / ADR** |
| 按开发顺序查看入口骨架与 `IngressInbox` 演进记录（PR `#10`–`#24`） | [PR #10–#24 演进映射](../../docs/10-24-pr10-pr24-router-ingress.md#一pr-演进映射按开发顺序逐-pr-追踪) | **History / PR Map** |
| 查询 `CardDeliveryPlanOutcome`、`CardPostedOutcome`、错误码与故障分类矩阵 | [M1 接口与错误码参考](../../docs/26-32-pr26-pr32-m1-task-card-inbox.md#四详细设计与接口参考reference) | **Reference（Stripe-Style Spec）** |
| 3 分钟端到端串联 `HoltStateStore`、`cardHandoff`、`BufferedRouterOrchestrator` 与 `PromptCategoryHandler` | [M1 端到端实操指南](../../docs/26-32-pr26-pr32-m1-task-card-inbox.md#七实操指南how-to-recipes) | **How-To / Quickstart** |
| 查看全仓 441 项实测验证矩阵、6 条 SQL 最终不变量与无损回滚策略 | [M1 验证矩阵与回滚](../../docs/26-32-pr26-pr32-m1-task-card-inbox.md#八验证矩阵回滚策略与决策记录testing-rollback--adr) | **Operations** |

---

## 30 秒快速上手（Quickstart — 持久化缓冲 + 单事务卡投递）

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
} from "@holt/router";
import type { ContextAssembler } from "@holt/contracts";

const { paths } = initDataDir("./data");
const store = HoltStateStore.open(paths.dbFile);
const routeResolver = new RouteResolver({
  routeTable: store.routes,
  taskLedger: store.tasks,
  cardCatalog: store.cards,
});

declare const contextAssembler: ContextAssembler;
declare const intentLlm: RouterIntentLlmPort;

const router = new BufferedRouterOrchestrator<PromptChainResult>({
  store: store.ingressInbox,
  cardHandoff: store.cardHandoff,
  handlers: [
    new PromptCategoryHandler({
      routeResolver,
      taskLedger: store.tasks,
      cardCatalog: store.cards,
      contextAssembler,
      intentLlm,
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
console.log(receipt);
```

---

## 本地验证命令

```bash
npm run typecheck
npm test
```
