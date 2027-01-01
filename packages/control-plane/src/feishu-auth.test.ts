import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { createFeishuAuth, readFeishuAuthEnv } from "./index.js";

const binding = () => ({ openId: randomUUID(), principalId: randomUUID(), actorId: randomUUID(), bearer: randomUUID() });

test("Feishu env resolves per-user credentials and stable scope", async () => {
  const a = binding(), b = binding();
  const env = { FEISHU_APP_ID: "app", FEISHU_TENANT_KEY: "tenant", FIRST: a.bearer, SECOND: b.bearer,
    FEISHU_BINDINGS_JSON: JSON.stringify([a, b].map(({ bearer, ...ids }, i) =>
      i ? { ...ids, bearerEnv: "SECOND", scopes: ["read"] } : { ...ids, bearerEnv: "FIRST", allowedChatIds: ["chat"] })) };
  const auth = createFeishuAuth(readFeishuAuthEnv(env));
  const actor = await auth("Bearer " + a.bearer);
  const scope = createHash("sha256").update(JSON.stringify(["app", "tenant", a.principalId, a.actorId])).digest("hex");
  assert.deepEqual(actor, { principalId: a.principalId, actorId: a.actorId, scopes: ["read", "write"],
    feishu: { appId: "app", tenantKey: "tenant", openId: a.openId, scope, allowedChatIds: ["chat"] } });
  assert.deepEqual((await auth("bearer " + b.bearer))?.scopes, ["read"]);
  for (const value of [undefined, "Basic " + a.bearer, "Bearer " + randomUUID()]) assert.equal(await auth(value), undefined);
  for (const json of [a.bearer, JSON.stringify([{ bearerEnv: a.bearer }])]) {
    assert.throws(() => readFeishuAuthEnv({ ...env, FEISHU_BINDINGS_JSON: json }),
      error => error instanceof TypeError && !error.message.includes(a.bearer));
  }
});

test("Feishu rejects each duplicate identity or credential without disclosing credentials", () => {
  const first = binding();
  for (const field of Object.keys(first) as (keyof typeof first)[]) {
    const second = { ...binding(), [field]: first[field] };
    assert.throws(() => createFeishuAuth({ appId: "app", tenantKey: "tenant", bindings: [first, second] }),
      error => error instanceof TypeError && !error.message.includes(first.bearer) && !error.message.includes(second.bearer));
  }
});
