# M7 TriggerScheduler 定时唤醒工程权威设计文档

| 元信息 | 内容 |
| :--- | :--- |
| 范围 | PR #81–#89 · HTTP V1 · SQLite Schema v9 · `trigger_scheduler_v1` |
| 入口 | [包内指南](../packages/trigger-scheduler/README.md) · [契约](../packages/contracts/src/trigger.ts) · [组合根](../packages/control-plane/src/runtime.ts) |
| 上下游 | [M6 控制面](./61-71-pr61-pr71-m6-control-plane-events-foreground-llm.md) 管理规则，[M2 路由](./33-39-pr33-pr39-m2-card-router-cmd-wake.md) 处理报告和巡检卡 |

> **30 秒速览**　用 `POST /v1/triggers` 注册周期或一次性检查。到点后本地脚本返回是否唤醒，只有放行的事件才进收件箱。
> 用 `GET /v1/triggers/:id/runs` 查进度。`enqueued` 表示持久入箱，最终路由结果看 `outcome`。无需配置服务即可按第六节运行临时库示例。

## 一、PR 演进映射

下表用本地提交定位实现。#89 为本文所在分支。

| PR | 分支 | 本地提交 | 交付 |
| :--- | :--- | :--- | :--- |
| #81 | `feat/m7-1-trigger-contract-wake` | `5cdaa3c` | 计划、策略、运行与存储契约，`ScheduledWakeAdapter` |
| #82 | `feat/m7-2-trigger-schema-v9` | `82b5573` | v9 安装、迁移与开库校验 |
| #83 | `feat/m7-3-trigger-store` | `c91c1ae` | `SqliteTriggerStore`、认领、过期恢复和原子入队 |
| #84 | `feat/m7-4-utc-cron-planner` | `d67058e` | 工作区、包分层、UTC Cron 与漏触发规划 |
| #85 | `feat/m7-5-scheduler-pump` | `aee59ec` | 调度循环、可注入时钟、注册表脚本与停机 |
| #86 | `feat/m7-6-trigger-http` | `3c9b8fc` | 七个端点、授权、命令重放与版本冲突 |
| #87 | `feat/m7-7-wake-runtime` | `c1016ec` | 按空间隔离消费、提交前复核与运行时启停 |
| #88 | `test/m7-8-scheduler-e2e` | `e630d4a` | 真实时钟、回环 HTTP、双写者竞争、升级与重启测试 |
| #89 | `docs/m7-9-trigger-scheduler-docs-arch-v9` | 本 PR | 本文、包指南、索引与[母图 v9.0](./architecture/Holt-系统迭代总架构图.html)及回切校验 |

## 二、Context / Goals & Non-Goals

服务可能错过多个计划点，脚本执行中也可能发生暂停、撤权或进程退出。
排障时先区分三个阶段。计划点有没有生成运行记录？脚本有没有放行并入箱？路由提交时是否仍获授权？
每个阶段各有持久化证据，避免把脚本成功误当作已建卡。

- [@holt/trigger-scheduler](../packages/trigger-scheduler/package.json) 属于 Layer 1，运行时仅依赖 Layer 0 的 `@holt/contracts`，第三方运行时依赖为零。
- Layer 2 的 `@holt/state-store` 实现存储端口。Layer 3 的 `@holt/control-plane` 注入存储、门控和编码函数，组合适配器与路由。
- 计划按 UTC 计算，范围限本空间。M7 不提供本地时区转换、任意远程命令执行、删除端点或脚本外部副作用恰好一次保证。
- 门控无需模型。脚本应只读或按 `wakeId` 去重，租约过期后可能再次执行。

## 三、架构与接口参考

```mermaid
flowchart TD
  H["HTTP V1 / 授权与重放"] --> T["triggers / 规则与游标"]
  T --> P["planDueFires / 漏触发规划"]
  P --> R["trigger_runs / 物化与认领"]
  R --> G["ScriptGatePort.check / 事务外执行"]
  G -->|不唤醒或失败| S["settle / 抑制、重试或失败"]
  G -->|放行| A["ScheduledWakeAdapter / 编码"]
  A --> I["settle + enqueueInTx / 同库事务"]
  I -->|提交后通知| W["wakeOnly / 专用消费者"]
  W --> C["guardTriggerRevision / 路由事务"]
  C --> O["报告、投递或拒绝回执"]
  O --> V["TriggerRunView / 运行视图"]
  R --> V
```

