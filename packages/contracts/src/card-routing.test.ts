import assert from "node:assert/strict";
import test from "node:test";
import {
  CARD_COMMAND_OPS, makeScopeKey, parseCardCommand, parseCardId, validateCardChoice,
  validateCardCommand, validateCardDraft, validateCardRef, validateInboundEnvelope,
  validateRoutingOutcome, validateRoutingScope,
} from "./index.js";

const baseCard = { cardId: "c", expectedRevision: 0 };
const message = { ...baseCard, originSeq: 1, expectedMessageRevision: 1 };
const target = { cardId: "other", revision: 0 };
const commands = [
  { op: "stop", ...baseCard, expectedAttemptId: "a" },
  { op: "withdraw_msg", ...message },
  { op: "reroute_msg", ...message, target },
  { op: "new_attempt", ...baseCard, reason: "retry", engine: "agy" },
  { op: "reassign", ...baseCard, nodeId: "n", engine: "codex" },
  { op: "archive", ...baseCard },
  { op: "status", cardId: "c" },
  { op: "pick_candidate", cardId: "c", promptSeq: 1 },
  { op: "merge_cards", ...baseCard, target, reopenTarget: false },
];

const checkEnvelope = (anchor: object) => validateInboundEnvelope({
  channel: "cli", senderId: "u", conversationKey: "k", messageId: "m", receivedAt: 1,
  text: "hi", attachments: [], anchor,
});
const check = (anchor: object) => checkEnvelope(anchor).ok;

test("CardId and envelope anchors use segment IDs and exclude legacy addressing", () => {
  assert.equal(parseCardId("c"), "c");
  assert.throws(() => parseCardId("../c"), /Invalid CardId/);
  assert.ok(check({ cardId: "c" }));
  assert.ok(!check({ cardId: "/" }));
  assert.ok(!check({ cardId: "c", explicitTaskId: "c" }));
  assert.ok(!check({ cardId: "c", explicitBroadcast: { taskIds: ["a", "b"] } }));
});

test("scope keys preserve component boundaries", () => {
  const scope = { spaceId: "s:p", principalId: "u", channel: "cli", conversationKey: "k" } as const;
  assert.equal(makeScopeKey(scope), '["s:p","u","cli","k"]');
  assert.notEqual(makeScopeKey(scope), makeScopeKey({ ...scope, spaceId: "s", principalId: "p:u" }));
  assert.throws(() => makeScopeKey({ ...scope, spaceId: " " }), RangeError);
  for (const patch of [{ channel: "web" }, { principalId: "\0" }, { extra: 1 }, { conversationKey: "\ud800" }]) {
    assert.ok(!validateRoutingScope({ ...scope, ...patch }).ok);
  }
});

test("all commands parse into independent frozen snapshots", () => {
  assert.deepEqual(commands.map(c => c.op), CARD_COMMAND_OPS);
  for (const raw of commands) {
    const parsed = parseCardCommand(raw);
    assert.deepEqual(structuredClone(parsed), raw);
    assert.ok(Object.isFrozen(parsed));
    if ("target" in parsed) {
      assert.notEqual(parsed.target, target);
      assert.ok(Object.isFrozen(parsed.target));
    }
    assert.throws(() => parseCardCommand({ ...raw, extra: true }), RangeError);
  }
  const attempt = { ...baseCard, op: "new_attempt", reason: "retry" };
  assert.deepEqual(structuredClone(parseCardCommand({ ...attempt, engine: undefined })), attempt);
  const merge = { ...baseCard, op: "merge_cards", target };
  assert.deepEqual(structuredClone(parseCardCommand({ ...merge, reopenTarget: undefined })), merge);
});

test("command boundaries reject invalid fields and self targets", () => {
  const self = { ...target, cardId: "c" };
  for (const raw of [
    { ...baseCard, op: "archive", expectedRevision: -1 },
    { ...baseCard, op: "archive", expectedRevision: 1.5 },
    { ...message, op: "withdraw_msg", originSeq: 0 },
    { ...message, op: "withdraw_msg", expectedMessageRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...message, op: "reroute_msg", target: self },
    { ...baseCard, op: "merge_cards", target: self },
    { ...baseCard, op: "merge_cards", target, reopenTarget: 1 },
    { ...baseCard, op: "stop", expectedAttemptId: "/" },
    { ...baseCard, op: "reassign", nodeId: "n", engine: "bad" },
    { op: "pick_candidate", cardId: "c", promptSeq: 0 },
    ...[" ", "\0", "\ud800"].map(reason => ({ ...baseCard, op: "new_attempt", reason })),
  ]) assert.ok(!validateCardCommand(raw).ok);
  assert.ok(!validateCardRef({ ...target, extra: true }).ok);
});

