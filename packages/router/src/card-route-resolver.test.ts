import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initDataDir } from "@holt/bootstrap";
import { makeScopeKey, type CardCatalogPort, type CardRouteProjection, type FastCardRoute, type InboundEnvelope } from "@holt/contracts";
import { HoltStateStore, SqliteCardRoutingStore } from "@holt/state-store";
import { DefaultCardRouteResolver, RouterDispatchError, type CardRouteResolverOptions } from "./index.js";

const scope = { spaceId: "s", principalId: "p", channel: "cli", conversationKey: "c" } as const;
const uri = "artifact://local/c-1/result.txt";
const a: CardRouteProjection = {
  cardId: "a", cardNo: "T-42", title: "Retry", revision: 3, brief: "Retry logic", updatedAt: 1,
  kind: "interactive", state: "open", workspaceId: "repo", filePaths: ["src/a/retry.ts"],
  artifactNames: ["report.csv"], artifactRefs: [uri],
};
const b: CardRouteProjection = { ...a, cardId: "b", cardNo: "T-18", filePaths: ["src/b/retry.ts", "other.ts"],
  artifactNames: [], artifactRefs: [] };
const archived: CardRouteProjection = { ...a, cardId: "old", state: "archived", cardNo: "T-10" };
const merged = { ...b, cardId: "merged", mergedInto: "a", cardNo: "T-11" };
const forbidden = (): never => assert.fail("unexpected port call");
const catalog: CardCatalogPort = {
  getVisible: (_, id) => [a, b, archived, merged].find(c => c.cardId === id),
  listActive: () => [a, b, archived, merged],
  listRecentHistory: forbidden,
};
const anchors: CardRouteResolverOptions["anchors"] = {
  get: (s, anchorKind, anchorId) => ({ anchorKind, anchorId, cardId: anchorId, scopeKey: makeScopeKey(s),
    bindingToken: "token", updatedAt: 1 }),
};

function resolver(overrides: Partial<CardRouteResolverOptions> = {}) {
  const options = {
    catalog, anchors, workspaces: { repo: { rootPath: "/ws/repo/" } },
    llm: { route: forbidden }, worker: { run: forbidden }, routeTable: { get: forbidden },
    ...overrides,
  };
  return new DefaultCardRouteResolver(options);
}

function message(text = "", anchor: InboundEnvelope["anchor"] = {},
                 attachments: InboundEnvelope["attachments"] = []): InboundEnvelope {
  return { text, anchor, attachments, channel: "cli", conversationKey: "c", senderId: "p",
    messageId: "m", receivedAt: 1 };
}

function direct(route: FastCardRoute, via = "hard_match") {
  assert.equal(route.kind, "direct");
  assert.equal(route.via, via);
  assert.ok(Object.isFrozen(route) && Object.isFrozen(route.target) && Object.isFrozen(route.target.evidence));
  assert.ok(route.target.evidence.every(Object.isFrozen));
  return route.target;
}

function unavailable(route: FastCardRoute, reason: string) {
  assert.deepEqual(route, { kind: "unavailable", reason });
  assert.ok(Object.isFrozen(route));
}

test("explicit card bypasses all indirect ports and conflicting text", () => {
  const r = resolver({ catalog: { ...catalog, listActive: forbidden }, anchors: { get: forbidden } });
  const route = r.resolve(message("#T-18 src/b/retry.ts", { cardId: "a", feishuThreadId: "b" }), scope);
  assert.deepEqual(direct(route, "explicit_card"), {
    cardId: "a", cardNo: "T-42", revision: 3, title: "Retry", evidence: [],
  });
  for (const cardId of ["old", "merged", "missing"]) {
    unavailable(r.resolve(message("#T-42", { cardId }), scope), "target_unavailable");
  }
  for (const anchor of [{ cardId: "../a" }, { cardId: "a", explicitTaskId: "t" },
    { cardId: "a", explicitBroadcast: { taskIds: ["x", "y"] } }] as const) {
    unavailable(r.resolve(message("", anchor), scope), "invalid_target");
  }
});

test("legacy task requires a trusted mapping and visible writable target", () => {
  const input = message("#T-18", { explicitTaskId: "t" });
  unavailable(resolver().resolve(input, scope), "legacy_task_unmapped");
  for (const id of [undefined, "../bad", "old", "a"]) {
    const r = resolver({ legacyLineage: { resolveCardId(s, task) {
      assert.deepEqual({ ...s }, scope);
      assert.equal(task, "t");
      return id;
    } } });
    const route = r.resolve(input, scope);
    if (id === "a") assert.equal(direct(route, "explicit_card").cardId, id);
    else unavailable(route, !id ? "legacy_task_unmapped" : id === "old" ? "target_unavailable" : "invalid_target");
  }
});

