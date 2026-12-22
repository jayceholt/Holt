# `@holt/router`

Holt Router 入口编排骨架、确定性路由解析与 `prompt` 主链路前半段：直接实现 `@holt/ingress-adapter` 下游端口 `DownstreamIngressPort<TResult>`，包含可插拔安全守卫注册表（`IngressGuardRegistry`）、可插拔分类处理器注册表（`RouterHandlerRegistry`）、纯确定性路由守门人（`RouteResolver`，含 4 字段防串台核对与长程 DM 保护）以及 `PromptCategoryHandler`（Fast-Path 免装 Context 直通 Worker / Slow-Path 组装 Context 交 Router LLM 意图分流）。

---

## 文档导航（Diátaxis Compass）

| 你的目标 | 阅读入口 | 文档象限 |
| :--- | :--- | :--- |
| 按开发顺序查看本模块 PR `#10`–`#18` 演进与独立审查记录 | [PR #10–#18 演进映射](../../docs/10-18-pr10-pr18-router-ingress.md#一pr-演进映射按开发顺序逐-pr-追踪) | **History / PR Map** |
| 理解入口骨架、路由防串台、长程任务过期策略与任务内容分型取舍 | [设计文档与架构说明](../../docs/10-18-pr10-pr18-router-ingress.md#二背景与边界context-goals--non-goals) | **Explanation（Google Design Doc / RFC）** |
| 查询全部公开契约、`RouteResolver` 状态矩阵、`PromptCategoryHandler` 与错误码表 | [接口与错误码参考](../../docs/10-18-pr10-pr18-router-ingress.md#四详细设计与接口参考reference) | **Reference（Stripe-Style Spec）** |
| 3 分钟端到端串联 SQLite `HoltStateStore`、`RouteResolver`、`PromptCategoryHandler` 与网关 | [实战接入与扩展指南](../../docs/10-18-pr10-pr18-router-ingress.md#七实操指南how-to-recipes) | **How-To / Quickstart** |
| 查看 97 项对抗/真实 SQLite 测试矩阵、回滚方案、ADR 与 LLM 消歧 TODO 风险 | [验证、回滚与待办风险](../../docs/10-18-pr10-pr18-router-ingress.md#八验证矩阵回滚策略与决策记录testing-rollback--adr) | **Operations** |

---

## 30 秒快速上手（Quickstart）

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
const routeResolver = new RouteResolver({
  routeTable: store.routes,
  taskLedger: store.tasks,
});

declare const contextAssembler: ContextAssembler;
declare const intentLlm: RouterIntentLlmPort;
declare const workerSteer: WorkerSteerPort;

const router = new RouterOrchestrator<PromptChainResult>({
  handlers: [
    new PromptCategoryHandler({
      routeResolver,
      taskLedger: store.tasks,
      contextAssembler,
      intentLlm,
      workerSteer,
    }),
  ],
});

const gateway = createDefaultMessageAdaptationGateway(router);
const { downstreamResult } = await gateway.ingest({
  source: "web_prompt",
  payload: { messageId: "msg-1", text: "帮我重构 router 并补齐单测" },
});
```

---

## 本地验证命令

```powershell
npm run typecheck
npm test
```