const choiceDeliver = { kind: "deliver" as const, ...target, cardNo: "T-42", title: "title" };
const choiceCreate = { kind: "create" as const, cardId: "c-new", draft: { title: "New Card", brief: "Brief" } };
const pending = { kind: "pending_disambiguation" as const, choices: [choiceDeliver, choiceCreate], expiresAt: 1, promptSeq: 1 };

test("closed records reject traps, accessors, symbols and prototype keys", () => {
  let calls = 0;
  const trap = (): never => { calls++; throw new Error(); };
  const status = { op: "status", cardId: "c" };
  for (const bad of [
    new Proxy(status, { ownKeys: trap }), { ...status, get cardId() { return trap(); } },
    { ...status, [Symbol()]: 1 }, { ...status, ["__proto__"]: null },
    Object.assign(Object.create({}), status),
  ]) assert.ok(!validateCardCommand(bad).ok);
  const hostile = new Proxy(target, { getPrototypeOf: trap });
  assert.ok(!validateCardCommand({ op: "merge_cards", ...baseCard, target: hostile }).ok);
  const choices = Object.defineProperty([choiceDeliver, choiceCreate], "0", { get: trap });
  assert.ok(!validateRoutingOutcome({ ...pending, choices }).ok);
  assert.equal(calls, 0);
});

test("draft limits count Unicode code points and choices validate deliver/reopen/create", () => {
  const draft = { title: "😀".repeat(16), brief: "x".repeat(32) };
  assert.deepEqual(structuredClone(validateCardDraft({ ...draft, title: " " + draft.title })), { ok: true, value: draft });
  for (const patch of [{ title: draft.title + "x" }, { brief: draft.brief + "x" }, { title: " " }, { extra: 1 }]) {
    assert.ok(!validateCardDraft({ ...draft, ...patch }).ok);
  }
  assert.ok(validateCardChoice(choiceDeliver).ok);
  assert.ok(validateCardChoice({ ...choiceDeliver, kind: "reopen" }).ok);
  assert.ok(validateCardChoice(choiceCreate).ok);
  assert.ok(!validateCardChoice({ ...choiceDeliver, revision: -1 }).ok);
  assert.ok(!validateCardChoice({ ...choiceDeliver, extra: true }).ok);
  assert.ok(!validateCardChoice({ ...choiceCreate, draft: { title: " ", brief: "ok" } }).ok);
});

test("outcomes validate each variant and freeze nested deliveries, evidence and choices", () => {
  const delivery = { cardId: "c", originSeq: 1, messageRevision: 1 };
  const evidence = [{ kind: "file_name" as const, value: "retry.ts" }];
  for (const raw of [
    { kind: "delivered", delivery, cardNo: "T-42", via: "hard_match", evidence },
    { kind: "delivered", delivery, cardNo: "T-42", via: "llm", score: 94 },
    pending,
    { kind: "quick_chat", reply: "hi" },
    { kind: "command_result", op: "status", cardId: "c", state: "reported", summary: "ok" },
    { kind: "wake_report", triggerId: "trig-1", summary: "done" },
    { kind: "rejected", code: "stale", message: "expired" },
  ]) {
    const result = validateRoutingOutcome(raw);
    assert.ok(result.ok);
    assert.deepEqual(JSON.parse(JSON.stringify(result.value)), raw);
    assert.ok(Object.isFrozen(result.value));
    if (result.value.kind === "delivered") {
      assert.ok(Object.isFrozen(result.value.delivery));
      if (result.value.evidence) assert.ok(Object.isFrozen(result.value.evidence));
    }
    if (result.value.kind === "pending_disambiguation") {
      assert.ok(Object.isFrozen(result.value.choices) && Object.isFrozen(result.value.choices[0]));
      // Round-trip validation accepts the non-enumerable toJSON shadow
      assert.ok(validateRoutingOutcome(result.value).ok);
    }
    assert.ok(!validateRoutingOutcome({ ...raw, extra: true }).ok);
  }
  assert.ok(!validateRoutingOutcome({ ...pending, choices: [choiceDeliver] }).ok);
  assert.ok(!validateRoutingOutcome({ ...pending, choices: [choiceDeliver, choiceDeliver] }).ok);
  assert.ok(!validateRoutingOutcome({ kind: "delivered", delivery, cardNo: "T-42", via: "llm", score: 101 }).ok);
});

function withProperty(proto: object, key: string, desc: PropertyDescriptor, run: () => void) {
  const previous = Object.getOwnPropertyDescriptor(proto, key);
  try {
    Object.defineProperty(proto, key, { configurable: true, ...desc });
    run();
  } finally {
    if (previous) Object.defineProperty(proto, key, previous);
    else Reflect.deleteProperty(proto, key);
  }
}

function trap(): never { throw new Error("Unexpected prototype access"); }

