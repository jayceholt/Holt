# Holt 工程文档总索引

本目录采用「一模块一权威设计文档 + 两位零填充 PR 序号前缀」规范维护全仓演进记录与接口规格，融合 **Google Design Doc**、**Diátaxis 四象限**、**Stripe API Reference** 与 **ADR 决策日志**。

## 模块权威设计文档（按 PR 演进顺序）

| 文档 | 覆盖 PR 范围 | 所属模块 | 概要 |
| :--- | :---: | :--- | :--- |
| [10-24-pr10-pr24-router-ingress.md](./10-24-pr10-pr24-router-ingress.md) | PR `#10`–`#24` | `@holt/router` / `@holt/state-store` | Router 入口骨架、安全守卫与处理器注册表、确定性路由解析 `RouteResolver`、Prompt 主链路前半段及 `IngressInbox` 分车道持久化缓冲 |
| [26-32-pr26-pr32-m1-task-card-inbox.md](./26-32-pr26-pr32-m1-task-card-inbox.md) | PR `#26`–`#32` | `@holt/contracts` / `@holt/bootstrap` / `@holt/state-store` / `@holt/router` | **M1 TaskCard & CardInbox**：任务卡与多 Attempt 领域契约、SQLite Schema v3 增量迁移、三层围栏、CardInbox CAS 与显式广播、同库单事务原子交接、Router/Dispatcher 全链路切换 |
| [33-39-pr33-pr39-m2-card-router-cmd-wake.md](./33-39-pr33-pr39-m2-card-router-cmd-wake.md) | PR `#33`–`#39` | `@holt/contracts` / `@holt/bootstrap` / `@holt/ingress-adapter` / `@holt/state-store` / `@holt/router` | **M2 CardRouter & Command/Wake**：Card 级双入口路由、SQLite Schema v4 三表与单事务提交器、零 LLM 硬匹配解析器、受限 LLM 白名单分类与 30 天查重、9 类快车道原子控制指令、隔离巡检与 V2 消费器切换 |
| [40-46-pr40-pr46-m3-task-coordinator-attempt.md](./40-46-pr40-pr46-m3-task-coordinator-attempt.md) | PR `#40`–`#46` | `@holt/contracts` / `@holt/bootstrap` / `@holt/state-store` / `@holt/router` / `@holt/task-coordinator` | **M3 TaskCoordinator & Attempt 调度器**：TaskCard/Attempt/RunEpoch 三层解耦、Schema v5 六表伴生设计与防篡改触发器、原子命令与 supersede、多节点并发槽位 CAS 与老化队列、零 shell Git Worktree 与节点本地所有权围栏、审批热/冷双路径与 16 步崩溃恢复闭环 |
| [47-53-pr47-pr53-m4-approval-gate.md](./47-53-pr47-pr53-m4-approval-gate.md) | PR `#47`–`#53` | `@holt/contracts` / `@holt/bootstrap` / `@holt/state-store` / `@holt/approval-gate` / `@holt/task-coordinator` | **M4 ApprovalGateManager 审批闸门与安全执行围栏**：SecretGuard 优先 Pre-Tool 门禁与防污染提案哈希、SQLite Schema v6 `approval_requests`（`STRICT, WITHOUT ROWID`）与不可逆触发器、决议与执行认领两道独立 CAS、60s 热宽限/冷恢复协调器桥接、单 Timer 默认 `unref()` 超时泵、确定性游标分页崩溃恢复与 `INV-01..INV-15` 全量证明 |
| [54-60-pr54-pr60-m5-engine-gateway-mailbox-relay.md](./54-60-pr54-pr60-m5-engine-gateway-mailbox-relay.md) | PR `#54`–`#60`（#60 预计） | `@holt/engine-gateway` / `@holt/mailbox-relay` | **M5 Worker 执行与回执中继**，三种引擎适配、Schema v7、围栏结算、产物验证、人工 ACK 与统一恢复 |
| [61-71-pr61-pr71-m6-control-plane-events-foreground-llm.md](./61-71-pr61-pr71-m6-control-plane-events-foreground-llm.md) | PR `#61`–`#71` | `@holt/control-plane` / `@holt/router` / `@holt/web-mvp` | **M6 控制面、事件流与前台 LLM**，SQLite v8、HTTP V1 幂等命令、Workspace 快照、SSE 重放、前台路由与崩溃恢复 |
| [81-89-pr81-pr89-m7-trigger-scheduler.md](./81-89-pr81-pr89-m7-trigger-scheduler.md) | PR `#81`–`#89` | `@holt/trigger-scheduler` / `@holt/state-store` / `@holt/control-plane` | **M7 TriggerScheduler 定时唤醒**，SQLite v9、UTC Cron、脚本门控、租约恢复、七个管理端点与隔离消费 |

## 包内快速入口（Diátaxis Compass）

- [`packages/router/README.md`](../packages/router/README.md) — `@holt/router` 30 秒快速上手与文档导航
- [`packages/state-store/README.md`](../packages/state-store/README.md) — `@holt/state-store` 30 秒快速上手与文档导航
- [`packages/task-coordinator/README.md`](../packages/task-coordinator/README.md) — `@holt/task-coordinator` 30 秒快速上手与文档导航
- [`packages/approval-gate/README.md`](../packages/approval-gate/README.md) — `@holt/approval-gate` 30 秒快速上手与文档导航
- [`packages/engine-gateway/README.md`](../packages/engine-gateway/README.md) — `@holt/engine-gateway` 30 秒快速上手与文档导航
- [`packages/mailbox-relay/README.md`](../packages/mailbox-relay/README.md) — `@holt/mailbox-relay` 30 秒快速上手与文档导航
- [`packages/control-plane/README.md`](../packages/control-plane/README.md) — `@holt/control-plane` 30 秒快速上手与文档导航
- [`packages/trigger-scheduler/README.md`](../packages/trigger-scheduler/README.md) — `@holt/trigger-scheduler` 30 秒快速上手与文档导航

## 全局架构蓝图（静态说明）

- [`holt.html`](./holt.html) — Holt 全景架构说明
- [`holt-mvp.html`](./holt-mvp.html) — Holt MVP 里程碑架构说明
- [`architecture/Holt-系统迭代总架构图.html`](./architecture/Holt-系统迭代总架构图.html) — Holt 唯一迭代架构母图（`v1.0–v9.0`，仓库单一事实源）
- [`architecture/verify-arch-versions.mjs`](./architecture/verify-arch-versions.mjs) — 架构图 10 版本历史回溯与 SVG/JS 语法校验脚本
