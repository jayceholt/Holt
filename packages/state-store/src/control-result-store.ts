import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { parseArtifactUri, parseCardId, type PostedResult, type TurnResult } from "@holt/contracts";
import { canonicalJson, integer, nonblank, object } from "./control-json.js";
import { parseJson } from "./sqlite.js";
import { inImmediateTx, registerDbOwner, requireTransaction } from "./transaction.js";

function shape(value: unknown, fields: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  object(value);
  if (fields.some(key => !Object.hasOwn(value, key)) ||
      Object.keys(value).some(key => !fields.includes(key) && !optional.includes(key))) {
    throw new TypeError("Invalid TurnResult fields");
  }
}

function validateReply(reply: unknown): void {
  shape(reply, ["replyId", "channel", "conversationKey", "mode", "summary", "artifactRefs", "notifyLevel", "createdAt"],
    ["sessionId", "threadId"]);
  nonblank(reply.replyId);
  nonblank(reply.conversationKey);
  if ("sessionId" in reply) nonblank(reply.sessionId);
  if ("threadId" in reply) nonblank(reply.threadId);
  integer(reply.createdAt);
  if (typeof reply.summary !== "string" || !Array.isArray(reply.artifactRefs) ||
      typeof reply.channel !== "string" || !["web_client", "feishu", "telegram", "cli"].includes(reply.channel) ||
      typeof reply.mode !== "string" || !["instant_reply", "task_report", "daily_digest", "approval_card"].includes(reply.mode) ||
      typeof reply.notifyLevel !== "string" || !["push_now", "batch_digest", "silent"].includes(reply.notifyLevel)) {
    throw new TypeError("Invalid quick reply");
  }
  for (const ref of reply.artifactRefs) {
    nonblank(ref);
    parseArtifactUri(ref);
  }
}

export function assertTurnResult(value: unknown): asserts value is TurnResult {
  canonicalJson(value);
  object(value);
  switch (value.kind) {
    case "quick":
      shape(value, ["kind", "sessionId", "reply"]);
      nonblank(value.sessionId);
      validateReply(value.reply);
      return;
    case "posted":
      shape(value, ["kind", "sessionId", "cardId", "messageId", "createdCard"]);
      nonblank(value.sessionId);
      nonblank(value.messageId);
      nonblank(value.cardId);
      parseCardId(value.cardId);
      if (typeof value.createdCard !== "boolean") throw new TypeError("Invalid createdCard");
      return;
    case "failed":
      shape(value, ["kind", "code", "retryable"]);
      nonblank(value.code);
      if (typeof value.retryable !== "boolean") throw new TypeError("Invalid retryable");
      return;
    case "choose": {
      shape(value, ["kind", "choiceId", "candidates", "expiresAt"]);
      nonblank(value.choiceId);
      integer(value.expiresAt);
      if (!Array.isArray(value.candidates) || !value.candidates.length) throw new TypeError("Missing candidates");
      const seen = new Set<string>();
      for (const candidate of value.candidates) {
        shape(candidate, ["cardId", "title"]);
        nonblank(candidate.title);
        nonblank(candidate.cardId);
        parseCardId(candidate.cardId);
        if (seen.has(candidate.cardId)) throw new TypeError("Duplicate candidate");
        seen.add(candidate.cardId);
      }
      return;
    }
    default: throw new TypeError("Invalid TurnResult kind");
  }
}

export interface RecordResultInput {
  inboxSeq: number;
  claimNo: number;
  result: TurnResult;
  now: number;
}

export interface ControlResultRecord extends Omit<RecordResultInput, "now"> {
  revision: 1 | 2;
  createdAt: number;
  updatedAt: number;
}

export interface ResolveChoiceInput {
  inboxSeq: number;
  choiceId: string;
  selectedCardId: string;
  nextResult: PostedResult | Extract<TurnResult, { kind: "failed" }>;
  now: number;
}

export type ResolveChoiceOutcome = { resolved: false } | { resolved: true; record: ControlResultRecord };

const columns = "inbox_seq, claim_no, revision, result_json, created_at, updated_at";

