import type { DatabaseSync } from "node:sqlite";
import { integer, nonblank } from "./control-json.js";
import { parseJson, sqliteText } from "./sqlite.js";

const kinds = ["turn", "approval", "choice", "report"] as const;
const states = ["sending", "active", "resolved", "expired", "stale"] as const;
export type FeishuCardKind = typeof kinds[number];
export type FeishuCardState = typeof states[number];
export interface BindTurnInput {
  readonly scope: string;
  readonly messageId: string;
  readonly chatId: string;
  readonly threadId?: string | null;
  readonly rootMessageId: string;
  readonly conversationKey: string;
  readonly inboxSeq: number;
  readonly turnId: string;
  readonly cardId?: string;
  readonly now: number;
}
export interface ThreadBinding extends Omit<BindTurnInput, "now"> {
  readonly createdAt: number;
  readonly updatedAt: number;
}
export type CardRouteLookup = Readonly<{ status: "found"; binding: ThreadBinding }> |
  Readonly<{ status: "missing" }> | Readonly<{ status: "ambiguous" }>;

interface CardKey {
  readonly scope: string;
  readonly kind: FeishuCardKind;
  readonly refId: string;
}
export interface CardBinding extends CardKey {
  readonly originMessageId: string;
  readonly openMessageId?: string;
  readonly revision: number;
  readonly state: FeishuCardState;
  readonly actionsJson: string;
  readonly expiresAt?: number;
  readonly updatedAt: number;
}
export type SaveCardInput = CardBinding;
export interface TransitionCardInput extends CardKey, Partial<Omit<CardBinding, "originMessageId" | keyof CardKey>> {
  readonly expectedState?: FeishuCardState;
  readonly expectedRevision?: number;
  readonly updatedAt: number;
}

const threads = `SELECT scope,message_id AS messageId,chat_id AS chatId,thread_id AS threadId,
  root_message_id AS rootMessageId,conversation_key AS conversationKey,inbox_seq AS inboxSeq,
  turn_id AS turnId,card_id AS cardId,created_at AS createdAt,updated_at AS updatedAt
  FROM feishu_thread_bindings WHERE scope=? AND`;
const latest = "ORDER BY updated_at DESC, inbox_seq DESC";
const cards = `SELECT scope,kind,ref_id AS refId,origin_message_id AS originMessageId,
  open_message_id AS openMessageId,revision,state,actions_json AS actionsJson,
  expires_at AS expiresAt,updated_at AS updatedAt FROM feishu_card_bindings WHERE scope=? AND`;
function binding<T>(row: Record<string, unknown> | undefined): T | undefined {
  if (!row) return;
  for (const key of Object.keys(row)) if (row[key] === null) delete row[key];
  return { ...row } as T;
}

function validateCard(input: TransitionCardInput) {
  nonblank(input.scope);
  nonblank(input.refId);
  integer(input.updatedAt);
  if (!kinds.includes(input.kind)) throw new TypeError("Invalid card kind");
  for (const state of [input.state, input.expectedState]) {
    if (state !== undefined && !states.includes(state)) throw new TypeError("Invalid card state");
  }
  if (input.revision !== undefined) integer(input.revision, 1);
  if (input.expectedRevision !== undefined) integer(input.expectedRevision, 1);
  if (input.expiresAt !== undefined) integer(input.expiresAt);
  if (input.openMessageId !== undefined) nonblank(input.openMessageId);
  if (input.actionsJson !== undefined) parseJson(sqliteText(input.actionsJson), "actions_json");
}

export class FeishuBindings {
  constructor(protected readonly db: DatabaseSync) {}

  bindTurnInTx(input: BindTurnInput): void {
    const { scope, messageId, chatId, threadId, rootMessageId, conversationKey, inboxSeq, turnId, cardId, now } = input;
    for (const id of [scope, messageId, chatId, rootMessageId, conversationKey, turnId]) nonblank(id);
    if (threadId != null) nonblank(threadId);
    if (cardId !== undefined) nonblank(cardId);
    integer(inboxSeq, 1);
    integer(now);
    const result = this.db.prepare(`INSERT INTO feishu_thread_bindings
      (scope,message_id,chat_id,thread_id,root_message_id,conversation_key,inbox_seq,turn_id,card_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope,message_id) DO UPDATE SET message_id=excluded.message_id
      WHERE chat_id=excluded.chat_id AND thread_id IS excluded.thread_id AND root_message_id=excluded.root_message_id
        AND conversation_key=excluded.conversation_key AND inbox_seq=excluded.inbox_seq AND turn_id=excluded.turn_id
        AND card_id IS excluded.card_id AND created_at=excluded.created_at AND updated_at=excluded.updated_at`)
      .run(scope, messageId, chatId, threadId ?? null, rootMessageId, conversationKey, inboxSeq, turnId, cardId ?? null, now, now);
    if (!result.changes) throw new Error("Conflicting Feishu turn binding");
  }

