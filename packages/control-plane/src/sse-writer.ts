import type { Principal, ControlPlaneOptions, ControlPlaneDomainPorts } from "./ports.js";
import type { EventDispatcher } from "./event-dispatcher.js";
import { fail } from "./errors.js";

export interface SseOptions {
  maxConnections?: number;
  heartbeatMs?: number;
  drainTimeoutMs?: number;
}

export function createSseWriter(dispatcher: EventDispatcher,
  { maxConnections = 32, heartbeatMs = 15000, drainTimeoutMs = 10000 }: SseOptions = {},
  access?: ControlPlaneDomainPorts["canAccessCard"],
  allowTurn?: (actor: Principal, seq: number) => boolean): NonNullable<ControlPlaneOptions["events"]> {
  return (req, res, actor, value) => {
    let sentCursor = dispatcher.resume(value);
    if (dispatcher.connections >= maxConnections) fail("UNAVAILABLE");
    if (res.destroyed || req.aborted) return;
    let closed = false;
    let blocked = false;
    let timeout: NodeJS.Timeout | undefined;

    function disconnect() {
      if (closed) return;
      closed = true;
      unsubscribe();
      clearInterval(heartbeat);
      clearTimeout(timeout);
      res.off("drain", drain);
      for (const stream of [req, res]) {
        for (const name of ["close", "error", "aborted"]) stream.off(name, disconnect);
      }
      res.destroy();
    }
    function drain() {
      clearTimeout(timeout);
      blocked = false;
      pump();
    }
    function write(wire: string) {
      if (!res.write(wire)) {
        blocked = true;
        res.once("drain", drain);
        timeout = setTimeout(disconnect, drainTimeoutMs);
      }
    }
    function pump() {
      try {
        while (!closed && !blocked) {
          const next = dispatcher.readAfter(sentCursor, actor, access, allowTurn);
          if (!next) break;
          if (next.wire) write(next.wire);
          // A false return means accepted, with subsequent writes deferred.
          sentCursor = next.id;
        }
      } catch { disconnect(); }
    }

    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    const unsubscribe = dispatcher.subscribe({ pump, disconnect });
    const heartbeat = setInterval(() => {
      if (!blocked && res.writable) {
        try { write(": heartbeat\n\n"); } catch { disconnect(); }
      }
    }, heartbeatMs);
    for (const stream of [req, res]) {
      for (const name of ["close", "error", "aborted"]) stream.once(name, disconnect);
    }
    pump();
  };
}
