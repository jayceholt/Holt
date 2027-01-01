export interface TenantTokenOptions {
  appId: string; appSecret: string; baseUrl?: string; fetch?: typeof fetch; timeoutMs?: number; now?: () => number;
}
export class FeishuApiError extends Error {
  constructor(readonly retryable: boolean) { super("Feishu request failed"); }
}
type Transport = Pick<TenantTokenOptions, "baseUrl" | "fetch" | "timeoutMs">;
type Result = { code?: number; tenant_access_token?: string; expire?: number; data?: { message_id?: string } };
export async function requestFeishu({ baseUrl = "https://open.feishu.cn", fetch: request = fetch, timeoutMs = 5000 }: Transport,
  path: string, body: unknown, method = "POST", token?: string) {
  try {
    const response = await request(new URL("/open-apis/" + path, baseUrl), {
      method, redirect: "error", signal: AbortSignal.timeout(timeoutMs), body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    });
    const result: Result = await response.json().catch(error => {
      if (response.ok && !(error instanceof SyntaxError)) throw error;
      return {};
    }) ?? {};
    return { result, status: response.status, ok: response.ok && result.code === 0 };
  } catch { throw new FeishuApiError(true); }
}

export class TenantTokenProvider {
  private cached?: { token: string; expiresAt: number };
  private refreshPromise?: Promise<string>;
  constructor(private readonly options: TenantTokenOptions) {}
  invalidate(failedToken: string) {
    if (this.cached?.token === failedToken) this.cached = undefined;
  }
  async getToken(): Promise<string> {
    const now = (this.options.now ?? Date.now)();
    if (this.cached && now < this.cached.expiresAt) return this.cached.token;
    return this.refreshPromise ??= this.refresh(now).finally(() => { this.refreshPromise = undefined; });
  }
  private async refresh(now: number) {
    const { appId, appSecret } = this.options;
    const { ok, status, result } = await requestFeishu(this.options, "auth/v3/tenant_access_token/internal",
      { app_id: appId, app_secret: appSecret });
    const { tenant_access_token: token, expire } = result;
    if (!ok || typeof token !== "string" || !token.trim() || typeof expire !== "number" || !Number.isFinite(expire) || expire <= 0)
      throw new FeishuApiError(status === 429 || status >= 500);
    const ttl = expire * 1000;
    this.cached = { token, expiresAt: now + ttl - Math.min(120_000, Math.floor(ttl * 0.1)) };
    return token;
  }
}
