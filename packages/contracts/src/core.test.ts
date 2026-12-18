import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  formatArtifactUri,
  isValidArtifactUri,
  parseArtifactUri,
} from "./primitives.js";
import type { ChannelKind, TimestampMs } from "./primitives.js";
import type { InboundEnvelope } from "./channel.js";
import { buildRouteKey, resolveFastPathRoute } from "./routing.js";
import type { RouteEntry, RouteTableStore } from "./routing.js";
import { computeStaticPrefixHash } from "./context.js";
import { validateSubmitApprovalRequest } from "./validators.js";

class InMemoryRouteTableStore implements RouteTableStore {
  private readonly entries = new Map<string, RouteEntry>();

  getByKey(routeKey: string): RouteEntry | undefined {
    return this.entries.get(routeKey);
  }

  upsert(entry: RouteEntry): void {
    this.entries.set(entry.routeKey, { ...entry });
  }

  deleteByKey(routeKey: string): boolean {
    return this.entries.delete(routeKey);
  }

  listBySession(sessionId: string): RouteEntry[] {
    const result: RouteEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId) {
        result.push(entry);
      }
    }
    return result;
  }

  findByActiveTaskId(taskId: string): RouteEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.activeTaskId === taskId) {
        return entry;
      }
    }
    return undefined;
  }

  pruneExpired(nowMs: TimestampMs): number {
    let removed = 0;
    for (const [key, entry] of this.entries.entries()) {
      if (
        entry.bindingType === "sticky_dm" &&
        (entry.stickyUntil === undefined || nowMs > entry.stickyUntil)
      ) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  size(): number {
    return this.entries.size;
  }
}

function makeEnvelope(
  overrides: Partial<InboundEnvelope> = {},
): InboundEnvelope {
  return {
    messageId: "msg-1",
    channel: "web_client",
    senderId: "user-1",
    conversationKey: "conv-1",
    text: "hello",
    attachments: [],
    anchor: {},
    receivedAt: 1000,
    ...overrides,
  };
}

describe("ArtifactUri primitives", () => {
  it("parses, formats, and round-trips valid single-segment and nested POSIX paths", () => {
    const validCases = [
      {
        uri: "artifact://local/task-1/out.log",
        parts: { nodeId: "local", taskId: "task-1", relativePath: "out.log" },
      },
      {
        uri: "artifact://node_1.prod/t-99/reports/2026/summary.v1..2.md",
        parts: {
          nodeId: "node_1.prod",
          taskId: "t-99",
          relativePath: "reports/2026/summary.v1..2.md",
        },
      },
      {
        uri: "artifact://local/t1/.meta",
        parts: { nodeId: "local", taskId: "t1", relativePath: ".meta" },
      },
      {
        uri: "artifact://local/t1/a/..hidden/file.txt",
        parts: {
          nodeId: "local",
          taskId: "t1",
          relativePath: "a/..hidden/file.txt",
        },
      },
    ];

    for (const { uri, parts } of validCases) {
      assert.equal(isValidArtifactUri(uri), true);
      const parsed = parseArtifactUri(uri);
      assert.deepEqual(parsed, parts);
      assert.equal(formatArtifactUri(parsed), uri);
    }
  });

  it("rejects traversal segments in relativePath across parse, format, and guard", () => {
    const traversalPaths = [
      "../x",
      "a/../../b",
      "a/b/..",
      "..",
      ".",
      "./a.txt",
      "a/./b",
    ];

    for (const relativePath of traversalPaths) {
      const uri = `artifact://local/task-1/${relativePath}`;
      assert.equal(isValidArtifactUri(uri), false, `expected invalid: ${uri}`);
      assert.throws(() => parseArtifactUri(uri));
      assert.throws(() =>
        formatArtifactUri({ nodeId: "local", taskId: "task-1", relativePath }),
      );
    }
  });

  it("rejects backslashes in relativePath and raw URIs", () => {
    const backslashUris = [
      "artifact://local/task-1/a\\b.txt",
      "artifact://local\\x/task-1/a.txt",
      "artifact://local/task-1/..\\a.txt",
    ];

    for (const uri of backslashUris) {
      assert.equal(isValidArtifactUri(uri), false);
      assert.throws(() => parseArtifactUri(uri));
    }
    assert.throws(() =>
      formatArtifactUri({
        nodeId: "local",
        taskId: "task-1",
        relativePath: "dir\\file.txt",
      }),
    );
  });

  it("rejects absolute leading slash, double slashes, trailing slash, and empty relativePath", () => {
    const badRelativePaths = ["/abs.txt", "a//b.txt", "dir/", ""];

    for (const relativePath of badRelativePaths) {
      const uri = `artifact://local/task-1/${relativePath}`;
      assert.equal(isValidArtifactUri(uri), false);
      assert.throws(() => parseArtifactUri(uri));
      assert.throws(() =>
        formatArtifactUri({ nodeId: "local", taskId: "task-1", relativePath }),
      );
    }
  });

  it("rejects null bytes in nodeId, taskId, relativePath, and raw URI", () => {
    assert.throws(() =>
      formatArtifactUri({
        nodeId: "local\0x",
        taskId: "t1",
        relativePath: "a.txt",
      }),
    );
    assert.throws(() =>
      formatArtifactUri({
        nodeId: "local",
        taskId: "t1\0x",
        relativePath: "a.txt",
      }),
    );
    assert.throws(() =>
      formatArtifactUri({
        nodeId: "local",
        taskId: "t1",
        relativePath: "a\0.txt",
      }),
    );

    const nullByteUri = "artifact://local/t1/a\0.txt";
    assert.equal(isValidArtifactUri(nullByteUri), false);
    assert.throws(() => parseArtifactUri(nullByteUri));
  });

  it("rejects invalid nodeId and taskId characters, dot segments, and Windows reserved names", () => {
    const badIds = ["", ".", "..", "a b", "a:b", "a/b", "a@b", "node\\1", "CON", "nul.txt", "COM1", "trailing."];
    for (const badId of badIds) {
      assert.throws(() =>
        formatArtifactUri({
          nodeId: badId,
          taskId: "t1",
          relativePath: "a.txt",
        }),
      );
      assert.throws(() =>
        formatArtifactUri({
          nodeId: "local",
          taskId: badId,
          relativePath: "a.txt",
        }),
      );

      // Slashes in URI strings delimit segments rather than staying inside nodeId/taskId.
      if (!badId.includes("/")) {
        const uriBadNode = `artifact://${badId}/t1/a.txt`;
        const uriBadTask = `artifact://local/${badId}/a.txt`;
        assert.equal(isValidArtifactUri(uriBadNode), false);
        assert.equal(isValidArtifactUri(uriBadTask), false);
        assert.throws(() => parseArtifactUri(uriBadNode));
        assert.throws(() => parseArtifactUri(uriBadTask));
      }
    }
  });

  it("rejects wrong schemes and missing URI segments", () => {
    const malformedUris = [
      "https://local/t1/a.txt",
      "file://local/t1/a.txt",
      "ARTIFACT://local/t1/a.txt",
      "artifact://local/t1",
      "artifact://local",
      "artifact:///t1/a",
      "artifact://local//a",
      "",
    ];

    for (const uri of malformedUris) {
      assert.equal(isValidArtifactUri(uri), false, `expected invalid: ${uri}`);
      assert.throws(() => parseArtifactUri(uri));
    }
  });
});

describe("buildRouteKey & resolveFastPathRoute", () => {
  it("builds distinct route keys across channels and anchor kinds and rejects empty rawId", () => {
    const channels: ChannelKind[] = ["web_client", "feishu", "telegram", "cli"];
    const kinds = ["client_session", "thread", "reply", "dm"] as const;

    const keys = new Set<string>();
    for (const ch of channels) {
      for (const kind of kinds) {
        keys.add(buildRouteKey(ch, kind, "same-id"));
      }
    }
    assert.equal(keys.size, channels.length * kinds.length);

    assert.throws(() => buildRouteKey("web_client", "dm", ""));
    assert.throws(() => buildRouteKey("web_client", "dm", "   \t\n"));
  });

  it("/new overrides all existing anchors, respects explicitEngine, and does not mutate store", () => {
    const store = new InMemoryRouteTableStore();
    store.upsert({
      routeKey: buildRouteKey("feishu", "client_session", "sess-anchor"),
      bindingType: "permanent_session",
      channel: "feishu",
      sessionId: "sess-1",
      targetKind: "router_session",
      nodeId: "node-a",
      engine: "codex",
      updatedAt: 100,
    });
    store.upsert({
      routeKey: buildRouteKey("feishu", "thread", "thread-1"),
      bindingType: "permanent_thread",
      channel: "feishu",
      sessionId: "sess-2",
      targetKind: "worker_task",
      nodeId: "node-b",
      engine: "agy",
      activeTaskId: "task-2",
      updatedAt: 100,
    });
    store.upsert({
      routeKey: buildRouteKey("feishu", "reply", "reply-1"),
      bindingType: "permanent_thread",
      channel: "feishu",
      sessionId: "sess-3",
      targetKind: "router_session",
      nodeId: "node-c",
      engine: "pi",
      updatedAt: 100,
    });
    store.upsert({
      routeKey: buildRouteKey("feishu", "dm", "dm-1"),
      bindingType: "sticky_dm",
      channel: "feishu",
      sessionId: "sess-4",
      targetKind: "router_session",
      nodeId: "node-d",
      engine: "pi",
      stickyUntil: 5000,
      updatedAt: 100,
    });

    const beforeSize = store.size();
    const decision = resolveFastPathRoute(
      makeEnvelope({
        channel: "feishu",
        conversationKey: "dm-1",
        anchor: {
          explicitCommand: "new",
          explicitEngine: "codex",
          explicitTaskId: "task-2",
          clientSessionId: "sess-anchor",
          feishuThreadId: "thread-1",
          replyToMessageId: "reply-1",
        },
      }),
      store,
      1000,
      "node-default",
      "pi",
    );

    assert.deepEqual(decision, {
      mode: "fast_table",
      action: "new_session",
      targetNodeId: "node-default",
      engine: "codex",
      reason: "Explicit /new command starts a fresh session",
    });
    assert.equal(decision?.sessionId, undefined);
    assert.equal(decision?.matchedRouteKey, undefined);
    assert.equal(decision?.activeTaskId, undefined);
    assert.equal(store.size(), beforeSize);
  });

  it("routes explicit steer + explicitTaskId both with and without an existing store entry", () => {
    const store = new InMemoryRouteTableStore();
    const routeKey = buildRouteKey("web_client", "client_session", "cs-1");
    store.upsert({
      routeKey,
      bindingType: "permanent_session",
      channel: "web_client",
      sessionId: "sess-alpha",
      targetKind: "worker_task",
      nodeId: "win-node",
      engine: "codex",
      activeTaskId: "task-42",
      updatedAt: 500,
    });

    const withEntry = resolveFastPathRoute(
      makeEnvelope({
        channel: "web_client",
        anchor: {
          explicitCommand: "steer",
          explicitTaskId: "task-42",
          clientSessionId: "cs-1",
        },
      }),
      store,
      600,
    );

    assert.deepEqual(withEntry, {
      mode: "fast_table",
      action: "steer_worker",
      sessionId: "sess-alpha",
      matchedRouteKey: routeKey,
      targetNodeId: "win-node",
      engine: "codex",
      activeTaskId: "task-42",
      reason: "Explicit steer command for task task-42",
    });

    const withoutEntry = resolveFastPathRoute(
      makeEnvelope({
        channel: "web_client",
        anchor: {
          explicitCommand: "steer",
          explicitTaskId: "task-999",
          explicitEngine: "agy",
          clientSessionId: "cs-unregistered",
        },
      }),
      store,
      600,
      "fallback-node",
      "pi",
    );

    assert.deepEqual(withoutEntry, {
      mode: "fast_table",
      action: "steer_worker",
      sessionId: "cs-unregistered",
      targetNodeId: "fallback-node",
      engine: "agy",
      activeTaskId: "task-999",
      reason: "Explicit steer command for task task-999",
    });
  });

  it("matches explicitTaskId via listBySession even without explicit steer command", () => {
    const store = new InMemoryRouteTableStore();
    const taskRouteKey = buildRouteKey("web_client", "thread", "sub-thread");
    store.upsert({
      routeKey: taskRouteKey,
      bindingType: "permanent_thread",
      channel: "web_client",
      sessionId: "sess-parent",
      targetKind: "worker_task",
      nodeId: "linux-1",
      engine: "pi",
      activeTaskId: "task-77",
      updatedAt: 100,
    });

    const decision = resolveFastPathRoute(
      makeEnvelope({
        channel: "web_client",
        anchor: {
          clientSessionId: "sess-parent",
          explicitTaskId: "task-77",
        },
      }),
      store,
      200,
    );

    assert.equal(decision?.action, "steer_worker");
    assert.equal(decision?.sessionId, "sess-parent");
    assert.equal(decision?.activeTaskId, "task-77");
    assert.equal(decision?.matchedRouteKey, taskRouteKey);
  });

  it("enforces strict precedence: clientSessionId > feishuThreadId > replyToMessageId > dm", () => {
    const store = new InMemoryRouteTableStore();
    const csKey = buildRouteKey("feishu", "client_session", "cs-1");
    const thKey = buildRouteKey("feishu", "thread", "th-1");
    const rpKey = buildRouteKey("feishu", "reply", "rp-1");
    const dmKey = buildRouteKey("feishu", "dm", "conv-dm");

    store.upsert({
      routeKey: csKey,
      bindingType: "permanent_session",
      channel: "feishu",
      sessionId: "s-cs",
      targetKind: "router_session",
      nodeId: "n1",
      engine: "pi",
      updatedAt: 10,
    });
    store.upsert({
      routeKey: thKey,
      bindingType: "permanent_thread",
      channel: "feishu",
      sessionId: "s-th",
      targetKind: "router_session",
      nodeId: "n2",
      engine: "codex",
      updatedAt: 10,
    });
    store.upsert({
      routeKey: rpKey,
      bindingType: "permanent_thread",
      channel: "feishu",
      sessionId: "s-rp",
      targetKind: "router_session",
      nodeId: "n3",
      engine: "agy",
      updatedAt: 10,
    });
    store.upsert({
      routeKey: dmKey,
      bindingType: "sticky_dm",
      channel: "feishu",
      sessionId: "s-dm",
      targetKind: "router_session",
      nodeId: "n4",
      engine: "pi",
      stickyUntil: 2000,
      updatedAt: 10,
    });

    const d1 = resolveFastPathRoute(
      makeEnvelope({
        channel: "feishu",
        conversationKey: "conv-dm",
        anchor: {
          clientSessionId: "cs-1",
          feishuThreadId: "th-1",
          replyToMessageId: "rp-1",
        },
      }),
      store,
      1000,
    );
    assert.equal(d1?.sessionId, "s-cs");
    assert.equal(d1?.matchedRouteKey, csKey);

    const d2 = resolveFastPathRoute(
      makeEnvelope({
        channel: "feishu",
        conversationKey: "conv-dm",
        anchor: {
          feishuThreadId: "th-1",
          replyToMessageId: "rp-1",
        },
      }),
      store,
      1000,
    );
    assert.equal(d2?.sessionId, "s-th");
    assert.equal(d2?.matchedRouteKey, thKey);

    const d3 = resolveFastPathRoute(
      makeEnvelope({
        channel: "feishu",
        conversationKey: "conv-dm",
        anchor: {
          replyToMessageId: "rp-1",
        },
      }),
      store,
      1000,
    );
    assert.equal(d3?.sessionId, "s-rp");
    assert.equal(d3?.matchedRouteKey, rpKey);

    const d4 = resolveFastPathRoute(
      makeEnvelope({
        channel: "feishu",
        conversationKey: "conv-dm",
        anchor: {},
      }),
      store,
      1000,
    );
    assert.equal(d4?.sessionId, "s-dm");
    assert.equal(d4?.matchedRouteKey, dmKey);
  });

  it("distinguishes valid worker_task, router_session, and rejects corrupt worker_task missing activeTaskId", () => {
    const store = new InMemoryRouteTableStore();

    store.upsert({
      routeKey: buildRouteKey("cli", "client_session", "with-task"),
      bindingType: "permanent_session",
      channel: "cli",
      sessionId: "s-1",
      targetKind: "worker_task",
      nodeId: "local",
      engine: "codex",
      activeTaskId: "task-1",
      updatedAt: 100,
    });
    store.upsert({
      routeKey: buildRouteKey("cli", "client_session", "without-task"),
      bindingType: "permanent_session",
      channel: "cli",
      sessionId: "s-2",
      targetKind: "worker_task",
      nodeId: "local",
      engine: "codex",
      updatedAt: 100,
    });
    store.upsert({
      routeKey: buildRouteKey("cli", "client_session", "router"),
      bindingType: "permanent_session",
      channel: "cli",
      sessionId: "s-3",
      targetKind: "router_session",
      nodeId: "local",
      engine: "pi",
      updatedAt: 100,
    });

    const dWithTask = resolveFastPathRoute(
      makeEnvelope({
        channel: "cli",
        anchor: { clientSessionId: "with-task" },
      }),
      store,
      200,
    );
    assert.equal(dWithTask?.action, "steer_worker");
    assert.equal(dWithTask?.activeTaskId, "task-1");

    // Corrupt worker_task missing activeTaskId fails validateRouteEntry -> returns null for safe slow-path fallback
    const dWithoutTask = resolveFastPathRoute(
      makeEnvelope({
        channel: "cli",
        anchor: { clientSessionId: "without-task" },
      }),
      store,
      200,
    );
    assert.equal(dWithoutTask, null);

    const dRouter = resolveFastPathRoute(
      makeEnvelope({
        channel: "cli",
        anchor: { clientSessionId: "router" },
      }),
      store,
      200,
    );
    assert.equal(dRouter?.action, "resume_session");
    assert.equal(dRouter?.activeTaskId, undefined);
  });

  it("enforces sticky_dm expiration boundaries and store.pruneExpired behavior", () => {
    const store = new InMemoryRouteTableStore();
    const dmKey = buildRouteKey("telegram", "dm", "chat-1");
    const dmNoTtlKey = buildRouteKey("telegram", "dm", "chat-no-ttl");
    const permKey = buildRouteKey("telegram", "client_session", "perm-1");

    store.upsert({
      routeKey: dmKey,
      bindingType: "sticky_dm",
      channel: "telegram",
      sessionId: "s-dm",
      targetKind: "router_session",
      nodeId: "local",
      engine: "pi",
      stickyUntil: 5000,
      updatedAt: 1000,
    });
    store.upsert({
      routeKey: dmNoTtlKey,
      bindingType: "sticky_dm",
      channel: "telegram",
      sessionId: "s-no-ttl",
      targetKind: "router_session",
      nodeId: "local",
      engine: "pi",
      updatedAt: 1000,
    });
    store.upsert({
      routeKey: permKey,
      bindingType: "permanent_session",
      channel: "telegram",
      sessionId: "s-perm",
      targetKind: "router_session",
      nodeId: "local",
      engine: "pi",
      updatedAt: 1000,
    });

    // Before stickyUntil -> hit
    const before = resolveFastPathRoute(
      makeEnvelope({ channel: "telegram", conversationKey: "chat-1" }),
      store,
      4999,
    );
    assert.equal(before?.sessionId, "s-dm");

    // Exact boundary nowMs === stickyUntil -> hit
    const exact = resolveFastPathRoute(
      makeEnvelope({ channel: "telegram", conversationKey: "chat-1" }),
      store,
      5000,
    );
    assert.equal(exact?.sessionId, "s-dm");

    // Past stickyUntil -> null
    const expired = resolveFastPathRoute(
      makeEnvelope({ channel: "telegram", conversationKey: "chat-1" }),
      store,
      5001,
    );
    assert.equal(expired, null);

    // sticky_dm with stickyUntil === undefined -> null
    const missingTtl = resolveFastPathRoute(
      makeEnvelope({ channel: "telegram", conversationKey: "chat-no-ttl" }),
      store,
      1000,
    );
    assert.equal(missingTtl, null);

    // At 5000, chat-1 is still active, only chat-no-ttl is expired
    assert.equal(store.pruneExpired(5000), 1);
    assert.notEqual(store.getByKey(dmKey), undefined);
    assert.notEqual(store.getByKey(permKey), undefined);

    // At 5001, chat-1 is pruned, permanent entry remains
    assert.equal(store.pruneExpired(5001), 1);
    assert.equal(store.getByKey(dmKey), undefined);
    assert.notEqual(store.getByKey(permKey), undefined);
  });

  it("returns null for unmapped anchors and cross-channel anchors", () => {
    const store = new InMemoryRouteTableStore();
    store.upsert({
      routeKey: buildRouteKey("web_client", "client_session", "shared-id"),
      bindingType: "permanent_session",
      channel: "web_client",
      sessionId: "s-web",
      targetKind: "router_session",
      nodeId: "local",
      engine: "pi",
      updatedAt: 100,
    });
    store.upsert({
      routeKey: buildRouteKey("web_client", "dm", "shared-conv"),
      bindingType: "sticky_dm",
      channel: "web_client",
      sessionId: "s-web-dm",
      targetKind: "router_session",
      nodeId: "local",
      engine: "pi",
      stickyUntil: 9999,
      updatedAt: 100,
    });

    const unmapped = resolveFastPathRoute(
      makeEnvelope({
        channel: "web_client",
        conversationKey: "unknown-conv",
        anchor: { clientSessionId: "unknown-cs" },
      }),
      store,
      500,
    );
    assert.equal(unmapped, null);

    const crossChannel = resolveFastPathRoute(
      makeEnvelope({
        channel: "feishu",
        conversationKey: "shared-conv",
        anchor: { clientSessionId: "shared-id" },
      }),
      store,
      500,
    );
    // Unmatched explicitTaskId must NOT fall through to an unrelated active sticky DM
    const unmatchedTask = resolveFastPathRoute(
      makeEnvelope({
        channel: "web_client",
        conversationKey: "shared-conv",
        anchor: { explicitTaskId: "task-nonexistent" },
      }),
      store,
      500,
    );
    assert.equal(unmatchedTask, null);

    // Invalid nowMs must throw RangeError rather than silently treating sticky TTLs as expired
    assert.throws(
      () => resolveFastPathRoute(makeEnvelope(), store, Number.NaN),
      RangeError,
    );
    assert.throws(
      () => resolveFastPathRoute(makeEnvelope(), store, -1),
      RangeError,
    );
  });
});

describe("computeStaticPrefixHash", () => {
  it("produces deterministic 64-char lowercase SHA-256 hex", () => {
    const sections = ["You are Holt.", "Tool policy: strict."];
    const h1 = computeStaticPrefixHash(sections);
    const h2 = computeStaticPrefixHash([...sections]);

    assert.match(h1, /^[0-9a-f]{64}$/);
    assert.equal(h1, h2);
  });

  it("changes on prompt mutation, reordering, or added empty string", () => {
    const base = computeStaticPrefixHash(["alpha", "beta"]);
    assert.notEqual(base, computeStaticPrefixHash(["alpha", "beta!"]));
    assert.notEqual(base, computeStaticPrefixHash(["beta", "alpha"]));
    assert.notEqual(computeStaticPrefixHash([]), computeStaticPrefixHash([""]));
    assert.notEqual(base, computeStaticPrefixHash(["alpha", "beta", ""]));
  });

  it("prevents boundary collisions across splits, newlines, null bytes, framing strings, and UTF-8", () => {
    assert.notEqual(
      computeStaticPrefixHash(["ab", "c"]),
      computeStaticPrefixHash(["a", "bc"]),
    );
    assert.notEqual(
      computeStaticPrefixHash(["a\nb", "c"]),
      computeStaticPrefixHash(["a", "b\nc"]),
    );
    assert.notEqual(
      computeStaticPrefixHash(["a\0b", "c"]),
      computeStaticPrefixHash(["a", "b\0c"]),
    );
    assert.notEqual(
      computeStaticPrefixHash(["2:ab,", "c"]),
      computeStaticPrefixHash(["2:ab,1:c,"]),
    );
    assert.notEqual(
      computeStaticPrefixHash(["你好", "世界"]),
      computeStaticPrefixHash(["你", "好世界"]),
    );
  });
});

describe("Cross-surface explicitTaskId routing & SubmitApprovalRequest validation", () => {
  it("resolves explicitTaskId across channels via findByActiveTaskId when active, and ignores expired sticky bindings", () => {
    const store = new InMemoryRouteTableStore();
    const webRouteKey = buildRouteKey("web_client", "client_session", "web-tab-9");
    store.upsert({
      routeKey: webRouteKey,
      bindingType: "permanent_session",
      channel: "web_client",
      sessionId: "sess-web-9",
      targetKind: "worker_task",
      nodeId: "mac-mini",
      engine: "agy",
      activeTaskId: "task-remote-9",
      updatedAt: 100,
    });

    // User jumps to Feishu DM and references #task-remote-9 without clientSessionId
    const crossChannelHit = resolveFastPathRoute(
      makeEnvelope({
        channel: "feishu",
        conversationKey: "feishu-dm-user",
        anchor: { explicitTaskId: "task-remote-9" },
      }),
      store,
      500,
    );
    assert.equal(crossChannelHit?.mode, "fast_table");
    assert.equal(crossChannelHit?.action, "steer_worker");
    assert.equal(crossChannelHit?.targetNodeId, "mac-mini");
    assert.equal(crossChannelHit?.engine, "agy");
    assert.equal(crossChannelHit?.activeTaskId, "task-remote-9");
    assert.equal(crossChannelHit?.matchedRouteKey, webRouteKey);

    // Expired sticky_dm task entry must NOT be matched via findByActiveTaskId
    store.upsert({
      routeKey: buildRouteKey("feishu", "dm", "old-dm"),
      bindingType: "sticky_dm",
      channel: "feishu",
      sessionId: "sess-old",
      targetKind: "worker_task",
      nodeId: "local",
      engine: "codex",
      activeTaskId: "task-expired",
      stickyUntil: 400,
      updatedAt: 100,
    });
    const expiredCrossHit = resolveFastPathRoute(
      makeEnvelope({
        channel: "web_client",
        conversationKey: "other",
        anchor: { explicitTaskId: "task-expired" },
      }),
      store,
      500,
    );
    assert.equal(expiredCrossHit, null);
  });

  it("validateSubmitApprovalRequest enforces edit_args payload presence and rejects malformed decisions", () => {
    assert.equal(
      validateSubmitApprovalRequest({
        approvalId: "apr-1",
        decision: "approve",
        decidedBy: "user-1",
        decidedAt: 200,
      }).ok,
      true,
    );
    assert.equal(
      validateSubmitApprovalRequest({
        approvalId: "apr-2",
        decision: "edit_args",
        editedArgs: { command: "git status" },
        decidedBy: "user-1",
        reason: "Downgraded to read-only",
        decidedAt: 201,
      }).ok,
      true,
    );

    for (const invalid of [
      null,
      {
        approvalId: "apr-3",
        decision: "edit_args", // missing editedArgs
        decidedBy: "user-1",
        decidedAt: 202,
      },
      {
        approvalId: "apr-4",
        decision: "edit_args",
        editedArgs: ["not", "an", "object"],
        decidedBy: "user-1",
        decidedAt: 202,
      },
      {
        approvalId: "apr-5",
        decision: "force_allow",
        decidedBy: "user-1",
        decidedAt: 202,
      },
      {
        approvalId: "",
        decision: "reject",
        decidedBy: "user-1",
        decidedAt: 202,
      },
    ]) {
      const res = validateSubmitApprovalRequest(invalid);
      assert.equal(res.ok, false);
    }
  });
});