test("standalone card numbers support CJK and fail closed on any unavailable number", () => {
  const r = resolver();
  for (const text of ["#T-42", "修改#T-42的重试逻辑", "(#t-42)"]) {
    assert.deepEqual(direct(r.resolve(message(text), scope)).evidence, [{ kind: "card_no", value: "T-42" }]);
  }
  for (const text of ["#T-999", "#T-10", "#T-11"]) {
    unavailable(r.resolve(message("#T-42 other.ts " + text), scope), "target_unavailable");
  }
});

test("qualified paths never fall back to shared basenames", () => {
  const r = resolver();
  for (const text of ["改 src/a/retry.ts 吧", "/ws/repo/src/a/retry.ts", "src\\a\\retry.ts"]) {
    assert.deepEqual(direct(r.resolve(message(text), scope)).evidence, [{ kind: "file_path", value: "src/a/retry.ts" }]);
  }
  const route = r.resolve(message("retry.ts"), scope);
  assert.equal(route.kind, "ambiguous");
  assert.ok(Object.isFrozen(route) && Object.isFrozen(route.candidates));
  assert.deepEqual(route.candidates.map(c => c.cardId), ["a", "b"]);
  for (const c of route.candidates) assert.deepEqual(c.evidence, [{ kind: "file_name", value: "retry.ts" }]);
});

test("Windows and filesystem root mappings retain canonical spelling", () => {
  for (const rootPath of ["C:\\Repo\\", "/"]) {
    const r = resolver({ workspaces: { repo: { rootPath, caseSensitive: false } } });
    const text = rootPath === "/" ? "/SRC/A/Retry.ts" : "c:\\repo\\SRC\\A\\Retry.ts";
    assert.equal(direct(r.resolve(message(text), scope)).evidence[0]?.value, "src/a/retry.ts");
  }
});

test("unsafe, partial, URL and unregistered paths supply no evidence", () => {
  const r = resolver();
  for (const text of ["retry", "xretry.ts", "retry.tsx", "../src/a/retry.ts", "src%2fretry.ts",
    "src//a/retry.ts", "./src/a/retry.ts", "/other/src/retry.ts", "/ws/repo2/src/a/retry.ts",
    "https://host/other.ts", "prefix#T-42", "#T-42x", "src/a/RETRY.ts", "src/\0/retry.ts"]) {
    assert.deepEqual(r.resolve(message(text), scope), { kind: "needs_llm" }, text);
  }
});

test("inspection cards cannot supply global evidence", () => {
  const r = resolver({ catalog: { ...catalog, listActive: () => [{ ...a, kind: "inspection" }] } });
  assert.deepEqual(r.resolve(message("retry.ts report.csv"), scope), { kind: "needs_llm" });
  unavailable(r.resolve(message("#T-42"), scope), "target_unavailable");
});

test("one card merges deduplicated evidence from independent sources", () => {
  const r = resolver({ catalog: { ...catalog, listActive: () => [a] } });
  const route = r.resolve(message("#T-42 #t-42 retry.ts retry.ts", { feishuThreadId: "a" }), scope);
  assert.deepEqual(direct(route).evidence, [
    { kind: "card_no", value: "T-42" }, { kind: "file_name", value: "retry.ts" },
    { kind: "thread_anchor", value: "a" },
  ]);
});

test("conflicting anchor and filename preserve both candidates, stale anchors only block empty matches", () => {
  const r = resolver();
  const route = r.resolve(message("other.ts", { feishuThreadId: "a" }), scope);
  assert.equal(route.kind, "ambiguous");
  assert.deepEqual(route.candidates.map(c => [c.cardId, c.evidence[0]?.kind]).sort(),
    [["a", "thread_anchor"], ["b", "file_name"]]);
  for (const anchor of [{ feishuThreadId: "old" }, { replyToMessageId: "missing" }]) {
    unavailable(r.resolve(message("", anchor), scope), "stale_anchor");
    assert.equal(direct(r.resolve(message("other.ts", anchor), scope)).cardId, "b");
  }
});

