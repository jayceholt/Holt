import type { RequestListener } from "node:http";
import { parseWorkerReceiptId, type ReceiptReadyEvent } from "@holt/contracts";
import type { Authenticate, Deliver, ReceiptStore } from "./ports.js";
import type { ReportPump } from "./report-pump.js";

export class ReceiptEvents {
  private readonly listeners = new Set<Deliver>();
  subscribe = (listener: Deliver) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  deliver = async (event: ReceiptReadyEvent) => {
    await Promise.all([...this.listeners].map(fn => fn(event)));
  };
}

interface HttpPorts {
  authenticate: Authenticate;
  workspace(sessionId: string): Promise<object>;
  subscribe(listener: Deliver): () => void;
  reports: ReportPump;
  store: ReceiptStore;
  now(): number;
}

export function createReceiptHandler(ports: HttpPorts): RequestListener {
  return async (req, res) => {
    const end = (status: number) => { res.writeHead(status).end(); };
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const user = await ports.authenticate?.(req).catch(() => undefined);
      if (!user?.sessionId.trim() || !user.actorId.trim()) return end(401);
      const { sessionId, actorId } = user;
      const path = req.url?.split("?")[0] ?? "";
      const match = /^\/v1\/receipts\/([^/]+)\/(ack|artifacts\/(\d+))$/.exec(path);
      if (match && parseWorkerReceiptId(match[1])) {
        const eventId = match[1]!;
        if (req.method === "POST" && match[2] === "ack") {
          if (req.headers["sec-fetch-site"] && req.headers["sec-fetch-site"] !== "same-origin") return end(403);
          const result = ports.store.ackReceipt({ eventId, actorId, authorizedSessionId: sessionId, now: ports.now });
          return end(result.kind === "forbidden_or_not_ready" ? 403 : 204);
        }
        if (req.method === "GET" && match[3]) {
          const projection = await ports.reports.project(eventId, sessionId);
          const index = Number(match[3]);
          if (!projection?.event.artifactRefs[index]) return end(404);
          const data = projection.proof.read(index);
          res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": "attachment" }).end(data);
          return;
        }
      }
      if (req.method === "GET" && path === "/v1/workspace") {
        const base = await ports.workspace(sessionId);
        const receipts: ReceiptReadyEvent[] = [];
        await ports.reports.replay(event => { receipts.push(event); }, sessionId);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ...base, receipts }));
        return;
      }
      if (req.method === "GET" && path === "/v1/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
        res.write(": connected\n\n");
        const send = async (event: ReceiptReadyEvent) => {
          if (res.destroyed || res.writableEnded || event.sessionId !== sessionId || !parseWorkerReceiptId(event.eventId)) return;
          if (!res.write(`event: receipt.ready\nid: ${event.eventId}\ndata: ${JSON.stringify(event)}\n\n`)) {
            await new Promise<void>(resolve => {
              const finish = () => {
                clearTimeout(timer);
                res.off("close", finish);
                res.off("drain", finish);
                resolve();
              };
              const timer = setTimeout(() => res.destroy(), 15000);
              res.once("close", finish);
              res.once("drain", finish);
            });
          }
        };
        const unsubscribe = ports.subscribe(send);
        res.once("close", unsubscribe);
        await ports.reports.replay(send, sessionId);
        return;
      }
      end(404);
    } catch { if (!res.headersSent) end(500); else res.destroy(); }
  };
}
