import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { PendingApproval, ToolArgs } from "@holt/contracts";
import { APPROVAL_TTL_MS, formatApprovalCardReceipt } from "./index.js";
import { secret, replacement, setup } from "./testing/fixture.test.js";

function card(approval: PendingApproval, nowMs = 10, timeZoneOffsetMinutes?: number) {
  return formatApprovalCardReceipt({ approval, nowMs, timeZoneOffsetMinutes, replyId: "reply",
    conversationKey: "chat", channel: "cli" });
}

test("SecretGuard overrides low risk, replaces all args and redacts errors", async t => {
  const { manager, seed, guard, noLeak } = setup(t);
  const input = seed();
  input.riskLevel = "L0_READ";
  input.args = { body: secret };
  const denied = await manager.beforeToolCall(input);
  assert.equal(denied.action, "deny_silent");
  noLeak(denied);
  input.args = { raw: secret, extra: true };
  for (const riskLevel of ["L0_READ", "L1_LOCAL_REVERSIBLE"] as const) {
    const result = await manager.beforeToolCall({ ...input, riskLevel });
    assert.equal(result.action, "allow_with_modified_args");
    assert.deepEqual(result.modifiedArgs, replacement);
    noLeak(result);
  }
  guard.inspect = async () => { throw new Error(secret); };
  for (const toolName of ["unknown", "write"]) {
    const result = await manager.beforeToolCall({ ...input, toolName });
    assert.equal(result.action, "deny_silent");
    noLeak(result);
  }
});

test("L2 stores only the clean replacement and returns a summary without args", async t => {
  const { seed, pending, approvals, waiting, noLeak } = setup(t);
  const input = { ...seed(), args: { raw: secret } };
  const request = await pending(input);
  assert.deepEqual(await pending(input), request);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]?.retainUntil, 60_010);
  const proposal = approvals.get(request.approvalId)!.proposal;
  assert.deepEqual(proposal.args, replacement);
  assert.equal(proposal.rewritten, true);
  assert.ok(!("args" in request));
  noLeak(request, card(request));
});

test("unsafe metadata, repeated rewrites, invalid replacements and SQLite abort fail closed", async t => {
  const { manager, seed, guard, db, state, noLeak, waiting } = setup(t);
  const input = seed();
  async function blocked() {
    const result = await manager.beforeToolCall(input);
    assert.equal(result.action, "deny_silent");
    noLeak(result);
    assert.equal(waiting.length, 0);
  }
  state.summary = secret;
  await blocked();
  state.summary = "safe";
  const inspect = guard.inspect;
  const replacements: ToolArgs[] = [{}, { invalid: true }, { body: secret }];
  for (const args of replacements) {
    guard.inspect = async (name, value) => Object.keys(value).length ? inspect(name, value)
      : { kind: "rewrite", args, reasonCode: secret };
    await blocked();
  }
  guard.inspect = inspect;
  db.exec(`CREATE TEMP TRIGGER fault BEFORE INSERT ON mailbox_events BEGIN SELECT RAISE(ABORT,'${secret}'); END`);
  await blocked();
  assert.equal(db.prepare("SELECT * FROM approval_requests").get(), undefined);
});

test("edit rechecks schema, scope, guard and risk, then preserves canonical replay semantics", async t => {
  const { pending, submit, approvals, resolved, noLeak } = setup(t);
  const { approvalId } = await pending();
  for (const args of [undefined, { invalid: true }, { scope: "other" }, { sensitive: true },
    { body: secret }, { raw: secret }]) {
    const result = await submit(approvalId, "edit_args", args);
    assert.equal(result.kind, "invalid");
    assert.equal(approvals.get(approvalId)?.phase, "pending");
    noLeak(result);
  }
  assert.equal((await submit(approvalId, "edit_args", { z: 1, a: 2 })).kind, "applied");
  assert.equal(JSON.stringify(approvals.get(approvalId)?.editedArgs), '{"a":2,"z":1}');
  assert.equal((await submit(approvalId, "edit_args", { a: 2, z: 1 })).kind, "replayed");
  assert.equal((await submit(approvalId, "edit_args", {})).kind, "conflict");
  assert.deepEqual(resolved.map(r => r.decision), ["edit_args"]);
});

test("approve revalidates pending proposal and uses authenticated actor and server time", async t => {
  const { pending, submit, state, guard, resolved, approvals } = setup(t);
  const { approvalId } = await pending();
  const original = { ...state };
  for (const change of [{ scope: "other" }, { revision: "2" }, { risk: "L3_HIGH_SENSITIVE" }, { summary: "drifted" }]) {
    Object.assign(state, change);
    assert.equal((await submit(approvalId, "approve")).kind, "invalid");
    Object.assign(state, original);
  }
  const inspect = guard.inspect;
  guard.inspect = async () => ({ kind: "deny", reasonCode: secret });
  assert.equal((await submit(approvalId, "approve")).kind, "invalid");
  guard.inspect = inspect;
  assert.equal((await submit(approvalId, "approve", {})).kind, "invalid");
  state.now = 42;
  assert.equal((await submit(approvalId, "approve")).kind, "applied");
  assert.equal(approvals.get(approvalId)?.decidedBy, "alice");
  assert.equal(approvals.get(approvalId)?.decidedAt, 42);
  assert.deepEqual(resolved.map(r => r.decision), ["approve"]);
});

