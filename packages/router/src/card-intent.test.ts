import assert from "node:assert/strict";
import { test } from "node:test";
import { CARD_ROUTING_POLICY, validateCardDraft, type CardRouteProjection } from "@holt/contracts";
import { buildCardIntentInput, buildFallbackDraft, decodeCardIntentDecision, evaluateCardIntent,
  resolveCardRoutingPolicy } from "./card-intent.js";

const card: CardRouteProjection = { cardId: "a", cardNo: "T-1", state: "open", kind: "interactive",
  title: "  " + "🎯".repeat(16) + "secret", brief: "  " + "📚".repeat(32) + "secret", revision: 1,
  workspaceId: "secret", filePaths: ["secret"], artifactNames: ["secret"], artifactRefs: ["artifact://local/a/secret"],
  updatedAt: 123 };

test("intent projection exposes only sorted, bounded, frozen writable digests", () => {
  const extra = { ...card, workerLogs: ["secret"], taskRecord: { goal: "secret" } };
  const input = buildCardIntentInput("hello", [{ ...card, cardId: "z" }, extra, { ...card, kind: "inspection" },
    { ...card, state: "archived" }, { ...card, mergedInto: "z" }]);
  assert.deepEqual(input.cards.map(c => c.cardId), ["a", "z"]);
  assert.deepEqual(input.cards[0], { cardId: "a", cardNo: "T-1", state: "open",
    title: "🎯".repeat(16), brief: "📚".repeat(32) });
  assert.ok(Object.isFrozen(input) && Object.isFrozen(input.cards) && input.cards.every(Object.isFrozen));
  assert.ok(!JSON.stringify(input).includes("secret"));
});

test("hostile projections and policies never invoke accessors", () => {
  let reads = 0;
  const getter = { ...card, get title() { reads++; return "bad"; } };
  for (const inputs of [new Array(1), new Proxy([card], {}), [getter], [Object.create(card)], [new Proxy(card, {})]]) {
    assert.throws(() => buildCardIntentInput("ok", inputs));
  }
  for (const text of ["\n", "\u0000", "\udfff", 42]) assert.throws(() => buildCardIntentInput(text as string, []));
  assert.deepEqual({ ...resolveCardRoutingPolicy() }, CARD_ROUTING_POLICY);
  for (const policy of [{ directScore: 89 }, { directScore: 101 }, { candidateScore: 64 }, { candidateScore: 70 },
    { candidateScore: -1 }, { directScore: 90.5 }, { candidateScore: 65.5 }, { historyWindowMs: 0 },
    { duplicateThreshold: NaN }, { duplicateThreshold: 1.1 }, { pickTtlMs: 1.5 }, { maxVisibleChoices: 0 },
    { get directScore() { reads++; return 100; } }]) assert.throws(() => resolveCardRoutingPolicy(policy));
  assert.equal(reads, 0);
  for (const text of [" \0\udfff", "🫐".repeat(40)]) assert.ok(validateCardDraft(buildFallbackDraft(text)).ok);
});

test("decoder rejects malformed nested structures and isolates accepted decisions", () => {
  const decode = (raw: unknown) => decodeCardIntentDecision(raw, new Set(["a", "b"]));
  const chat = { kind: "quick_chat", reply: "yes" };
  const scores = [{ cardId: "a", score: 100 }, { cardId: "b", score: 0 }];
  for (const bad of [null, Object.create(chat), new Proxy(chat, {}), { ...chat, extra: true },
    { ...chat, reply: " " }, { ...chat, reply: "\0" }, { ...chat, reply: "\ud800" },
    { ...chat, reply: "\u001b[31mhi" }, { ...chat, reply: "hi\u0007" },
    { kind: "spawn_card", draft: { title: "task", brief: "x", extra: true } },
    ...[["a"], ["a", "a"], ["a", "x"], ["a", , "b"], new Proxy(["a", "b"], {})]
      .map(candidates => ({ kind: "disambiguate", candidates })),
    ...[new Proxy(scores, {}), [scores[0], ,], [scores[0], { ...scores[1], extra: true }]]
      .map(scores => ({ kind: "deliver_to_card", scores }))]) assert.equal(decode(bad).ok, false);
  assert.equal(decode(chat).ok, true);
  assert.equal(decode({ kind: "disambiguate", candidates: ["b", "a"] }).ok, true);
  const decoded = decode({ kind: "deliver_to_card", scores });
  assert.ok(decoded.ok && decoded.value.kind === "deliver_to_card");
  scores[0]!.score = 5;
  assert.equal(decoded.value.scores[0]?.score, 100);
  assert.ok(decoded.value.scores.every(Object.isFrozen));
});

test("policy overrides can only tighten boundaries and fresh IDs must be distinct safe segments", () => {
  const high = { kind: "deliver_to_card", scores: [{ cardId: "a", score: 92 }] } as const;
  const low = { kind: "deliver_to_card", scores: [{ cardId: "a", score: 80 }] } as const;
  const map = new Map([["a", card]]);
  const draft = buildFallbackDraft("go");
  assert.equal(evaluateCardIntent(high, map, draft, () => "b").kind, "direct");
  assert.equal(evaluateCardIntent(high, map, draft, () => "b", { directScore: 95 }).kind, "disambiguate");
  for (const id of ["a", "../b"]) assert.throws(() => evaluateCardIntent(low, map, draft, () => id));
});
