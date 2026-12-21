# `@holt/router`

Holt Router 入口编排骨架与安全守卫扩展层：直接实现 `@holt/ingress-adapter` 的下游端口 `DownstreamIngressPort<TResult>`，以“最小入口兜底校验 → 可插拔安全守卫注册表（`IngressGuardRegistry`）→ 可插拔分类处理器注册表（`RouterHandlerRegistry`）→ 异常脱敏执行边界”的 5 步管线承接全部统一入站消息（`prompt` / `command` / `scheduled_wake`）。本地模式默认空守卫表零开销放行，公网部署可无侵入注册鉴权/白名单/限流钩子。

---

## 文档导航（Diátaxis Compass）

| 你的目标 | 阅读入口 | 文档象限 |
| :--- | :--- | :--- |
| 按开发顺序查看本模块 PR `#10`–`#14` 演进与审查记录 | [PR #10–#14 演进映射](../../docs/10-14-pr10-pr14-router-ingress.md#一pr-演进映射按开发顺序逐-pr-追踪) | **History / PR Map** |
| 理解入口骨架定位、5 步执行时序、设计取舍与安全威胁模型 | [设计文档与架构说明](../../docs/10-14-pr10-pr14-router-ingress.md#二背景与边界context-goals--non-goals) | **Explanation（Google Design Doc / RFC）** |
| 查询全部公开接口、两个注册表 API 与 `RouterError` 分层错误码表 | [接口与错误码参考](../../docs/10-14-pr10-pr14-router-ingress.md#四详细设计与接口参考reference) | **Reference（Stripe-Style Spec）** |
| 3 分钟接入 `MessageAdaptationGateway`、挂载安全守卫或热插拔 Handler | [实战接入与扩展指南](../../docs/10-14-pr10-pr14-router-ingress.md#七实操指南how-to-recipes) | **How-To / Quickstart** |
| 查看 36 项对抗测试矩阵、无损回滚方案与 ADR 决策 | [验证与回滚策略](../../docs/10-14-pr10-pr14-router-ingress.md#八验证矩阵回滚策略与决策记录testing-rollback--adr) | **Operations** |

---

## 30 秒快速上手（Quickstart）

```ts
import { createDefaultMessageAdaptationGateway } from "@holt/ingress-adapter";
import { RouterOrchestrator } from "@holt/router";

const router = new RouterOrchestrator<string>();

// 可选：公网部署时按需挂载鉴权/风控守卫（本地默认空表直接放行）
router.registerGuard("local-audit", () => ({ allow: true }));

// 按消息类别注册对应业务链路处理器（自动收窄 message 类型）
router.registerHandler({
  category: "prompt",
  async handle(msg) {
    return `handled:${msg.envelope.messageId}`;
  },
});

// 直接作为 DownstreamIngressPort 接入 @holt/ingress-adapter
const gateway = createDefaultMessageAdaptationGateway(router);
const { downstreamResult } = await gateway.ingest({
  source: "web_prompt",
  payload: { messageId: "msg-1", text: "你好 Holt" },
});
```

---

## 本地验证命令

```powershell
npm run typecheck
npm test
```
