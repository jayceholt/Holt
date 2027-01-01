import { createHash, timingSafeEqual } from "node:crypto";
import type { Principal } from "./ports.js";

export interface FeishuIdentityContext {
  readonly appId: string;
  readonly tenantKey: string;
  readonly openId: string;
  readonly scope: string;
  readonly allowedChatIds?: readonly string[];
}
export type FeishuAuthPrincipal = Principal & { readonly feishu: FeishuIdentityContext };
type Result = FeishuAuthPrincipal | undefined;
export type FeishuAuthPort = (authorization?: string) => Result | Promise<Result>;

export interface FeishuAuthBindingConfig {
  readonly openId: string;
  readonly principalId: string;
  readonly actorId: string;
  readonly bearer: string;
  readonly scopes?: readonly string[];
  readonly allowedChatIds?: readonly string[];
}
interface Config {
  appId: string;
  tenantKey: string;
  bindings: readonly FeishuAuthBindingConfig[];
}

function invalid(): never { throw new TypeError("Invalid Feishu authentication configuration"); }
function required(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || /[\0\p{Surrogate}]/u.test(value)) invalid();
  return value;
}
function strings(value: unknown) {
  if (!Array.isArray(value)) invalid();
  return Object.freeze(value.map(required));
}
function digest(value: string) { return createHash("sha256").update(value).digest(); }

export function createFeishuAuth({ appId, tenantKey, bindings }: Config): FeishuAuthPort {
  required(appId);
  required(tenantKey);
  if (!Array.isArray(bindings) || !bindings.length) invalid();
  const seen = new Set<string>();
  const entries = bindings.map((binding: FeishuAuthBindingConfig) => {
    if (!binding) invalid();
    const { openId, principalId, actorId, bearer, scopes, allowedChatIds } = binding;
    if (/\s/.test(required(bearer))) invalid();
    const hash = digest(bearer);
    for (const [field, value] of Object.entries({ openId, principalId, actorId, hash: hash.toString("hex") })) {
      const key = field + ":" + required(value);
      if (seen.has(key)) invalid();
      seen.add(key);
    }
    const scope = digest(JSON.stringify([appId, tenantKey, principalId, actorId])).toString("hex");
    const feishu = Object.freeze({ appId, tenantKey, openId, scope,
      ...(allowedChatIds === undefined ? {} : { allowedChatIds: strings(allowedChatIds) }) });
    const principal = Object.freeze({ principalId, actorId, feishu,
      scopes: strings(scopes === undefined ? ["read", "write"] : scopes) });
    return { hash, principal };
  });
  return authorization => {
    const match = /^Bearer ([^\s]+)$/i.exec(authorization ?? "");
    if (!match) return;
    const candidate = digest(match[1]!);
    let result: Result;
    for (const { hash, principal } of entries) if (timingSafeEqual(hash, candidate)) result = principal;
    return result;
  };
}

export function readFeishuAuthEnv(env: Readonly<Record<string, string | undefined>>): Config {
  const appId = required(env.FEISHU_APP_ID);
  const tenantKey = required(env.FEISHU_TENANT_KEY);
  let rows: unknown;
  try { rows = JSON.parse(required(env.FEISHU_BINDINGS_JSON)); } catch { invalid(); }
  if (!Array.isArray(rows) || !rows.length) invalid();
  const bindings = rows.map(row => {
    if (!row || typeof row !== "object" || !Object.hasOwn(env, required(row.bearerEnv))) invalid();
    const { openId, principalId, actorId, scopes, allowedChatIds } = row;
    return { openId: required(openId), principalId: required(principalId), actorId: required(actorId),
      bearer: required(env[row.bearerEnv]), scopes: scopes === undefined ? undefined : strings(scopes),
      allowedChatIds: allowedChatIds === undefined ? undefined : strings(allowedChatIds) };
  });
  return { appId, tenantKey, bindings };
}
