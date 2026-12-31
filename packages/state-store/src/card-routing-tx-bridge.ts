import { invalidateInTx } from "./approval-store.js";
import { SqliteCoordinatorStore, retireAttemptInTx } from "./coordinator-store.js";
import { SqliteCoordinatorCardInboxTx } from "./attempt-store.js";
import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  DEFAULT_COORDINATOR_POLICY, isGitOid, type StaticPrefixSpec, type CoordinatorAttempt, type AttemptId,
  isValidSegmentId, makeScopeKey, type CardCatalogPort, type CardCommand, type CardDraft, type CardId,
  type CardInboxTx, type CardInput, type CardKind, type CardLifecycleTx, type CardRef,
  type CardRouteProjection, type LifecycleApplyResult, type LifecycleCommand, type NodeId,
  type RerouteTxResult, type RoutingScope, type TimestampMs, type WithdrawTxResult, type WorkerEngine,
} from "@holt/contracts";
import { inImmediateTx, registerDbOwner } from "./transaction.js";

export interface ManagedCardPlan {
  readonly baseOid: string;
  readonly workspaceRef: string;
  readonly model: string;
  readonly prefix: StaticPrefixSpec;
  readonly prefixManifestRef: string;
}

function validatePlan(plan: ManagedCardPlan) {
  if (!isGitOid(plan?.baseOid) || typeof plan.prefix?.staticPrefixHash !== "string" ||
      !/^[0-9a-f]{64}$/.test(plan.prefix.staticPrefixHash) ||
      [plan.workspaceRef, plan.model, plan.prefixManifestRef, plan.prefix.promptVersion,
        plan.prefix.toolsetVersion, plan.prefix.staticInputsRef].some(v => typeof v !== "string" || !v.trim())) {
    throw new RangeError("Invalid managed card plan");
  }
  return plan;
}

export interface SqliteCardRoutingTxBridgeOptions {
  managedPlan?: ManagedCardPlan | ((input: { cardId: CardId; kind: CardKind; triggerId?: string }) => ManagedCardPlan);
  queueAgingMs?: number;
  deferStopConfirmation?: boolean;
  db: DatabaseSync;
  defaultNodeId?: NodeId;
  defaultEngine?: WorkerEngine;
  defaultModel?: string;
  workspaceId?: string;
  now?: () => TimestampMs;
  defaultScope?: RoutingScope;
  resolveScopeForSeq?: (operationSeq: number) => RoutingScope | undefined;
}

interface SeedCard extends CardDraft {
  cardId: CardId;
  cardNo: string;
  kind?: CardKind;
  triggerId?: string;
  paths?: readonly string[];
  workspaceId?: string;
  nodeId?: NodeId;
  engine?: WorkerEngine;
  model?: string;
  nowMs?: TimestampMs;
}

interface StoredMeta {
  readonly cardNo: string;
  readonly title: string;
  readonly brief: string;
  readonly mergedInto?: string;
  readonly closedAt?: number;
  readonly legacySummary?: string;
}

type Row = Record<string, SQLOutputValue>;
const META_TAG = "holt.m2.card.v1";
const MAX_SUMMARY_LEN = 512;
const SCOPED_BRIDGE_ORIGIN = new WeakMap<object, SqliteCardRoutingTxBridge>();
const selectCard = `SELECT c.*, l.active_attempt_id,l.run_fence,l.session_id,l.workspace_ref,l.status,l.updated_at,l.node_id,l.engine,
  l.summary AS ledger_summary,l.artifact_refs_json AS ledger_refs,a.artifact_refs_json AS attempt_refs,
  a.attempt_id,a.model,a.engine AS attempt_engine,a.node_id AS attempt_node
  FROM task_cards c JOIN task_ledger l ON l.task_id=c.card_id
  LEFT JOIN task_attempts a ON a.card_id=c.card_id AND a.phase IN ('preparing','ready')`;
const active = "l.status IN ('queued','running','waiting_approval')";
const archived = "l.status IN ('done','failed','cancelled')";

function fitsMergeLink(mergedInto: string) {
  return JSON.stringify({ $holtMeta: META_TAG, closedAt: Number.MAX_SAFE_INTEGER, mergedInto }).length <= MAX_SUMMARY_LEN;
}

function encodeMeta(meta: StoredMeta): { summary: string; overflowLegacy?: string } {
  const base: Record<string, unknown> = {
    $holtMeta: META_TAG,
    cardNo: meta.cardNo,
    title: meta.title,
    brief: meta.brief,
  };
  if (meta.mergedInto !== undefined) base.mergedInto = meta.mergedInto;
  if (meta.closedAt !== undefined) base.closedAt = meta.closedAt;
  // Reserve archive fields even on insert. An omitted card number is derived from the primary key.
  const fits = () => JSON.stringify({ closedAt: Number.MAX_SAFE_INTEGER, mergedInto: "0".repeat(36), ...base }).length <= MAX_SUMMARY_LEN;
  if (!fits() && JSON.stringify(meta.cardNo).length > 256) delete base.cardNo;
  for (const key of ["brief", "title"] as const) {
    if (fits()) break;
    const points = Array.from(meta[key]).slice(0, MAX_SUMMARY_LEN);
    while (points.length && !fits()) {
      base[key] = points.join("").trim() || "…";
      points.pop();
    }
  }
  if (!fits()) delete base.cardNo;
  if (!fits()) {
    delete base.title;
    delete base.brief;
  }
  const summary = JSON.stringify(base);
  if (meta.legacySummary === undefined) return { summary };
  const withLegacy = JSON.stringify({ ...base, legacySummary: meta.legacySummary });
  return withLegacy.length <= MAX_SUMMARY_LEN ? { summary: withLegacy } : { summary, overflowLegacy: meta.legacySummary };
}