### 3.1 SQLite Schema v9

[初始化](../packages/bootstrap/src/init-data.ts) 在 v8 之后执行 `installTriggerSchema` 和 `verifyTriggerSchema`，写入 `schema_migrations`。
[开库](../packages/state-store/src/sqlite.ts) 核查九条迁移及结构。[DDL](../packages/bootstrap/src/trigger-schema.ts) 按 SQL 词法单元比对定义，能识别同名索引丢失唯一性。
两张新表均为 `STRICT`。v8 → v9 原位追加，保留既有业务行、迁移时间和 `sqlite_sequence`。重复初始化不重建历史表。

| 表 | 标识与约束 | 排障字段 |
| :--- | :--- | :--- |
| `triggers` | 主键 `trigger_id`，`cron` 与 `run_at` 恰选一项，按 `space_id`、`principal_id` 归属 | `enabled`、`revision`、`next_fire_at`、`misfire`、`catch_up_limit` |
| `trigger_runs` | 主键 `wake_id`，外键 `trigger_id`，唯一键 `(trigger_id, scheduled_at)`，`inbox_seq` 唯一且引用 `ingress_inbox` | `trigger_revision`、`status`、`attempts`、`retry_at`、`lease_until`、`error_code` |

| 五个显式索引 | 键顺序 | 范围 |
| :--- | :--- | :--- |
| `idx_trigger_due` | `space_id, next_fire_at, trigger_id` | 已启用且有游标 |
| `idx_trigger_owner` | `space_id, principal_id, trigger_id` | 所有规则 |
| `idx_trigger_ready` | `retry_at, scheduled_at, trigger_id` | `ready` |
| `idx_trigger_lease` | `lease_until, wake_id` | `running` |
| `idx_trigger_running` | `trigger_id` | 仅 `running`，唯一 |

### 3.2 UTC 计划与 Misfire

[规划器](../packages/trigger-scheduler/src/cron.ts) 接受非负整数毫秒，计划时间上限 8,640,000,000,000,000。
`parseCron(expression)` 返回 `CronSchedule`。`nextAfter(t)` 严格晚于 t，`previousAtOrBefore(t)` 包含 t，找不到更早计划点时返回 `undefined`。

五字段依次为分 0–59、时 0–23、日 1–31、月 1–12、周 0–7（0 和 7 均为周日）。
表达式最多 256 字符，空格分隔，支持数字、列表、范围、星号及范围或星号上的正整数步长。
日与周展开去重后都受限时取并集，一方全匹配时按另一方过滤。非法表达式和不可能日期抛 `RangeError`。

`computeInitialNextFireAt(schedule, now)` 取未来第一个周期点或严格晚于当前时间的 `runAt`。
`planDueFires(trigger, now, misfireGraceMs)` 返回 `scheduledTimes` 与 `nextFireAt`。游标为空或尚未到期时保持原值。

| 策略 | 到期时选取 | 例：每分钟一次，游标 10:00，当前 10:05:20 |
| :--- | :--- | :--- |
| `skip` | 仅取最近点，迟到时间须严格小于宽限期，默认 60 秒 | 10:05 |
| `fire_once` | 仅取最近点，不限迟到时长 | 10:05 |
| `catch_up` | 从当前时间反查最近 N 点，按升序返回，N 为 1–10，HTTP 默认 3 | 10:03、10:04、10:05 |

周期计划处理后推进到当前时间之后，例中为 10:06。一次性计划至多生成一条记录，即使因迟到跳过也清空游标。
例如每天 10:00 的任务在 10:01 整恢复，默认 `skip` 会丢弃当天计划，`fire_once` 会补一次。

### 3.3 CAS 认领、租约与结算

[调度器](../packages/trigger-scheduler/src/scheduler.ts) 需要 `spaceId`、`store`、`gate`、`encodeWake`。
默认 `tickIntervalMs=1000`、`dueBatchLimit=32`、`maxConcurrency=4`、`leaseMs=30000`、`gateTimeoutMs=5000`。
门控超时必须短于租约。可注入 `SchedulerClock`，默认 `systemSchedulerClock` 使用不阻塞进程退出的定时器。