function decode(row: Record<string, SQLOutputValue>): ControlResultRecord {
  const { inbox_seq: inboxSeq, claim_no: claimNo, revision, created_at: createdAt, updated_at: updatedAt } = row;
  integer(inboxSeq, 1);
  integer(claimNo, 1);
  integer(createdAt);
  integer(updatedAt, createdAt);
  const result = parseJson(row.result_json, "result_json");
  assertTurnResult(result);
  if (revision !== 1 && !(revision === 2 && (result.kind === "posted" || result.kind === "failed"))) {
    throw new Error("Invalid result revision");
  }
  return { inboxSeq, claimNo, revision, result, createdAt, updatedAt };
}

export class SqliteControlResultStore {
  constructor(private readonly db: DatabaseSync) {
    registerDbOwner(this, db);
  }

  recordResult(input: RecordResultInput): ControlResultRecord {
    return inImmediateTx(this.db, () => this.recordResultInTx(input));
  }

  recordResultInTx({ inboxSeq, claimNo, result, now }: RecordResultInput): ControlResultRecord {
    requireTransaction(this.db);
    integer(inboxSeq, 1);
    integer(claimNo, 1);
    integer(now);
    assertTurnResult(result);
    const row = this.db.prepare(`INSERT INTO control_turn_results (${columns})
      VALUES (?, ?, 1, ?, ?, ?) RETURNING ${columns}`).get(inboxSeq, claimNo, JSON.stringify(result), now, now);
    if (!row) throw new Error("Result insertion failed");
    return decode(row);
  }

  getByInboxSeq(inboxSeq: number): ControlResultRecord | undefined {
    integer(inboxSeq, 1);
    const row = this.db.prepare(`SELECT ${columns} FROM control_turn_results WHERE inbox_seq = ?`).get(inboxSeq);
    return row && decode(row);
  }

  getByChoiceId(choiceId: string): ControlResultRecord | undefined {
    nonblank(choiceId);
    const row = this.db.prepare(`SELECT ${columns} FROM control_turn_results
      WHERE json_extract(result_json, '$.kind') = 'choose' AND json_extract(result_json, '$.choiceId') = ?`).get(choiceId);
    return row && decode(row);
  }

  listRecent(limit: number): ControlResultRecord[] {
    integer(limit);
    return this.db.prepare(`SELECT ${columns} FROM control_turn_results
      ORDER BY updated_at DESC, inbox_seq DESC LIMIT ?`).all(limit).map(decode);
  }

  listPendingChoices(now: number): ControlResultRecord[] {
    integer(now);
    return this.db.prepare(`SELECT ${columns} FROM control_turn_results WHERE revision = 1
      AND json_extract(result_json, '$.kind') = 'choose' AND json_extract(result_json, '$.expiresAt') > ?
      ORDER BY json_extract(result_json, '$.expiresAt'), inbox_seq`).all(now).map(decode);
  }

  resolveChoice(input: ResolveChoiceInput): ResolveChoiceOutcome {
    return inImmediateTx(this.db, () => this.resolveChoiceInTx(input));
  }

  resolveChoiceInTx({ inboxSeq, choiceId, selectedCardId, nextResult, now }: ResolveChoiceInput): ResolveChoiceOutcome {
    requireTransaction(this.db);
    integer(inboxSeq, 1);
    integer(now);
    nonblank(choiceId);
    parseCardId(selectedCardId);
    assertTurnResult(nextResult);
    if (nextResult.kind !== "failed" && (nextResult.kind !== "posted" || selectedCardId !== nextResult.cardId)) {
      throw new TypeError("Expected failure or post to selected card");
    }
    const row = this.db.prepare(`UPDATE control_turn_results SET revision = 2, result_json = ?, updated_at = ?
      WHERE inbox_seq = ? AND revision = 1 AND json_extract(result_json, '$.kind') = 'choose'
        AND json_extract(result_json, '$.choiceId') = ? AND json_extract(result_json, '$.expiresAt') > ?
        AND EXISTS (SELECT 1 FROM json_each(result_json, '$.candidates') AS c WHERE json_extract(c.value, '$.cardId') = ?)
      RETURNING ${columns}`).get(JSON.stringify(nextResult), now, inboxSeq, choiceId, now, selectedCardId);
    return row ? { resolved: true, record: decode(row) } : { resolved: false };
  }
}