function metadata(row: Row): StoredMeta {
  const raw = String(row.scope_summary);
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed?.$holtMeta === META_TAG) {
        parsed.cardNo ??= "T-" + row.card_id;
        if (typeof parsed.mergedInto === "string") {
          parsed.title ??= "Archived card";
          parsed.brief ??= parsed.title;
        }
      }
      if (parsed?.$holtMeta === META_TAG &&
          typeof parsed.title === "string" && parsed.title.trim() &&
          typeof parsed.brief === "string" && parsed.brief.trim() &&
          typeof parsed.cardNo === "string" && parsed.cardNo.trim()) {
        const legacySummary = typeof parsed.legacySummary === "string"
          ? parsed.legacySummary
          : (typeof row.ledger_summary === "string" ? row.ledger_summary : undefined);
        return {
          title: parsed.title,
          brief: parsed.brief,
          cardNo: parsed.cardNo,
          ...(typeof parsed.mergedInto === "string" && isValidSegmentId(parsed.mergedInto)
            ? { mergedInto: parsed.mergedInto } : {}),
          ...(typeof parsed.closedAt === "number" && Number.isSafeInteger(parsed.closedAt) && parsed.closedAt >= 0
            ? { closedAt: parsed.closedAt } : {}),
          ...(legacySummary === undefined ? {} : { legacySummary }),
        };
      }
    } catch { /* Legacy M1 summaries may contain arbitrary plain text or non-tagged JSON. */ }
  }
  const text = Array.from(raw.replace(/[\p{Cc}\p{Surrogate}]/gu, " ").trim());
  const title = text.slice(0, 16).join("").trim() || "Legacy card";
  const brief = text.slice(0, 32).join("").trim() || title;
  return { cardNo: "T-" + row.card_id, title, brief, legacySummary: raw };
}

function projection(row: Row): CardRouteProjection {
  const refs: CardRouteProjection["artifactRefs"] = JSON.parse(String(row.attempt_refs ?? "[]"));
  const artifactRefs: CardRouteProjection["artifactRefs"] = refs.length ? refs : JSON.parse(String(row.ledger_refs));
  const state = row.status === "queued" ? "open" : row.status === "running" ? "working" :
    row.status === "waiting_approval" ? "waiting" : "archived";
  const meta = metadata(row);
  return {
    cardId: String(row.card_id), revision: Number(row.revision),
    cardNo: meta.cardNo, title: meta.title, brief: meta.brief,
    ...(meta.mergedInto === undefined ? {} : { mergedInto: meta.mergedInto }),
    ...(meta.closedAt === undefined ? {} : { closedAt: meta.closedAt }),
    state,
    kind: row.task_kind === "inspection" ? "inspection" : "interactive",
    workspaceId: String(row.workspace_ref), updatedAt: Number(row.updated_at),
    filePaths: JSON.parse(String(row.paths_json)), artifactRefs,
    artifactNames: artifactRefs.map(ref => ref.slice(ref.lastIndexOf("/") + 1)),
  };
}

function readCardRef(ref: CardRef): { cardId: CardId; revision: number } {
  const cardId = ref.cardId;
  const revision = ref.revision;
  if (typeof cardId !== "string" || !isValidSegmentId(cardId) ||
      typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
    throw new RangeError("Invalid CardRef");
  }
  return { cardId, revision };
}

export function unwrapBridgeForScope<T extends object>(port: T, scope: RoutingScope): T {
  const origin = port instanceof SqliteCardRoutingTxBridge ? port : SCOPED_BRIDGE_ORIGIN.get(port);
  return origin ? (origin.forTxScope(scope) as unknown as T) : port;
}

type MessageCommand = Extract<CardCommand, { op: "withdraw_msg" | "reroute_msg" }>;

export function wakeCardInbox(coordinator: SqliteCoordinatorStore, taskId: string, cardSeq: number | bigint, now: number) {
  const current = coordinator.getCurrentAttempt(taskId);
  if (current?.status !== "running" || current.slotPhase !== "held" || !current.nodeId || !current.runEpoch) return;
  const { attemptId, nodeId, runEpoch } = current;
  coordinator.attempts.enqueueMailboxOnce({
    eventId: JSON.stringify(["attempt.wake", attemptId, runEpoch, "card_inbox", Number(cardSeq)]),
    direction: "outbound", taskId, nodeId, createdAt: now,
    payload: { kind: "attempt.wake", fence: { taskId, attemptId, nodeId, runEpoch }, reason: "card_inbox" },
  });
}

export class SqliteCardRoutingTxBridge implements CardCatalogPort, CardLifecycleTx, CardInboxTx {
  private readonly coordinator: SqliteCoordinatorStore;
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(private readonly options: SqliteCardRoutingTxBridgeOptions) {
    this.db = options.db;
    this.coordinator = new SqliteCoordinatorStore(this.db);
    this.now = options.now ?? Date.now;
    registerDbOwner(this, this.db);
  }

  private atomic<T>(fn: () => T extends PromiseLike<unknown> ? never : T): T {
    return this.db.isTransaction ? fn() : inImmediateTx<T>(this.db, fn);
  }

  private defaultKey(): string | undefined {
    return this.options.defaultScope ? makeScopeKey(this.options.defaultScope) : undefined;
  }

  forTxScope(scope: RoutingScope): CardLifecycleTx & CardInboxTx {
    const scopeKey = makeScopeKey(scope);
    const bridge = this;
    const scoped: CardLifecycleTx & CardInboxTx = {
      create: (cardId, draft, kind, operationSeq) =>
        bridge.createScoped(cardId, draft, kind, operationSeq, scopeKey),
      reopen: (target, operationSeq) =>
        bridge.reopenScoped(target, operationSeq, scopeKey),
      apply: (command, operationSeq) =>
        bridge.applyScoped(command, operationSeq, scopeKey),
      append: (target, input) =>
        bridge.appendScoped(target, input, scopeKey),
      withdrawQueued: command =>
        bridge.withdrawQueuedScoped(command, scopeKey),
      rerouteQueued: command =>
        bridge.rerouteQueuedScoped(command, scopeKey),
      moveQueuedForMerge: (source, target) =>
        bridge.moveQueuedForMergeScoped(source, target, scopeKey),
    };
    SCOPED_BRIDGE_ORIGIN.set(scoped, this);
    registerDbOwner(scoped, this.db);
    return scoped;
  }

