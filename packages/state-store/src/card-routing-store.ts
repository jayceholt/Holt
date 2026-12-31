import { unwrapBridgeForScope } from "./card-routing-tx-bridge.js";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { types } from "node:util";
import {
  isValidSegmentId, makeScopeKey, validateCardChoice, validateRoutingOutcome, validateRoutingScope,
  type CardAnchorKind, type CardAnchorRecord, type CardAnchorStore, type CardCatalogPort,
  type CardInboxTx, type CardLifecycleTx, type CreateDisambiguationInput, type DisambiguationStore,
  type IngressClaim, type PendingDisambiguationRecord, type PreparedRoute, type RoutingCommitPort,
  type RoutingCommitResult, type RoutingEventKind, type RoutingEventRecord, type RoutingOutcome,
  type RoutingReceiptStore, type RoutingScope, type RoutingTx, type ValidationResult,
} from "@holt/contracts";
import { SqliteIngressInboxStore } from "./ingress-inbox-store.js";
import { parseJson, sqliteText } from "./sqlite.js";
import { getDbOwner, inImmediateTx, isExternalPort, registerDbOwner } from "./transaction.js";

type Row = Record<string, unknown>;

function synchronous(fn: unknown) {
  if (typeof fn !== "function" || types.isAsyncFunction(fn)) throw new TypeError("Expected synchronous callback");
}

function immediate<T>(value: T): T {
  if (value != null && typeof (value as { then?: unknown }).then === "function") {
    if (types.isPromise(value)) void value.catch(() => {});
    throw new TypeError("Expected synchronous result");
  }
  return value;
}

interface TxState { active: boolean }

function assertActive(db: DatabaseSync, state?: TxState): void {
  if (state?.active === false || !db.isTransaction) {
    if (state) state.active = false;
    throw new Error("Transaction context is closed");
  }
}

function savepoint<T>(db: DatabaseSync, fn: () => T, state?: TxState): T {
  assertActive(db, state);
  synchronous(fn);
  const name = "routing_" + randomUUID().replaceAll("-", "");
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = immediate(fn());
    assertActive(db, state);
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (error) {
    if (!db.isTransaction && state) state.active = false;
    if (db.isTransaction) db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
    throw error;
  }
}

function runInTx<T>(db: DatabaseSync, fn: () => T): T {
  synchronous(fn);
  return db.isTransaction ? savepoint(db, fn) : inImmediateTx(db, () => ({ value: immediate(fn()) })).value;
}

function checked<T>(result: ValidationResult<T>): T {
  if (!result.ok) throw new RangeError(result.errors.join(", "));
  return result.value;
}

function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError("Invalid routing integer");
  }
  return value;
}
const seq = (value: unknown) => integer(value, 1, Number.MAX_SAFE_INTEGER - 1);

function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new RangeError("Invalid routing text");
  return sqliteText(value);
}

function card(value: unknown) {
  const id = text(value);
  if (!isValidSegmentId(id)) throw new RangeError("Invalid card ID");
  return id;
}

function kind(value: unknown) {
  if (value !== "thread" && value !== "reply") throw new RangeError("Invalid anchor kind");
  return value;
}

function anchorKey(scope: RoutingScope, type: unknown, id: unknown) {
  return [makeScopeKey(scope), kind(type), text(id)] as const;
}

// node:sqlite can truncate TEXT at a NUL before a JS validator sees it.
function columns(...fields: string[]) {
  return "*, (" + fields.map(f => `coalesce(instr(${f}, char(0)), 0)`).join(" OR ") + ") AS nul";
}
const anchors = columns("scope_key", "anchor_kind", "anchor_id", "card_id", "binding_token");
const prompts = columns("scope_key", "choices_json", "reason", "state", "picked_card_id");
const events = columns("scope_key", "event_kind", "payload_json");
const keyWhere = "scope_key=? AND anchor_kind=? AND anchor_id=?";

function anchor(row: Row): CardAnchorRecord {
  if (row.nul) throw new RangeError("Invalid anchor");
  return Object.freeze({
    scopeKey: text(row.scope_key), anchorKind: kind(row.anchor_kind), anchorId: text(row.anchor_id),
    cardId: card(row.card_id), bindingToken: text(row.binding_token), updatedAt: integer(row.updated_at),
  });
}

