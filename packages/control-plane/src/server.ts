import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ControlPlaneError } from "@holt/contracts";
import { IdempotencyConflictError } from "@holt/state-store";
import { ControlPlaneFault, fail } from "./errors.js";
import { readTrigger } from "./trigger-http.js";
import { execute } from "./handlers.js";
import { readPost, route } from "./http-router.js";
import type { AuthPort, ControlPlaneOptions, Principal } from "./ports.js";
import { createSseWriter } from "./sse-writer.js";
import { workspace, domainVisible } from "./workspace.js";

function digest(value: string) { return createHash("sha256").update(value).digest(); }
export function localBearer(secret: string, principal: Principal): AuthPort {
  if (!secret || /\s/.test(secret)) throw new TypeError("Invalid local bearer configuration");
  const expected = digest(secret);
  return authorization => {
    const match = /^Bearer ([^\s]+)$/i.exec(authorization ?? "");
    return match && timingSafeEqual(expected, digest(match[1]!)) ? principal : undefined;
  };
}

function sqliteUnavailable(error: unknown) {
  if (!(error instanceof Error)) return false;
  const { code, errcode } = error as NodeJS.ErrnoException & { errcode?: number };
  // Extended SQLite result codes keep the primary code in the low byte.
  return code === "ERR_SQLITE_ERROR" && errcode !== undefined && [5, 6, 14].includes(errcode & 255);
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

export function createControlPlaneServer(options: ControlPlaneOptions) {
  const { dispatcher } = options;
  if (dispatcher) {
    const access = (actor: Principal, id: string) => domainVisible(options, actor, id);
    options = { ...options, events: options.events ?? createSseWriter(dispatcher, options.sse, access) };
  }
  const writes = new Set<Promise<void>>();
  const streams = new Set<ServerResponse>();
  let closing: Promise<void> | undefined;
  let stopping = false;
  async function handle(req: IncomingMessage, res: ServerResponse) {
    try {
      if (stopping) fail("UNAVAILABLE");
      const { host, origin, authorization } = req.headers;
      if (!host || req.headersDistinct.host?.length !== 1 ||
          !(options.allowedHosts ?? [new URL(api.url).host]).includes(host)) fail("FORBIDDEN");
      if (req.headersDistinct.authorization?.length !== 1) fail("UNAUTHORIZED");
      const url = api.url;
      const actor = await options.auth(authorization) ?? fail("UNAUTHORIZED");
      const site = req.headers["sec-fetch-site"];
      if (site === "cross-site" || (req.headersDistinct["sec-fetch-site"]?.length ?? 0) > 1) fail("FORBIDDEN");
      if (origin === undefined) {
        if (req.method !== "GET" || (site !== undefined && site !== "same-origin")) fail("FORBIDDEN");
      } else if (req.headersDistinct.origin?.length !== 1 || !(options.allowedOrigins ?? [url]).includes(origin)) {
        fail("FORBIDDEN");
      }
      const target = route(req);
      if (target.op.startsWith("trigger") && !options.triggerAccess) fail("UNAVAILABLE");
      if (target.op === "triggerList" || target.op === "triggerDetail" || target.op === "triggerRuns") {
        return json(res, 200, readTrigger(options, actor, target.op, target.id, new URL(req.url!, url).searchParams));
      }
      if (target.op === "workspace") return json(res, 200, workspace(options, actor));
      if (target.op === "events") {
        if (stopping) fail("UNAVAILABLE");
        streams.add(res);
        res.once("close", () => streams.delete(res));
        const stream = options.events ?? fail("UNAVAILABLE");
        if ((req.headersDistinct["last-event-id"]?.length ?? 0) > 1) fail("INVALID_REQUEST");
        res.setHeader("Content-Type", "text/event-stream");
        await stream(req, res, actor, req.headers["last-event-id"] as string | undefined);
        return;
      }
      const { key, command } = await readPost(req, target.op);
      const result = await execute(options, actor, target, key, command);
      json(res, "accepted" in result ? 202 : 200, result);
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      if (!req.complete) res.setHeader("Connection", "close");
      const fault = error instanceof ControlPlaneFault ? error : error instanceof IdempotencyConflictError
        ? new ControlPlaneFault("IDEMPOTENCY_CONFLICT") : new ControlPlaneFault(sqliteUnavailable(error) ? "UNAVAILABLE" : "INTERNAL_ERROR");
      const { code, status, currentRevision } = fault;
      json(res, status, { error: { code, message: code.replaceAll("_", " "), currentRevision,
        retryable: status === 429 || status === 503 || status === 500 }, requestId: randomUUID() } satisfies ControlPlaneError);
    }
  }

  const server = createServer({ maxHeaderSize: 16384, requestTimeout: 15000,
    headersTimeout: 5000, keepAliveTimeout: 5000, requireHostHeader: false }, (req, res) => {
    const task = handle(req, res);
    if (req.method !== "GET" && req.method !== "HEAD") writes.add(task);
    task.then(() => writes.delete(task), () => { writes.delete(task); res.destroy(); });
  });
  const api = {
    get address(): AddressInfo {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Server is not listening");
      return address;
    },
    get url(): string {
      const { address, port, family } = api.address;
      return "http://" + (family === "IPv6" ? "[" + address + "]" : address) + ":" + port;
    },
    start() {
      return new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    },
    close() {
      if (closing) return closing;
      stopping = true;
      const stopped = new Promise<void>((resolve, reject) => {
        if (!server.listening) return resolve();
        server.close(error => error ? reject(error) : resolve());
      });
      dispatcher?.close();
      for (const stream of streams) stream.end();
      return closing = Promise.allSettled(writes).then(() => {
        setImmediate(() => server.closeIdleConnections());
        return stopped;
      });
    },
  };
  return api;
}