  getVisible(scope: RoutingScope, id: CardId) {
    return this.getBySession(makeScopeKey(scope), id);
  }

  getBySession(sessionId: string, id: CardId) {
    const row = this.db.prepare(selectCard + " WHERE l.session_id=? AND c.card_id=?").get(sessionId, id);
    return row && projection(row);
  }

  listActive(scope: RoutingScope) {
    return this.db.prepare(selectCard + " WHERE l.session_id=? AND " + active + " ORDER BY c.card_id")
      .all(makeScopeKey(scope)).map(projection);
  }

  listActiveByTrigger(scope: RoutingScope, triggerId: string): readonly CardRouteProjection[] {
    return this.db.prepare(selectCard + ` WHERE l.session_id=? AND c.task_kind='inspection'
      AND c.static_inputs_ref=? AND ${active} ORDER BY c.card_id`)
      .all(makeScopeKey(scope), "wake:" + triggerId).map(projection);
  }

  listRecentHistory(scope: RoutingScope, sinceMs: number) {
    return this.db.prepare(selectCard + ` WHERE l.session_id=? AND ${archived}
      AND l.updated_at>=? ORDER BY l.updated_at DESC,c.card_id`).all(makeScopeKey(scope), sinceMs).map(projection);
  }

  createCardWithPaths(scope: RoutingScope, input: SeedCard): CardRouteProjection {
    return this.atomic(() => {
      this.insert(makeScopeKey(scope), input);
      return this.getVisible(scope, input.cardId)!;
    });
  }

  create(cardId: CardId, draft: CardDraft, kind: CardKind, operationSeq: number) {
    const scope = this.options.resolveScopeForSeq?.(operationSeq) ?? this.options.defaultScope;
    const key = scope ? makeScopeKey(scope) : "default";
    return this.createScoped(cardId, draft, kind, operationSeq, key);
  }

  private createScoped(cardId: CardId, draft: CardDraft, kind: CardKind, operationSeq: number, scopeKey: string) {
    const resolved = this.options.resolveScopeForSeq?.(operationSeq);
    if (resolved && makeScopeKey(resolved) !== scopeKey) throw new RangeError("Card creation scope mismatch");
    const cardNo = "T-" + cardId;
    let triggerId: string | undefined;
    if (kind === "inspection") {
      const wakeRow = this.db.prepare(
        "SELECT json_extract(payload_json, '$.wake.triggerId') AS trigger_id FROM ingress_inbox WHERE inbox_seq=? AND category='scheduled_wake'",
      ).get(operationSeq);
      if (typeof wakeRow?.trigger_id === "string" && wakeRow.trigger_id.trim()) {
        triggerId = wakeRow.trigger_id;
      }
    }
    return this.atomic(() => {
      this.insert(scopeKey, { ...draft, cardId, cardNo, kind, triggerId });
      return { cardId, cardNo, revision: 1 };
    });
  }

  private plan(cardId: string, kind: CardKind, triggerId?: string) {
    const source = this.options.managedPlan;
    if (source === undefined) return;
    return validatePlan(typeof source === "function" ? source({ cardId, kind, triggerId }) : source);
  }

  private publish(taskId: string, now: number, mergedInto?: string) {
    const { attempts } = this.coordinator;
    const skip = new Set([taskId]);
    if (mergedInto) skip.add(mergedInto);
    attempts.recomputeQueuePositions(now, this.options.queueAgingMs ?? DEFAULT_COORDINATOR_POLICY.queueAgingMs, skip);
    attempts.emitTaskUpdated(taskId, now);
    if (mergedInto && this.coordinator.getCurrentAttempt(mergedInto)) attempts.emitTaskUpdated(mergedInto, now);
  }

  private schedule(id: string, node: string, engine: string, model: string, now: number,
    baseOid: string, manifest?: string) {
    const attemptId = randomBytes(16).toString("hex");
    this.attempt(id, attemptId, node, engine, model, now);
    this.db.prepare(`INSERT INTO task_attempt_schedules
      (attempt_id,task_id,attempt_no,engine,workspace_ref,base_oid,status,slot_phase,created_at,updated_at)
      SELECT ?,task_id,(SELECT coalesce(max(attempt_no),0)+1 FROM task_attempt_schedules WHERE task_id=?),
        ?,workspace_ref,?,'queued','free',?,? FROM task_ledger WHERE task_id=?`)
      .run(attemptId, id, engine, baseOid, now, now, id);
    if (manifest !== undefined) {
      this.db.prepare(`INSERT INTO task_card_schedules(task_id,current_attempt_id,prefix_manifest_ref) VALUES(?,?,?)
        ON CONFLICT(task_id) DO UPDATE SET current_attempt_id=excluded.current_attempt_id,
          prefix_manifest_ref=excluded.prefix_manifest_ref`)
        .run(id, attemptId, manifest);
    } else {
      this.db.prepare("UPDATE task_card_schedules SET current_attempt_id=? WHERE task_id=?").run(attemptId, id);
    }
    this.db.prepare(`UPDATE task_ledger SET status='queued',node_id=?,engine=?,summary=NULL,artifact_refs_json='[]',
      active_attempt_id=NULL,run_fence=NULL,updated_at=max(updated_at,?) WHERE task_id=?`).run(node, engine, now, id);
    this.db.prepare("INSERT INTO task_queue(attempt_id,priority,enqueued_at) VALUES(?,0,?)").run(attemptId, now);
    return attemptId;
  }

