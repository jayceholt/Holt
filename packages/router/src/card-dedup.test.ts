import assert from "node:assert/strict";
import { test } from "node:test";
import type { CardRouteProjection } from "@holt/contracts";
import { checkCardDuplicate, normalizeSummary, summarySimilarity } from "./card-dedup.js";

const draft = { title: "Fix retries", brief: "network" };
const day = 86400000;
const card: CardRouteProjection = { ...draft, cardId: "a", revision: 1, cardNo: "T-1", state: "open",
  kind: "interactive", updatedAt: 1, workspaceId: "repo", filePaths: [], artifactNames: [], artifactRefs: [] };
const archived = { ...card, state: "archived", closedAt: day } as const;
function check(active: CardRouteProjection[], history: CardRouteProjection[], id = "new") {
  return checkCardDuplicate({ draft, nowMs: 31 * day, allocateCardId: () => id,
    scope: { spaceId: "s", principalId: "p", channel: "cli", conversationKey: "c" },
    catalog: { listActive: () => active, listRecentHistory(_, since) {
      assert.equal(since, day);
      return history.map(({ cardId, revision, cardNo, title, brief, state }) => ({ cardId, revision, cardNo, title, brief, state }));
    }, getVisible: (_, id) => [...active, ...history].find(c => c.cardId === id) } });
}

test("normalized Unicode bigram sets use Dice similarity", () => {
  assert.equal(normalizeSummary("  Ａ\n B "), "a b");
  for (const [a, b, score] of [["", "", 0], ["Ａ", "a", 1], ["🍏", "🍎", 0],
    ["aaaa", "aa", 1], ["abc", "abd", .5], ["🫐xy", "🫐xz", .5]] as const) {
    assert.equal(summarySimilarity(a, b), score);
  }
});

test("history is inclusive at 30 days and excludes inspection and older cards", () => {
  const result = check([], [archived]);
  assert.equal(result.kind, "possible_duplicate");
  assert.deepEqual(result.choices.map(c => c.kind), ["reopen", "create"]);
  assert.ok(Object.isFrozen(result.choices) && result.choices.every(Object.isFrozen));
  assert.equal(check([{ ...card, kind: "inspection" }], [{ ...archived, cardId: "b", kind: "inspection" },
    { ...archived, cardId: "c", closedAt: day - 1 }]).kind, "unique");
  assert.throws(() => check([], [archived], "a"));
});

test("merge chains collapse to canonical roots, cycles terminate, ties sort by ID", () => {
  const b = { ...archived, cardId: "b", mergedInto: "a" };
  const c = { ...archived, cardId: "c", mergedInto: "b" };
  const result = check([{ ...card, cardId: "z" }, card], [c, b]);
  assert.equal(result.kind, "possible_duplicate");
  assert.deepEqual(result.choices.map(c => c.cardId), ["a", "z", "new"]);
  assert.equal(check([], [c, { ...b, mergedInto: "c" }]).kind, "unique");
});

test("invisible, undated, and future-closed archived history cards cannot be reopened", () => {
  const missingClosed: CardRouteProjection = { ...archived, cardId: "m1", closedAt: undefined };
  const futureClosed: CardRouteProjection = { ...archived, cardId: "m2", closedAt: 31 * day + 1 };
  const mergedToUndated: CardRouteProjection = { ...archived, cardId: "m3", mergedInto: "m1" };
  assert.equal(check([], [missingClosed, futureClosed, mergedToUndated]).kind, "unique");
  const invisible = checkCardDuplicate({
    draft, nowMs: 31 * day, allocateCardId: () => "new",
    scope: { spaceId: "s", principalId: "p", channel: "cli", conversationKey: "c" },
    catalog: {
      listActive: () => [],
      listRecentHistory: () => [{ cardId: "hidden", revision: 1, cardNo: "T-9", title: draft.title, brief: draft.brief, state: "archived" }],
      getVisible: () => undefined,
    },
  });
  assert.equal(invisible.kind, "unique");
  assert.throws(() => check([{ ...card, cardId: "insp", kind: "inspection" }], [archived], "insp"), { code: "INVALID_CONFIG" });
});
