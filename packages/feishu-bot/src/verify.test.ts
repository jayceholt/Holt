import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { decodeFeishuWebhookBody, decryptFeishuEnvelope, verifyFeishuRequest } from "./index.js";
import { AuthenticationError } from "./verify.js";

const config = { appId: "app", tenantKey: "tenant", verificationToken: randomUUID(), encryptKey: randomUUID() };
const challenge = { type: "url_verification", challenge: "你好", token: config.verificationToken };
function sign(body: unknown) {
  const rawBody = Buffer.from(JSON.stringify(body)), nonce = randomUUID();
  const signature = createHash("sha256").update("500" + nonce + config.encryptKey).update(rawBody).digest("hex");
  return { config, rawBody, nowMs: 500000, encryptKey: config.encryptKey, headers: {
    "x-lark-request-timestamp": "500", "x-lark-request-nonce": nonce, "x-lark-signature": signature } };
}
test("challenge requires a fresh signature even in plaintext", () => {
  const input = sign(challenge);
  assert.equal(verifyFeishuRequest({ ...input, nowMs: 800999 }), true);
  assert.deepEqual(decodeFeishuWebhookBody(input), { kind: "challenge", challenge: "你好" });
  assert.throws(() => decodeFeishuWebhookBody({ ...input, nowMs: 801000 }));
  assert.throws(() => decodeFeishuWebhookBody({ ...input, rawBody: Buffer.concat([input.rawBody, Buffer.from(" ")]) }));
  for (const [key, value] of Object.entries(input.headers)) {
    for (const invalid of ["", [value], undefined]) {
      assert.throws(() => decodeFeishuWebhookBody({ ...input, headers: { ...input.headers, [key]: invalid } }));
    }
  }
  assert.throws(() => decodeFeishuWebhookBody(sign({ ...challenge, token: randomUUID() })));
});
const header = { app_id: "app", tenant_key: "tenant", event_id: "e", token: config.verificationToken };
const envelope = { schema: "2.0", header, event: {} };
test("reject a correctly signed plaintext event", () => {
  const input = sign(envelope);
  assert.equal(verifyFeishuRequest(input), true);
  assert.throws(() => decodeFeishuWebhookBody(input), AuthenticationError);
});
function encryptBody(body: unknown) {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(config.encryptKey).digest(), iv);
  return Buffer.concat([iv, cipher.update(JSON.stringify(body)), cipher.final()]).toString("base64");
}
test("decrypt signed CBC envelope and enforce tenant", () => {
  const encrypt = encryptBody(envelope);
  assert.deepEqual(decryptFeishuEnvelope(encrypt, config.encryptKey), envelope);
  assert.deepEqual(decodeFeishuWebhookBody(sign({ encrypt })), { kind: "event", envelope });
  assert.throws(() => decodeFeishuWebhookBody(sign({ encrypt: randomBytes(16).toString("base64") })));
  const other = encryptBody({ ...envelope, header: { ...header, tenant_key: "other" } });
  assert.throws(() => decodeFeishuWebhookBody(sign({ encrypt: other })), AuthenticationError);
});