  private applyPlan(cardId: string, plan: ManagedCardPlan) {
    this.db.prepare("UPDATE task_ledger SET workspace_ref=? WHERE task_id=?").run(plan.workspaceRef, cardId);
    const prefix = plan.prefix;
    this.db.prepare(`UPDATE task_cards SET preferred_model=?,static_prefix_hash=?,prompt_version=?,toolset_version=?,
      static_inputs_ref=CASE WHEN task_kind='inspection' AND static_inputs_ref LIKE 'wake:%'
        THEN static_inputs_ref ELSE ? END WHERE card_id=?`)
      .run(plan.model, prefix.staticPrefixHash, prefix.promptVersion, prefix.toolsetVersion, prefix.staticInputsRef, cardId);
  }

  private restart(row: Row, old: CoordinatorAttempt, node: string, engine: string, now: number) {
    const kind = row.task_kind === "inspection" ? "inspection" : "interactive";
    const ref = String(row.static_inputs_ref);
    const plan = this.plan(old.taskId, kind, kind === "inspection" && ref.startsWith("wake:") ? ref.slice(5) : undefined);
    if (plan) this.applyPlan(old.taskId, plan);
    this.schedule(old.taskId, node, engine, plan?.model ?? String(row.model ?? row.preferred_model), now,
      plan?.baseOid ?? old.baseOid, plan?.prefixManifestRef);
  }

  private unsafeBoundary(row: Row) {
    const id = String(row.card_id);
    return row.status === "running" || row.run_fence != null || !!this.db.prepare(`
      SELECT 1 FROM task_attempt_schedules s WHERE task_id=? AND slot_phase<>'free'
        AND NOT (slot_phase='draining' AND status IN ('cancelled','superseded') AND NOT EXISTS (
          SELECT 1 FROM worker_runs r WHERE r.attempt_id=s.attempt_id AND r.stop_reason IS NULL))
      UNION ALL SELECT 1 FROM approval_requests WHERE task_id=? AND phase IN ('started','uncertain')
      UNION ALL SELECT 1 FROM task_approval_bindings JOIN task_attempts USING(attempt_id)
        WHERE card_id=? AND state='executing'
      UNION ALL SELECT 1 FROM card_inbox WHERE card_id=? AND status='claimed' AND applying_at IS NOT NULL`)
      .get(id, id, id, id);
  }

  private clearBoundary(cardId: string, now: number) {
    const approvals = this.db.prepare(`SELECT DISTINCT attempt_id FROM approval_requests
      WHERE task_id=? AND phase IN ('pending','ready')`).all(cardId);
    for (const row of approvals) invalidateInTx(this.db, cardId, String(row.attempt_id), now);
    this.db.prepare(`UPDATE task_approval_bindings SET state='void' WHERE state IN ('pending','ready')
      AND attempt_id IN (SELECT attempt_id FROM task_attempts WHERE card_id=?)`).run(cardId);
    this.db.prepare(`UPDATE card_inbox SET status='queued',attempt_id=NULL,claim_epoch=0,lease_until=NULL,
      updated_at=max(updated_at,?) WHERE card_id=? AND status='claimed' AND applying_at IS NULL`).run(now, cardId);
    this.db.prepare("UPDATE task_ledger SET active_attempt_id=NULL,run_fence=NULL WHERE task_id=?").run(cardId);
  }

  private busy(id: string) {
    return !!this.db.prepare(`SELECT 1 FROM task_approval_bindings WHERE attempt_id=? AND state='executing'
      UNION ALL SELECT 1 FROM approval_requests WHERE attempt_id=? AND phase='started'`).get(id, id);
  }

  private retire(old: CoordinatorAttempt, status: "cancelled" | "superseded", now: number) {
    retireAttemptInTx(this.db, old, status, now);
    new SqliteCoordinatorCardInboxTx(this.db).revokeAttemptClaims(old);
    const { taskId, attemptId, nodeId, runEpoch } = old;
    if (nodeId && old.slotPhase !== "free") this.coordinator.attempts.emitStop({ taskId, attemptId, nodeId, runEpoch }, now);
    if (status === "cancelled") this.db.prepare(`UPDATE task_ledger SET status='cancelled',active_attempt_id=NULL,run_fence=NULL,
      updated_at=max(updated_at,?) WHERE task_id=?`).run(now, taskId);
  }

  takeoverUnmanagedCard(cardId: CardId, plan: ManagedCardPlan, nowMs?: TimestampMs):
    { cardId: CardId; attemptId: AttemptId; revision: number } {
    validatePlan(plan);
    return this.atomic(() => {
      const now = nowMs ?? this.now();
      const row = this.db.prepare(selectCard + " WHERE c.card_id=? AND l.status='queued'").get(cardId);
      if (!row || this.coordinator.getCurrentAttempt(cardId) || this.db.prepare(`
        SELECT 1 FROM card_inbox WHERE card_id=? AND status='claimed'
        UNION ALL SELECT 1 FROM approval_requests WHERE task_id=? AND phase IN ('pending','ready','started')
        UNION ALL SELECT 1 FROM task_approval_bindings JOIN task_attempts USING(attempt_id)
          WHERE card_id=? AND state IN ('pending','ready','executing')`).get(cardId, cardId, cardId)) {
        throw new RangeError("Card unavailable for takeover");
      }
      this.db.prepare(`UPDATE task_approval_bindings SET state='void' WHERE state='closed'
        AND attempt_id IN (SELECT attempt_id FROM task_attempts WHERE card_id=?)`).run(cardId);
      const revision = this.bump({ cardId, revision: Number(row.revision) }, this.defaultKey());
      this.db.prepare(`UPDATE task_attempts SET phase='superseded',updated_at=max(updated_at,?)
        WHERE card_id=? AND phase<>'superseded'`).run(now, cardId);
      this.applyPlan(cardId, plan);
      const attemptId = this.schedule(cardId, String(row.node_id), String(row.engine), plan.model, now,
        plan.baseOid, plan.prefixManifestRef);
      this.publish(cardId, now);
      return { cardId, attemptId, revision };
    });
  }