test("reject hides state from unauthorized actors and survives coordinator failures", async t => {
  const { pending, submit, state, errors, approvals, resolved } = setup(t);
  state.failNotify = true;
  const { approvalId } = await pending();
  assert.deepEqual(await submit(approvalId, "reject", undefined, "eve"),
    { kind: "unavailable", reason: "Approval unavailable" });
  assert.equal((await submit(approvalId, "reject", {})).kind, "invalid");
  assert.equal(approvals.get(approvalId)?.phase, "pending");
  assert.equal((await submit(approvalId, "reject")).kind, "applied");
  assert.equal(approvals.get(approvalId)?.outcome, "reject");
  assert.equal(resolved[0]?.decision, "reject");
  assert.equal(errors.length, 2);
});

test("bounded sweep marks once, resolves both timeout decisions and reports next deadline", async t => {
  const { manager, state, pending, seed, resolved, approvals } = setup(t);
  for (const policy of ["keep_waiting", "auto_cancel", "downgrade"] as const) {
    state.policy = policy;
    await pending(seed(policy));
    state.now++;
  }
  const future = await pending(seed("future"));
  state.now += APPROVAL_TTL_MS - 1;
  assert.deepEqual(await manager.resolveDue(1),
    { processed: 1, resolved: 0, markedOverdue: 1, nextAt: APPROVAL_TTL_MS + 11 });
  assert.deepEqual(await manager.resolveDue(),
    { processed: 2, resolved: 2, markedOverdue: 0, nextAt: future.expiresAt });
  assert.deepEqual(resolved.map(r => r.decision), ["auto_cancel", "downgrade"]);
  assert.equal(manager.invalidateForAttempt("future", "attempt"), 1);
  assert.equal(approvals.get(future.approvalId)?.outcome, "invalidated");
});

test("approval cards use explicit offsets, live countdown and exact policy copy", async t => {
  const { pending } = setup(t);
  const request = await pending();
  const reply = card(request);
  assert.ok(Object.isFrozen(reply));
  assert.equal(reply.mode, "approval_card");
  assert.equal(reply.notifyLevel, "push_now");
  assert.match(reply.summary, /需要批准 · L2 外部写入/);
  assert.ok(reply.summary.includes("1970-01-02 08:00 (UTC+8)（剩余：24 小时）"));
  assert.ok(reply.summary.includes("将在 24 小时后自动取消任务，不执行本次操作。"));
  const high = card({ ...request, riskLevel: "L3_HIGH_SENSITIVE", timeoutPolicy: "keep_waiting" },
    request.expiresAt - 60_000, 0);
  assert.ok(high.summary.includes("需要批准 · L3 高敏操作"));
  assert.ok(high.summary.includes("00:00 (UTC)（剩余：1 分钟）"));
  assert.ok(high.summary.includes("将在 24 小时后提醒一次，随后继续等待你的批准。"));
  const expired = card({ ...request, timeoutPolicy: "downgrade" }, request.expiresAt, -210);
  assert.ok(expired.summary.includes("1970-01-01 20:30 (UTC-3:30)（剩余：已到期）"));
  assert.ok(expired.summary.includes("将在 24 小时后仅生成安全预览，不执行外部写入。"));
  assert.throws(() => card({ ...request, proposedAction: "bad\0text" }));
});

test("production sources stay independent of storage and coordination implementations", () => {
  for (const file of ["index", "policy", "ports", "receipt", "manager"]) {
    const source = readFileSync(new URL(`../src/${file}.ts`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /node:sqlite|@holt\/(state-store|bootstrap|task-coordinator)/);
  }
});

test("secret identifiers, polluted prototypes, receipt getters and storage faults never leak secrets", async t => {
  const { manager, seed, pending, waiting, state, db, noLeak } = setup(t);
  // 1. Secret in externally supplied toolCallId is rejected before persistence.
  const badId = await manager.beforeToolCall({ ...seed(), toolCallId: secret, args: { raw: secret } });
  assert.equal(badId.action, "deny_silent");
  noLeak(badId);
  assert.equal(waiting.length, 0);

  // 2. Polluted Object.prototype.reason cannot hijack a committed creation or skip coordinator notification.
  (Object.prototype as Record<string, unknown>).reason = secret;
  let request: PendingApproval;
  try {
    request = await pending(seed("polluted"));
    assert.equal(waiting.length, 1);
    noLeak(request);
  } finally {
    delete (Object.prototype as Record<string, unknown>).reason;
  }

  // 3. Receipt getter / Proxy / invalid channel never invokes getter or leaks raw secrets in errors.
  let getterCalled = false;
  const evilApproval = { ...request };
  Object.defineProperty(evilApproval, "proposedAction", {
    enumerable: true,
    get() { getterCalled = true; throw new Error(secret); },
  });
  assert.throws(() => card(evilApproval), err => err instanceof TypeError && !String(err).includes(secret));
  assert.equal(getterCalled, false);
  assert.throws(() => card(new Proxy(request, { get() { throw new Error(secret); } })),
    err => err instanceof TypeError && !String(err).includes(secret));
  assert.throws(() => formatApprovalCardReceipt({
    approval: request, nowMs: 10, replyId: "r", conversationKey: "c", channel: "bogus" as never,
  }), /Invalid approval card/);

  // 4. Storage errors during resolveDue and invalidateForAttempt are sanitized without raw SQLite secrets.
  state.now += APPROVAL_TTL_MS;
  db.exec(`CREATE TEMP TRIGGER fault_upd BEFORE UPDATE ON approval_requests BEGIN SELECT RAISE(ABORT,'${secret}'); END`);
  await assert.rejects(() => manager.resolveDue(), err => err instanceof Error && err.message === "Approval sweep failed" && !String(err).includes(secret));
  assert.throws(() => manager.invalidateForAttempt("polluted", "attempt"),
    err => err instanceof Error && err.message === "Approval invalidation failed" && !String(err).includes(secret));
});
