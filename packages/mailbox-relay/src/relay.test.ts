import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./fixture.js";
import { localArtifacts, MailboxRelay, ReportPump } from "./index.js";
import type { ArtifactUri } from "@holt/contracts";

test("A1 commits before verification, retries durably and quarantines conflicting replays", async t => {
  const f = fixture(t);
  const e = { ...f.envelope, artifactRefs: [`artifact://local/task/attempts/${f.fence.attemptId}/x` as ArtifactUri] };
  f.ports.artifacts.verify = async () => {
    assert.equal(f.db.isTransaction, false);
    assert.equal(f.receipts.get(f.eventId)?.outcome, "received");
    return { kind: "unavailable" };
  };
  assert.equal((await f.relay.submit(e)).outcome, "received");
  assert.ok(f.receipts.get(f.eventId)!.retryAt > f.now());
  await assert.rejects(f.relay.submit({ ...e, summary: "conflict" }));
  await assert.rejects(f.relay.submit({ ...e, engine: "pi" }));
  assert.equal(f.errors.length, 2);
  f.ports.artifacts.verify = async () => ({ kind: "verified", read: () => new Uint8Array(),
    recheck() { assert.ok(f.db.isTransaction); return "invalid"; } });
  await f.relay.recoverReceived();
  assert.equal(f.receipts.get(f.eventId)?.outcome, "received");
  f.clock.time += 1000;
  await new MailboxRelay(f.ports).recoverReceived();
  assert.equal(f.receipts.get(f.eventId)?.outcome, "invalid");
  assert.equal(f.state.workerRuns.get(f.fence.attemptId, 1)?.stopReason, "protocol_fault");
  assert.equal(f.state.coordinator.getCurrentAttempt("task")?.slotPhase, "draining");
  assert.ok(f.state.mailbox.listPending("outbound").some(m => m.payload.kind === "attempt.stop"));
});

test("encoded traversal persists as invalid, old attempt cannot stop its replacement", async t => {
  const f = fixture(t);
  const bad = { ...f.envelope, artifactRefs: ["artifact://local/task/attempts/old/%2e%2e" as ArtifactUri] };
  assert.equal((await f.relay.submit(bad)).outcome, "invalid");
  assert.ok(f.stop().ok);
  assert.notEqual(f.state.coordinator.getCurrentAttempt("task")?.attemptId, f.fence.attemptId);
  const old = { ...bad, receiptId: f.eventId.slice(0,-1) + "2", turnNo: 2 };
  assert.equal((await f.relay.submit(old)).outcome, "stale");
  await f.reports.run();
  assert.equal(f.delivered.length, 2);
  assert.ok(f.delivered.every(r => !r.artifactRefs.length));
});

test("I20 sealed bytes survive replacement, symlinks and new inode fail verification", { skip: process.platform !== "linux" }, async t => {
  const f = fixture(t);
  const path = "task/attempts/" + f.fence.attemptId;
  mkdirSync(join(f.root, path), { recursive: true });
  const file = join(f.root, path, "x");
  writeFileSync(file, "ok");
  const seal = { ...statSync(file, { bigint: true }), sha256: createHash("sha256").update("ok").digest("hex") };
  const port = localArtifacts("local", f.root, () => seal);
  const input = { fence: f.fence, refs: ["artifact://local/" + path + "/x" as ArtifactUri] };
  const result = await port.verify(input);
  assert.equal(result.kind, "verified");
  renameSync(file, file + "-old");
  writeFileSync(file, "substitute");
  assert.equal(result.recheck(), "invalid");
  assert.equal(Buffer.from(result.read(0)).toString(), "ok");
  renameSync(file, file + "-new");
  symlinkSync(file + "-old", file);
  assert.equal((await port.verify(input)).kind, "invalid");
});

for (const phase of ["done","blocked","failed","progress"] as const) {
  test(phase + " report barrier, lease competition, redaction and three failures", async t => {
    const f = fixture(t);
    let calls = 0;
    const pump = new ReportPump({ ...f.reportPorts, llm: { async summarizeReceipt(input) {
      calls++;
      assert.equal(f.db.isTransaction, false);
      assert.doesNotMatch(JSON.stringify(input), /secret-value/);
      assert.equal(input.tokenUsage.outputTokens, null);
      throw new Error("offline");
    } } });
    const e = { ...f.envelope, phase, summary: "stderr: secret-value" };
    await f.relay.submit(e);
    await f.relay.submit(e);
    if (phase !== "progress") {
      await pump.run();
      assert.equal(calls, 0);
      assert.ok(f.stop().ok);
    }
    for (let i = 0; i < 4; i++) {
      await Promise.all([pump.run(), pump.run()]);
      f.clock.time += 5000;
    }
    assert.equal(calls, 3);
    assert.equal(f.receipts.get(f.eventId)?.retryCount, 3);
    assert.match(f.receipts.get(f.eventId)!.reportText!, /已验证产物/);
    assert.equal(f.state.coordinator.getCard("task")!.status, phase === "progress" ? "running" : phase === "done" ? "done" : "failed");
  });
}