  private insert(key: string, input: SeedCard) {
    const { cardId, cardNo, title, brief, paths = [], kind = "interactive", triggerId, nowMs = this.now(),
      nodeId = this.options.defaultNodeId ?? "local", engine = this.options.defaultEngine ?? "pi" } = input;
    const plan = this.plan(cardId, kind, triggerId);
    const model = input.model ?? this.options.defaultModel ?? plan?.model ?? "default";
    const workspaceId = input.workspaceId ?? this.options.workspaceId ?? plan?.workspaceRef ?? "default";
    const staticInputsRef = kind === "inspection" && triggerId ? "wake:" + triggerId : plan?.prefix.staticInputsRef ?? "inputs-" + cardId;
    // The ledger retains the complete goal. Only the indexed routing preview is bounded.
    const { summary } = encodeMeta({ cardNo, title, brief });
    this.db.prepare(`INSERT INTO task_ledger(task_id,session_id,node_id,engine,status,goal,constraints_json,
      workspace_ref,memory_hints_json,created_at,updated_at) VALUES(?,?,?,?,'queued',?,'[]',?,'[]',?,?)`)
      .run(cardId, key, nodeId, engine, brief, workspaceId, nowMs, nowMs);
    this.db.prepare(`INSERT INTO task_cards(card_id,task_kind,expected_horizon,scope_summary,paths_json,
      acceptance_json,preferred_engine,preferred_model,static_prefix_hash,prompt_version,toolset_version,static_inputs_ref)
      VALUES(?,?,'short',?,?,'["complete"]',?,?,?,?,?,?)`)
      .run(cardId, kind, summary, JSON.stringify(paths), engine, model, plan?.prefix.staticPrefixHash ?? "0".repeat(64),
        plan?.prefix.promptVersion ?? "v1", plan?.prefix.toolsetVersion ?? "v1", staticInputsRef);
    if (plan) {
      this.schedule(cardId, nodeId, engine, model, nowMs, plan.baseOid, plan.prefixManifestRef);
      this.publish(cardId, nowMs);
      return;
    }
    this.attempt(cardId, 1, nodeId, engine, model, nowMs);
  }

  private attempt(id: string, revisionOrId: number | AttemptId, node: string, engine: string, model: string, now: number) {
    const legacy = typeof revisionOrId === "number";
    const attemptId = legacy ? randomUUID() : revisionOrId;
    const worktreeRef = legacy ? "wt-" + id + "-" + revisionOrId : "a-" + attemptId;
    this.db.prepare(`INSERT INTO task_attempts(attempt_id,card_id,card_revision,node_id,engine,model,
      worktree_ref,phase,prefix_json,created_at,updated_at)
      SELECT ?,card_id,revision,?,?,?,?, 'preparing',json_object('staticPrefixHash',static_prefix_hash,
        'promptVersion',prompt_version,'toolsetVersion',toolset_version,'staticInputsRef',static_inputs_ref),?,?
      FROM task_cards WHERE card_id=?`)
      .run(attemptId, node, engine, model, worktreeRef, now, now, id);
  }

  private find(ref: { cardId: CardId; revision: number }, scopeKey?: string) {
    if (scopeKey !== undefined) {
      return this.db.prepare(selectCard + " WHERE l.session_id=? AND c.card_id=? AND c.revision=?")
        .get(scopeKey, ref.cardId, ref.revision);
    }
    return this.db.prepare(selectCard + " WHERE c.card_id=? AND c.revision=?").get(ref.cardId, ref.revision);
  }

  private bump(ref: { cardId: CardId; revision: number }, scopeKey?: string) {
    const result = scopeKey !== undefined
      ? this.db.prepare(`UPDATE task_cards SET revision=revision+1
          WHERE card_id=? AND revision=? AND EXISTS (SELECT 1 FROM task_ledger WHERE task_id=card_id AND session_id=?)`)
        .run(ref.cardId, ref.revision, scopeKey)
      : this.db.prepare("UPDATE task_cards SET revision=revision+1 WHERE card_id=? AND revision=?")
        .run(ref.cardId, ref.revision);
    if (!result.changes) throw new RangeError("Stale card revision");
    return ref.revision + 1;
  }

  reopen(target: CardRef, operationSeq: number) {
    return this.reopenScoped(target, operationSeq, this.defaultKey());
  }

  private reopenScoped(rawTarget: CardRef, _operationSeq: number, scopeKey?: string, deferPublish = false) {
    const target = readCardRef(rawTarget);
    return this.atomic(() => {
      const row = this.find(target, scopeKey);
      if (!row) throw new RangeError("Unavailable card");
      const proj = projection(row);
      if (proj.state !== "archived" || proj.mergedInto !== undefined) throw new RangeError("Card is not archived");
      const meta = metadata(row);
      const now = this.now();
      if (this.unsafeBoundary(row)) throw new RangeError("Card is busy");
      this.clearBoundary(target.cardId, now);
      const revision = this.bump(target, scopeKey);
      const encoded = encodeMeta({ cardNo: meta.cardNo, title: meta.title, brief: meta.brief, legacySummary: meta.legacySummary });
      // Managed restart clears ledger.summary. Restore overflow verbatim only if it reads back as legacy text.
      const raw = encoded.overflowLegacy ?? (meta.legacySummary?.startsWith("{") ? undefined : meta.legacySummary);
      if (raw !== undefined && (raw.length > MAX_SUMMARY_LEN || metadata({ scope_summary: raw }).legacySummary !== raw)) {
        throw new RangeError("Cannot reopen card without losing legacy summary");
      }
      const nextSummary = raw ?? encoded.summary;
      this.db.prepare("UPDATE task_cards SET scope_summary=? WHERE card_id=?").run(nextSummary, target.cardId);
      this.db.prepare("UPDATE task_ledger SET status='queued',updated_at=max(updated_at,?) WHERE task_id=?")
        .run(now, target.cardId);
      this.db.prepare("UPDATE task_attempts SET phase='superseded',updated_at=max(updated_at,?) WHERE card_id=? AND phase<>'superseded'")
        .run(now, target.cardId);
      const old = this.coordinator.getCurrentAttempt(target.cardId);
      if (old) {
        this.restart(row, old, String(row.node_id), String(row.engine), now);
        if (!deferPublish) this.publish(target.cardId, now);
      } else this.attempt(target.cardId, revision, String(row.node_id), String(row.engine),
        String(row.model ?? row.preferred_model), now);
      return { cardId: target.cardId, cardNo: meta.cardNo, revision };
    });
  }

