# M6 ControlPlane、事件流与 Foreground LLM 工程权威设计文档

| 元信息 | 内容 |
| :--- | :--- |
| 模块 | `@holt/control-plane` 接入 Web，组合 Router、State Store、Approval Gate 和 Mailbox Relay |
| 基线 | HTTP V1 · SQLite v8 `control_plane_v1` · #70 实现 · #71 文档 |
| 阅读入口 | [包内指南](../packages/control-plane/README.md) · [契约](../packages/contracts/src/control-plane.ts) · [组合根](../packages/control-plane/src/runtime.ts) |

> **30 秒速览**　Web 提交消息，202 表示已持久接收。Router 按车道处理，显式投卡绕过模型，其余请求可直接回复、投卡、建卡或请求人工选择。SQLite 保存最终结果，SSE 推送草稿和变更。断线超出重放窗口时重新读取 Workspace。后台执行归 [M5](./54-60-pr54-pr60-m5-engine-gateway-mailbox-relay.md)，高风险决议归 [M4](./47-53-pr47-pr53-m4-approval-gate.md)。

## 一、PR 演进映射

#66–#70 按交付记录列远端 SHA，括号内为当前分支对应的本地 SHA。

| PR | 分支 | Commit | 交付 |
| :--- | :--- | :--- | :--- |
| #61 | `feat/m6-1-control-plane-contracts` | `65d9593` | contracts V1 DTO、10 种 ControlEvent 联合与 sink、`ForegroundLlmPortV1`、`explicitCardId`、旧 DTO `@deprecated`、web-mvp 类型兼容 |
| #62 | `feat/m6-2-control-plane-sqlite-schema` | `b8f4e2f` | bootstrap v8 三表，state-store 的 `controlResults`、`controlCommands`、`streamClock` 及 `inImmediateTx` / `*InTx` |
| #63 | `feat/m6-3-card-lane-atomic-completion` | `98c19e0` | `web_client` 归一化、`formatTurnId(inboxSeq)` 生成 `ing:<inboxSeq>`、按卡分道、`PreparedRoutePlan`、`IngressClaimContext`、`IngressCompletionPort` 原子 CAS 与提交后观察者 |
| #64 | `feat/m6-4-control-plane-http-server` | `9e4f7fe` | 新包 `@holt/control-plane`，`node:http`、`localBearer`、Origin 与正文校验、幂等命令、13 条路由、Workspace 投影、`enqueueInTx` / `rerouteInTx`、`ControlPlaneV1HttpClient` |
| #65 | `feat/m6-5-control-plane-sse-events` | `c564605` | `EventDispatcher`、`EventBridge`、`createSseWriter`、`ingressVisibility`、单调游标、有界环、背压与心跳、`Last-Event-ID` 重放和 409 重同步，Web `EventStream` / `EventState` / `decodeEvents` |
| #66 | `feat/m6-6a-upstream-safety-fixes` | `56e073a` (`37e3535`) | 审批 `prepareDecision` / `recoverLocked` / `replayReady`，`card-routing-tx-bridge` 原子撤销、保留溢出旧摘要、非托管终态保护、`(attemptId, nodeId, runEpoch)` 停止围栏，Router 取消和恢复边界 |
| #67 | `feat/m6-6b-foreground-router-handler` | `c40ba9c` (`2ee6c5d`) | Router `validateForegroundDecision`、`InvalidForegroundDecision`、`createForegroundHandler` |
| #68 | `feat/m6-6c-foreground-fetch-adapter` | `c5f9ffd` (`53eda11`) | 前缀缓存友好的 `buildForegroundPrompt`、`readProviderSse` / `checkedChoice` / `ProviderFailure`、`createForegroundFetch`、`createLegacyReceiptSummarizer`、回环夹具与单测 |
| #69 | `feat/m6-6d-control-plane-runtime` | `373dc4a` (`4aac390`) | `createControlPlaneRuntime` 保留原型 ACL，`repairExhaustedForegroundTurns` 启动修复，handlers 重放再鉴权，回执 `resolveLegacySessionOwner`，`close()` 排空 |
| #70 | `test/m6-6e-foreground-e2e` | `a0a94b4` (`42f072a`) | 仅 `foreground-crash.ts` 和 `foreground-e2e.test.ts`，E2E-01..16 与边界回归，真实 SQLite、回环 HTTP/SSE 和子进程退出，无生产改动或 `t.mock` |
| #71 | `docs/m6-control-plane-events-foreground-llm` | 本 PR | 本文、[总索引](./README.md)、包内 Compass |

