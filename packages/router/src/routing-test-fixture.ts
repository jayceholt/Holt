import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import type { CardCommand, RouteAnchor } from "@holt/contracts";
import type { UnifiedCommandMessage, UnifiedPromptMessage, UnifiedWakeMessage } from "@holt/ingress-adapter";
import { HoltStateStore, SqliteCardRoutingTxBridge, SqliteRoutingCommitter } from "@holt/state-store";
import { CardPromptCategoryHandler, CardRoutingConsumer, CommandCategoryHandler,
  ScheduledWakeCategoryHandler, type CardRoutingConsumerOptions } from "./index.js";

export const scope = { channel: "feishu", spaceId: "space", principalId: "p", conversationKey: "c" } as const;
export function prompt(id: string, text: string, anchor: RouteAnchor = {}): UnifiedPromptMessage {
  return { category: "prompt", source: "feishu_prompt", correlationId: id, receivedAt: 1,
    envelope: { channel: scope.channel, senderId: "p", conversationKey: "c", receivedAt: 1,
      messageId: id, text, attachments: [], anchor } };
}

export function command(id: string, command: CardCommand): UnifiedCommandMessage {
  return { category: "command", source: "command", correlationId: id, receivedAt: 1,
    channel: scope.channel, senderId: "p", conversationKey: "c", command };
}

export function wake(id = "wake"): UnifiedWakeMessage {
  return { category: "scheduled_wake", source: "scheduled_wake", correlationId: id, receivedAt: 1,
    wake: { wakeId: id, triggerId: "nightly", eventSummary: "check retry.ts", suggestedGoal: "inspect", createdAt: 1 },
    envelope: prompt(id, "retry.ts", { cardId: "a" }).envelope };
}

export function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "holt-m206-"));
  const file = initDataDir(root).paths.dbFile;
  const stores: HoltStateStore[] = [];
  const consumers: CardRoutingConsumer[] = [];
  t.after(async () => {
    for (const consumer of consumers) await consumer.stop();
    for (const store of stores) store.close();
    rmSync(root, { recursive: true, force: true });
  });
  function connect() {
    const store = HoltStateStore.open(file);
    stores.push(store);
    const { db, cardRouting, ingressInbox } = store;
    assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    const bridge = new SqliteCardRoutingTxBridge({ db });
    const ports = { db, cardRouting, ingressInbox, cards: bridge, cardInbox: bridge, catalog: bridge };
    const routingCommit = new SqliteRoutingCommitter(ports);
    const calls = { llm: 0 };
    const errors: unknown[] = [];
    function consumer(options: Partial<CardRoutingConsumerOptions> = {}, decide: () => Promise<unknown> =
      async () => assert.fail("unexpected model decision")) {
      const resolveScope = () => scope;
      const instance = new CardRoutingConsumer({
        ingressInbox, routingCommit, resolveScope, pending: cardRouting, receipts: cardRouting,
        onError: (_, code, cause) => { errors.push(cause ?? code); },
        handlers: [
          new CardPromptCategoryHandler({ catalog: bridge, anchors: cardRouting, resolveScope,
            llm: { decide: () => { calls.llm++; return decide(); } } }),
          new CommandCategoryHandler({ resolveScope, resolvePromptScope: resolveScope,
            nodeCapabilities: { supports: () => true } }),
          new ScheduledWakeCategoryHandler({
            inspectionCards: bridge,
            policyPort: { getEnabledPolicy: () => ({
              mode: "inspection", scope, suppressActiveDuplicate: true,
            }) },
          }),
        ], ...options,
      });
      consumers.push(instance);
      return instance;
    }
    function seed(cardId = "a", cardNo = "T-42") {
      return bridge.createCardWithPaths(scope, { cardId, cardNo, title: cardNo, brief: "network retries",
        paths: [cardId + "/retry.ts"], engine: "pi" });
    }
    return { store, db, bridge, ports, ingressInbox, cardRouting, routingCommit, calls, errors, consumer, seed, connect };
  }
  return connect();
}

export function gate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}
