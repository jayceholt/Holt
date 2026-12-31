# `@holt/task-coordinator`

Holt **M3 TaskCoordinator & Attempt 调度器**核心执行编排包：实现「`TaskCard`（稳定业务身份） / `TaskAttempt`（可替换执行身份） / `RunEpoch`（单次执行授权）」三层分离，提供卡片命令编排（`TaskCoordinator`）、多节点公平排队与槽位 CAS 调度（`TaskScheduler`）、审批热/冷双路径与崩溃恢复生命周期管理（`CoordinatorLifecycle`），以及节点侧本地所有权围栏与零 shell Git Worktree 物理隔离（`LocalAttemptOwnerStore`、`GitWorktreeManager`、`NodeSupervisor`）。

> 运行时依赖边界：本包运行时**仅依赖 `@holt/contracts` 与 Node.js 内置模块**，所有存储与邮箱交互通过 `ports.ts` 抽象注入。

---

## 文档导航（Diátaxis Compass）

| 你的目标 | 阅读入口 | 文档象限 |
| :--- | :--- | :--- |
| 理解 **M3 TaskCoordinator & Attempt 调度器**全貌、三层身份与双层状态机（PR `#40`–`#46`） | [PR #40–#46 M3 设计文档](../../docs/40-46-pr40-pr46-m3-task-coordinator-attempt.md) | **Explanation / Reference / ADR** |
| 查询 Schema v5 六张 `STRICT` 表、导出 API 与 `CoordinatorCommandError / SupervisorError / WorktreeIsolationError` 错误码 | [M3 详细设计与错误码参考](../../docs/40-46-pr40-pr46-m3-task-coordinator-attempt.md#四详细设计与接口参考reference) | **Reference（Stripe-Style Spec）** |
| 3 分钟组装 `TaskCoordinator`、`TaskScheduler`、`NodeSupervisor` 与 `CoordinatorLifecycle` | [M3 端到端实操指南](../../docs/40-46-pr40-pr46-m3-task-coordinator-attempt.md#七实操指南how-to-recipes) | **How-To / Quickstart** |
| 查看 674 项全仓实测验证矩阵、16 步双连接双 Git 验收、6 项数据库不变量与 ADR | [M3 验证矩阵与 ADR 日志](../../docs/40-46-pr40-pr46-m3-task-coordinator-attempt.md#八验证矩阵6-项数据库不变量回滚策略与-adr-日志) | **Operations & ADR** |

---

## 30 秒快速上手（Quickstart）

```ts
import { initDataDir, verifyTaskCoordinatorSchema } from "@holt/bootstrap";
import { HoltStateStore, SqliteCoordinatorCardInboxTx } from "@holt/state-store";
import {
  CoordinatorLifecycle,
  GitWorktreeManager,
  LocalAttemptOwnerStore,
  NodeSupervisor,
  TaskCoordinator,
  TaskScheduler,
} from "@holt/task-coordinator";

const { paths } = initDataDir("./data");
const state = HoltStateStore.open(paths.dbFile);
const cardInbox = new SqliteCoordinatorCardInboxTx(state.db);
const ownerStore = LocalAttemptOwnerStore.open("./data/local-owners.db");

const supervisor = new NodeSupervisor({
  nodeId: "local",
  ownerStore,
  worktrees: new GitWorktreeManager({ worktreesRoot: paths.worktreesDir }),
  resolveRepoRoot: () => "/path/to/repo",
  sessionFactory: {
    async createSession() {
      return {
        async wake() { return "accepted"; },
        async stop() { return "stopped"; },
      };
    },
  },
});

const coordinator = new TaskCoordinator({ store: state.coordinator, cardInbox });
const scheduler = new TaskScheduler({ store: state.coordinator });
const lifecycle = new CoordinatorLifecycle({
  coordinator,
  scheduler,
  store: state.coordinator,
  mailbox: state.mailbox,
  cardInbox,
  resolveRuntime: id => (id === "local" ? supervisor : undefined),
  verifySchema: () => verifyTaskCoordinatorSchema(state.db),
});

await lifecycle.recoverOnStartup();
```

---

## 本地验证命令

```bash
npm run typecheck
npm test
```
