import { isIP } from "node:net";
import { createHash } from "node:crypto";

export interface FeishuUserBinding {
  readonly openId: string;
  readonly principalId: string;
  readonly actorId: string;
  readonly bearerEnv: string;
  readonly bearerToken: string;
  readonly allowedChatIds?: readonly string[];
}

export interface FeishuBotConfig {
  readonly appId: string;
  readonly appSecret: string;
  readonly verificationToken: string;
  readonly encryptKey: string;
  readonly tenantKey: string;
  readonly bindings: readonly FeishuUserBinding[];
  readonly webhookHost: string;
  readonly webhookPort: number;
  readonly cpBaseUrl: string;
  readonly cpOrigin: string;
  readonly dbFile: string;
}

export function computeFeishuScope(input: {
  appId: string; tenantKey: string; principalId: string; actorId: string;
}): string {
  const { appId, tenantKey, principalId, actorId } = input;
  return createHash("sha256").update(JSON.stringify([appId, tenantKey, principalId, actorId])).digest("hex");
}

type Env = Readonly<Record<string, string | undefined>>;
function invalid(field: string): never {
  throw new Error("Missing or invalid " + field);
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseBindings(json: string, env: Env): FeishuUserBinding[] {
  const field = "FEISHU_BINDINGS_JSON";
  let rows: unknown;
  try { rows = JSON.parse(json); }
  catch { invalid(field); }
  if (!Array.isArray(rows) || !rows.length) invalid(field);
  const allowed = ["openId", "principalId", "actorId", "bearerEnv", "allowedChatIds"];
  const seen = new Set<string>();
  return rows.map(row => {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        Object.keys(row).some(key => !allowed.includes(key))) invalid(field);
    const { openId, principalId, actorId, bearerEnv, allowedChatIds } = row;
    if (!nonblank(openId) || !nonblank(principalId) || !nonblank(actorId) ||
        !nonblank(bearerEnv) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(bearerEnv)) invalid(field);
    if (allowedChatIds !== undefined &&
        (!Array.isArray(allowedChatIds) || !allowedChatIds.every(nonblank))) invalid(field);
    const bearerToken = Object.hasOwn(env, bearerEnv) && env[bearerEnv];
    if (!nonblank(bearerToken) || /\s/.test(bearerToken)) invalid("binding bearer");
    for (const [key, value] of Object.entries({ openId, principalId, actorId, bearerToken })) {
      const id = key + ":" + value;
      if (seen.has(id)) invalid("duplicate binding " + key);
      seen.add(id);
    }
    return { openId, principalId, actorId, bearerEnv, bearerToken,
      ...(allowedChatIds !== undefined && { allowedChatIds }) };
  });
}

function httpUrl(value: string, field: string): string {
  if (!/^https?:\/\//i.test(value) || /[\s\\]/.test(value) || !URL.canParse(value)) invalid(field);
  const url = new URL(value);
  if (url.username || url.password || (field === "HOLT_CP_ORIGIN" && url.origin !== value)) invalid(field);
  return value;
}

export function readFeishuEnv(env: Env): FeishuBotConfig {
  function required(key: string) {
    const value = env[key];
    return nonblank(value) ? value : invalid(key);
  }
  const port = required("FEISHU_WEBHOOK_PORT");
  const webhookPort = Number(port);
  if (!/^\d+$/.test(port) || webhookPort < 1 || webhookPort > 65535) invalid("FEISHU_WEBHOOK_PORT");
  const webhookHost = env.FEISHU_WEBHOOK_HOST ?? "127.0.0.1";
  if (!isIP(webhookHost) && (webhookHost.length > 253 || /^[\d.]+$/.test(webhookHost) ||
      !webhookHost.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))))
    invalid("FEISHU_WEBHOOK_HOST");
  return {
    appId: required("FEISHU_APP_ID"), appSecret: required("FEISHU_APP_SECRET"),
    verificationToken: required("FEISHU_VERIFICATION_TOKEN"), encryptKey: required("FEISHU_ENCRYPT_KEY"),
    tenantKey: required("FEISHU_TENANT_KEY"), bindings: parseBindings(required("FEISHU_BINDINGS_JSON"), env),
    webhookHost, webhookPort,
    cpBaseUrl: httpUrl(required("HOLT_CP_BASE_URL"), "HOLT_CP_BASE_URL"),
    cpOrigin: httpUrl(required("HOLT_CP_ORIGIN"), "HOLT_CP_ORIGIN"),
    dbFile: required("HOLT_DB_FILE"),
  };
}
