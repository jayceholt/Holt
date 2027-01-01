import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { ControlPlaneClient } from "./index.js";

const cpBaseUrl = "http://localhost", cpOrigin = "http://localhost:8080";
const token = randomUUID(), key = randomUUID();
test("commands carry identity, origin and stable key, workspace omits write headers", async () => {
  const writes: unknown[] = [];
  const client = new ControlPlaneClient({ cpBaseUrl, cpOrigin, fetch: async (url, init) => {
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("Authorization"), "Bearer " + token);
    if (init?.method === "GET") {
      assert.equal(String(url), cpBaseUrl + "/v1/workspace");
      assert.ok(!headers.has("Content-Type") && !headers.has("Idempotency-Key"));
    } else {
      assert.equal(init?.method, "POST");
      assert.equal(headers.get("Origin"), cpOrigin);
      assert.equal(headers.get("Content-Type"), "application/json");
      assert.equal(headers.get("Idempotency-Key"), key);
      writes.push([String(url).slice(cpBaseUrl.length), JSON.parse(String(init?.body))]);
    }
    return Response.json({}, { status: writes.length === 1 ? 202 : 200 });
  } });
  const request = { chatId: "c", messageId: "m", text: "hi" };
  const approval = { expectedRevision: 1, decision: "approve" } as const;
  const choice = { expectedRevision: 1, cardId: "card" } as const;
  assert.equal((await client.submitFeishuPrompt(token, request, key)).status, "ok");
  assert.equal((await client.decideApproval(token, "a", approval, key)).status, "ok");
  assert.equal((await client.pickDisambiguation(token, "b", choice, key)).status, "ok");
  assert.equal((await client.getWorkspace(token)).status, "ok");
  assert.deepEqual(writes, [["/v1/ingress/feishu", request], ["/v1/approvals/a/decide", approval],
    ["/v1/disambiguations/b/pick", choice]]);
});

test("control errors are classified without exposing response or transport details", async () => {
  for (const [status, code, expected] of [[409, "VERSION_CONFLICT", "version_conflict"],
    [409, "CARD_ARCHIVED", "card_archived"],
    [409, "IDEMPOTENCY_CONFLICT", "idempotency_conflict"], [410, "CHOICE_EXPIRED", "choice_expired"],
    [401, "", "auth_error"], [403, "", "auth_error"], [400, "", "bad_request"], [409, "", "bad_request"],
    [429, "", "retryable"], [503, "", "retryable"], [0, "", "retryable"]] as const) {
    const client = new ControlPlaneClient({ cpBaseUrl, cpOrigin, fetch: async () => {
      if (!status) throw new Error("offline");
      return Response.json({ error: { code } }, { status });
    } });
    const result = await client.getWorkspace(token);
    assert.equal(result.status, expected);
    if ("httpStatus" in result) assert.equal(result.httpStatus, status);
  }
});