## 二、Context / Goals & Non-Goals

同一条 Web 消息有三个时间点。HTTP 确认入队，前台 turn 完成路由或回复，后台 Attempt 可能稍后才交付报告。调用方用 `turnId` 关联前两步，用 `cardId` 和 `attemptId` 追踪执行。`claimNo` 区分崩溃后的重新认领。

目标是让网络重试、进程重启和慢订阅者都能回到授权范围内的已提交状态。模型只能建议路由、生成回复和摘要。执行、审批授权、产物核验由领域端口负责。M6 不提供永久事件日志、跨进程多写者调度或模型调用恰好一次保证。

## 三、架构与接口参考

```mermaid
flowchart TD
  W["Web MVP"] -->|"Bearer + JSON"| H["HTTP V1 / handlers"]
  H -->|"命令 + 重放记录"| S["SQLite WAL"]
  H -->|"提交后唤醒"| R["Web Router / 按车道认领"]
  R -->|"非显式投卡"| L["Foreground LLM / fetch"]
  L -->|"校验建议或回复"| R
  R -->|"结果 + 认领 CAS"| S
  H -->|"预审与决议"| A["Approval Gate"]
  A --> S
  M["Mailbox Relay / ReportPump"] --> S
  S -->|"提交后投影"| B["EventBridge / EventDispatcher"]
  R -->|"有效认领的临时 delta"| B
  B -->|"SSE"| W
  S -->|"Workspace 快照"| W
```

### SQLite v8

[初始化](../packages/bootstrap/src/init-data.ts) 启用 WAL 和外键，安装并校验 [三张 STRICT 表](../packages/bootstrap/src/control-schema.ts)。外层 `inImmediateTx` 持有写事务，内部调用同步 `*InTx` 方法，避免分段提交。

| 表 | 键与约束 | Store 操作 |
| :--- | :--- | :--- |
| `control_turn_results` | `inbox_seq` 主键引用 `ingress_inbox`，`claim_no` 标记认领，`revision` 仅 1、2；`result_json` 为 quick / posted / choose / failed | `controlResults.recordResultInTx` 写结果，`resolveChoiceInTx` 结算选择 |
| `control_command_replays` | 主键 `(actor_id, request_key)`，保存 `request_hash`、`response_json` 和 `created_at` | `controlCommands.executeInTx` 同事务应用或重放 |
| `control_stream_clock` | `singleton = 1`，初始 `epoch = 0` | `streamClock.allocateEpochInTx` 分配新代际，计数器留在进程内 |

[完成器](../packages/state-store/src/ingress-completion-store.ts) 在提交时核对认领，过期返回 `stale_claim`。投卡和结果一起落库。提交后投影失败时 [EventBridge](../packages/control-plane/src/event-bridge.ts) 尝试使游标失效，客户端从快照恢复，避免重复投递。

### HTTP V1

[路由与正文](../packages/control-plane/src/http-router.ts) · [命令](../packages/control-plane/src/handlers.ts) · [投影](../packages/control-plane/src/workspace.ts)。所有 POST 都带 JSON、Origin 和唯一的 `Idempotency-Key` 请求头。同一逻辑操作重试沿用原键。下表 DTO 名按契约定义文件书写。

| 方法与路径 | 输入 | 成功 |
| :--- | :--- | :--- |
| `GET /v1/workspace` | 无正文 | 200 `WorkspaceSnapshotV1` |
| `GET /v1/events` | 可选 `Last-Event-ID` | 200 `text/event-stream` |
| `POST /v1/chat` | `ChatRequest` | 202 `IngressAccepted` |
| `POST /v1/cards/:id/messages` | `CardMessageRequest` | 202 `IngressAccepted` |
| `POST /v1/messages/:id/withdraw` | `WithdrawRequest` | 200 `CardInboxView` |
| `POST /v1/messages/:id/reroute` | `RerouteRequest` | 200 `RerouteResult` |
| `POST /v1/disambiguations/:id/pick` | `PickRequest` | 200 `PostedResult` |
| `POST /v1/cards/:id/new_attempt` | `NewAttemptRequest` | 200 `CardView` |
| `POST /v1/cards/:id/stop` | `StopCardRequest` | 200 `CardView` |
| `POST /v1/cards/:id/reassign` | `ReassignCardRequest` | 200 `CardView` |
| `POST /v1/cards/:id/archive` | `ArchiveCardRequest` | 200 `CardView` |
| `POST /v1/approvals/:id/decide` | `DecideApprovalRequest` | 200 `ApprovalResolution` |
| `POST /v1/mailbox/:id/ack` | `{}` | 200 `MailboxAck` |

