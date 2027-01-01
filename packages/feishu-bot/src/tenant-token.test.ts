import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { FeishuApiError, FeishuClient, TenantTokenProvider } from "./index.js";

const appId = "app", appSecret = randomUUID();
test("single flight, early refresh and late invalidation", async () => {
  let time = 0, calls = 0;
  const provider = new TenantTokenProvider({ appId, appSecret, now: () => time, fetch: async (url, init) => {
    calls++;
    assert.equal(String(url), "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal");
    assert.equal(init?.redirect, "error");
    assert.deepEqual(JSON.parse(String(init?.body)), { app_id: appId, app_secret: appSecret });
    return Response.json({ code: 0, tenant_access_token: randomUUID(), expire: 100 });
  } });
  const [first, second] = await Promise.all([provider.getToken(), provider.getToken()]);
  assert.equal(first, second);
  time = 89_999;
  assert.equal(await provider.getToken(), first);
  assert.equal(calls, 1);
  time++;
  const refreshed = await provider.getToken();
  provider.invalidate(first);
  assert.equal(await provider.getToken(), refreshed);
  assert.equal(calls, 2);
  provider.invalidate(refreshed);
  assert.notEqual(await provider.getToken(), refreshed);
});

test("failed refresh clears flight and rejects invalid TTL", async () => {
  let count = 0;
  const provider = new TenantTokenProvider({ appId, appSecret, fetch: async () =>
    Response.json({ code: 0, tenant_access_token: randomUUID(), expire: count++ }) });
  await assert.rejects(provider.getToken(), { retryable: false });
  await provider.getToken();
});

test("authentication failures refresh once, transient failures go to worker", async () => {
  for (const [status, code] of [[401, 0], [200, 99991661], [200, 99991663], [200, 99991664],
    [200, 99991668], [429, 1], [503, 1], [403, 1], [200, 1]] as const) {
    let calls = 0, issued = 0;
    const tokenProvider = new TenantTokenProvider({ appId, appSecret, fetch: async () => {
      issued++;
      return Response.json({ code: 0, tenant_access_token: randomUUID(), expire: 7200 });
    } });
    const client = new FeishuClient({ tokenProvider, fetch: async () => {
      calls++;
      return Response.json({ code }, { status });
    } });
    await assert.rejects(client.patchCard({ messageId: "m", card: {} }), e =>
      e instanceof FeishuApiError && e.retryable === (status === 429 || status === 503));
    assert.equal(calls, status === 401 || code > 1 ? 2 : 1);
    assert.equal(issued, calls);
  }
});