test("continue_card_inbox preserves pending messages and the next turn alone may mark acted", async t => {
  const f = fixture(t);
  const { cardSeq } = f.options.cardInbox.appendOnce({ taskId: "task", sourceEventId: "later",
    guidance: "check", interruptCurrentTool: false, createdAt: 12 });
  assert.equal((await f.relay.submit(f.envelope)).outcome, "continue_card_inbox");
  const { binding } = f.state.workerRuns.getActiveRun(f.fence, f.now)!;
  const claim = f.state.cardInbox.claimNextFenced(binding, "codex", 13, 100);
  assert.equal(claim.kind, "claimed");
  assert.ok(f.state.cardInbox.beginApplyFenced(binding, "codex", claim.token, 14));
  f.clock.time = 15;
  const next = { ...f.envelope, receiptId: f.eventId.slice(0,-1) + "2", turnNo: 2, appliedClaim: claim.token };
  assert.equal((await f.relay.submit(next)).outcome, "settled");
  assert.equal(f.receipts.get(next.receiptId)?.appliedThrough, cardSeq);
  assert.equal(f.state.cardInbox.listByCard("task")[0]?.status, "acted");
  assert.equal(f.state.coordinator.getCurrentAttempt("task")?.slotPhase, "draining");
});

for (const outcome of ["invalid", "settled"]) {
  test(outcome + " rolls back the entire transition on a conflicting stop ID", async t => {
    const f = fixture(t);
    const eventId = JSON.stringify(["attempt.stop", f.fence.attemptId, f.fence.runEpoch]);
    f.state.mailbox.enqueue({ eventId, direction: "outbound", nodeId: "local", taskId: "task",
      createdAt: f.now(), payload: { kind: "attempt.wake", fence: f.fence } });
    const before = f.state.coordinator.getCard("task");
    const run = f.state.workerRuns.getActiveRun(f.fence, f.now);
    const artifactRefs = outcome === "invalid" ? ["artifact://local/task/attempts/old/x" as ArtifactUri] : [];
    await assert.rejects(f.relay.submit({ ...f.envelope, artifactRefs }), /Conflicting mailbox event/);
    assert.equal(f.receipts.get(f.eventId)?.outcome, "received");
    assert.equal(f.state.coordinator.getCurrentAttempt("task")?.slotPhase, "held");
    assert.deepEqual(f.state.coordinator.getCard("task"), before);
    assert.deepEqual(f.state.workerRuns.getActiveRun(f.fence, f.now), run);
  });
}

test("control-separated host and built-in credentials never reach model or report", async t => {
  const f = fixture(t);
  f.db.prepare("UPDATE task_ledger SET goal=? WHERE task_id='task'").run("site\u0007code");
  f.db.prepare("UPDATE task_cards SET acceptance_json=? WHERE card_id='task'").run(JSON.stringify(["sk\u0007-abc"]));
  await f.relay.submit({ ...f.envelope, phase: "progress", summary: "sk\u001b-xyz" });
  let sent = "";
  const pump = new ReportPump({ ...f.reportPorts, redact: text => text.replaceAll("sitecode", "[private]"),
    llm: { async summarizeReceipt(input) {
      sent = JSON.stringify(input);
      return { text: "sk\u0000-xyz site\u0007code" };
    } } });
  await pump.run();
  assert.match(sent, /private/);
  assert.doesNotMatch(sent, /sitecode|sk-abc|sk-xyz/);
  assert.equal(f.receipts.get(f.eventId)?.reportText, "[已隐藏]");
  assert.equal(f.delivered[0]?.report, "[已隐藏]");
});

test("duplicate URIs, oversized files and cumulative snapshot overflow fail closed",
  { skip: process.platform !== "linux" }, async t => {
    const f = fixture(t);
    const path = "task/attempts/" + f.fence.attemptId;
    mkdirSync(join(f.root, path), { recursive: true });
    const seals = new Map<string, import("./receipt-validator.js").Seal>();
    let lookups = 0;
    const port = localArtifacts("local", f.root, uri => { lookups++; return seals.get(uri); });
    const bytes = Buffer.alloc(16 * 1024 * 1024 + 1);
    function file(name: string, size: number) {
      const uri = ("artifact://local/" + path + "/" + name) as ArtifactUri;
      const data = bytes.subarray(0, size);
      const target = join(f.root, path, name);
      writeFileSync(target, data);
      seals.set(uri, { ...statSync(target, { bigint: true }), sha256: createHash("sha256").update(data).digest("hex") });
      return uri;
    }
    const verify = async (...refs: ArtifactUri[]) => (await port.verify({ fence: f.fence, refs })).kind;
    const first = file("first", bytes.length - 1);
    assert.equal(await verify(...Array<ArtifactUri>(256).fill(first)), "invalid");
    assert.equal(lookups, 0);
    assert.equal(await verify(file("large", bytes.length)), "invalid");
    const second = file("second", bytes.length - 1);
    assert.equal(await verify(first, second), "verified");
    assert.equal(await verify(first, second, file("extra", 1)), "invalid");
    assert.equal((await f.relay.submit({ ...f.envelope, artifactRefs: [first, first] })).outcome, "invalid");
  });

test("stop idempotency requires a pending outbound event with the exact fence", t => {
  const f = fixture(t);
  const id = JSON.stringify(["attempt.stop", f.fence.attemptId, f.fence.runEpoch]);
  const emit = () => f.ports.attempts.emitStop(f.fence, f.now());
  emit();
  emit();
  const update = f.db.prepare("UPDATE mailbox_events SET direction=?,payload_json=?,consumed=? WHERE event_id=?");
  for (const [direction, epoch, consumed] of [["inbound", 1, 0], ["outbound", 2, 0], ["outbound", 1, 1]] as const) {
    update.run(direction, JSON.stringify({ kind: "attempt.stop", fence: { ...f.fence, runEpoch: epoch } }), consumed, id);
    assert.throws(emit, /Conflicting mailbox event/);
  }
});