卡生命周期命令同时提交 `expectedRevision` 与 `expectedAttemptId`，stop 必须指定非空 Attempt。pick 要求 `expectedRevision: 1`。审批只有 `edit_args` 接受且要求 `editedArgs`。收到 202 后按 `inboxSeq` 查 `turns`，待 `result` 非空再判断去向。

### ControlEvent 与恢复

[事件契约](../packages/contracts/src/control-events.ts) 中 ControlEvent 是下表事件族的简称。实际输入联合为 `ControlEventInput`，`ControlEventSink.publish` 接收输入，线上 `ControlPlaneEventV1` 增加 `eventId`、`timestamp` 和 `attention`（strong / live / silent）。

| type | data 与消费方式 |
| :--- | :--- |
| `chat.delta` | `TurnRef`、`sessionId`、`index`、`delta`，按认领和下标拼草稿 |
| `chat.settled` | `TurnRef` 与 `ok`，成功取 `reply`，失败取 `code` |
| `route.receipt` | `RouteReceipt`，按 `revision` 更新路由结果 |
| `route.disambiguate` | `TurnRef`、版本与 `ChoiceResult`，展示候选和过期时间 |
| `card.updated` | `CardView`，更新卡与当前 Attempt |
| `card.inbox.updated` | `CardInboxView`，跟踪消息状态和 `replacedBy` |
| `attempt.updated` | `AttemptView`，区分请求停止与终态 |
| `approval.requested` | `ApprovalView`，展示待审项 |
| `approval.resolved` | `ApprovalResolution`，区分 decided / expired / superseded |
| `mailbox.report` | `MailboxReportView`，展示报告，消费需另发 ACK |

[Dispatcher](../packages/control-plane/src/event-dispatcher.ts) 用 `(epoch << 64n) + counter`，线上传十进制字符串。用 `BigInt` 比较，经过可见性过滤后允许跳号。默认环上限 4,096 条、8 MiB，单帧 256 KiB。[SSE writer](../packages/control-plane/src/sse-writer.ts) 默认最多 32 个连接，15 秒心跳，背压等待上限 10 秒。

[EventStream](../packages/web-mvp/src/event-stream.ts) 先恢复快照和 `cursor`，再订阅后续事件。旧代际、低于 `floor` 或超前的游标触发 409 `RESYNC_REQUIRED`。丢弃旧游标，重取包含 `cards`、`cardInbox`、`attempts`、`turns`、`drafts`、`approvals`、`reports` 的快照后续订。重连本身不会消费报告。

### 核心导出与错误处理

| 来源 | 接入点与责任 |
| :--- | :--- |
| [包出口](../packages/control-plane/src/index.ts) / [端口](../packages/control-plane/src/ports.ts) | `createControlPlaneServer` 只组装 HTTP，调用方负责 `start()`。`createControlPlaneRuntime` 返回时已启动。`createControlPlaneDomainPorts` 提供卡生命周期实现，`createReceiptAdapters` 连接回执和报告 |
| [前台端口](../packages/contracts/src/foreground-llm.ts) | `ForegroundLlmPortV1` 是 `ForegroundLlmPort` 的导出别名，含 `routeByCardSummaries`、`streamQuickReply`、`summarizeReceipt` |
| [Router](../packages/router/src/foreground-handler.ts) / [决策校验](../packages/router/src/foreground-decision.ts) | `createForegroundHandler` 先走确定性匹配。`validateForegroundDecision` 只接受 quick、post、create、choose。`InvalidForegroundDecision` 有候选时转人工选择，无候选时失败 |
| [Fetch](../packages/control-plane/src/foreground-fetch.ts) / [Provider SSE](../packages/control-plane/src/provider-sse.ts) | `createForegroundFetch` 只对快速回复启用流式传输。路由、回复、摘要默认超时分别为 4、30、5 秒。`checkedChoice` 校验输出，`readProviderSse` 要求正常停止并收到 `[DONE]` |
| [Web 客户端](../packages/web-mvp/src/api-client.ts) | `ControlPlaneV1HttpClient` 封装命令和授权头，`EventStream` 驱动 `EventState`，`decodeEvents` 解析事件流 |