  bindCard(scope: string, turnId: string, cardId: string, now: number): boolean {
    for (const id of [scope, turnId, cardId]) nonblank(id);
    integer(now);
    return this.db.prepare(`UPDATE feishu_thread_bindings SET card_id=?,updated_at=?
      WHERE scope=? AND turn_id=? AND (card_id IS NULL OR card_id=?)`)
      .run(cardId, now, scope, turnId, cardId).changes === 1;
  }

  findTurn(scope: string, turnId: string) {
    return binding<ThreadBinding>(this.db.prepare(threads + " turn_id=?").get(scope, turnId));
  }

  findMessage(scope: string, messageId: string) {
    return binding<ThreadBinding>(this.db.prepare(threads + " message_id=?").get(scope, messageId));
  }

  findThread(scope: string, chatId: string, threadId?: string | null) {
    return binding<ThreadBinding>(this.db.prepare(`${threads} chat_id=? AND thread_id IS ? ${latest} LIMIT 1`)
      .get(scope, chatId, threadId ?? null));
  }

  resolveCardRoute(scope: string, cardId: string): CardRouteLookup {
    const rows = this.db.prepare(`${threads} card_id=? ${latest}`).iterate(scope, cardId);
    let first: ThreadBinding | undefined;
    for (const row of rows) {
      const next = binding<ThreadBinding>(row)!;
      first ??= next;
      if (next.chatId !== first.chatId || next.threadId !== first.threadId ||
          next.rootMessageId !== first.rootMessageId) return { status: "ambiguous" };
    }
    return first ? { status: "found", binding: first } : { status: "missing" };
  }

  saveCard(input: SaveCardInput): boolean {
    validateCard(input);
    nonblank(input.originMessageId);
    return this.db.prepare(`INSERT INTO feishu_card_bindings
      (scope,kind,ref_id,origin_message_id,open_message_id,revision,state,actions_json,expires_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(scope,kind,ref_id) DO UPDATE SET
        open_message_id=coalesce(excluded.open_message_id,feishu_card_bindings.open_message_id),
        revision=excluded.revision,state=excluded.state,
        actions_json=excluded.actions_json,expires_at=excluded.expires_at,updated_at=excluded.updated_at
      WHERE state IN ('sending','active') AND origin_message_id=excluded.origin_message_id
        AND (revision<excluded.revision OR (revision=excluded.revision AND updated_at<=excluded.updated_at
          AND NOT (state='active' AND excluded.state='sending')))`).run(input.scope, input.kind, input.refId, input.originMessageId,
      input.openMessageId ?? null, input.revision, input.state, input.actionsJson, input.expiresAt ?? null,
      input.updatedAt).changes === 1;
  }

  findCard(scope: string, kind: FeishuCardKind, refId: string) {
    return binding<CardBinding>(this.db.prepare(cards + " kind=? AND ref_id=?").get(scope, kind, refId));
  }

  findCallback(scope: string, openMessageId: string) {
    return binding<CardBinding>(this.db.prepare(cards + " open_message_id=?").get(scope, openMessageId));
  }

  transitionCard(input: TransitionCardInput): boolean {
    validateCard(input);
    const { expectedState, expectedRevision, revision } = input;
    return this.db.prepare(`UPDATE feishu_card_bindings SET open_message_id=coalesce(?,open_message_id),
      revision=coalesce(?,revision),state=coalesce(?,state),actions_json=coalesce(?,actions_json),
      expires_at=coalesce(?,expires_at),updated_at=?
      WHERE scope=? AND kind=? AND ref_id=? AND state IN ('sending','active')
        AND state=coalesce(?,state) AND revision=coalesce(?,revision)
        AND (revision<? OR (revision=coalesce(?,revision) AND updated_at<=?
          AND NOT (state='active' AND coalesce(?,state)='sending')))`)
      .run(input.openMessageId ?? null, revision ?? null, input.state ?? null, input.actionsJson ?? null,
        input.expiresAt ?? null, input.updatedAt, input.scope, input.kind, input.refId,
        expectedState ?? null, expectedRevision ?? null, revision ?? null, revision ?? null,
        input.updatedAt, input.state ?? null).changes === 1;
  }
}
