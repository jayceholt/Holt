# `@holt/ingress-adapter`

Holt 统一入站消息格式适配层：把多端用户 Prompt（Web / 飞书）、显式任务控制指令（`steer` / `stop` / `reassign` / `archive` / `new_session` / `status`）与定时唤醒事件（`ScheduledWake`）统一收口到同一入口接口 `MessageIngressPort.ingest()`，按来源分发给对应的 `InboundMessageAdapter` 实现类完成格式归一、边界安全校验与深度冻结后，通过 `DownstreamIngressPort.deliver()` 投递给下游 Router 模块。

---

## 文档导航（Diátaxis Compass）

| 你的目标 | 阅读入口 | 文档象限 |
| :--- | :--- | :--- |
| 理解为什么拆出适配层、架构边界、设计取舍与安全威胁模型 | [设计文档与规范说明](../../docs/ingress-adapter-design.md#一背景与边界context--scope) | **Explanation（Google Design Doc / RFC）** |
| 查询所有公开接口、4 个适配器字段规则、错误码与契约映射 | [接口与错误码参考](../../docs/ingress-adapter-design.md#三详细设计与接口参考reference) | **Reference（Stripe-Style Spec）** |
| 5 分钟内把适配层接入下游 Router、处理边界异常或扩展新渠道 | [接入与扩展操作指南](../../docs/ingress-adapter-design.md#六实操指南how-to-recipes) | **How-To / Quickstart** |
| 查看自动化测试矩阵与无损回滚方案 | [验证与回滚策略](../../docs/ingress-adapter-design.md#七验证矩阵与回滚策略testing--rollback) | **Operations** |

---

## 30 秒快速上手（Quickstart）

```ts
import {
  createDefaultMessageAdaptationGateway,
  type DownstreamIngressPort,
  type UnifiedIngressMessage,
} from "@holt/ingress-adapter";

const routerPort: DownstreamIngressPort<{ accepted: boolean }> = {
  async deliver(message: UnifiedIngressMessage) {
    // 下游仅面对 3 类已通过契约校验并冻结的统一消息：
    // "prompt" | "command" | "scheduled_wake"
    switch (message.category) {
      case "prompt":
        return { accepted: Boolean(message.envelope.messageId) };
      case "command":
        return { accepted: Boolean(message.command.op) };
      case "scheduled_wake":
        return { accepted: Boolean(message.wake.wakeId) };
    }
  },
};

const gateway = createDefaultMessageAdaptationGateway(routerPort);

const result = await gateway.ingest({
  source: "web_prompt",
  payload: {
    messageId: "msg-101",
    clientSessionId: "sess-1",
    text: "/steer #task-42 只补充边界单测",
  },
});
```

---

## 本地验证命令

```powershell
npm run typecheck
npm test
```