test("choices and evidence bypass inherited setters, require dense plain arrays, and resist toJSON hooks", () => {
  for (const set of [trap, () => {}]) {
    withProperty(Array.prototype, "0", { set }, () => {
      const result = validateRoutingOutcome(pending);
      assert.ok(result.ok && result.value.kind === "pending_disambiguation");
      assert.equal(result.value.choices.length, 2);
      assert.ok(Object.hasOwn(result.value.choices, 0));
      assert.equal(result.value.choices[0]?.cardId, choiceDeliver.cardId);
      assert.equal(Object.getPrototypeOf(result.value.choices[0]!), null);
    });
  }
  const validated = validateRoutingOutcome(pending);
  assert.ok(validated.ok && validated.value.kind === "pending_disambiguation");
  const expectedJson = JSON.stringify(validated.value);
  for (const proto of [Array.prototype, Object.prototype]) {
    for (const desc of [{ value: () => [] }, { get: trap }]) {
      withProperty(proto, "toJSON", desc, () => {
        assert.equal(JSON.stringify(validated.value), expectedJson);
      });
    }
  }
  for (const choices of [new Array(2), Object.setPrototypeOf([choiceDeliver, choiceCreate], null),
    new Proxy([choiceDeliver, choiceCreate], { ownKeys: trap }),
    Object.defineProperty([choiceDeliver, choiceCreate], Symbol(), { value: 1 })]) {
    assert.ok(!validateRoutingOutcome({ ...pending, choices }).ok);
  }
});

test("scope keys match JSON encoding without consulting inherited hooks", () => {
  const controls = String.fromCharCode(...Array.from({ length: 31 }, (_, i) => i + 1));
  const scope = { spaceId: 's"\\', principalId: "中😀", channel: "cli",
    conversationKey: "k\u2028\u2029" + controls } as const;
  const expected = JSON.stringify([scope.spaceId, scope.principalId, scope.channel, scope.conversationKey]);
  for (const proto of [Array.prototype, Object.prototype, String.prototype]) {
    for (const desc of [{ value: () => "collision" }, { get: trap }]) {
      withProperty(proto, "toJSON", desc, () => assert.equal(makeScopeKey(scope), expected));
    }
  }
});

test("anchor routing fields must be own data, reject proxies, and resist Array.prototype setters on errors", () => {
  for (const key of ["cardId", "explicitTaskId", "explicitBroadcast", "explicitCommand"]) {
    assert.ok(!check(Object.defineProperty({}, key, { get: trap })));
  }
  let reads = 0;
  assert.ok(!check({ get cardId() { return ++reads === 1 ? "c" : "/"; } }));
  assert.equal(reads, 0);
  assert.ok(!check(new Proxy({}, { getPrototypeOf: trap, getOwnPropertyDescriptor: trap })));
  for (const desc of [{ value: "/" }, { get: trap }]) {
    withProperty(Object.prototype, "cardId", desc, () => assert.ok(check({ explicitTaskId: "t" })));
  }
  let setterCalls = 0;
  for (const set of [() => { setterCalls++; throw new Error("setter"); }, () => { setterCalls++; }]) {
    withProperty(Array.prototype, "0", { set }, () => {
      const invalidId = checkEnvelope({ cardId: "../bad" });
      assert.ok(!invalidId.ok && invalidId.errors.length > 0);
      assert.ok(Object.hasOwn(invalidId.errors, 0));
      const accessor = checkEnvelope(Object.defineProperty({}, "cardId", { get: trap }));
      assert.ok(!accessor.ok && accessor.errors.length > 0);
      assert.ok(Object.hasOwn(accessor.errors, 0));
    });
  }
  assert.equal(setterCalls, 0);
});

test("absent command and routing fields stay absent under prototype pollution", () => {
  for (const [key, value] of Object.entries({ reopenTarget: true, engine: "codex", score: 99, evidence: [] })) {
    for (const desc of [{ value }, { get: trap }]) {
      withProperty(Object.prototype, key, desc, () => {
        const merge = parseCardCommand({ op: "merge_cards", ...baseCard, target });
        const attempt = parseCardCommand({ op: "new_attempt", ...baseCard, reason: "retry" });
        assert.ok(merge.op === "merge_cards" && attempt.op === "new_attempt");
        assert.equal(merge.reopenTarget, undefined);
        assert.equal(attempt.engine, undefined);
        assert.equal(Object.getPrototypeOf(merge.target), null);
        const result = validateRoutingOutcome({ kind: "quick_chat", reply: "hi" });
        assert.ok(result.ok);
        assert.equal(Reflect.get(result.value, key), undefined);
        assert.equal(JSON.stringify(result.value), '{"kind":"quick_chat","reply":"hi"}');
      });
    }
  }
});
