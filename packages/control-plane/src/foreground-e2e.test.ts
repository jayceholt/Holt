import { ApprovalGateManager, computeProposalHash } from "@holt/approval-gate";
import test from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { CoordinatorLock } from "@holt/state-store";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { initDataDir } from "@holt/bootstrap";
import { computeStaticPrefixHash, makeScopeKey, workerReceiptId, type ControlPlaneEventV1 } from "@holt/contracts";
import { HoltStateStore, SqliteCardRoutingTxBridge } from "@holt/state-store";
import { ControlPlaneHttpError, ControlPlaneV1HttpClient, EventStream, EventState } from "@holt/web-mvp/dist/api-client.js";
import { createForegroundFetch, createControlPlaneDomainPorts, createControlPlaneRuntime, localBearer, repairExhaustedForegroundTurns } from "./index.js";
import { answer, delta, done, provider } from "./foreground-fixture.js";

const scope = { spaceId: "local", principalId: "user", channel: "web_client", conversationKey: "chat" } as const;
const chat = (text: string) => ({ text, conversationKey: "chat" });
const token = "test-local-token";
const clientAt = (url: string) => new ControlPlaneV1HttpClient(url, token);
async function until(ok: () => unknown) {
  for (let i = 0; i < 500; i++) { if (ok()) return; await delay(10); }
  assert.fail("Expected state transition did not occur");
}
function seed(store: HoltStateStore) {
  const bridge = new SqliteCardRoutingTxBridge({ db: store.db });
  for (const cardId of ["A", "B"]) bridge.createCardWithPaths(scope,
    { cardId, cardNo: "T-" + cardId, title: "Work " + cardId, brief: "Inspect" });
}
type Runtime = Awaited<ReturnType<typeof createControlPlaneRuntime>>;
type Calls = Parameters<Parameters<typeof provider>[1]>[0]["calls"];
type Hooks = {
  domain?: import("./ports.js").ControlPlaneDomainPorts;
  authorize?(): Promise<boolean>;
  alarm?(error: unknown): void;
  owner?: boolean;
  notify?(): void;
  beforeAnswer?(): void;
};
type Fixture = Runtime & { approvalGate: ApprovalGateManager; llm: ReturnType<typeof createForegroundFetch>; dbFile: string; client: ControlPlaneV1HttpClient; events: ControlPlaneEventV1[]; stream: EventStream;
  resolved: string[]; advance(ms: number): void; calls: Calls; notifications: ControlPlaneEventV1[]; release(): void; setDecision(value: unknown): void };