  apply(command: LifecycleCommand, operationSeq: number): LifecycleApplyResult {
    return this.applyScoped(command, operationSeq, this.defaultKey());
  }

  private applyScoped(command: LifecycleCommand, operationSeq: number, scopeKey?: string): LifecycleApplyResult {
    return this.atomic<LifecycleApplyResult>(() => {
      const cardId = command.cardId;
      const expectedRevision = command.expectedRevision;
      const source = { cardId, revision: expectedRevision };
      const row = this.find(source, scopeKey);
      if (!row) return { ok: false, code: "stale_revision", message: "Card revision mismatch" };
      const now = this.now();
      const old = this.coordinator.getCurrentAttempt(cardId);
      const current = projection(row);
      if (current.state === "archived" || current.mergedInto !== undefined || (old && (this.busy(old.attemptId) ||
          ((command.op === "archive" || command.op === "merge_cards") && old.slotPhase !== "free")))) {
        return { ok: false, code: "card_busy", message: "Card is busy or terminal" };
      }
      if (command.op === "stop") {
        if (old) {
          if (old.attemptId !== command.expectedAttemptId) {
            return { ok: false, code: "stale_attempt", message: "Attempt mismatch" };
          }
          if (this.options.deferStopConfirmation) {
            const { attemptId, nodeId, runEpoch } = old;
            if (!nodeId || !runEpoch || !this.db.prepare(`UPDATE task_attempt_schedules
                SET slot_phase='draining',lease_until=NULL,hot_until=NULL,updated_at=max(updated_at,?)
                WHERE task_id=? AND attempt_id=? AND node_id=? AND run_epoch=?
                AND slot_phase IN ('starting','held') AND status IN ('running','waiting_approval')`)
                .run(now, cardId, attemptId, nodeId, runEpoch).changes) {
              return { ok: false, code: "card_busy", message: "Attempt is not active" };
            }
            invalidateInTx(this.db, cardId, attemptId, now);
            this.db.prepare("UPDATE task_approval_bindings SET state='void' WHERE attempt_id=? AND state IN ('pending','ready')")
              .run(attemptId);
            this.db.prepare("UPDATE task_ledger SET run_fence=NULL,updated_at=max(updated_at,?) WHERE task_id=?")
              .run(now, cardId);
            this.coordinator.attempts.emitStop({ taskId: cardId, attemptId, nodeId, runEpoch }, now, "user");
          } else this.retire(old, "cancelled", now);
          const revision = this.bump(source, scopeKey);
          this.publish(cardId, now);
          return { state: "accepted", revision };
        }
        if (row.attempt_id !== command.expectedAttemptId) {
          return { ok: false, code: "stale_attempt", message: "Attempt mismatch" };
        }
        const stopped = this.db.prepare(`UPDATE task_attempts SET phase='closed',updated_at=max(updated_at,?)
          WHERE card_id=? AND attempt_id=? AND phase IN ('preparing','ready')`)
          .run(now, cardId, command.expectedAttemptId);
        if (!stopped.changes) return { ok: false, code: "stale_attempt", message: "Attempt mismatch" };
        const revision = this.bump(source, scopeKey);
        this.db.prepare("UPDATE task_ledger SET updated_at=max(updated_at,?) WHERE task_id=?").run(now, cardId);
        return { state: "accepted", revision };
      }
      if (command.op === "archive" || command.op === "merge_cards") {
        if (this.unsafeBoundary(row)) {
          return { ok: false, code: "card_busy", message: "Card is busy" };
        }
        let mergedInto: string | undefined;
        let targetRevision: number | undefined;
        if (command.op === "merge_cards") {
          const targetRef = readCardRef(command.target);
          const target = this.find(targetRef, scopeKey);
          mergedInto = targetRef.cardId;
          // Keep the merge destination exact. Reject an unrepresentable link before touching either revision.
          if (!fitsMergeLink(mergedInto) || !target || target.session_id !== row.session_id || mergedInto === cardId ||
              projection(target).mergedInto || (projection(target).state === "archived" && !command.reopenTarget)) {
            return { ok: false, code: "target_unavailable", message: "Unavailable merge target" };
          }
          if (command.reopenTarget && projection(target).state === "archived") {
            targetRevision = this.reopenScoped(targetRef, operationSeq, scopeKey, !!old).revision;
          } else {
            targetRevision = this.bump(targetRef, scopeKey);
            this.db.prepare(`UPDATE task_attempts SET card_revision=?,updated_at=max(updated_at,?)
              WHERE card_id=? AND phase IN ('preparing','ready')`).run(targetRevision, now, mergedInto);
          }
        }
        const revision = this.bump(source, scopeKey);
        if (old) this.retire(old, "cancelled", now);
        this.clearBoundary(cardId, now);
        const meta = metadata(row);
        const encoded = encodeMeta({
          cardNo: meta.cardNo, title: meta.title, brief: meta.brief,
          ...(mergedInto === undefined ? {} : { mergedInto }),
          closedAt: now,
          ...(meta.legacySummary === undefined ? {} : { legacySummary: meta.legacySummary }),
        });
        this.db.prepare("UPDATE task_cards SET scope_summary=? WHERE card_id=?").run(encoded.summary, cardId);
        if (encoded.overflowLegacy !== undefined) {
          if (row.ledger_summary != null && row.ledger_summary !== encoded.overflowLegacy) {
            throw new RangeError("Cannot archive card without losing legacy summary");
          }
          this.db.prepare("UPDATE task_ledger SET status='cancelled',summary=COALESCE(summary,?),updated_at=max(updated_at,?) WHERE task_id=?")
            .run(encoded.overflowLegacy, now, cardId);
        } else {
          this.db.prepare("UPDATE task_ledger SET status='cancelled',updated_at=max(updated_at,?) WHERE task_id=?")
            .run(now, cardId);
        }
        this.db.prepare(`UPDATE task_attempts SET phase='closed',updated_at=max(updated_at,?)
          WHERE card_id=? AND phase IN ('preparing','ready')`).run(now, cardId);
        if (old) this.publish(cardId, now, mergedInto);
        return { state: "applied", revision: targetRevision ?? revision };
      }
      const currentNode = String(row.attempt_node ?? row.node_id);
      const currentEngine = String(row.attempt_engine ?? row.engine);
      const node = command.op === "reassign" ? command.nodeId : currentNode;
      const engine = command.engine ?? currentEngine;
      if (command.op === "reassign" && currentNode === node && currentEngine === engine) {
        return { state: "applied", revision: expectedRevision };
      }
      if (old) {
        const revision = this.bump(source, scopeKey);
        this.retire(old, "superseded", now);
        this.restart(row, old, node, engine, now);
        this.publish(cardId, now);
        return { state: "accepted", revision };
      }
      const id = row.attempt_id ?? null;
      if ((row.active_attempt_id != null && row.active_attempt_id !== id) ||
          (row.run_fence != null && !row.active_attempt_id) || row.status === "running" ||
          this.db.prepare(`SELECT 1 FROM approval_requests WHERE task_id=? AND
            (phase IN ('started','uncertain') OR (phase IN ('pending','ready') AND attempt_id IS NOT ?))
          UNION ALL SELECT 1 FROM task_approval_bindings JOIN task_attempts USING(attempt_id)
            WHERE card_id=? AND (state='executing' OR (state IN ('pending','ready') AND attempt_id IS NOT ?))
          UNION ALL SELECT 1 FROM card_inbox WHERE card_id=? AND status='claimed'
            AND (applying_at IS NOT NULL OR attempt_id IS NOT ?)`).get(cardId, id, cardId, id, cardId, id)) {
        return { ok: false, code: "card_busy", message: "Unsafe attempt switch" };
      }
      const revision = this.bump(source, scopeKey);
      if (typeof id === "string") {
        invalidateInTx(this.db, cardId, id, now);
        this.db.prepare("UPDATE task_approval_bindings SET state='void' WHERE attempt_id=? AND state IN ('pending','ready')").run(id);
        this.db.prepare(`UPDATE card_inbox SET status='queued',attempt_id=NULL,claim_epoch=0,lease_until=NULL,
          updated_at=max(updated_at,?) WHERE card_id=? AND attempt_id=? AND status='claimed'`).run(now,cardId,id);
      }
      this.db.prepare(`UPDATE task_attempts SET phase='superseded',updated_at=max(updated_at,?)
        WHERE card_id=? AND phase<>'superseded'`).run(now, cardId);
      this.attempt(cardId, revision, node, engine, String(row.model ?? row.preferred_model), now);
      this.db.prepare("UPDATE task_ledger SET active_attempt_id=NULL,run_fence=NULL,status='queued',node_id=?,engine=?,updated_at=max(updated_at,?) WHERE task_id=?")
        .run(node, engine, now, cardId);
      return { state: "accepted", revision };
    });
  }

