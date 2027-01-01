import assert from "node:assert/strict";
import test from "node:test";
import type { CardBinding, SqliteFeishuBotStore } from "@holt/state-store";
import { buildActionIdempotencyKey, resolveBoundAction } from "./index.js";

test("only active scoped actions from the original chat resolve", () => {
  const approval = { kind: "approval", expectedRevision: 1, approvalId: "ref", decision: "approve" } as const;
  const choice = { kind: "choice", expectedRevision: 1, choiceId: "ref", cardId: "c", expiresAt: 10 } as const;
  const card: CardBinding = { kind: "approval", scope: "s", refId: "ref", originMessageId: "origin",
    revision: 2, state: "active", updatedAt: 1, actionsJson: JSON.stringify({ button: approval }) };
  const input = { scope: "s", openMessageId: "m", chatId: "chat", actionId: "button", nowMs: 5 };
  function resolve(patch: Partial<typeof input> = {}, fields: Partial<CardBinding> = {}) {
    const store = { findCallback: () => ({ ...card, ...fields }), findMessage: () => ({ chatId: "chat" }) };
    return resolveBoundAction(store as unknown as SqliteFeishuBotStore, { ...input, ...patch });
  }
  assert.deepEqual(resolve(), { status: "ok", card, action: approval });
  for (const actionId of ["fake", "__proto__", "constructor"]) assert.equal(resolve({ actionId }).status, "invalid_action");
  assert.equal(resolve({ chatId: "other" }).status, "chat_mismatch");
  assert.equal(resolve({}, { state: "resolved" }).status, "inactive");
  assert.equal(resolve({}, { expiresAt: 5 }).status, "expired");
  for (const actionsJson of ["{}", "null", "[]", "{", JSON.stringify({ button: { ...approval, expectedRevision: 2 } })])
    assert.equal(resolve({}, { actionsJson }).status, "invalid_action");
  const fields = { kind: "choice", actionsJson: JSON.stringify({ button: choice }) } as const;
  assert.deepEqual(resolve({}, fields), { status: "ok", card: { ...card, ...fields }, action: choice });
  assert.equal(resolve({ nowMs: 10 }, fields).status, "expired");
  assert.equal(resolve({}, { ...fields, refId: "other" }).status, "invalid_action");
  assert.notEqual(buildActionIdempotencyKey("s", approval), buildActionIdempotencyKey("s", { ...approval, decision: "reject" }));
});