1. 每轮先 `recoverExpired`，再 `listDue`。对每条计划调用 `materialize`，按启用状态、版本和旧游标做 CAS，推进与插入 `ready` 同事务。
2. [运行存储](../packages/state-store/src/trigger-runs.ts) 生成 `tw-<triggerId>-<scheduledAt>`。同一计划点冲突时跳过插入。
3. `claimNext` 只认领当前空间、版本匹配且到重试时间的记录。同一规则有更早的待执行项或正在执行项时等待。
4. 认领核对 `ready` 和旧尝试次数，转 `running`、次数加一并设租约。事务外调用 `gate.check`，避免持写锁等待子进程。
5. `settle` 核对运行及规则标识、状态、次数、版本、启用状态和 `lease_until > now`。失效返回 `false`，不再写入。
6. 放行时 `enqueueInTx` 与写入 `enqueued`、`inbox_seq` 同事务。提交并确认已入箱后才调用 `onEnqueued`，通知失败交给 `onError`。
7. [规则替换](../packages/state-store/src/trigger-store.ts) 取消该规则的 `ready` 和 `running`，已入箱的旧消息留给提交守卫处理。

可重试失败前两次分别退避 1 秒、5 秒，最多认领三次。租约到期时，失效配置转 `cancelled`，仍有效且未耗尽则立即回到 `ready`。
只有 `failed` 行带 `error_code`。下表列出完整白名单。

| error_code | 含义与处理 |
| :--- | :--- |
| `gate_failed` | 子进程执行失败等，可重试。未知失败码最终也归入此项 |
| `gate_timeout` | 门控超时，可重试，检查脚本耗时 |
| `gate_invalid_output` | 输出格式或唤醒编码错误，不重试 |
| `gate_unavailable` | 注册表找不到脚本，不重试 |
| `lease_expired` | 第三次认领仍过期，恢复时判失败 |
| `source_conflict` | 入箱返回 `deduplicated`，不接管已有消息 |
| `max_attempts` | 存储允许的错误码。普通门控重试耗尽保留实际失败码 |

### 3.4 ControlPlane HTTP V1

[请求校验](../packages/control-plane/src/http-router.ts) · [触发器处理](../packages/control-plane/src/trigger-http.ts) · [命令事务](../packages/control-plane/src/handlers.ts)。
成功均返回 200。沿用 M6 身份认证。POST 要求允许的 Origin、JSON 和 `Idempotency-Key`，不接受查询参数。

| 方法与路径 | 输入 | 返回 |
| :--- | :--- | :--- |
| `GET /v1/triggers` | 可选 `after`、`limit` | `{ triggers, nextAfter }` |
| `GET /v1/triggers/:id` | 无查询参数 | `TriggerRecord` |
| `GET /v1/triggers/:id/runs` | 可选 `before`、`limit` | `{ runs, nextBefore }` |
| `POST /v1/triggers` | `TriggerWrite` | `TriggerRecord`，初始版本 1 |
| `POST /v1/triggers/:id/update` | 完整 `TriggerWrite` 加 `expectedRevision` | 替换后的规则 |
| `POST /v1/triggers/:id/pause` | `{ expectedRevision }` | 禁用并清空游标 |
| `POST /v1/triggers/:id/resume` | `{ expectedRevision }` | 启用并重新计算未来计划点 |

分页默认 50，范围 1–100。规则按编号升序，运行按计划时间降序，下一页分别传上一页的 `nextAfter` 和 `nextBefore`，返回空游标时结束。
`TriggerRunView` 包含 `wakeId`、`scheduledAt`、`triggerRevision`、`status`、`attempts`、`inboxSeq`、`errorCode`、`ingressStatus` 和 `outcome`。
结果可为空，或为 `wake_report` 带摘要、`delivered` 带卡号、`rejected` 带拒绝码。

创建示例假设服务已注册并授权 `disk-check`。客户端不传所有者或任务编号。

```json
{
  "cron": "0 8 * * 1-5",
  "enabled": true,
  "scriptGateCommand": "disk-check",
  "suggestedGoal": "检查工作日磁盘余量",
  "policy": { "mode": "report" },
  "misfire": "fire_once"
}
```