[ControlPlaneFault 映射](../packages/control-plane/src/errors.ts) 与 [HTTP 错误封装](../packages/control-plane/src/server.ts) 使用 `ControlPlaneError`，含 `requestId` 和 `error`（`code`、`message`、`retryable`、可选 `currentRevision`）。仅 429、500、503 标记可重试。

| HTTP | error.code | 客户端动作 |
| :--- | :--- | :--- |
| 400 / 405 / 415 | `INVALID_REQUEST` | 分别检查输入、方法、媒体类型 |
| 401 / 403 / 404 | `UNAUTHORIZED` / `FORBIDDEN` / `NOT_FOUND` | 核验凭证、来源、权限和资源 |
| 409 | `VERSION_CONFLICT`、`MESSAGE_NOT_PENDING`、`ATTEMPT_CHANGED`、`CARD_ARCHIVED` | 刷新后重新确认意图 |
| 409 | `IDEMPOTENCY_CONFLICT` | 核对原请求，仅新操作使用新键 |
| 409 | `RESYNC_REQUIRED` | 恢复 Workspace |
| 410 / 413 | `CHOICE_EXPIRED` / `PAYLOAD_TOO_LARGE` | 重新发起选择或缩小正文 |
| 429 / 500 / 503 | `RATE_LIMITED` / `INTERNAL_ERROR` / `UNAVAILABLE` | 记录请求号，有限退避重试 |

`ProviderFailure` 另有 `PROVIDER_TIMEOUT`、`PROVIDER_UNAVAILABLE`、`PROVIDER_INVALID_OUTPUT`、`PROVIDER_STREAM_TRUNCATED`、`PROVIDER_CANCELLED`。排查已接收消息时查看 turn 结果，不能从 202 推断模型成功。

## 四、Alternatives Considered & Trade-offs

| 决策 | 备选 | 收益与代价 |
| :--- | :--- | :--- |
| 审批异步预审、事务内同步决议 | 持 SQLite 写锁等待外部检查 | 缩短锁占用，预审期间可能发生竞争，提交仍须 CAS，通知失败靠 `replayReady` 补发 |
| 原生 fetch 与手写 SSE 解析 | Provider SDK | 可控的字节预算、取消和重试边界，需自行测试分片 UTF-8、多行帧与截断 |
| epoch + counter、有界环和 409 | 无限缓冲 | 内存有上界，离线过久需重新加载快照，临时逐字历史不可恢复 |
| 重放检查现有权限，版本条件只用于首次应用 | 每次重做可变版本检查 | 已成功命令不会因自身推进版本而失败，需逐类维护资源归属检查 |
| 保留 domain 实例并绑定方法 | 展开为普通对象 | 保留原型上的 ACL 与 `this`，调用方需管理实例生命周期 |
| 解析器单测与真实 E2E 分层 | 全部经进程级测试 | 快速定位坏帧，同时验证真实锁与崩溃窗口，需维护回环夹具 |

## 五、安全威胁模型与跨切面约束

