# `@holt/approval-gate`

Holt **M4 ApprovalGateManager 审批闸门与安全执行围栏**核心包：提供 SecretGuard 优先的 Pre-Tool 安全门禁（`ApprovalGateManager`）、防原型污染参数快照与规范化 SHA-256 提案哈希（`policy.ts`）、中文审批卡片回执格式化（`formatApprovalCardReceipt`）、O(1) 单 Timer 默认 `.unref()` 超时扫描泵（`ApprovalDeadlinePump` / `createManagerDeadlinePump`），以及带所有权守卫与确定性游标分页的崩溃恢复与 6 步优雅停机编排（`ApprovalRecovery` / `shutdownApprovalSystem`）。

> 运行时依赖边界：本包生产源码**仅依赖 `@holt/contracts` 与 Node.js 内置非 SQLite 模块**，零 `node:sqlite`、`@holt/state-store`、`@holt/bootstrap`、`@holt/task-coordinator` 直接依赖，零第三方运行时依赖。

---

## 文档导航（Diátaxis Compass）

| 你的目标 | 阅读入口 | 文档象限 |
| :--- | :--- | :--- |
| 理解 **M4 审批闸门与安全执行围栏**全貌、两道 CAS 状态机与双时限解耦（PR `#47`–`#53`） | [PR #47–#53 M4 设计文档](../../docs/47-53-pr47-pr53-m4-approval-gate.md) | **Explanation / Reference / ADR** |
| 查询 Schema v6 `approval_requests`、导出 API 与错误码/返回值语义 | [M4 详细设计与接口参考](../../docs/47-53-pr47-pr53-m4-approval-gate.md#四详细设计与接口参考reference) | **Reference（Stripe-Style Spec）** |
| 3 分钟组装 `ApprovalGateManager`、`TaskCoordinatorApprovalBridge`、`ApprovalDeadlinePump` 与 `ApprovalRecovery` | [M4 实操指南](../../docs/47-53-pr47-pr53-m4-approval-gate.md#七实操指南how-to-recipes) | **How-To / Quickstart** |
| 查看 805 项全仓验证矩阵、15 条验收不变量（`INV-01..INV-15`）、回滚策略与 ADR | [M4 验证矩阵与 ADR 日志](../../docs/47-53-pr47-pr53-m4-approval-gate.md#八验证矩阵15-条验收不变量回滚策略与-adr-日志) | **Operations & ADR** |

---

## 30 秒快速上手（Quickstart）

```ts
import { initDataDir, verifyApprovalSchema } from "@holt/bootstrap";
import { HoltStateStore } from "@holt/state-store";
import {
  ApprovalGateManager,
  ApprovalRecovery,
  createManagerDeadlinePump,
  shutdownApprovalSystem,
} from "@holt/approval-gate";
import { TaskCoordinatorApprovalBridge } from "@holt/task-coordinator";

const { paths } = initDataDir("./data");
const state = HoltStateStore.open(paths.dbFile);
verifyApprovalSchema(state.db);

const bridge = new TaskCoordinatorApprovalBridge({
  approvalStore: state.approvals,
  executionStore: state.approvalExecution,
  hotSessions,
  coldQueue,
  secretGuard,
  riskClassifier,
});

const gate = new ApprovalGateManager({
  store: state.approvals,
  secretGuard,
  riskClassifier,
  proposalBuilder,
  coordinator: bridge,
});

const recovery = new ApprovalRecovery({
  approvalStore: state.approvals,
  executionStore: state.approvalExecution,
  manager: gate,
  coordinator: bridge,
  verifyCoordinatorOwnership: () => true,
});
await recovery.recoverOnStartup();

const pump = createManagerDeadlinePump(gate);
pump.start();

// 优雅停机
await shutdownApprovalSystem({
  deadlinePump: pump,
  releaseHotSessionsAndSlots: () => bridge.dispose(),
  closeStateStore: () => state.close(),
});
```

---

## 本地验证命令

```bash
npm run typecheck
npm test
```
