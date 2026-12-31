# `@holt/router`

Holt Router 入口编排、入站持久化缓冲与逻辑分车道调度（`IngressInbox & LaneDispatcher`），以及 **M2 CardRouter & Command/Wake（V2 主链）**：提供零 LLM 确定性快路径解析器（`DefaultCardRouteResolver`）、受限白名单 LLM 分类与 30 天查重（`CardPromptCategoryHandler`）、9 类快车道原子控制指令（`CommandCategoryHandler`）、完全隔离的定时巡检（`ScheduledWakeCategoryHandler`）与单事务提交消费器（`CardRoutingConsumer`），同时保留 V1 `BufferedRouterOrchestrator` / `PromptCategoryHandler` 兼容。

---

## 文档导航（Diátaxis Compass）

| 你的目标 | 阅读入口 | 文档象限 |
| :--- | :--- | :--- |
| 查看 **M3 TaskCoordinator & Attempt 调度器**与 `CardSteerAdapter` 增量指导适配（PR `#40`–`#46`） | [PR #40–#46 M3 设计文档](../../docs/40-46-pr40-pr46-m3-task-coordinator-attempt.md) | **Explanation / Reference / ADR** |
| 查看 **M2 CardRouter & Command/Wake** 双入口路由、9 类指令、隔离巡检与 V2 消费器（PR `#33`–`#39`） | [PR #33–#39 M2 设计文档](../../docs/33-39-pr33-pr39-m2-card-router-cmd-wake.md) | **Explanation / Reference / ADR** |
| 查询 M2 `DefaultCardRouteResolver`、90/65 策略、20+ 业务拒绝码与 13 条不变量 | [M2 接口与错误码参考](../../docs/33-39-pr33-pr39-m2-card-router-cmd-wake.md#四详细设计与接口参考reference) | **Reference（Stripe-Style Spec）** |
| 3 分钟端到端组装 `SqliteCardRoutingTxBridge`、`SqliteRoutingCommitter` 与 `CardRoutingConsumer` | [M2 端到端实操指南](../../docs/33-39-pr33-pr39-m2-card-router-cmd-wake.md#七实操指南how-to-recipes) | **How-To / Quickstart** |
| 查看 **M1 TaskCard & CardInbox** 路由器切换、显式广播与单事务交接（PR `#26`–`#32`） | [PR #26–#32 M1 设计文档](../../docs/26-32-pr26-pr32-m1-task-card-inbox.md) | **Explanation / Reference / ADR** |
| 按开发顺序查看入口骨架与 `IngressInbox` 演进记录（PR `#10`–`#24`） | [PR #10–#24 演进映射](../../docs/10-24-pr10-pr24-router-ingress.md#一pr-演进映射按开发顺序逐-pr-追踪) | **History / PR Map** |
| 查看全仓 557 项实测验证矩阵、5 大端到端场景与无损回滚策略 | [M2 验证矩阵与回滚](../../docs/33-39-pr33-pr39-m2-card-router-cmd-wake.md#八验证矩阵回滚策略与-adr-日志) | **Operations** |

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