  append(target: CardRef, input: CardInput) {
    return this.appendScoped(target, input, this.defaultKey());
  }

  private appendScoped(rawTarget: CardRef, input: CardInput, scopeKey?: string) {
    return this.atomic(() => this.appendInTx(rawTarget, input, scopeKey));
  }

  private appendInTx(rawTarget: CardRef, input: CardInput, scopeKey?: string) {
    const target = readCardRef(rawTarget);
    const guidance = input.kind === "prompt" ? input.envelope.text : input.wake.eventSummary;
    const now = this.now();
    const result = scopeKey !== undefined
      ? this.db.prepare(`INSERT INTO card_inbox(ingress_seq,card_id,parent_seq,mode,guidance,status,created_at,updated_at)
          SELECT ?,c.card_id,NULL,'direct',?,'queued',?,? FROM task_cards c JOIN task_ledger l ON c.card_id=l.task_id
          WHERE l.session_id=? AND c.card_id=? AND c.revision=? AND ${active}`)
        .run(input.originSeq, guidance, now, now, scopeKey, target.cardId, target.revision)
      : this.db.prepare(`INSERT INTO card_inbox(ingress_seq,card_id,parent_seq,mode,guidance,status,created_at,updated_at)
          SELECT ?,c.card_id,NULL,'direct',?,'queued',?,? FROM task_cards c JOIN task_ledger l ON c.card_id=l.task_id
          WHERE c.card_id=? AND c.revision=? AND ${active}`)
        .run(input.originSeq, guidance, now, now, target.cardId, target.revision);
    if (!result.changes) throw new RangeError("Unavailable delivery target");
    wakeCardInbox(this.coordinator, target.cardId, result.lastInsertRowid, now);
    return { cardId: target.cardId, originSeq: input.originSeq, messageRevision: 1 };
  }

