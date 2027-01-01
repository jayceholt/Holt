import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { computeFeishuScope, readFeishuEnv } from "./index.js";

const first = { openId: "u1", principalId: "p1", actorId: "a1", bearerEnv: "USER_ONE", allowedChatIds: ["c"] };
const second = { openId: "u2", principalId: "p2", actorId: "a2", bearerEnv: "USER_TWO" };
const env = {
  FEISHU_APP_ID: "app", FEISHU_TENANT_KEY: "tenant", FEISHU_APP_SECRET: randomUUID(),
  FEISHU_VERIFICATION_TOKEN: randomUUID(), FEISHU_ENCRYPT_KEY: randomUUID(),
  FEISHU_BINDINGS_JSON: JSON.stringify([first, second]), USER_ONE: randomUUID(), USER_TWO: randomUUID(),
  FEISHU_WEBHOOK_PORT: "65535", HOLT_CP_BASE_URL: "https://cp.example/api",
  HOLT_CP_ORIGIN: "http://localhost:4000", HOLT_DB_FILE: "./holt.db",
};

function rejects(patch: Record<string, string | undefined>) {
  assert.throws(() => readFeishuEnv({ ...env, ...patch }), (e: unknown) => {
    assert.ok(e instanceof Error);
    for (const value of [env.FEISHU_APP_SECRET, env.FEISHU_VERIFICATION_TOKEN, env.FEISHU_ENCRYPT_KEY,
      env.USER_ONE, env.USER_TWO]) assert.ok(!e.message.includes(value));
    return true;
  });
}

test("readFeishuEnv resolves each binding and defaults to loopback", () => {
  assert.deepEqual(readFeishuEnv(env), {
    appId: "app", tenantKey: "tenant", appSecret: env.FEISHU_APP_SECRET,
    verificationToken: env.FEISHU_VERIFICATION_TOKEN, encryptKey: env.FEISHU_ENCRYPT_KEY,
    bindings: [{ ...first, bearerToken: env.USER_ONE }, { ...second, bearerToken: env.USER_TWO }],
    webhookHost: "127.0.0.1", webhookPort: 65535, cpBaseUrl: env.HOLT_CP_BASE_URL,
    cpOrigin: env.HOLT_CP_ORIGIN, dbFile: env.HOLT_DB_FILE,
  });
  const config = readFeishuEnv({ ...env, FEISHU_WEBHOOK_HOST: "::1", FEISHU_WEBHOOK_PORT: "1" });
  assert.equal(config.webhookHost, "::1");
  assert.equal(config.webhookPort, 1);
});

test("missing or invalid environment values fail without echoing secrets", () => {
  for (const key of Object.keys(env)) {
    rejects({ [key]: undefined });
    rejects({ [key]: " " });
  }
  for (const port of ["0", "-1", "65536", "1.1", "1e2", "NaN"]) rejects({ FEISHU_WEBHOOK_PORT: port });
  for (const url of [env.USER_ONE, "file:///tmp", "https://", "http://x:y@example.org"]) {
    rejects({ HOLT_CP_BASE_URL: url });
    rejects({ HOLT_CP_ORIGIN: url });
  }
  for (const suffix of ["/", "/path", "?a", "#b"]) rejects({ HOLT_CP_ORIGIN: env.HOLT_CP_ORIGIN + suffix });
  for (const host of [" ", "a:80", "999.0.0.1", "a/b"]) rejects({ FEISHU_WEBHOOK_HOST: host });
  rejects({ FEISHU_BINDINGS_JSON: env.FEISHU_APP_SECRET });
});

test("bindings enforce strict shape and distinct identities and credentials", () => {
  for (const rows of [null, {}, [], [null], [first, second, {}],
    ...[{ openId: "" }, { actorId: 1 }, { principalId: null }, { bearerEnv: "1bad" },
      { bearerEnv: "NOT_SET" }, { allowedChatIds: "c" }, { allowedChatIds: [1] }, { extra: env.USER_ONE }]
      .map(patch => [{ ...first, ...patch }])]) rejects({ FEISHU_BINDINGS_JSON: JSON.stringify(rows) });
  for (const key of ["openId", "principalId", "actorId", "bearerEnv"] as const)
    rejects({ FEISHU_BINDINGS_JSON: JSON.stringify([first, { ...second, [key]: first[key] }]) });
  rejects({ USER_TWO: env.USER_ONE });
});

test("scope hashes the ordered JSON tuple deterministically", () => {
  const input = { actorId: "a", principalId: "p", tenantKey: "t", appId: "app" };
  const scope = computeFeishuScope(input);
  assert.match(scope, /^[0-9a-f]{64}$/);
  assert.equal(scope, createHash("sha256").update(JSON.stringify(["app", "t", "p", "a"])).digest("hex"));
  assert.equal(scope, computeFeishuScope({ ...input }));
  for (const key of Object.keys(input)) assert.notEqual(scope, computeFeishuScope({ ...input, [key]: "changed" }));
});
