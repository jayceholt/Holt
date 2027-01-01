import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { SqliteFeishuBotStore } from "@holt/state-store";
import { buildActionIdempotencyKey, resolveBoundAction } from "./actions.js";
import type { FeishuBotConfig } from "./config.js";
import { parseFeishuEvent, type FeishuInboundJobPayload } from "./events.js";
import { AuthenticationError, decodeFeishuWebhookBody } from "./verify.js";

export interface FeishuWebhookOptions {
  config: FeishuBotConfig;
  store: SqliteFeishuBotStore;
  path?: string;
  maxBodyBytes?: number;
  rateLimit?: { windowMs: number; maxRequests: number };
  now?: () => number;
  onAccepted?: () => void;
}
export interface FeishuWebhookServer {
  readonly server: Server;
  readonly url: string;
  start(): Promise<void>;
  close(): Promise<void>;
}
const reply = (status: number, body: object = { code: status }) => ({ status, body });
const toast = (content: string) => reply(200, { toast: { type: "info", content } });
const ack = () => reply(200, { code: 0 });

export function handleWebhookRequest(options: FeishuWebhookOptions, input: {
  headers: Parameters<typeof decodeFeishuWebhookBody>[0]["headers"]; rawBody: Buffer;
}) {
  const { store, config } = options, now = options.now?.() ?? Date.now();
  if (input.rawBody.length > (options.maxBodyBytes ?? 262144)) return reply(413);
  let parsed, envelopeJson: string;
  try {
    const decoded = decodeFeishuWebhookBody({ ...input, config, nowMs: now });
    if (decoded.kind === "challenge") return reply(200, { challenge: decoded.challenge });
    envelopeJson = JSON.stringify(decoded.envelope);
    parsed = parseFeishuEvent(decoded.envelope, config);
  } catch (error) { return reply(error instanceof AuthenticationError ? 401 : 400); }
  if (parsed.kind === "ignored") return ack();
  if (parsed.kind === "rejected") return reply(403);
  const { scope, openId, eventId } = parsed;
  let job: FeishuInboundJobPayload;
  try {
    if (parsed.kind === "prompt") {
      job = { type: "ingress_prompt", scope, openId, request: parsed.request, idempotencyKey: parsed.idempotencyKey };
    } else {
      const result = resolveBoundAction(store, { ...parsed, nowMs: now });
      if (result.status !== "ok") return toast(result.status === "expired" ? "已过期" :
        result.status === "inactive" ? "已处理" : "无效操作");
      const { action, card } = result;
      job = { type: "card_action", scope, openId, openMessageId: parsed.openMessageId, chatId: parsed.chatId,
        cardKind: action.kind, refId: card.refId, action, idempotencyKey: buildActionIdempotencyKey(scope, action) };
    }
    const status = store.acceptEvent({ scope, eventKey: "in:" + eventId, kind: "webhook", now,
      bodyHash: createHash("sha256").update(envelopeJson).digest("hex"), payloadJson: JSON.stringify(job) });
    if (status === "conflict") return reply(409);
    if (status === "inserted") {
      try { options.onAccepted?.(); } catch { /* Already durable. */ }
    }
  } catch { return reply(503); }
  return parsed.kind === "action" ? toast("处理中...") : ack();
}

export function createFeishuWebhookServer(options: FeishuWebhookOptions): FeishuWebhookServer {
  const { config, path = "/feishu/webhook", maxBodyBytes = 262144 } = options;
  const { windowMs, maxRequests } = options.rateLimit ?? { windowMs: 60000, maxRequests: 120 };
  let until = 0, count = 0;
  const server = createServer({ requestTimeout: 15000 }, async (req, res) => {
    function send({ status, body }: ReturnType<typeof reply>) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    }
    if (req.url !== path) return send(reply(404));
    if (req.method !== "POST") return send(reply(405));
    const now = options.now?.() ?? Date.now();
    if (now >= until) { until = now + windowMs; count = 0; }
    if (++count > maxRequests) return send(reply(429));
    const chunks: Buffer[] = [];
    let length = 0;
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > maxBodyBytes) {
          res.setHeader("Connection", "close");
          return send(reply(413));
        }
        chunks.push(chunk);
      }
      send(handleWebhookRequest(options, { headers: req.headers, rawBody: Buffer.concat(chunks) }));
    } catch { send(reply(400)); }
  });
  return {
    server,
    get url() {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Server is not listening");
      const host = addr.family === "IPv6" ? "[" + addr.address + "]" : addr.address;
      return "http://" + host + ":" + addr.port;
    },
    start: () => new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.webhookPort, config.webhookHost, () => {
        server.off("error", reject);
        resolve();
      });
    }),
    close: () => new Promise<void>((resolve, reject) => {
      if (!server.listening) return resolve();
      server.close(error => error ? reject(error) : resolve());
    }),
  };
}
