import test from "node:test";
import assert from "node:assert/strict";
import { validateInboundEnvelope } from "@holt/contracts";
import { normalizeWebPrompt } from "./index.js";

const body = { messageId: "id-1", text: "hello", senderId: "spoof", conversationKey: "chat/1" };

test("web sender is authenticated, chat keeps session and card conversation is server assigned", () => {
  const chat = normalizeWebPrompt({ ...body, clientSessionId: "s" }, "user", 42);
  assert.deepEqual(chat.envelope, { ...body, channel: "web_client", senderId: "user", receivedAt: 42,
    attachments: [], anchor: { clientSessionId: "s" } });
  for (const target of [{ cardId: "c" }, { explicitCardId: "c" }, { cardId: "c", explicitCardId: "c" }]) {
    const { envelope } = normalizeWebPrompt({ ...body, ...target }, "user");
    assert.equal(envelope.conversationKey, "card/c");
    assert.equal(envelope.messageId, body.messageId);
    assert.deepEqual(envelope.anchor, { explicitCardId: "c" });
  }
});

test("web and envelope reject invalid IDs and conflicting targets", () => {
  const { envelope } = normalizeWebPrompt(body, "user");
  for (const id of ["", " ", "a.", "con.txt", "NUL", "x/y", "a%b", "x\n", "中文"]) {
    for (const key of ["messageId", "clientSessionId", "explicitCardId", "cardId"]) {
      assert.throws(() => normalizeWebPrompt({ ...body, [key]: id }, "user"));
    }
    assert.equal(validateInboundEnvelope({ ...envelope, anchor: { explicitCardId: id } }).ok, false);
  }
  assert.throws(() => normalizeWebPrompt({ ...body, cardId: "a", explicitCardId: "b" }, "user"));
  for (const other of [{ cardId: "b" }, { explicitTaskId: "a" }, { explicitBroadcast: { taskIds: ["a", "b"] } }]) {
    assert.equal(validateInboundEnvelope({ ...envelope, anchor: { explicitCardId: "a", ...other } }).ok, false);
  }
});
