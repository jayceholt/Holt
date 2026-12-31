import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture.js";

test("HTTP and SSE enforce session ownership, ACK is explicit, atomic and idempotent", async t => {
  const f = fixture(t);
  const request = await f.serve();
  const ack = (token = "valid") => request("/v1/receipts/" + f.eventId + "/ack", token, "POST");
  await f.relay.submit(f.envelope);
  assert.equal((await ack("")).status, 401);
  assert.equal((await ack()).status, 403);
  assert.ok(f.stop().ok);
  await f.reports.run();
  assert.equal((await ack("other")).status, 403);
  assert.deepEqual((await (await request("/v1/workspace", "other")).json() as { receipts: { eventId: string }[] }).receipts, []);
  assert.equal((await (await request("/v1/workspace")).json() as { receipts: { eventId: string }[] }).receipts[0]!.eventId, f.eventId);
  const other = await request("/v1/events", "other");
  const reader = other.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), ": connected\n\n");
  await reader.cancel();
  for (let i = 0; i < 2; i++) {
    const stream = (await request("/v1/events")).body!.getReader();
    let data = "";
    while (!data.includes("data: ")) data += new TextDecoder().decode((await stream.read()).value);
    assert.ok(data.includes("id: " + f.eventId));
    await stream.cancel();
  }
  assert.equal(f.state.mailbox.ack(f.eventId), false);
  assert.equal(f.receipts.get(f.eventId)?.ackedAt, null);
  f.db.exec("CREATE TEMP TRIGGER deny BEFORE UPDATE OF consumed ON mailbox_events BEGIN SELECT RAISE(IGNORE); END");
  assert.equal((await ack()).status, 500);
  assert.equal(f.receipts.get(f.eventId)?.ackedAt, null);
  f.db.exec("DROP TRIGGER deny");
  assert.equal((await ack()).status, 204);
  f.clock.time++;
  assert.equal((await ack()).status, 204);
  assert.equal((await ack("other")).status, 403);
  assert.equal(f.receipts.get(f.eventId)?.ackedBy, "human");
  assert.equal(f.receipts.get(f.eventId)?.ackedAt, 12);
  assert.equal(f.state.mailbox.get(f.eventId)?.consumed, true);
});

test("artifact downloads use a verified snapshot, reject cross-session access and fail closed on replacement", async t => {
  const f = fixture(t);
  let changed = false;
  f.ports.artifacts.verify = async () => ({ kind: "verified",
    recheck: () => changed ? "invalid" : "verified", read: () => Buffer.from("sealed") });
  const artifact = `artifact://local/task/attempts/${f.fence.attemptId}/file` as const;
  await f.relay.submit({ ...f.envelope, artifactRefs: [artifact] });
  assert.ok(f.stop().ok);
  await f.reports.run();
  const request = await f.serve();
  const url = "/v1/receipts/" + f.eventId + "/artifacts/0";
  assert.equal((await request(url, "other")).status, 404);
  const response = await request(url);
  assert.equal(response.headers.get("content-disposition"), "attachment");
  assert.equal(await response.text(), "sealed");
  changed = true;
  assert.equal((await request(url)).ok, false);
  assert.equal(f.receipts.get(f.eventId)?.ackedAt, null);
});