function scenario(run: (f: Fixture) => Promise<void>, phase?: "pending" | "claimed" | "committed", maxEvents = 4096, hooks: Hooks = {}) {
  let decision: unknown = { kind: "quick" };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let time = 0;
  const timers = new Map<AbortController, number>();
  function advance(ms: number) {
    time += ms;
    for (const [controller, at] of timers) if (time >= at) controller.abort();
  }
  return provider(async (res, body) => {
    if (body.stream) {
      const message = body.messages.at(-1)!.content;
      if (message.includes("slow")) { res.write(delta("draft")); await gate; }
      if (message.includes("cutoff")) { res.end(delta("draft")); return; }
      if (message.includes("badtext")) { res.end(delta("draft") + delta("\0") + done); return; }
      if (message.includes("unpaired")) { res.end(delta("\ud800") + done); return; }
      res.end(delta("Hello") + delta("世界") + done);
    } else if (body.messages.at(-1)!.content.includes("<receipt>")) answer(res, "Worker finished");
    else { hooks.beforeAnswer?.(); answer(res, decision === "badjson" ? "{" : JSON.stringify(decision)); }
  }, async ({ calls, endpoint }) => {
    const llm = createForegroundFetch({ endpoint, model: "test", apiKey: token, timeoutSignal(ms) {
      const controller = new AbortController();
      timers.set(controller, time + ms);
      return controller.signal;
    } });
    const root = mkdtempSync(join(tmpdir(), "holt-s6-"));
    try {
      const dbFile = initDataDir(root).paths.dbFile;
      if (phase) {
        const child = fork(new URL("./foreground-crash.js", import.meta.url), [dbFile, endpoint, phase]);
        try {
          const [url] = await once(child, "message");
          const accepted = await clientAt(url).chat(chat("recover"));
          assert.equal(accepted.accepted, true);
          const exited = once(child, "exit");
          child.send("exit");
          assert.equal((await exited)[0], 0);
        } finally { if (child.exitCode === null) child.kill(); }
      }
      const store = HoltStateStore.open(dbFile);
      try {
        const resolved: string[] = [];
        const approvalGate = new ApprovalGateManager({ store: store.approvals,
          coordinator: {
            async onApprovalWaiting() {},
            async onApprovalResolved(signal) {
              hooks.notify?.();
              if (!store.db.isTransaction && store.db.prepare("SELECT 1 FROM control_command_replays WHERE actor_id=?").get("operator"))
                resolved.push(signal.approvalId);
              return { kind: "ignored", reason: "not_eligible" };
            },
          },
          authorizer: { canDecide: actor => hooks.authorize?.() ?? actor === "operator" },
          riskClassifier: { classify: () => "L2_EXTERNAL_WRITE" },
          secretGuard: { inspect: async (_, args) => { if (args.blocked) throw new Error("blocked"); return { kind: "clean" }; } },
          proposalBuilder: { buildProposal: ({ args, rewritten }) => ({ ...proposal, args, rewritten }) } });
        const runtime = await createControlPlaneRuntime({ store, llm, approvalGate, limits: { maxEvents },
          maxAttempts: phase === "claimed" ? 1 : 3, domain: hooks.domain ?? { ...createControlPlaneDomainPorts(store, () => true),
            canAccessCard: actor => actor.actorId !== actor.principalId && actor.scopes.includes("workspace") },
          receipts: { authorize: () => true, alarm(error) { hooks.alarm?.(error); },
            resolveLegacySessionOwner: hooks.owner ? session => session === "legacy" ? { principalId: "user" } : null : undefined, redact: text => text,
            artifacts: { async verify() { await gate; return { kind: "invalid", code: "unavailable" }; } } },
          auth: header => header === "Bearer viewer" ? { actorId: "viewer", principalId: "user", scopes: ["workspace"] }
            : localBearer(token, { actorId: "operator", principalId: "user", scopes: ["workspace"] })(header) });
        const client = clientAt(runtime.url);
        const events: ControlPlaneEventV1[] = [], notifications: ControlPlaneEventV1[] = [];
        const stream = new EventStream(client, { state: new EventState(e => notifications.push(e)),
          onEvent(e) { events.push(e); } });
        const listening = stream.start();
        try {
          await until(() => runtime.dispatcher.connections);
          await run({ ...runtime, approvalGate, llm, dbFile, resolved, advance, client, events, notifications, stream, calls, release, setDecision(d) { decision = d; } });
        } finally { release(); stream.close(); await runtime.close(); await listening; }
      } finally { store.close(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("E2E-01 quick chat streams ordered chunks then settles once", () => scenario(async ({ client, events, stream }) => {
  const accepted = await client.chat(chat("hello"));
  assert.ok(accepted.accepted);
  await until(() => stream.state.settled.has(accepted.turnId));
  assert.deepEqual(events.map(e => e.type), ["chat.delta", "chat.delta", "route.receipt", "chat.settled"]);
  assert.deepEqual(events.filter(e => e.type === "chat.delta").map(e => [e.data.index, e.data.delta]), [[0,"Hello"],[1,"世界"]]);
  assert.equal(stream.state.drafts.size, 0);
}));

test("E2E-02 explicit delivery persists before receipt and bypasses model", () => scenario(async f => {
  seed(f.store);
  const turn = await f.client.cardMessage("A", { text: "direct" });
  await until(() => f.stream.state.receipts.has(turn.turnId));
  assert.equal(f.store.cardInbox.listByIngress(turn.inboxSeq)[0]?.guidance, "direct");
  assert.equal(f.calls.length, 0);
}));

test("E2E-03 card without running worker accepts message", () => scenario(async f => {
  seed(f.store);
  f.store.db.exec("UPDATE task_attempts SET phase='closed' WHERE card_id='A'");
  assert.equal(f.store.cards.getAttempt(f.store.cards.get("A")!.activeAttemptId!)?.phase, "closed");
  const turn = await f.client.cardMessage("A", { text: "queued" });
  await until(() => f.store.cardInbox.listByIngress(turn.inboxSeq).length);
  assert.equal(f.calls.length, 0);
}));

test("E2E-04 disambiguation and pick publish exactly one delivery", () => scenario(async f => {
  seed(f.store);
  f.setDecision({ kind: "choose", cardIds: ["A","B"] });
  const turn = await f.client.chat(chat("which"));
  await until(() => f.stream.state.choices.size);
  const choice = [...f.stream.state.choices.values()][0]!;
  assert.equal(f.store.cardRouting.get(turn.inboxSeq)?.state, "open");
  const picks = await Promise.allSettled(["A","B"].map(cardId =>
    f.client.pick(choice.choiceId, { cardId, expectedRevision: 1 })));
  assert.equal(picks.filter(p => p.status === "fulfilled").length, 1);
  assert.equal(f.store.cardInbox.listByIngress(turn.inboxSeq).length, 1);
  assert.equal(f.calls.length, 1);
}));

test("E2E-05 100 same-lane messages preserve FIFO without loss or duplicates", () => scenario(async f => {
  seed(f.store);
  const ids = [];
  for (let i = 0; i < 100; i++) ids.push((await f.client.cardMessage("A", { text: String(i) })).inboxSeq);
  await until(() => f.stream.state.receipts.size === 100);
  const rows = f.store.db.prepare("SELECT ingress_seq,guidance FROM card_inbox ORDER BY card_seq").all();
  assert.deepEqual(rows.map(r => r.ingress_seq), ids);
  assert.deepEqual(rows.map(r => r.guidance), ids.map((_,i) => String(i)));
  assert.deepEqual(f.events.filter(e => e.type === "route.receipt").map(e => e.data.inboxSeq), ids);
}));

test("E2E-06 held 30s reply does not block HTTP acceptance", () => scenario(async f => {
  const slow = await f.client.chat(chat("slow"));
  await until(() => f.stream.state.drafts.size);
  f.advance(29999);
  assert.equal(f.store.ingressInbox.getBySeq(slow.inboxSeq)?.status, "processing");
  assert.equal(f.store.db.isTransaction, false);
  const next = await f.client.chat(chat("next"));
  assert.ok(next.accepted);
  assert.equal(f.stream.state.settled.size, 0);
  f.advance(1);
  await until(() => f.store.ingressInbox.getBySeq(slow.inboxSeq)?.status === "failed");
  assert.equal(f.store.ingressInbox.getBySeq(slow.inboxSeq)?.lastError, "PROVIDER_TIMEOUT");
  await until(() => f.store.controlResults.getByInboxSeq(next.inboxSeq)?.result.kind === "quick");
  f.release();
}));

test("E2E-07 process exit after 202 recovers pending and repairs exhausted claims", async () => {
  await scenario(async f => {
    await until(() => f.store.controlResults.getByInboxSeq(1));
    assert.equal((await f.client.workspace()).turns[0]?.result?.kind, "quick");
  }, "pending");
  await scenario(async f => {
    assert.deepEqual((await f.client.workspace()).turns[0]?.result,
      { kind: "failed", code: "RECOVERY_EXHAUSTED", retryable: false });
    assert.equal(repairExhaustedForegroundTurns(f.store), 0);
  }, "claimed");
});

test("E2E-08 exit after SQL commit before publication restores authoritative workspace", () => scenario(async f => {
  const result = (await f.client.workspace()).turns[0]?.result;
  assert.ok(result?.kind === "quick" && result.reply.summary === "durable");
  assert.equal(f.calls.length, 0);
}, "committed"));

test("E2E-09 evicted SSE cursor requires 409 and workspace resync", () => scenario(async f => {
  const cursor = (await f.client.workspace()).cursor;
  f.stream.close();
  await f.client.chat(chat("offline"));
  await until(() => f.store.controlResults.getByInboxSeq(1));
  await assert.rejects(f.client.events(cursor)[Symbol.asyncIterator]().next(),
    error => error instanceof ControlPlaneHttpError && error.status === 409 && error.envelope.error.code === "RESYNC_REQUIRED");
  assert.equal((await f.client.workspace()).turns[0]?.result?.kind, "quick");
}, undefined, 2));

const proposal = { args: {}, rewritten: false, toolRevision: "1", policyRevision: "1",
  effectScope: "repo", proposedAction: "write file", impactSummary: "changes repo" };
function waiting(f: Fixture) {
  seed(f.store);
  const attemptId = f.store.cards.get("A")!.activeAttemptId!;
  const runFence = "0".repeat(36), approvalId = "1".repeat(36);
  f.store.db.prepare("UPDATE task_ledger SET status='running',active_attempt_id=?,run_fence=? WHERE task_id='A'")
    .run(attemptId, runFence);
  const call = { taskId: "A", attemptId, toolCallId: "call", toolName: "write", riskLevel: "L2_EXTERNAL_WRITE", proposal } as const;
  const created = f.store.approvals.createRequest({ ...call, approvalId, runFence, timeoutPolicy: "auto_cancel",
    nowMs: Date.now(), proposalHash: computeProposalHash(call) });
  assert.equal(created.kind, "created");
  return { approvalId, attemptId, runFence };
}

test("E2E-10 concurrent approval decisions have one winner", () => scenario(async f => {
  const { approvalId } = waiting(f);
  const viewer = new ControlPlaneV1HttpClient(f.url, "viewer");
  assert.equal((await viewer.workspace()).cards.length, 2);
  await assert.rejects(viewer.decide(approvalId, { decision: "approve", expectedRevision: 1 }), { status: 403 });
  assert.equal(f.store.approvals.get(approvalId)?.phase, "pending");
  const results = await Promise.allSettled([f.client.decide(approvalId, { decision: "approve", expectedRevision: 1 }),
    clientAt(f.url).decide(approvalId, { decision: "reject", expectedRevision: 1 })]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.ok(results.some(r => r.status === "rejected" && r.reason.status === 409));
  assert.notEqual(f.store.approvals.get(approvalId)?.phase, "pending");
  assert.deepEqual(f.resolved, [approvalId]);
}));

async function queued(f: Fixture) {
  seed(f.store);
  const accepted = await f.client.cardMessage("A", { text: "work" });
  await until(() => f.stream.state.receipts.has(accepted.turnId));
  return (await f.client.workspace()).cardInbox[0]!;
}

for (const first of ["claim", "withdraw"]) test("E2E-11 first CAS wins " + first, () => scenario(async f => {
  const row = await queued(f);
  let start!: () => void, unlock!: () => void;
  const ready = new Promise<void>(resolve => { start = resolve; });
  const barrier = new Promise<void>(resolve => { unlock = resolve; });
  const claim = async () => {
    await ready;
    if (first !== "claim") await barrier;
    return f.store.cardInbox.claimNext("A", f.store.cards.get("A")!.activeAttemptId!, Date.now(), 5000);
  };
  const withdraw = async () => {
    await ready;
    if (first !== "withdraw") await barrier;
    return f.client.withdraw(row.messageId, { expectedRevision: row.revision });
  };
  const claims = claim(), withdrawals = withdraw();
  start();
  await (first === "withdraw" ? withdrawals : claims);
  unlock();
  if (first === "claim") await assert.rejects(withdrawals, { status: 409 });
  assert.equal(!!await claims, first === "claim");
  assert.equal(f.store.cardInbox.getVersioned(Number(row.messageId))?.record.status, first === "claim" ? "claimed" : "withdrawn");
}));

test("E2E-12 concurrent reroute creates one replacement", () => scenario(async f => {
  const row = await queued(f);
  const results = await Promise.allSettled([f.client, clientAt(f.url)].map(c =>
    c.reroute(row.messageId, { targetCardId: "B", expectedRevision: row.revision })));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.deepEqual((await f.client.workspace()).cardInbox.map(m => m.cardId), ["B"]);
}));

function running(store: HoltStateStore, sessionId = makeScopeKey(scope)) {
  const now = Date.now();
  const { coordinator } = store;
  const { scheduling } = coordinator;
  scheduling.registerNode({ nodeId: "local", label: "Local", os: "linux", status: "online",
    lastHeartbeatAt: now, engines: ["pi"], tags: [] });
  coordinator.setLimit({ scopeId: "local", maxSlots: 2, workspaceRefs: ["repo"] });
  coordinator.dispatchCard({
    kind: "dispatch", sourceEventId: "dispatch", baseOid: "b".repeat(40),
    dispatch: { taskId: "task", sessionId, nodeId: "local", engine: "pi", goal: "Test",
      workspaceRef: "repo", constraints: [], memoryHints: [], createdAt: now },
    spec: { taskKind: "code", acceptanceCriteria: ["pass"], expectedHorizon: "short",
      prefixManifestRef: "manifest", staticPrefixHash: "a".repeat(64) },
  }, { attemptId: "a".repeat(32), nowMs: now });
  const { fence } = scheduling.reserveNextSlot(now, undefined, { workerRuntime: true })!;
  assert.ok(scheduling.confirmStarted(fence, now, 100000).ok);
  return fence;
}

test("E2E-13 new_attempt fences a late worker receipt", () => scenario(async f => {
  const fence = running(f.store);
  assert.deepEqual(f.store.coordinator.scheduling.sweepExpiredLeasesAndHot(Date.now()), []);
  assert.equal(f.store.coordinator.getCurrentAttempt("task")?.slotPhase, "held");
  const card = (await f.client.workspace()).cards[0]!;
  const next = await f.client.newAttempt("task", { expectedRevision: card.revision, expectedAttemptId: fence.attemptId });
  assert.notEqual(next.currentAttemptId, fence.attemptId);
  const result = await f.submitReceipt({ version: 1, kind: "worker.receipt", receiptId: workerReceiptId(fence, 1),
    fence, turnNo: 1, engine: "pi", phase: "done", summary: "late", artifactRefs: [], appliedClaim: null,
    tokenUsage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0 }, finishedAt: Date.now() });
  assert.equal(result.outcome, "stale");
  assert.equal(f.store.coordinator.getCurrentAttempt("task")?.attemptId, next.currentAttemptId);
  assert.equal(f.store.tasks.get("task")?.status, "queued");
}));

test("E2E-14 illegal routes only allow human confirmation", () => scenario(async f => {
  seed(f.store);
  for (const decision of [{ kind: "post", cardId: "missing" }, { kind: "post", cardId: "A", engine: "pi" }]) {
    f.setDecision(decision);
    const turn = await f.client.chat(chat("ambiguous"));
    await until(() => f.store.controlResults.getByInboxSeq(turn.inboxSeq));
    assert.equal(f.store.controlResults.getByInboxSeq(turn.inboxSeq)?.result.kind, "choose");
    assert.equal(f.store.cardInbox.listByIngress(turn.inboxSeq).length, 0);
  }
}));

test("E2E-15 reconnect replay never ACKs or repeats a strong notification", () => scenario(async f => {
  const fence = running(f.store);
  const cursor = f.stream.lastEventId!;
  const receiptId = workerReceiptId(fence, 1), finishedAt = Date.now();
  const receipt = { version: 1, kind: "worker.receipt", receiptId, fence, turnNo: 1, engine: "pi",
    phase: "blocked", summary: "blocked", artifactRefs: [], appliedClaim: null,
    tokenUsage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0 }, finishedAt };
  assert.equal((await f.submitReceipt(receipt)).outcome, "settled");
  assert.ok(f.store.coordinator.scheduling.confirmStopped(fence, Date.now()).ok);
  await f.adapters!.reports.run();
  await f.submitReceipt(receipt);
  await f.adapters!.reports.run();
  assert.equal(f.calls.length, 1);
  const prompt = f.calls[0]!.messages.at(-1)!.content;
  assert.ok(prompt.includes('"finishedAt":' + finishedAt) && prompt.includes('"nodeId":"local"'));
  const id = "report-" + receiptId;
  assert.equal(f.store.mailbox.get(id)?.payload.summary, "Worker finished");
  await until(() => f.notifications.length);
  f.stream.close();
  for await (const event of f.client.events(cursor, AbortSignal.timeout(3000))) {
    assert.equal(event.type, "mailbox.report");
    f.stream.state.apply(event);
    break;
  }
  assert.equal(f.notifications.length, 1);
  assert.equal(f.store.mailbox.get(id)?.consumed, false);
  assert.equal(f.store.workerReceipts.readReceipt(receiptId).record.ackedAt, null);
  await f.client.ack(id, {});
  assert.equal(f.store.workerReceipts.readReceipt(receiptId).record.ackedBy, "operator");
  assert.equal(f.store.mailbox.get(receiptId)?.consumed, true);
  assert.equal(f.store.mailbox.get(id)?.consumed, true);
  assert.equal((await f.client.workspace()).reports.length, 0);
}));

test("E2E-16 prefix cache survives dynamic history, card and user changes", () => scenario(async f => {
  await f.client.chat(chat("first"));
  await until(() => f.stream.state.settled.size);
  seed(f.store);
  await f.client.chat(chat("second"));
  await until(() => f.stream.state.settled.size === 2);
  const [a,b] = f.calls.filter(c => !c.stream).map(c => c.messages);
  assert.ok(a && b);
  const prefix = (messages: typeof a) => messages.slice(0,-1).map(m => m.content);
  assert.notEqual(a.at(-1)!.content, b.at(-1)!.content);
  assert.match(b.at(-1)!.content, /Hello世界.*Work A.*second/s);
  assert.equal(computeStaticPrefixHash(prefix(a)), computeStaticPrefixHash(prefix(b)));
  assert.notEqual(computeStaticPrefixHash(prefix(a)), computeStaticPrefixHash([...prefix(b), "changed rule"]));
}));

test("model create preserves full goal and model post uses the scoped candidate", () => scenario(async f => {
  f.setDecision({ kind: "create", title: "New work" });
  const text = "original\ngoal ".repeat(80).trim();
  const first = await f.client.chat(chat(text));
  await until(() => f.stream.state.receipts.has(first.turnId));
  const receipt = f.stream.state.receipts.get(first.turnId);
  assert.ok(receipt?.kind === "posted" && receipt.createdCard);
  assert.equal(f.store.tasks.get(receipt.cardId)?.goal, text);
  f.setDecision({ kind: "post", cardId: receipt.cardId });
  const next = await f.client.chat(chat("continue"));
  await until(() => f.stream.state.receipts.has(next.turnId));
  assert.equal(f.store.cardInbox.listByIngress(next.inboxSeq)[0]?.cardId, receipt.cardId);
}));

test("E2E-13 lease expiry replaces only an expired worker", () => scenario(async f => {
  const fence = running(f.store);
  const { scheduling } = f.store.coordinator;
  const expiry = f.store.coordinator.getCurrentAttempt("task")!.leaseUntil!;
  assert.deepEqual(scheduling.sweepExpiredLeasesAndHot(expiry - 1), []);
  assert.equal(scheduling.confirmStopped(fence, expiry - 1).ok, false);
  assert.equal(scheduling.sweepExpiredLeasesAndHot(expiry).length, 1);
  assert.ok(scheduling.confirmStopped(fence, expiry).ok);
  assert.notEqual(f.store.coordinator.getCurrentAttempt("task")?.attemptId, fence.attemptId);
  assert.equal(f.store.tasks.get("task")?.status, "queued");
}));

test("E2E-14 malformed, interrupted and timed out replies fail once and release the lane", () => scenario(async f => {
  for (const [text, code] of [["badjson","PROVIDER_INVALID_OUTPUT"], ["cutoff","PROVIDER_STREAM_TRUNCATED"],
    ["badtext","PROVIDER_INVALID_OUTPUT"], ["unpaired","PROVIDER_INVALID_OUTPUT"], ["slow","PROVIDER_TIMEOUT"]] as const) {
    f.setDecision(text === "badjson" ? text : { kind: "quick" });
    const turn = await f.client.chat(chat(text));
    if (text === "slow") {
      await until(() => f.stream.state.drafts.size);
      f.advance(30000);
    }
    await until(() => f.events.some(e => e.type === "chat.settled" && e.data.turnId === turn.turnId));
    const row = f.store.ingressInbox.getBySeq(turn.inboxSeq)!;
    assert.equal(row.status, "failed");
    assert.equal(row.lastError, code);
    const result = f.store.controlResults.getByInboxSeq(turn.inboxSeq)!;
    assert.equal(result.claimNo, row.attempts);
    assert.deepEqual(result.result, { kind: "failed", code, retryable: true });
    assert.equal(f.stream.state.drafts.size, 0);
    assert.equal(f.events.filter(e => e.type === "chat.settled" && e.data.turnId === turn.turnId).length, 1);
    assert.ok(f.events.every(e => e.type !== "chat.delta" || !/[\0\p{Surrogate}]/u.test(e.data.delta)));
    f.setDecision({ kind: "quick" });
    const next = await f.client.chat(chat("next"));
    await until(() => f.store.controlResults.getByInboxSeq(next.inboxSeq)?.result.kind === "quick");
  }
}));

test("non-BMP preview fits creation and archive without shortening ledger goal", () => scenario(async f => {
  const bridge = new SqliteCardRoutingTxBridge({ db: f.store.db });
  const brief = "🙂".repeat(450);
  const card = bridge.createCardWithPaths(scope, { cardId: "emoji", cardNo: "T-emoji", title: "Emoji", brief });
  assert.ok(card.brief.length < brief.length);
  assert.equal(f.store.tasks.get(card.cardId)?.goal, brief);
  assert.ok(bridge.apply({ op: "archive", cardId: card.cardId, expectedRevision: 1 }, 1).ok !== false);
  const archived = bridge.getVisible(scope, card.cardId)!;
  assert.ok(archived.closedAt && archived.brief.length && !/\p{Surrogate}/u.test(archived.brief));
  assert.equal(archived.state, "archived");
}));

test("unmanaged restart voids ready approval and fences the old attempt", () => scenario(async f => {
  const { approvalId, attemptId, runFence } = waiting(f);
  await assert.rejects(f.client.decide(approvalId,
    { decision: "edit_args", editedArgs: { blocked: true }, expectedRevision: 1 }), { status: 400 });
  const request = { decision: "approve", expectedRevision: 1 } as const;
  const accepted = await f.client.decide(approvalId, request, "approve-once");
  assert.deepEqual(await f.client.decide(approvalId, request, "approve-once"), accepted);
  assert.deepEqual(f.resolved, [approvalId]);
  assert.equal(f.store.approvals.get(approvalId)?.phase, "ready");
  await f.client.newAttempt("A", { expectedAttemptId: attemptId, expectedRevision: 1 });
  assert.equal(f.store.approvals.get(approvalId)?.phase, "void");
  assert.equal(f.store.approvalExecution.claimApprovedExecution({ approvalId, taskId: "A", attemptId,
    path: "hot", nextFence: runFence, now: Date.now }).ok, false);
  assert.equal(f.store.tasks.get("A")?.status, "queued");
}));

test("stop advances revision, drains and waits for worker confirmation", () => scenario(async f => {
  const fence = running(f.store);
  const body = { expectedRevision: f.store.cards.get("task")!.revision, expectedAttemptId: fence.attemptId };
  const stopped = await f.client.stop("task", body);
  assert.equal(stopped.revision, body.expectedRevision + 1);
  assert.equal(f.store.tasks.get("task")?.status, "running");
  assert.equal(f.store.workerRuns.get(fence.attemptId, fence.runEpoch)?.stopReason, null);
  assert.equal(f.store.coordinator.getCurrentAttempt("task")?.slotPhase, "draining");
  await assert.rejects(f.client.stop("task", body), { status: 409 });
  assert.ok(f.store.coordinator.scheduling.confirmStopped(fence, Date.now()).ok);
  assert.equal(f.store.tasks.get("task")?.status, "cancelled");
}));

test("duplicate model creation requires confirmation and emits only committed card changes", () => scenario(async f => {
  f.setDecision({ kind: "create", title: "Repeat" });
  const goal = "first line\nsecond line";
  const turn = await f.client.chat(chat(goal));
  await until(() => f.events.some(e => e.type === "card.inbox.updated"));
  assert.deepEqual(f.events.map(e => e.type), ["route.receipt", "card.updated", "card.inbox.updated"]);
  const second = await f.client.chat(chat(goal));
  await until(() => f.stream.state.choices.size);
  assert.equal(f.store.cardInbox.listByIngress(second.inboxSeq).length, 0);
  assert.equal(f.store.cardInbox.listByIngress(turn.inboxSeq).length, 1);
  assert.equal((await f.client.workspace()).cards.length, 1);
}));

test("unmanaged restart requeues a claim and fences its previous owner", () => scenario(async f => {
  const row = await queued(f);
  const old = f.store.cards.get("A")!.activeAttemptId!;
  const claim = f.store.cardInbox.claimNext("A", old, Date.now(), 5000)!;
  const next = await f.client.newAttempt("A", { expectedRevision: 1, expectedAttemptId: old });
  assert.notEqual(next.currentAttemptId, old);
  assert.equal(f.store.cardInbox.get(claim.cardSeq)?.status, "queued");
  assert.equal(f.store.cardInbox.claimNext("A", old, Date.now(), 5000), undefined);
  assert.equal(f.store.cardInbox.claimNext("A", next.currentAttemptId!, Date.now(), 5000)?.cardSeq, Number(row.messageId));
}));

test("progress neither invokes the summarizer nor publishes completion", () => scenario(async f => {
  const fence = running(f.store);
  const receiptId = workerReceiptId(fence, 1);
  const result = await f.submitReceipt({ version: 1, kind: "worker.receipt", receiptId,
    fence, turnNo: 1, engine: "pi", phase: "progress", summary: "working", artifactRefs: [], appliedClaim: null,
    tokenUsage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0 }, finishedAt: Date.now() });
  assert.equal(result.outcome, "progress");
  await f.adapters!.reports.run();
  assert.equal(f.store.workerReceipts.readReceipt(receiptId).record.reportText, null);
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.mailbox.get("report-" + receiptId), undefined);
}));

test("close rejects new submissions and drains already accepted settlement", () => scenario(async f => {
  const fence = running(f.store);
  const receiptId = workerReceiptId(fence, 1);
  const receipt = { version: 1, kind: "worker.receipt", receiptId,
    fence, turnNo: 1, engine: "pi", phase: "done", summary: "done", appliedClaim: null,
    artifactRefs: ["artifact://local/task/attempts/" + fence.attemptId + "/file"],
    tokenUsage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0 }, finishedAt: Date.now() };
  const accepted = f.submitReceipt(receipt);
  f.stream.close();
  let closed = false;
  const closing = f.close().then(() => { closed = true; });
  await assert.rejects(f.submitReceipt(receipt), /UNAVAILABLE/);
  await until(() => f.store.workerReceipts.get(receiptId));
  await delay(10);
  assert.equal(closed, false);
  f.release();
  assert.equal((await accepted).outcome, "invalid");
  await closing;
  assert.equal(f.store.workerReceipts.get(receiptId)?.outcome, "invalid");
}));

test("prototype ACL denies approval and direct creation", () => {
  class Domain {
    #allowed = false;
    canAccessCard() { return this.#allowed; }
  }
  return scenario(async f => {
    const { approvalId } = waiting(f);
    await assert.rejects(f.client.decide(approvalId, { decision: "approve", expectedRevision: 1 }), { status: 403 });
    assert.equal(f.store.approvals.get(approvalId)?.phase, "pending");
    f.setDecision({ kind: "create", title: "Denied" });
    const turn = await f.client.chat(chat("denied"));
    await f.orchestrator.drain();
    assert.equal(f.store.ingressInbox.getBySeq(turn.inboxSeq)?.status, "failed");
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM task_cards").get()?.n, 2);
  }, undefined, 4096, { domain: new Domain() });
});

test("archive and reopen invalidate cold approval and detach ledger", () => scenario(async f => {
  const { approvalId, attemptId, runFence } = waiting(f);
  await f.client.decide(approvalId, { decision: "approve", expectedRevision: 1 });
  const key = { approvalId, attemptId, taskId: "A", now: Date.now };
  assert.ok(f.store.approvalExecution.releaseHotGrace({ ...key, expectedFence: runFence, sessionLost: true }));
  await f.client.archive("A", { expectedRevision: 1, expectedAttemptId: attemptId });
  const bridge = new SqliteCardRoutingTxBridge({ db: f.store.db });
  bridge.reopen(bridge.getVisible(scope, "A")!, 3);
  assert.equal(f.store.approvals.get(approvalId)?.phase, "void");
  assert.equal(f.store.approvalExecution.claimApprovedExecution({ ...key, path: "cold", nextFence: "2".repeat(36) }).ok, false);
  assert.ok(f.store.db.prepare("SELECT 1 FROM task_ledger WHERE task_id='A' AND active_attempt_id IS NULL AND run_fence IS NULL").get());
}));

test("420-character card ID archives with intact derived number", () => scenario(async f => {
  const bridge = new SqliteCardRoutingTxBridge({ db: f.store.db, defaultScope: scope });
  const cardId = "a".repeat(420);
  bridge.create(cardId, { title: "title", brief: "brief" }, "interactive", 1);
  assert.notEqual(bridge.apply({ op: "archive", cardId, expectedRevision: 1 }, 2).ok, false);
  const archived = bridge.getVisible(scope, cardId)!;
  assert.equal(archived.cardNo, "T-" + cardId);
  assert.ok(archived.closedAt);
}));

for (const restart of [true, false]) test("ready replay after failed notification, restart=" + restart, () => {
  let lost = true;
  let allowed = true;
  return scenario(async f => {
    const { approvalId } = waiting(f);
    const request = { decision: "approve", expectedRevision: 1 } as const;
    const accepted = await f.client.decide(approvalId, request, "retry");
    assert.deepEqual(f.resolved, []);
    assert.equal(f.store.approvals.get(approvalId)?.phase, "ready");
    lost = false;
    if (restart) {
      f.stream.close();
      await f.close();
      const next = await createControlPlaneRuntime({ store: f.store, llm: f.llm, approvalGate: f.approvalGate, auth: () => undefined });
      await next.close();
    } else {
      allowed = false;
      await assert.rejects(f.client.decide(approvalId, request, "retry"), { status: 403 });
      assert.deepEqual(f.resolved, []);
      allowed = true;
      assert.deepEqual(await f.client.decide(approvalId, request, "retry"), accepted);
    }
    assert.deepEqual(f.resolved, [approvalId]);
  }, undefined, 4096, { async authorize() { return allowed; }, notify() { if (lost) throw new Error("offline"); } });
});

test("Web drain ignores external commands on other lanes", { timeout: 6000 }, () => scenario(async f => {
  const { record } = f.store.ingressInbox.enqueue({ category: "command", sourceEventId: "external",
    laneKey: "external", payload: {}, priority: "normal", createdAt: Date.now() });
  const turn = await f.client.chat(chat("respond"));
  await Promise.all([f.orchestrator.drain(), f.orchestrator.drain()]);
  assert.equal(f.store.ingressInbox.getBySeq(turn.inboxSeq)?.status, "done");
  assert.equal(f.store.ingressInbox.getBySeq(record.inboxSeq)?.status, "pending");
}));

test("two old create confirmations cannot create two duplicates", () => scenario(async f => {
  f.setDecision({ kind: "create", title: "Repeat" });
  const picks: import("@holt/contracts").ChoiceResult[] = [];
  for (let i = 0; i < 3; i++) {
    const turn = await f.client.chat(chat("repeated task"));
    await f.orchestrator.drain();
    const result = f.store.controlResults.getByInboxSeq(turn.inboxSeq)!.result;
    if (result.kind === "choose") picks.push(result);
  }
  assert.equal(picks.length, 2);
  const pick = (c: typeof picks[number]) => f.client.pick(c.choiceId, { cardId: c.candidates.at(-1)!.cardId, expectedRevision: 1 });
  await pick(picks[0]!);
  await assert.rejects(pick(picks[1]!), { status: 409 });
  assert.equal((await f.client.workspace()).cards.length, 2);
}));

test("single confirmation expires on attempt switch", () => scenario(async f => {
  const bridge = new SqliteCardRoutingTxBridge({ db: f.store.db, defaultScope: scope });
  bridge.create("A", { title: "First", brief: "first" }, "interactive", 1);
  f.setDecision({ kind: "post", cardId: "unknown" });
  const turn = await f.client.chat(chat("unknown work"));
  await f.orchestrator.drain();
  const choice = f.store.controlResults.getByInboxSeq(turn.inboxSeq)!.result;
  assert.ok(choice.kind === "choose");
  await f.client.newAttempt("A", { expectedAttemptId: f.store.cards.get("A")!.activeAttemptId!, expectedRevision: 1 });
  await assert.rejects(f.client.pick(choice.choiceId, { cardId: "A", expectedRevision: 1 }), { status: 409 });
}));

for (const allow of [false, true]) test("whitelist keeps duplicate option, canCreate=" + allow, () => {
  const checked: string[] = [];
  let store: HoltStateStore;
  return scenario(async f => {
    store = f.store;
    seed(f.store);
    f.setDecision({ kind: "create", title: "Work A" });
    await f.client.chat(chat("Inspect"));
    await until(() => f.stream.state.choices.size);
    const choice = [...f.stream.state.choices.values()][0]!;
    const result = (await f.client.workspace()).turns[0]!.result;
    assert.ok(result?.kind === "choose");
    assert.equal(choice.candidates.length, allow ? 2 : 1);
    assert.deepEqual(choice.candidates, result.candidates);
    if (allow) {
      await f.client.pick(choice.choiceId, { cardId: choice.candidates[1]!.cardId, expectedRevision: 1 });
      assert.deepEqual(checked, []);
    }
  }, undefined, 4096, { domain: { canAccessCard(_, id) { if (!store.tasks.get(id)) checked.push(id); return id === "A"; },
    ...(allow && { canCreateCard: () => true }) } });
});

test("archive during provider call fails both durable records", () => {
  let archive: () => void;
  return scenario(async f => {
    seed(f.store);
    archive = () => new SqliteCardRoutingTxBridge({ db: f.store.db }).apply({ op: "archive", cardId: "A", expectedRevision: 1 }, 1);
    f.setDecision({ kind: "post", cardId: "A" });
    const { inboxSeq } = await f.client.chat(chat("which one"));
    await f.orchestrator.drain();
    assert.equal(f.store.controlResults.getByInboxSeq(inboxSeq)?.result.kind, "failed");
    const row = f.store.ingressInbox.getBySeq(inboxSeq)!;
    assert.equal(row.status, "failed");
    assert.equal(row.lastError, "ROUTE_REJECTED");
  }, undefined, 4096, { beforeAnswer: () => archive() });
});

test("user stop can immediately restart without rewriting stop reason", () => scenario(async f => {
  const fence = running(f.store);
  const body = { expectedRevision: f.store.cards.get("task")!.revision, expectedAttemptId: fence.attemptId };
  const stopped = await f.client.stop("task", body);
  assert.equal((await f.client.workspace()).attempts[0]?.stopRequested, true);
  await f.client.newAttempt("task", { ...body, expectedRevision: stopped.revision });
  assert.equal(f.store.mailbox.get(JSON.stringify(["attempt.stop", fence.attemptId, fence.runEpoch]))?.payload.reason, "user");
}));

test("cold approval resume does not inherit epoch one stop", () => scenario(async f => {
  const { store } = f;
  const fence = running(store);
  const runFence = store.workerRuns.get(fence.attemptId, 1)!.gateFence;
  const key = { taskId: "task", attemptId: fence.attemptId, approvalId: "3".repeat(36) };
  const call = { ...key, toolCallId: "call", toolName: "write", riskLevel: "L2_EXTERNAL_WRITE", proposal } as const;
  const nowMs = Date.now();
  assert.equal(store.approvals.createRequest({ ...call, runFence, binding: { fence, turnNo: 1, approvalRunFence: runFence },
    timeoutPolicy: "auto_cancel", nowMs, proposalHash: computeProposalHash(call) }).kind, "created");
  await f.client.decide(key.approvalId, { decision: "approve", expectedRevision: 1 });
  const now = () => nowMs + 61000;
  assert.ok(store.approvalExecution.releaseHotGrace({ ...key, expectedFence: runFence, now }));
  const scheduling = store.coordinator.scheduling;
  assert.ok(scheduling.confirmStopped(fence, now).ok);
  scheduling.heartbeatNode("local", now());
  const next = scheduling.reserveNextSlot(now)!;
  assert.equal(next.fence.runEpoch, 2);
  assert.equal((await f.client.workspace()).attempts[0]?.stopRequested, false);
}));

for (const owner of [true, false]) test("legacy settled receipt routes only to verified owner=" + owner, () => {
  const alarms: unknown[] = [];
  return scenario(async f => {
    const fence = running(f.store, "legacy");
    const receiptId = workerReceiptId(fence, 1);
    const result = await f.submitReceipt({ version: 1, kind: "worker.receipt", receiptId,
      fence, turnNo: 1, engine: "pi", phase: "done", summary: "done", artifactRefs: [], appliedClaim: null,
      tokenUsage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0 }, finishedAt: Date.now() });
    assert.equal(result.outcome, "settled");
    assert.ok(f.store.coordinator.scheduling.confirmStopped(fence, Date.now()).ok);
    await f.adapters!.reports.run();
    const id = "report-" + receiptId;
    if (owner) {
      assert.equal((await f.client.workspace()).reports[0]?.mailboxId, id);
      await f.client.ack(id, {});
      assert.equal(f.store.workerReceipts.readReceipt(receiptId).record.ackedBy, "operator");
    } else {
      assert.match(String(alarms[0]), /UNROUTABLE_RECEIPT_SESSION/);
      assert.equal(f.store.mailbox.get(id), undefined);
      assert.equal(f.store.workerReceipts.readReceipt(receiptId).record.ackedAt, null);
    }
  }, undefined, 4096, { owner, alarm(error) { alarms.push(error); } });
});

test("close holds writer lock through approval preflight and rejects pipelined writes", { timeout: 10000 }, () => {
  let entered = false, release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  return scenario(async f => {
    const { approvalId } = waiting(f);
    const { port, hostname, host } = new URL(f.url);
    const socket = connect(Number(port), hostname);
    let output = "";
    socket.on("data", data => { output += data; });
    const lock = new CoordinatorLock(f.dbFile);
    try {
      await once(socket, "connect");
      socket.setNoDelay(true);
      const body = JSON.stringify({ decision: "approve", expectedRevision: 1 });
      socket.write(`POST /v1/approvals/${approvalId}/decide HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${f.url}\r\n` +
        `Authorization: Bearer ${token}\r\nIdempotency-Key: crossing\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      await until(() => entered);
      f.stream.close();
      const closing = f.close();
      socket.write(`POST /v1/chat HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      await delay(20);
      assert.equal(await lock.acquire(), false);
      release();
      await closing;
      await until(() => output.includes("HTTP/1.1 503"));
      assert.match(output, /HTTP\/1.1 200/);
      assert.equal(f.store.approvals.get(approvalId)?.phase, "ready");
      assert.ok(await lock.acquire());
    } finally { release(); lock.release(); socket.destroy(); }
  }, undefined, 4096, { async authorize() { entered = true; await barrier; return true; } });
});