  private latest(command: MessageCommand, scopeKey?: string) {
    const row = this.db.prepare(`WITH RECURSIVE chain(card_seq,parent_seq,depth) AS (
      SELECT card_seq,parent_seq,1 FROM card_inbox WHERE card_seq=(
        SELECT max(card_seq) FROM card_inbox WHERE ingress_seq=?)
      UNION ALL SELECT i.card_seq,i.parent_seq,depth+1 FROM card_inbox i JOIN chain c
        ON i.card_seq=c.parent_seq AND i.card_seq<c.card_seq)
      SELECT i.*, l.session_id, (SELECT max(depth) FROM chain) AS rev FROM card_inbox i
      JOIN chain c USING(card_seq) JOIN task_ledger l ON l.task_id=i.card_id WHERE depth=1`).get(command.originSeq);
    if (!row || (scopeKey !== undefined && row.session_id !== scopeKey)) return "not_found";
    if (row.card_id !== command.cardId) {
      // Check if an earlier revision belonged to this card within the same scope (rerouted).
      const owned = this.db.prepare(`SELECT 1 FROM card_inbox i JOIN task_ledger l ON l.task_id=i.card_id
        WHERE i.ingress_seq=? AND i.card_id=?` + (scopeKey !== undefined ? " AND l.session_id=?" : ""))
        .get(...(scopeKey !== undefined ? [command.originSeq, command.cardId, scopeKey] : [command.originSeq, command.cardId]));
      return owned ? "stale_message_revision" : "not_found";
    }
    if (row.rev !== command.expectedMessageRevision) return "stale_message_revision";
    if (row.status === "withdrawn") return "already_withdrawn";
    if (row.status !== "queued") return "too_late";
    return row;
  }

  withdrawQueued(command: Extract<MessageCommand, { op: "withdraw_msg" }>): WithdrawTxResult {
    return this.withdrawQueuedScoped(command, this.defaultKey());
  }

  private withdrawQueuedScoped(command: Extract<MessageCommand, { op: "withdraw_msg" }>, scopeKey?: string): WithdrawTxResult {
    const sourceRef = { cardId: command.cardId, revision: command.expectedRevision };
    return this.atomic<WithdrawTxResult>(() => {
      const source = this.find(sourceRef, scopeKey);
      if (!source) return { ok: false, code: "not_found" };
      const row = this.latest(command, scopeKey);
      if (typeof row === "string") return { ok: false, code: row };
      const updated = this.db.prepare(`UPDATE card_inbox SET status='withdrawn',withdraw_reason='user',updated_at=max(updated_at,?)
        WHERE card_seq=? AND card_id=? AND status='queued'`)
        .run(this.now(), Number(row.card_seq), String(source.card_id));
      if (!updated.changes) return { ok: false, code: "too_late" };
      return { ok: true };
    });
  }

  private move(seq: number, id: string) {
    const now = this.now();
    const updated = this.db.prepare(`UPDATE card_inbox SET status='rerouted',rerouted_to_card_id=?,updated_at=max(updated_at,?)
      WHERE card_seq=? AND status='queued'`).run(id, now, seq);
    if (!updated.changes) throw new RangeError("Message no longer queued");
    const moved = this.db.prepare(`INSERT INTO card_inbox(ingress_seq,card_id,parent_seq,mode,guidance,status,created_at,updated_at)
      SELECT ingress_seq,?,card_seq,mode,guidance,'queued',updated_at,updated_at FROM card_inbox WHERE card_seq=?`).run(id, seq);
    wakeCardInbox(this.coordinator, id, moved.lastInsertRowid, now);
  }

  rerouteQueued(command: Extract<MessageCommand, { op: "reroute_msg" }>): RerouteTxResult {
    return this.rerouteQueuedScoped(command, this.defaultKey());
  }

  private rerouteQueuedScoped(command: Extract<MessageCommand, { op: "reroute_msg" }>, scopeKey?: string): RerouteTxResult {
    const sourceRef = { cardId: command.cardId, revision: command.expectedRevision };
    const targetRef = readCardRef(command.target);
    return this.atomic<RerouteTxResult>(() => {
      const source = this.find(sourceRef, scopeKey);
      const target = this.find(targetRef, scopeKey);
      if (!source || !target || target.session_id !== source.session_id || sourceRef.cardId === targetRef.cardId ||
          projection(target).state === "archived") return { ok: false, code: "target_unavailable" };
      const row = this.latest(command, scopeKey);
      if (typeof row === "string") return { ok: false, code: row };
      this.move(Number(row.card_seq), String(target.card_id));
      return { ok: true, delivery: { cardId: String(target.card_id), originSeq: command.originSeq,
        messageRevision: command.expectedMessageRevision + 1 } };
    });
  }

  moveQueuedForMerge(source: CardRef, target: CardRef) {
    return this.moveQueuedForMergeScoped(source, target, this.defaultKey());
  }

  private moveQueuedForMergeScoped(rawSource: CardRef, rawTarget: CardRef, scopeKey?: string) {
    const source = readCardRef(rawSource);
    const target = readCardRef(rawTarget);
    return this.atomic(() => {
      const from = this.find(source, scopeKey);
      const to = this.find(target, scopeKey);
      if (!from || !to || from.session_id !== to.session_id || from.card_id === to.card_id) {
        throw new RangeError("Invalid merge");
      }
      const fromId = String(from.card_id);
      const toId = String(to.card_id);
      const rows = this.db.prepare("SELECT card_seq FROM card_inbox WHERE card_id=? AND status='queued' ORDER BY card_seq")
        .all(fromId);
      for (const row of rows) this.move(Number(row.card_seq), toId);
      return rows.length;
    });
  }
}