改为一次性检查时用未来的 `runAt` 替换 `cron`。巡检模式必须传布尔值 `policy.suppressActiveDuplicate`，报告模式省略该字段。
非 `catch_up` 策略只能省略 `catchUpLimit` 或设为 1。暂停期间错过的一次性计划可通过一次 `POST /v1/triggers/:id/update` 同时提交未来的 `runAt` 和 `enabled: true` 一步恢复，也可先在禁用状态下更新为未来的 `runAt`，再用更新后的版本调用 `POST /v1/triggers/:id/resume`。

| HTTP | 错误码 | 调用方动作 |
| :--- | :--- | :--- |
| 400 | `INVALID_REQUEST` | 检查字段、计划、注册表和不可变的脚本键 |
| 401 / 403 | `UNAUTHORIZED` / `FORBIDDEN` | 检查身份、来源与当前授权 |
| 404 | `NOT_FOUND` | 核对编号、空间和所有者 |
| 409 | `IDEMPOTENCY_CONFLICT` | 同一键的请求不一致，核对原操作 |
| 409 | `VERSION_CONFLICT` | 读取最新规则，确认意图后用新键和新版本提交 |
| 503 | `UNAVAILABLE` | 检查是否配置 `triggerAccess` 及服务可用性 |

## 四、Alternatives Considered & Trade-offs

| 备选方案 | 采用的方案及代价 |
| :--- | :--- |
| 从停机时刻逐分钟回放 | 从当前时间反查，限制补发数量，较旧计划点会舍弃 |
| 提交入箱后另写运行状态 | 共用连接和写事务，消除中途退出产生的孤立消息，存储实现必须支持同步事务 |
| 每次重试先校验版本 | 重放优先，避免成功请求被自己推进的版本拒绝，需额外复核当前授权 |
| 共用网页消费者 | 独立唤醒消费者保留 M6 完成语义，运行时需协调两套启停和恢复范围 |

## 五、安全威胁模型与跨切面约束

### 5.1 配置归属与撤权

`TriggerAccess` 提供空间和权限检查。服务端从 `spaceId` 与认证主体的 `principalId` 构造归属，固定渠道 `cli` 和会话 `trigger:<triggerId>`。
列表先查读权限，再逐条校验脚本权限。写入校验脚本授权和 `hasGate`。巡检写入缺少 `canCreateInspectionCard` 或未获许可时默认拒绝。
`scriptGateCommand` 不可变，防止更换脚本后沿用同一编号读取历史。切换脚本时暂停旧规则并新建。

### 5.2 幂等、重放与 CAS

按 `actorId` 和请求键查重，命令与响应同事务持久化。网络超时后沿用原键、原路径与正文。
幂等重放先于 CAS。命中后对当前记录和保存响应重验写权限，不重复检查旧版本或一次性时间是否仍在未来。
首次修改要求 `expectedRevision` 匹配，成功后版本加一。并发写入发生冲突时不要自动覆盖。

### 5.3 ScriptGate 执行边界

[createRegistryScriptGate](../packages/trigger-scheduler/src/script-gate.ts) 只用注册表中的 `GateProgram` 指定 `file`、`args` 和 `cwd`。
`execFile` 固定 `shell: false`，限定 `1 ≤ maxBuffer ≤ 65_536` 字节，默认取上限。超时或取消发送 `SIGKILL`。
环境只显式传入固定 `PATH=/usr/bin:/bin`、`HOLT_TRIGGER_ID`、`HOLT_WAKE_ID`、`HOLT_SCHEDULED_AT`。程序仍拥有宿主进程权限，应仅注册可信脚本。

标准输出只接受 JSON 对象，必填布尔值 `shouldWake`，可选非空 `summary`，拒绝额外字段、控制字符和孤立代理项。
返回 `{"shouldWake":false}` 结算为 `suppressed`。放行时缺摘要则使用 `suggestedGoal`。

### 5.4 Web 与 Wake 隔离