test("artifact URI and name match exactly from text and attachments, invalid URI takes precedence", () => {
  const r = resolver();
  for (const input of [message(uri + " report.csv"), message("", {}, [{ kind: "file", uri, name: "report.csv" }])]) {
    assert.deepEqual(direct(r.resolve(input, scope)).evidence, [
      { kind: "artifact_uri", value: uri }, { kind: "artifact_name", value: "report.csv" },
    ]);
  }
  for (const bad of ["artifact://local/c-1/../secret", uri + "."]) {
    unavailable(r.resolve(message("#T-42 " + bad), scope), "invalid_target");
    unavailable(r.resolve(message("", {}, [{ kind: "file", uri: bad }]), scope), "invalid_target");
  }
  assert.deepEqual(r.resolve(message(uri + "x REPORT.csv"), scope), { kind: "needs_llm" });
});

test("SQLite thread and reply anchors resolve within their scope", t => {
  const root = mkdtempSync(join(tmpdir(), "holt-card-route-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = HoltStateStore.open(initDataDir(root).paths.dbFile);
  t.after(() => store.db.close());
  const routing = store.cardRouting;
  assert.ok(routing instanceof SqliteCardRoutingStore);
  routing.create(scope, "thread", "th", "a", 1);
  routing.create(scope, "reply", "msg", "a", 2);
  const r = resolver({ anchors: routing });
  const input = message("", { feishuThreadId: "th", replyToMessageId: "msg" });
  assert.deepEqual(direct(r.resolve(input, scope)).evidence, [
    { kind: "thread_anchor", value: "th" }, { kind: "reply_anchor", value: "msg" },
  ]);
  assert.deepEqual(r.resolve(input, { ...scope, principalId: "other" }), { kind: "needs_llm" });
});

test("hostile inputs fail before invoking accessors or proxy traps", () => {
  let calls = 0;
  const trap = (): never => { calls++; throw new Error("trap"); };
  const proxy = <T extends object>(obj: T) => new Proxy(obj, { get: trap, ownKeys: trap, getPrototypeOf: trap, apply: trap });
  const getter = <T extends object>(obj: T, key: string) => Object.defineProperty(obj, key, { get: trap });
  const error = (code: string) => (e: unknown) => e instanceof RouterDispatchError && e.code === code;
  const r = resolver();
  for (const input of [proxy(message()), getter(message(), "anchor"), message("", proxy({})),
    message("", getter({}, "cardId")), message("", {}, proxy([])), message("", {}, getter([], "0"))]) {
    assert.throws(() => r.resolve(input, scope), error("INVALID_MESSAGE"));
  }
  for (const options of [proxy({ catalog, anchors }), getter({ catalog, anchors }, "catalog"),
    { catalog: proxy(catalog), anchors }, { catalog, anchors: getter({ ...anchors }, "get") },
    { catalog, anchors, legacyLineage: { resolveCardId: proxy(forbidden) } },
    { catalog, anchors, workspaces: proxy({}) }, { catalog, anchors, workspaces: getter({}, "repo") }]) {
    assert.throws(() => new DefaultCardRouteResolver(options), error("INVALID_CONFIG"));
  }
  for (const rootPath of ["/a/../b", "/a/./b", "/a\0", "/\ud800", "relative", "", "//", "/repo//", "C:\\\\", "/a\x7f", "/a%5cb"]) {
    assert.throws(() => resolver({ workspaces: { repo: { rootPath } } }), error("INVALID_CONFIG"));
  }
  assert.throws(() => r.resolve(message(), { ...scope, spaceId: "" }), RangeError);
  assert.equal(calls, 0);
});

test("qualified chunks, punctuation-delimited URLs and unsafe percent encodings never leak other evidence", () => {
  const r = resolver({ catalog: { ...catalog, listActive: () => [a, { ...b, filePaths: ["other.ts"] }] } });
  for (const text of [
    "../旧other.ts", "unregistered/旧other.ts", "改src/a/retry.ts吧",
    "unregistered/(other.ts)/x", "../old,other.ts", "src/(#T-42)/unknown.ts", "src\\(#T-42)\\unknown.ts",
    "src\\#T-42\\unregistered.ts", "src/#T-42/unregistered.ts",
    "src%2F旧other.ts", "src%2F旧#T-42",
    "https://example.test/?next=artifact://local/c-1/result.txt",
    "https://example.test/?next=artifact://bad/../x",
    "https://example.test/?next=1,artifact://local/c-1/result.txt",
    "https://example.test/?next=1;artifact://bad/../x",
    "(https://example.test/?next=(artifact://local/c-1/result.txt))",
  ]) {
    assert.deepEqual(r.resolve(message(text), scope), { kind: "needs_llm" }, text);
  }
  assert.equal(direct(r.resolve(message("修改#T-42的重试"), scope)).cardId, "a");
  assert.equal(direct(r.resolve(message("修复retry.ts问题"), scope)).cardId, "a");
  const drive = resolver({ workspaces: { repo: { rootPath: "C:/" } } });
  assert.equal(direct(drive.resolve(message("C:/src/a/retry.ts"), scope)).cardId, "a");
});

test("anchor record from a different scope is rejected with INVALID_MESSAGE", () => {
  const wrongScope = resolver({
    anchors: {
      get: (_, anchorKind, anchorId) => ({
        anchorKind, anchorId, cardId: "a", scopeKey: "different-scope", bindingToken: "token", updatedAt: 1,
      }),
    },
  });
  assert.throws(() => wrongScope.resolve(message("", { feishuThreadId: "th" }), scope), { code: "INVALID_MESSAGE" });
});

test("catalog and anchor snapshots reject hostile records without reading getters or proxy traps", () => {
  const bad = { code: "INVALID_MESSAGE" };
  const traps = { get: forbidden, ownKeys: forbidden, getPrototypeOf: forbidden };
  for (const card of [new Proxy(a, traps), Object.defineProperty({ ...a }, "title", { get: forbidden }),
    Object.create(a), { ...a, revision: -1 }, { ...a, brief: " " }, { ...a, state: "unknown" },
    { ...a, filePaths: new Proxy([], traps) }, { ...a, artifactRefs: Array(1) },
    { ...a, artifactNames: Object.defineProperty([], "0", { get: forbidden }) }]) {
    const r = resolver({ catalog: { ...catalog, getVisible: () => card, listActive: () => [card] } });
    assert.throws(() => r.resolve(message("", { cardId: "a" }), scope), bad);
    assert.throws(() => r.resolve(message("#T-42"), scope), bad);
  }
  const record = anchors.get(scope, "thread", "a")!;
  for (const value of [new Proxy(record, traps), Object.defineProperty({ ...record }, "cardId", { get: forbidden }),
    Object.create(record), { ...record, cardId: "../a" }]) {
    const r = resolver({ anchors: { get: () => value } });
    assert.throws(() => r.resolve(message("", { feishuThreadId: "a" }), scope), bad);
  }
});

test("port lookup excludes Object.prototype and preserves captured methods and receivers", () => {
  const original = Object.getOwnPropertyDescriptor(Object.prototype, "getVisible");
  try {
    Object.defineProperty(Object.prototype, "getVisible", { value: forbidden, configurable: true });
    const { getVisible, ...partial } = catalog;
    assert.throws(() => resolver({ catalog: partial as CardCatalogPort }), { code: "INVALID_CONFIG" });
  } finally {
    if (original) Object.defineProperty(Object.prototype, "getVisible", original);
    else Reflect.deleteProperty(Object.prototype, "getVisible");
  }
  const port = { ...catalog, getVisible() { assert.equal(this, port); return a; } };
  const r = resolver({ catalog: port });
  for (const descriptor of [{ get: forbidden }, { value: new Proxy(forbidden, { apply: forbidden }) }]) {
    Object.defineProperty(port, "getVisible", descriptor);
    assert.equal(direct(r.resolve(message("", { cardId: "a" }), scope), "explicit_card").cardId, "a");
  }
});

test("non-index keys cannot fill attachment holes", () => {
  const sparse = Object.defineProperty(Array(1), "4294967295", { value: { kind: "file", uri } });
  assert.throws(() => resolver().resolve(message("", {}, sparse), scope), { code: "INVALID_MESSAGE" });
  const shadowed = Object.defineProperty([{ kind: "file" as const, uri }], "toJSON", { value: undefined });
  assert.equal(direct(resolver().resolve(message("", {}, shadowed), scope)).cardId, "a");
});

test("canonical explicit card validates aliases before any indirect resolution", () => {
  const r = resolver({ catalog: { ...catalog, listActive: forbidden }, anchors: { get: forbidden } });
  assert.equal(direct(r.resolve(message("", { explicitCardId: "a", cardId: "a" }), scope), "explicit_card").cardId, "a");
  for (const anchor of [{ explicitCardId: "a", cardId: "b" }, { explicitCardId: "a", explicitTaskId: "t" },
    { explicitCardId: "a", explicitBroadcast: { taskIds: ["a", "b"] as const } }, { explicitCardId: "aux" }]) {
    unavailable(r.resolve(message("", anchor), scope), "invalid_target");
  }
});
