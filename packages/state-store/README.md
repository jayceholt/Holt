# `@holt/state-store`

Holt 单库 SQLite WAL 持久化底座（`HoltStateStore`）：在同一 `DatabaseSync` 连接上统一提供路由表（`routes`）、任务账本（`tasks`）、任务卡与多 Attempt 围栏（`cards`）、邮箱（`mailbox`）、入站收件箱（`ingressInbox`）、任务卡收件箱 CAS（`cardInbox`）以及同库单事务原子交接器（`cardHandoff`）。

---

## 文档导航（Diátaxis Compass）

| 你的目标 | 阅读入口 | 文档象限 |
| :--- | :--- | :--- |
| 理解 **M1 TaskCard / TaskAttempt / CardInbox / 单事务 Handoff** 架构与权衡 | [PR #26–#32 M1 设计文档](../../docs/26-32-pr26-pr32-m1-task-card-inbox.md) | **Explanation & ADR** |
| 查询 SQLite Schema v3 三表、10 索引、存储层 API 与 `CardHandoffError` 错误码 | [M1 接口与 Schema v3 参考](../../docs/26-32-pr26-pr32-m1-task-card-inbox.md#四详细设计与接口参考reference) | **Reference** |
| 了解 `IngressInbox` 表结构与词法校验机制（PR `#19`–`#21`） | [PR #10–#24 Router & IngressInbox 文档](../../docs/10-24-pr10-pr24-router-ingress.md) | **Reference** |
| 查看多子进程 WAL 竞态、8 行故障注入、真实 `SIGKILL` 恢复与 6 条 SQL 最终不变量 | [M1 验证矩阵与回滚](../../docs/26-32-pr26-pr32-m1-task-card-inbox.md#八验证矩阵回滚策略与决策记录testing-rollback--adr) | **Operations** |

---

## 30 秒快速上手（Quickstart）

```ts
import { initDataDir } from "@holt/bootstrap";
import { HoltStateStore } from "@holt/state-store";

const { paths } = initDataDir("./data");
const store = HoltStateStore.open(paths.dbFile);

// 同库挂载 7 个存储组件：
// store.routes / store.tasks / store.cards / store.mailbox /
// store.ingressInbox / store.cardInbox / store.cardHandoff
const activeCards = store.cards.listActiveBySession("session-1");
console.log(activeCards);

store.close();
```

---

## 本地验证命令

```bash
npm run typecheck
npm test
```