- **冒用与 CSRF**　默认监听 `127.0.0.1` 随机端口。`localBearer` 对令牌摘要做恒时比较。Host 和 Authorization 必须唯一，拒绝 cross-site。POST 必须来自允许的 Origin，默认仅服务自身。无 Origin 仅允许 GET 且 `Sec-Fetch-Site` 缺省或为 same-origin。生产凭证与模型密钥分开保管。
- **资源耗尽**　POST 只接受 `application/json`，正文最多 262,144 字节，文本最多 65,536 字节，附件最多 16 个，幂等键最多 128 字符。慢读者触发背压时暂停写入，超时断开。
- **越权与撤权**　快照和事件按主体及卡过滤，候选也要检查。可解析的会话验证 `principalId`，旧会话应显式配置 `canAccessCard`。重放按 `actorId` 和键查找，以方法、规范路径和归一正文计算哈希。命中后重新核对发送者、卡权限、审批授权或报告所有者，改投需同时检查两张卡。撤权后不要继续展示本地缓存。
- **提示注入**　[Prompt](../packages/control-plane/src/foreground-prompts.ts) 仅对静态系统消息计算 `staticPrefixHash`。动态历史、按 ID 排序的卡、输入或回执放在尾部，JSON 中尖括号转义为 `\u003c` 和 `\u003e`，防止伪造结束标签。分隔符不能保证模型服从。决策必须精确匹配字段，post 限候选，choose 限 1–8 个互异候选，create 标题最多 120 个码点。
- **陈旧写入与回执**　认领失效后丢弃旧 delta。停止只记录意图，由执行回执确认终态。仅已结算且非 progress 的报告进入投递路径，旧会话归属无法确认时报警并保留未确认回执。
- **恢复与停机**　持有 `CoordinatorLock` 后恢复 Web 认领，为缺结果的失败 Web prompt 补 `RECOVERY_EXHAUSTED`，清理过期路由并按配置恢复审批与回执。`close()` 拒绝新写入，关闭流，等待 HTTP 写入、在途回执、路由和报告泵结束，再释放锁。外部注入的 `store` 由调用方关闭。
- **依赖边界**　[包清单](../packages/control-plane/package.json) 仅声明仓内运行时依赖，新增第三方运行时依赖为零。使用 Node 内建 HTTP、fetch 与 SQLite。

## 六、How-To 与验收

### 本地快速回复

仓库根目录，Node.js ≥ 22.18.0，已安装工作区依赖。先执行 `npm run build`。以下 Bash 示例只连接[回环夹具](../packages/control-plane/src/foreground-fixture.ts)，独立临时库退出时清理。示例只演示聊天，未接入审批和回执。

```bash
node --input-type=module <<'JS'
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { initDataDir } from "@holt/bootstrap";
import { createControlPlaneRuntime, createForegroundFetch, localBearer } from "@holt/control-plane";
import { ControlPlaneV1HttpClient, EventStream } from "@holt/web-mvp/dist/api-client.js";
import { provider, answer, delta, done } from "./packages/control-plane/dist/foreground-fixture.js";

await provider((res, body) => {
  if (body.stream) res.end(delta("Hello") + done);
  else answer(res, JSON.stringify({ kind: "quick" }));
}, async ({ endpoint }) => {
  const root = mkdtempSync(join(tmpdir(), "holt-m6-"));
  const token = crypto.randomUUID();
  let runtime, stream, listening;
  try {
    const llm = createForegroundFetch({ endpoint, model: "test", apiKey: "test-local-token" });
    runtime = await createControlPlaneRuntime({
      dbFile: initDataDir(root).paths.dbFile, llm,
      auth: localBearer(token, { actorId: "operator", principalId: "user", scopes: ["workspace"] })
    });
    const client = new ControlPlaneV1HttpClient(runtime.url, token);
    const until = async ok => {
      for (let i = 0; i < 500; i++) { if (ok()) return; await wait(20); }
      throw new Error("Timed out");
    };
    const settled = new Set();
    stream = new EventStream(client, { onEvent(e) {
      console.log(e.type, e.data);
      if (e.type === "chat.settled") settled.add(e.data.turnId);
    } });
    listening = stream.start();
    await until(() => runtime.dispatcher.connections > 0);
    const accepted = await client.chat({ conversationKey: "chat", text: "hi" }, "demo-1");
    await until(() => settled.has(accepted.turnId));
    const turn = (await client.workspace()).turns.find(t => t.turnId === accepted.turnId);
    if (turn?.result?.kind !== "quick") throw new Error("Expected quick reply");
    console.log(turn.result.reply.summary);
  } finally {
    stream?.close();
    await listening;
    await runtime?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
JS
```

预期看到 `chat.delta`、`chat.settled`，最后输出 `Hello`。替换模型时将 `endpoint` 设为完整 POST 地址，使用受信配置中的 `model` 和 `apiKey`。排查重试时在同一实例上用同一键和正文再次调用 `chat`，对比 `inboxSeq`，无需等待第二次结算。