function choices(input: unknown) {
  if (!Array.isArray(input) || input.length < 2) throw new RangeError("Invalid choices");
  return Object.freeze(Array.from(input, choice => checked(validateCardChoice(choice))));
}

function reason(value: unknown): CreateDisambiguationInput["reason"] {
  if (value !== "hard_conflict" && value !== "llm_ambiguous" && value !== "low_confidence" &&
      value !== "possible_duplicate") throw new RangeError("Invalid reason");
  return value;
}

function pending(row: Row): PendingDisambiguationRecord {
  const base = {
    promptSeq: seq(row.prompt_seq), scopeKey: text(row.scope_key), reason: reason(row.reason),
    choices: choices(parseJson(row.choices_json, "choices_json")),
    createdAt: integer(row.created_at), expiresAt: integer(row.expires_at),
  };
  if (row.nul || base.createdAt >= base.expiresAt) throw new RangeError("Invalid prompt");
  const { state, picked_seq, picked_card_id, resolved_at } = row;
  if (state === "picked") {
    const pickedCardId = card(picked_card_id);
    if (!base.choices.some(c => c.cardId === pickedCardId)) throw new RangeError("Invalid pick");
    return Object.freeze({ ...base, state, pickedCardId, pickedSeq: seq(picked_seq),
      resolvedAt: integer(resolved_at, base.createdAt, base.expiresAt - 1) });
  }
  if (picked_seq !== null || picked_card_id !== null) throw new RangeError("Unexpected pick");
  if (state === "expired") return Object.freeze({ ...base, state, resolvedAt: integer(resolved_at, base.expiresAt) });
  if (state !== "open" || resolved_at !== null) throw new RangeError("Invalid state");
  return Object.freeze({ ...base, state });
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readPromptInput(input: unknown) {
  if (!plainObject(input) || types.isProxy(input)) throw new RangeError("Invalid prompt");
  const allowed = ["promptSeq", "scope", "choices", "reason", "createdAt", "expiresAt"];
  const keys = Reflect.ownKeys(input);
  if (keys.length !== allowed.length || keys.some(k => typeof k !== "string" || !allowed.includes(k))) {
    throw new RangeError("Invalid prompt");
  }
  const readOwn = (key: string) => {
    const desc = Object.getOwnPropertyDescriptor(input, key);
    if (!desc?.enumerable || !Object.hasOwn(desc, "value") || types.isProxy(desc.value)) {
      throw new RangeError("Invalid prompt");
    }
    return desc.value;
  };
  const promptSeq = seq(readOwn("promptSeq"));
  const scopeKey = makeScopeKey(readOwn("scope") as RoutingScope);
  const choicesJson = JSON.stringify(choices(readOwn("choices")));
  const why = reason(readOwn("reason"));
  const createdAt = integer(readOwn("createdAt"));
  const expiresAt = integer(readOwn("expiresAt"));
  if (expiresAt <= createdAt) throw new RangeError("Invalid prompt");
  return { promptSeq, scopeKey, choicesJson, reason: why, createdAt, expiresAt };
}

function event(row: Row): RoutingEventRecord {
  if (row.nul) throw new RangeError("Invalid routing event");
  const createdAt = integer(row.created_at);
  const base = {
    eventSeq: seq(row.event_seq), inboxSeq: seq(row.inbox_seq), scopeKey: text(row.scope_key), createdAt,
    ...(row.delivered_at === null ? {} : { deliveredAt: integer(row.delivered_at, createdAt) }),
  };
  const payload = parseJson(row.payload_json, "payload_json");
  const eventKind = row.event_kind;
  if (eventKind === "result") {
    return Object.freeze({ ...base, eventKind, payload: checked(validateRoutingOutcome(payload)) });
  }
  if (eventKind !== "expired" || !plainObject(payload) || Reflect.ownKeys(payload).length !== 2 ||
      !Object.hasOwn(payload, "promptSeq") || !Object.hasOwn(payload, "expiredAt") ||
      integer(payload.promptSeq, 1) !== base.inboxSeq || integer(payload.expiredAt) !== createdAt) {
    throw new RangeError("Invalid expiry");
  }
  return Object.freeze({ ...base, eventKind, payload: Object.freeze({ promptSeq: base.inboxSeq, expiredAt: createdAt }) });
}

function insertEvent(db: DatabaseSync, id: number, key: string, type: RoutingEventKind, payload: unknown, now: number) {
  assertActive(db);
  return event(db.prepare(`INSERT INTO routing_events
    (inbox_seq,scope_key,event_kind,payload_json,created_at) VALUES (?,?,?,?,?) RETURNING ${events}`)
    .get(seq(id), text(key), type, JSON.stringify(payload), integer(now))!);
}

export class SqliteCardRoutingStore implements CardAnchorStore, DisambiguationStore, RoutingReceiptStore {
  constructor(readonly db: DatabaseSync) {
    registerDbOwner(this, db);
  }

  get(promptSeq: number): PendingDisambiguationRecord | undefined;
  get(scope: RoutingScope, type: CardAnchorKind, id: string): CardAnchorRecord | undefined;
  get(key: number | RoutingScope, type?: CardAnchorKind, id?: string) {
    if (typeof key === "number") {
      const row = this.db.prepare(`SELECT ${prompts} FROM pending_disambiguations WHERE prompt_seq=?`).get(seq(key));
      return row && pending(row);
    }
    const row = this.db.prepare(`SELECT ${anchors} FROM card_route_anchors WHERE ${keyWhere}`)
      .get(...anchorKey(key, type, id));
    return row && anchor(row);
  }

  create(input: CreateDisambiguationInput): PendingDisambiguationRecord;
  create(scope: RoutingScope, type: CardAnchorKind, id: string, cardId: string, now: number): CardAnchorRecord | undefined;
  create(input: RoutingScope | CreateDisambiguationInput, type?: CardAnchorKind, id?: string, cardId?: string, now?: number) {
    if (arguments.length === 1) {
      const p = readPromptInput(input);
      return runInTx(this.db, () => pending(this.db.prepare(`INSERT INTO pending_disambiguations
        (prompt_seq,scope_key,choices_json,reason,created_at,expires_at) VALUES (?,?,?,?,?,?) RETURNING ${prompts}`)
        .get(p.promptSeq, p.scopeKey, p.choicesJson, p.reason, p.createdAt, p.expiresAt)!));
    }
    if (arguments.length !== 5) throw new RangeError("Invalid anchor arguments");
    const [scopeKey, anchorKind, anchorId] = anchorKey(input as RoutingScope, type, id);
    const targetCard = card(cardId);
    const updatedAt = integer(now);
    return runInTx(this.db, () => {
      const row = this.db.prepare(`INSERT INTO card_route_anchors VALUES (?,?,?,?,?,?)
        ON CONFLICT(scope_key,anchor_kind,anchor_id) DO NOTHING RETURNING ${anchors}`)
        .get(scopeKey, anchorKind, anchorId, targetCard, randomUUID(), updatedAt);
      return row && anchor(row);
    });
  }

  rebind(scope: RoutingScope, type: CardAnchorKind, id: string, token: string, target: string, now: number) {
    const [scopeKey, anchorKind, anchorId] = anchorKey(scope, type, id);
    const targetCard = card(target);
    const updatedAt = integer(now);
    const expectedToken = text(token);
    return runInTx(this.db, () => {
      const row = this.db.prepare(`UPDATE card_route_anchors SET card_id=?, binding_token=?, updated_at=?
        WHERE ${keyWhere} AND binding_token=? RETURNING ${anchors}`)
        .get(targetCard, randomUUID(), updatedAt, scopeKey, anchorKind, anchorId, expectedToken);
      return row && anchor(row);
    });
  }

  delete(scope: RoutingScope, type: CardAnchorKind, id: string, token: string) {
    return this.db.prepare(`DELETE FROM card_route_anchors WHERE ${keyWhere} AND binding_token=?`)
      .run(...anchorKey(scope, type, id), text(token)).changes === 1;
  }

  listByCard(cardId: string) {
    return Object.freeze(this.db.prepare(`SELECT ${anchors} FROM card_route_anchors WHERE card_id=?
      ORDER BY scope_key,anchor_kind,anchor_id`).all(card(cardId)).map(anchor));
  }

  migrateCard(source: string, target: string, now: number) {
    card(target);
    integer(now);
    return runInTx(this.db, () => {
      const rows = this.listByCard(source);
      const update = this.db.prepare(`UPDATE card_route_anchors SET card_id=?, binding_token=?, updated_at=?
        WHERE ${keyWhere}`);
      for (const row of rows) update.run(target, randomUUID(), now, row.scopeKey, row.anchorKind, row.anchorId);
      return rows.length;
    });
  }

  deleteByCard(cardId: string) {
    return Number(this.db.prepare("DELETE FROM card_route_anchors WHERE card_id=?").run(card(cardId)).changes);
  }

  listOpenByScope(scope: RoutingScope, limit = 100) {
    return Object.freeze(this.db.prepare(`SELECT ${prompts} FROM pending_disambiguations
      WHERE scope_key=? AND state='open' ORDER BY prompt_seq LIMIT ?`)
      .all(makeScopeKey(scope), integer(limit, 1)).map(pending));
  }

  pick(promptSeq: number, scope: RoutingScope, commandSeq: number, cardId: string, now: number) {
    const scopeKey = makeScopeKey(scope);
    const pSeq = seq(promptSeq);
    const cSeq = seq(commandSeq);
    const cId = card(cardId);
    const at = integer(now);
    return runInTx(this.db, () => {
      const row = this.db.prepare(`UPDATE pending_disambiguations
        SET state = 'picked', picked_seq = ?, picked_card_id = ?, resolved_at = ?
        WHERE prompt_seq = ? AND scope_key = ? AND state = 'open'
          AND created_at <= ? AND expires_at > ?
          AND EXISTS (SELECT 1 FROM json_each(choices_json) AS c WHERE json_extract(c.value, '$.cardId') = ?)
        RETURNING ${prompts}`).get(cSeq, cId, at, pSeq, scopeKey, at, at, cId);
      return row && pending(row);
    });
  }

  expireOne(promptSeq: number, now: number) {
    return runInTx(this.db, () => {
      const row = this.db.prepare(`UPDATE pending_disambiguations SET state='expired', resolved_at=?
        WHERE prompt_seq=? AND state='open' AND expires_at<=? RETURNING prompt_seq, scope_key, instr(scope_key,char(0)) AS nul`)
        .get(integer(now), seq(promptSeq), now);
      if (row?.nul) throw new RangeError("Invalid scope");
      return row && Object.freeze({ promptSeq: seq(row.prompt_seq), scopeKey: text(row.scope_key) });
    });
  }

  expireBatch(now: number, limit = 100) {
    return runInTx(this.db, () => {
      const rows = this.db.prepare(`SELECT prompt_seq FROM pending_disambiguations
        WHERE state='open' AND expires_at<=? ORDER BY expires_at, prompt_seq LIMIT ?`).all(integer(now), integer(limit, 1));
      const expired: RoutingEventRecord[] = [];
      for (const row of rows) {
        const item = this.expireOne(seq(row.prompt_seq), now);
        if (item) expired.push(this.appendExpired(item.promptSeq, item.scopeKey, now));
      }
      return Object.freeze(expired);
    });
  }

  appendResult(id: number, scope: RoutingScope, outcome: RoutingOutcome, now: number) {
    return runInTx(this.db, () => insertEvent(this.db, id, makeScopeKey(scope), "result",
      checked(validateRoutingOutcome(outcome)), now));
  }

  appendExpired(promptSeq: number, scopeKey: string, now: number) {
    return runInTx(this.db, () => insertEvent(this.db, promptSeq, scopeKey, "expired", { promptSeq, expiredAt: now }, now));
  }

  getByEventSeq(id: number) {
    const row = this.db.prepare(`SELECT ${events} FROM routing_events WHERE event_seq=?`).get(seq(id));
    return row && event(row);
  }

  getByInboxSeq(id: number, type: RoutingEventKind = "result") {
    if (type !== "result" && type !== "expired") throw new RangeError("Invalid event kind");
    const row = this.db.prepare(`SELECT ${events} FROM routing_events WHERE inbox_seq=? AND event_kind=?`).get(seq(id), type);
    return row && event(row);
  }

  listByScopeAfter(scope: RoutingScope, cursor: number, limit = 100) {
    return Object.freeze(this.db.prepare(`SELECT ${events} FROM routing_events
      WHERE scope_key=? AND event_seq>? ORDER BY event_seq LIMIT ?`)
      .all(makeScopeKey(scope), integer(cursor), integer(limit, 1)).map(event));
  }

  listUndelivered(limit = 100) {
    return Object.freeze(this.db.prepare(`SELECT ${events} FROM routing_events
      WHERE delivered_at IS NULL ORDER BY event_seq LIMIT ?`).all(integer(limit, 1)).map(event));
  }

  markDelivered(id: number, now: number) {
    return this.db.prepare("UPDATE routing_events SET delivered_at=? WHERE event_seq=? AND delivered_at IS NULL")
      .run(integer(now), seq(id)).changes === 1;
  }
}

export type RoutingFaultStage = "before_fence" | "after_fence" | "before_apply" | "after_apply" |
  "before_receipt" | "after_commit";
export type RoutingCommitFaultStage = RoutingFaultStage;
export interface SqliteRoutingCommitterOptions {
  readonly db: DatabaseSync;
  readonly cardRouting?: SqliteCardRoutingStore;
  readonly ingressInbox?: SqliteIngressInboxStore;
  readonly cards: CardLifecycleTx;
  readonly cardInbox: CardInboxTx;
  readonly catalog: CardCatalogPort;
  readonly faultInjector?: (stage: RoutingFaultStage) => void;
}

export class SqliteRoutingCommitter implements RoutingCommitPort {
  private readonly routing: SqliteCardRoutingStore;
  private readonly ingress: SqliteIngressInboxStore;

  private readonly options: SqliteRoutingCommitterOptions;

  constructor(input: SqliteRoutingCommitterOptions) {
    const options = { ...input };
    this.options = options;
    this.routing = options.cardRouting ?? new SqliteCardRoutingStore(options.db);
    this.ingress = options.ingressInbox ?? new SqliteIngressInboxStore(options.db);
    const mismatch = () => new RangeError("All database-backed committer participants must share the same DatabaseSync connection");
    if (getDbOwner(this.routing) !== options.db || getDbOwner(this.ingress) !== options.db) throw mismatch();
    for (const port of [options.cards, options.cardInbox, options.catalog]) {
      if (!port || typeof port !== "object" || types.isProxy(port)) throw mismatch();
      const owner = getDbOwner(port);
      const db = Object.hasOwn(port, "db") ? Reflect.get(port, "db") : undefined;
      if (db instanceof DatabaseSync && db !== options.db) throw mismatch();
      if (owner !== options.db && !isExternalPort(port)) throw mismatch();
    }
  }

  commit(claim: Pick<IngressClaim, "inboxSeq" | "sourceEventId" | "attempts">, scope: RoutingScope,
    apply: PreparedRoute, nowMs: number,
    recordInTx?: (outcome: RoutingOutcome) => void): RoutingCommitResult {
    const inboxSeq = seq(claim.inboxSeq);
    const sourceEventId = text(claim.sourceEventId);
    const attempts = integer(claim.attempts, 1);
    const validatedScope = checked(validateRoutingScope(scope));
    integer(nowMs);
    synchronous(apply);
    const { db, cards, cardInbox, catalog, faultInjector } = this.options;
    const lostClaim = Symbol();
    const txState = { active: true };
    function guarded<T>(operation: () => T): T {
      assertActive(db, txState);
      try {
        return operation();
      } finally {
        if (!db.isTransaction) txState.active = false;
      }
    }
    let result: { outcome: RoutingOutcome; event: RoutingEventRecord };
    try {
      result = inImmediateTx(db, () => {
        faultInjector?.("before_fence");
        const row = db.prepare(`UPDATE ingress_inbox
          SET status = 'done', last_error = NULL,
              updated_at = CASE WHEN ? >= updated_at THEN ? ELSE updated_at END
          WHERE inbox_seq = ? AND source_event_id = ? AND status = 'processing' AND attempts = ?
          RETURNING inbox_seq, source_event_id, attempts, category, payload_json,
            instr(payload_json,char(0)) OR instr(category,char(0)) AS nul`)
          .get(nowMs, nowMs, inboxSeq, sourceEventId, attempts);
        if (!row) throw lostClaim;
        faultInjector?.("after_fence");
        const { category } = row;
        const payload = parseJson(row.payload_json, "ingress_inbox.payload_json");
        if (row.nul || (category !== "prompt" && category !== "command" && category !== "scheduled_wake") ||
            !payload || typeof payload !== "object" || Array.isArray(payload)) throw new RangeError("Invalid ingress claim");
        const fullClaim: IngressClaim = Object.freeze({
          inboxSeq: seq(row.inbox_seq), sourceEventId: text(row.source_event_id), attempts: integer(row.attempts, 1),
          category, payload: Object.freeze(payload as Record<string, unknown>),
        });
        const routing = this.routing;
        const scopedCards = unwrapBridgeForScope(cards, validatedScope);
        const scopedInbox = unwrapBridgeForScope(cardInbox, validatedScope);
        const expectedScopeKey = makeScopeKey(validatedScope);
        const enforceTxScope = (s: RoutingScope) => {
          if (makeScopeKey(s) !== expectedScopeKey) throw new RangeError("Cross-scope catalog access denied");
          return validatedScope;
        };
        const tx: RoutingTx = {
          scope: validatedScope,
          anchors: {
            get: (...args) => guarded(() => routing.get(...args)),
            create: (...args) => guarded(() => routing.create(...args)),
            rebind: (...args) => guarded(() => routing.rebind(...args)),
            delete: (...args) => guarded(() => routing.delete(...args)),
            listByCard: (...args) => guarded(() => routing.listByCard(...args)),
            migrateCard: (...args) => guarded(() => routing.migrateCard(...args)),
            deleteByCard: (...args) => guarded(() => routing.deleteByCard(...args)),
          },
          pending: {
            create: (...args) => guarded(() => routing.create(...args)),
            get: (...args) => guarded(() => routing.get(...args)),
            listOpenByScope: (...args) => guarded(() => routing.listOpenByScope(...args)),
            pick: (...args) => guarded(() => routing.pick(...args)),
            expireOne: (...args) => guarded(() => routing.expireOne(...args)),
            expireBatch: (...args) => guarded(() => routing.expireBatch(...args)),
          },
          cards: {
            create: (cardId, draft, kind, operationSeq) =>
              guarded(() => scopedCards.create(cardId, draft, kind, operationSeq)),
            reopen: (target, operationSeq) =>
              guarded(() => scopedCards.reopen(target, operationSeq)),
            apply: (command, operationSeq) =>
              guarded(() => scopedCards.apply(command, operationSeq)),
          },
          cardInbox: {
            append: (target, input) =>
              guarded(() => scopedInbox.append(target, input)),
            withdrawQueued: command =>
              guarded(() => scopedInbox.withdrawQueued(command)),
            rerouteQueued: command =>
              guarded(() => scopedInbox.rerouteQueued(command)),
            moveQueuedForMerge: (source, target) =>
              guarded(() => scopedInbox.moveQueuedForMerge(source, target)),
          },
          catalog: {
            getVisible: (s, id) => guarded(() => catalog.getVisible(enforceTxScope(s), id)),
            listActive: s => guarded(() => catalog.listActive(enforceTxScope(s))),
            listRecentHistory: (s, sinceMs) => guarded(() => catalog.listRecentHistory(enforceTxScope(s), sinceMs)),
          },
          getOriginalInbox: id => guarded(() => this.ingress.getBySeq(id)),
          withSavepoint: fn => savepoint(db, fn, txState),
        };
        faultInjector?.("before_apply");
        const outcome = checked(validateRoutingOutcome(immediate(apply(tx, fullClaim, nowMs))));
        faultInjector?.("after_apply");
        faultInjector?.("before_receipt");
        assertActive(db, txState);
        const event = insertEvent(db, inboxSeq, makeScopeKey(validatedScope), "result", outcome, nowMs);
        if (recordInTx) immediate(recordInTx(outcome));
        return { outcome, event };
      });
    } catch (error) {
      if (error === lostClaim) return Object.freeze({ kind: "lost_claim" });
      throw error;
    } finally {
      txState.active = false;
    }
    faultInjector?.("after_commit");
    return Object.freeze({ kind: "committed", ...result });
  }
}