M6 的 `SqliteIngressInboxStore` 与 `BufferedRouterOrchestrator` 两处都保留 `webOnly: true`。
[唤醒组合](../packages/control-plane/src/trigger-runtime.ts) 单独设置 `scheduledWakeSpaceId`，仅恢复和认领本空间关联已入箱运行的消息。
`CardRoutingConsumer` 使用 `wakeOnly: true`，跳过全局过期扫描和回执重放。提交后 `notifyPending()` 通知消费。

`resolveTrustedTriggerScope` 从运行与规则恢复可信范围。`guardTriggerRevision` 在路由提交事务内再次核对唤醒编号、规则编号、入箱序号、状态、版本与空间。
用持久化 `principalId` 同时作为主体和操作者编号，权限范围数组为空。复核脚本存在性、写权限和适用的巡检建卡权限。
若配置 `authorizeWake` 必须显式返回 `true`。规则已停用或缺失返回 `trigger_disabled`，版本失效或授权不符返回 `unauthorized`。

### 5.5 Runtime 启停顺序

`createControlPlaneRuntime` 的 `triggers` 可选。未配置时不创建唤醒消费者和调度定时器。配置时提供 `access`、注册表 `gates` 或自定义 `gate`，后者优先。

1. 获取 `CoordinatorLock`，恢复网页认领、修复耗尽的前台请求，清理过期路由，再按配置恢复审批和回执。
2. 依次启动 HTTP 服务、Web 路由、Wake 消费者、`TriggerScheduler` 和可选报告泵。启动异常走同一清理路径。
3. 幂等 `close()` 标记停止并开始关闭 HTTP，停止调度器，等待在途门控、结算和通知退出，再停止 Wake 消费者。
4. 等待 Web 编排器、报告泵、HTTP 写入和在途回执，汇总失败，最终释放锁。仅关闭运行时自建的存储。

## 六、How-To 与验收

### 真实唤醒与故障恢复

仓库根目录使用 Node.js ≥ 22.18.0，安装好工作区依赖。以下命令在临时库运行[端到端测试](../packages/control-plane/src/trigger-scheduler-e2e.test.ts)，无需模型密钥。

```bash
npm run build
node --test --test-concurrency=1 packages/control-plane/dist/trigger-scheduler-e2e.test.js
```

首例以真实时钟和 Node 子进程检查 HTTP 暂停、恢复与关闭。其余覆盖两轮升级、双工作线程竞争、租约接管、入箱回滚与重启、撤权、配置竞争和混合队列隔离。
排查无回执时先查规则游标，再查运行状态。若已入箱，按 `inboxSeq` 对照入站状态和路由结果，避免重复创建规则。

### 实测验证矩阵

| 检查 | 结果 |
| :--- | :--- |
| `npm test` | **1,272/1,272 PASS**，含 M7，零 `t.mock` |
| `npm run test:harness` | **43/43 PASS**，含架构校验测试 |
| `node docs/architecture/verify-arch-versions.mjs` | 十个版本、20 个节点、90 条往返路径，v9.0 已实现 17、方案已定 0、未实现 3 |
| `node scripts/lint-holt.mjs --all --require-gates` | 0 Error |

### 无损回滚与恢复

1. 升级前停写、关闭写者，备份完整 v8 数据目录及仍存在的 WAL 配套文件。先在隔离副本验证升级前后业务行、迁移记录与序列。
2. 故障时隔离入口，等待 `close()` 完成并另存 v9 全量副本。需要暂停调度时可用兼容 v9 的运行时省略 `triggers`，保留未消费消息。
3. 恢复前核对计划游标、租约、入箱序号和命令重放记录。中断的门控等待租约过期后接管，已入箱消息由专用消费者恢复。
4. 仅在确认升级后没有新增业务写入时切回 v8 备份。已有写入则保留 v9 权威库并前向修复，完成离线迁移和逐项对账后再切换。禁止直接删表或改迁移号。

### ADR 决策日志

| 编号 | 已采纳决策 | 复审条件 |
| :--- | :--- | :--- |
| M7-01 | 固定 UTC，限量补发 | 引入业务时区时补充夏令时歧义规则 |
| M7-02 | 脚本在事务外执行，按租约和尝试次数结算 | 允许外部写操作前明确副作用去重协议 |
| M7-03 | 持久化归属，消费提交时重新鉴权 | 跨空间共享规则前重新设计历史可见性 |