### 实测验证矩阵

下列全仓数字来自 #70 交付验收记录。命令见[根脚本](../package.json)。文档变更未重跑全仓，场景编号与 Node 测试计数分开统计。

| 检查 | 验收结果 |
| :--- | :--- |
| `npm run typecheck` | PASS |
| `npm test` | **1,195/1,195 PASS**，14 suites，0 fail，0 skipped，新增 `t.mock` 为 0 |
| `npm run build:web-mvp` | PASS |

已有构建时执行 `node --test packages/control-plane/dist/foreground-fetch.test.js packages/control-plane/dist/foreground-e2e.test.js`。[适配器单测](../packages/control-plane/src/foreground-fetch.test.ts) 验证帧解析、取消、预算与首个 delta 后禁止重试。[E2E](../packages/control-plane/src/foreground-e2e.test.ts) 使用真实 SQLite 与 HTTP/SSE，[子进程](../packages/control-plane/src/foreground-crash.ts) 在指定阶段退出。

| 场景 | 观察点 | 场景 | 观察点 |
| :--- | :--- | :--- | :--- |
| E2E-01 | 快速回复顺序分片，只结算一次 | E2E-09 | 游标淘汰后 409 与快照恢复 |
| E2E-02 | 显式投卡先持久化再发回执，绕过模型 | E2E-10 | 并发审批只有一个胜者 |
| E2E-03 | 卡无运行中 Worker 仍可收信 | E2E-11 | claim 与 withdraw 两种顺序均先 CAS 者胜 |
| E2E-04 | 消歧后 pick 仅投递一次 | E2E-12 | 并发改投只生成一个替代消息 |
| E2E-05 | 同车道 100 条 FIFO，无丢失或重复 | E2E-13 | 新 Attempt 隔离迟到回执，仅替换过期租约 |
| E2E-06 | 回复阻塞 30 秒仍能接收 HTTP | E2E-14 | 非法路由转人工，坏帧、截断和超时只失败一次并释放车道 |
| E2E-07 | 202 后退出，恢复 pending 并修复耗尽的认领 | E2E-15 | 重连不自动 ACK，不重复强提醒 |
| E2E-08 | SQL 提交后、发布前退出，快照仍含结果 | E2E-16 | 历史、卡和用户输入变化不影响静态前缀 |

边界回归另覆盖原型 ACL、非 BMP 标题、重复建卡确认、模型等待期间归档、冷审批恢复、旧会话归属、通知失败后重放及停机期间的流水线写入。

### 无损回滚与恢复

1. 升级前停写并等待所有写者关闭，留存可恢复的完整数据目录副本，包含可能仍存在的 WAL 配套文件。在隔离副本验证恢复，记录最后一次确认的命令和未消费报告。
2. 故障时先隔离入口，等待 `close()` 完成并确认锁已释放。另存当前 v8 完整副本，保留升级后所有写入。禁止直接删表、回拨 epoch 或用旧备份覆盖线上库。
3. 优先仅回退客户端或切回已验证兼容 v8 的实现。隔离验证启动恢复、turn 与卡收件箱对应关系、命令重放、审批和未 ACK 报告。客户端重新拉取快照后再开放流量。
4. 若必须回 v7，仅在确认升级后没有新增写入时恢复升级前副本。有新增写入时保留 v8 为权威库，停写并前向修复，待离线迁移与逐项对账通过再切换。这里没有自动无损降级脚本。

### ADR 决策日志

| 编号 | 状态 | 决策与复审条件 |
| :--- | :--- | :--- |
| M6-01 | 采纳 | 命令响应与领域写入同事务，发布在提交后。引入多写者前复审锁与故障恢复 |
| M6-02 | 采纳 | 快照负责恢复，事件环负责短期续传。若要求离线逐事件审计，另评估持久日志 |
| M6-03 | 采纳 | 模型输出只作为候选决策，权限归服务端。新增操作须扩展校验与越权测试 |
| P2 Follow-ups | 非阻断建议 | 统计重同步频率、背压断连和预审耗时，评估重放记录保留期限及离线降级对账工具 |
