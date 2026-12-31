import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import {
  assertValidTaskTransition, isValidSegmentId, validateAttemptArtifactRefs,
  validateEngineModel, validateStaticPrefixSpec, validateTaskCardSpec, validateWorkerReceipt,
  type ArtifactUri, type AttemptId, type AttemptReceipt, type CardId, type NodeId,
  type SessionId, type TaskAttempt, type TaskCard, type TaskCardDigest, type TaskCardSpec,
  type TaskId, type TaskStatus, type TimestampMs, type ValidationResult, type WorkerEngine,
  type WorkerReceipt,
} from "@holt/contracts";
import { checkTimestamp, parseJson, selectColumns, sqliteText } from "./sqlite.js";
import { decodeTaskRecord } from "./task-ledger-store.js";
import { inImmediateTx, registerDbOwner } from "./transaction.js";

interface AttemptInput {
  readonly cardId: CardId;
  readonly expectedRevision: number;
  readonly nodeId: NodeId;
  readonly engine: WorkerEngine;
  readonly model: string;
  readonly worktreeRef: string;
  readonly nowMs: TimestampMs;
}

export interface CreateInitialAttemptInput extends AttemptInput {
  readonly attemptId: AttemptId;
}

export interface SwitchAttemptInput extends AttemptInput {
  readonly oldAttemptId: AttemptId;
  readonly newAttemptId: AttemptId;
  readonly updatedSpec?: Partial<Pick<TaskCardSpec,
    "scopeSummary" | "paths" | "acceptanceCriteria" | "preferred" | "fallbacks" | "prefix">>;
}

type Row = Record<string, SQLOutputValue>;
type Result = { readonly card: TaskCard; readonly attempt: TaskAttempt };
type Patch = { readonly summary?: string; readonly artifactRefs?: readonly ArtifactUri[] };

function valid<T>(result: ValidationResult<T>): T {
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.value;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !isValidSegmentId(value)) throw new Error("Invalid segment ID");
  return value;
}

function checkTime(time: number) {
  checkTimestamp(time);
  if (!Number.isSafeInteger(time)) throw new RangeError("Expected integer milliseconds");
}

function checkInput(input: AttemptInput) {
  id(input.cardId);
  id(input.nodeId);
  checkTime(input.nowMs);
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new RangeError("Invalid expectedRevision");
  }
  valid(validateEngineModel(input));
  if (!sqliteText(input.worktreeRef).trim()) throw new Error("Invalid worktreeRef");
}

function metadata(spec: TaskCardSpec) {
  return [
    spec.scopeSummary, JSON.stringify(spec.paths), JSON.stringify(spec.acceptanceCriteria),
    spec.preferred.engine, spec.preferred.model, JSON.stringify(spec.fallbacks),
    spec.prefix.staticPrefixHash, spec.prefix.promptVersion, spec.prefix.toolsetVersion,
    spec.prefix.staticInputsRef,
  ];
}

const cardsQuery = `
  SELECT c.*, l.*, a.attempt_id, a.artifact_refs_json AS attempt_refs, a.node_id AS attempt_node
  FROM task_cards c
  JOIN (SELECT ${selectColumns("task_ledger")} FROM task_ledger) l ON l.task_id = c.card_id
  LEFT JOIN task_attempts a ON a.card_id = c.card_id AND a.phase <> 'superseded'`;

function decodeCard(row: Row): TaskCard {
  const ledger = decodeTaskRecord(row);
  const spec = valid(validateTaskCardSpec({
    taskKind: row.task_kind, expectedHorizon: row.expected_horizon, scopeSummary: row.scope_summary,
    paths: parseJson(row.paths_json, "paths_json"),
    acceptanceCriteria: parseJson(row.acceptance_json, "acceptance_json"),
    preferred: { engine: row.preferred_engine, model: row.preferred_model },
    fallbacks: parseJson(row.fallbacks_json, "fallbacks_json"),
    prefix: {
      staticPrefixHash: row.static_prefix_hash, promptVersion: row.prompt_version,
      toolsetVersion: row.toolset_version, staticInputsRef: row.static_inputs_ref,
    },
  }));
  return {
    ...spec, cardId: ledger.taskId, sessionId: ledger.sessionId, revision: row.revision as number,
    status: ledger.status, goal: ledger.goal, constraints: ledger.constraints,
    workspaceRef: ledger.workspaceRef, createdAt: ledger.createdAt, updatedAt: ledger.updatedAt,
    ...(row.attempt_id === null ? { artifactRefs: ledger.artifactRefs } : {
      activeAttemptId: id(row.attempt_id),
      artifactRefs: valid(validateAttemptArtifactRefs(
        parseJson(row.attempt_refs, "attempt_refs"), ledger.taskId, id(row.attempt_node))),
    }),
  };
}

function decodeAttempt(row: Row): TaskAttempt {
  const cardId = id(row.card_id);
  const nodeId = id(row.node_id);
  checkTimestamp(row.created_at);
  checkTimestamp(row.updated_at);
  return {
    attemptId: id(row.attempt_id), cardId, nodeId, cardRevision: row.card_revision as number,
    ...valid(validateEngineModel(row)), worktreeRef: row.worktree_ref as string,
    phase: row.phase as TaskAttempt["phase"],
    prefix: valid(validateStaticPrefixSpec(parseJson(row.prefix_json, "prefix_json"))),
    artifactRefs: valid(validateAttemptArtifactRefs(
      parseJson(row.artifact_refs_json, "artifact_refs_json"), cardId, nodeId)),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export class SqliteTaskCardStore {
  constructor(private readonly db: DatabaseSync) {
    registerDbOwner(this, db);
  }

  get(cardId: CardId): TaskCard | undefined {
    const row = this.db.prepare(cardsQuery + " WHERE c.card_id = ?").get(id(cardId));
    return row && decodeCard(row);
  }

  private requireCard(cardId: CardId): TaskCard {
    const card = this.get(cardId);
    if (!card) throw new Error(`Card not found: ${cardId}`);
    return card;
  }

  listBySession(sessionId: SessionId): readonly TaskCard[] {
    return this.db.prepare(cardsQuery + `
      WHERE l.session_id = ? ORDER BY l.updated_at DESC, c.card_id ASC
    `).all(sqliteText(sessionId)).map(decodeCard);
  }

  listActiveBySession(sessionId: SessionId): readonly TaskCardDigest[] {
    return this.db.prepare(cardsQuery + `
      WHERE l.session_id = ? AND l.status IN ('queued','running','waiting_approval')
      ORDER BY l.updated_at DESC, c.card_id ASC
    `).all(sqliteText(sessionId)).map(row => {
      const { cardId, sessionId, status, scopeSummary, paths } = decodeCard(row);
      return Object.freeze({ cardId, sessionId, status, scopeSummary, paths: Object.freeze(paths) });
    });
  }

  adoptLegacyTask(taskId: TaskId, spec: TaskCardSpec, nowMs: TimestampMs): TaskCard {
    id(taskId);
    checkTime(nowMs);
    const snapshot = valid(validateTaskCardSpec(spec));
    return inImmediateTx(this.db, () => {
      const task = this.db.prepare("SELECT status FROM task_ledger WHERE task_id = ?").get(taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      if (this.get(taskId)) throw new Error(`Task already managed: ${taskId}`);
      if (!["queued", "running", "waiting_approval"].includes(String(task.status))) {
        throw new Error("Cannot adopt a terminal task");
      }
      this.db.prepare(`
        INSERT INTO task_cards (card_id, revision, task_kind, expected_horizon, scope_summary,
          paths_json, acceptance_json, preferred_engine, preferred_model, fallbacks_json,
          static_prefix_hash, prompt_version, toolset_version, static_inputs_ref)
        VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(taskId, snapshot.taskKind, snapshot.expectedHorizon, ...metadata(snapshot));
      return this.requireCard(taskId);
    });
  }

  getAttempt(attemptId: AttemptId): TaskAttempt | undefined {
    const row = this.db.prepare("SELECT * FROM task_attempts WHERE attempt_id = ?").get(id(attemptId));
    return row && decodeAttempt(row);
  }

  getCurrentAttempt(cardId: CardId): TaskAttempt | undefined {
    const row = this.db.prepare(`
      SELECT * FROM task_attempts WHERE card_id = ? AND phase <> 'superseded'
    `).get(id(cardId));
    return row && decodeAttempt(row);
  }

  listAttempts(cardId: CardId): readonly TaskAttempt[] {
    return this.db.prepare(`
      SELECT * FROM task_attempts WHERE card_id = ? ORDER BY created_at ASC, attempt_id ASC
    `).all(id(cardId)).map(decodeAttempt);
  }

  private insertAttempt(input: AttemptInput, attemptId: AttemptId, card: TaskCard): TaskAttempt {
    const { cardId, nodeId, engine, model, worktreeRef, nowMs } = input;
    const row = this.db.prepare(`
      INSERT INTO task_attempts (attempt_id, card_id, card_revision, node_id, engine, model,
        worktree_ref, phase, prefix_json, artifact_refs_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'preparing', ?, '[]', ?, ?) RETURNING *
    `).get(attemptId, cardId, card.revision, nodeId, engine, model, worktreeRef,
      JSON.stringify(card.prefix), nowMs, nowMs);
    if (!row) throw new Error("Attempt insert failed");
    // Preserve legacy refs on initial assignment only if their owner stays the same.
    this.db.prepare(`
      UPDATE task_ledger SET node_id = ?, engine = ?,
        artifact_refs_json = CASE WHEN ? AND node_id = ? THEN artifact_refs_json ELSE '[]' END,
        updated_at = MAX(updated_at, ?) WHERE task_id = ?
    `).run(nodeId, engine, Number(card.revision === 1), nodeId, nowMs, cardId);
    this.db.prepare("UPDATE route_entries SET node_id = ?, engine = ? WHERE active_task_id = ?")
      .run(nodeId, engine, cardId);
    return decodeAttempt(row);
  }

  createInitialAttempt(input: CreateInitialAttemptInput): TaskAttempt {
    checkInput(input);
    id(input.attemptId);
    return inImmediateTx(this.db, () => {
      const card = this.requireCard(input.cardId);
      if (card.revision !== input.expectedRevision) throw new Error("Card revision conflict");
      if (card.status !== "queued" && card.status !== "running" && card.status !== "waiting_approval") {
        throw new Error("Invalid task status");
      }
      if (card.activeAttemptId) throw new Error("Current attempt already exists");
      return this.insertAttempt(input, input.attemptId, card);
    });
  }

  markAttemptReady(cardId: CardId, attemptId: AttemptId, nowMs: TimestampMs): TaskAttempt {
    checkTime(nowMs);
    return inImmediateTx(this.db, () => {
      const row = this.db.prepare(`
        UPDATE task_attempts SET phase = 'ready',
          updated_at = CASE WHEN ? >= updated_at THEN ? ELSE updated_at END
        WHERE card_id = ? AND attempt_id = ? AND phase = 'preparing' RETURNING *
      `).get(nowMs, nowMs, id(cardId), id(attemptId));
      if (!row) throw new Error("Attempt is not preparing");
      return decodeAttempt(row);
    });
  }

  switchAttempt(input: SwitchAttemptInput): Result {
    checkInput(input);
    const { cardId, oldAttemptId, newAttemptId, expectedRevision, updatedSpec, nowMs } = input;
    id(oldAttemptId);
    id(newAttemptId);
    return inImmediateTx(this.db, () => {
      const next = this.db.prepare(`
        UPDATE task_cards SET revision = revision + 1
        WHERE card_id = ? AND revision = ? AND revision < 9007199254740991
          AND EXISTS (SELECT 1 FROM task_ledger WHERE task_id = ? AND status IN ('queued','running'))
          AND NOT EXISTS (SELECT 1 FROM card_inbox WHERE card_id = ? AND status = 'claimed')
        RETURNING revision
      `).get(cardId, expectedRevision, cardId, cardId);
      if (!next) throw new Error("Switch conflict: card revision, task status or claimed inbox message");
      const old = this.db.prepare(`
        UPDATE task_attempts SET phase = 'superseded',
          updated_at = CASE WHEN ? >= updated_at THEN ? ELSE updated_at END
        WHERE card_id = ? AND attempt_id = ? AND phase IN ('preparing','ready')
        RETURNING attempt_id
      `).get(nowMs, nowMs, cardId, oldAttemptId);
      if (!old) throw new Error("Switch conflict: old attempt is not active");
      if (updatedSpec !== undefined) {
        const card = this.requireCard(cardId);
        const spec = valid(validateTaskCardSpec({ ...card, ...updatedSpec }));
        this.db.prepare(`
          UPDATE task_cards SET scope_summary = ?, paths_json = ?, acceptance_json = ?,
            preferred_engine = ?, preferred_model = ?, fallbacks_json = ?, static_prefix_hash = ?,
            prompt_version = ?, toolset_version = ?, static_inputs_ref = ? WHERE card_id = ?
        `).run(...metadata(spec), cardId);
      }
      const attempt = this.insertAttempt(input, newAttemptId, this.requireCard(cardId));
      return { card: this.requireCard(cardId), attempt };
    });
  }

  recordAttemptReceipt(cardId: CardId, attemptReceipt: AttemptReceipt, nowMs: TimestampMs): Result {
    const { attemptId, receipt } = attemptReceipt;
    const worker = valid(validateWorkerReceipt(receipt));
    if (worker.taskId !== cardId) throw new Error("Receipt taskId mismatch");
    const status = worker.status === "need_approval" ? "waiting_approval" :
      worker.status === "blocked" ? "running" : worker.status;
    return this.applyTransition(cardId, attemptId, status, nowMs, {}, worker);
  }

  transitionManagedTask(cardId: CardId, attemptId: AttemptId, toStatus: TaskStatus,
    nowMs: TimestampMs, patch: Patch = {}): TaskCard {
    return this.applyTransition(cardId, attemptId, toStatus, nowMs, patch).card;
  }

  private applyTransition(cardId: CardId, attemptId: AttemptId,
    status: TaskStatus, nowMs: TimestampMs, patch: Patch, worker?: WorkerReceipt): Result {
    id(cardId);
    id(attemptId);
    checkTime(nowMs);
    const { summary, artifactRefs } = worker ?? patch;
    if (summary !== undefined && !sqliteText(summary).trim()) throw new Error("Invalid summary");
    return inImmediateTx(this.db, () => {
      const current = this.getCurrentAttempt(cardId);
      if (!current || current.attemptId !== attemptId ||
          (current.phase !== "preparing" && current.phase !== "ready")) {
        throw new Error("Attempt is missing, superseded or closed");
      }
      const ledger = this.db.prepare("SELECT node_id, engine FROM task_ledger WHERE task_id = ?").get(cardId);
      if (!ledger || ledger.node_id !== current.nodeId || ledger.engine !== current.engine) {
        throw new Error("Ledger nodeId or engine mismatch");
      }
      if (worker && (worker.nodeId !== current.nodeId || worker.engine !== current.engine)) {
        throw new Error("Receipt nodeId or engine mismatch");
      }
      const refs = artifactRefs === undefined ? current.artifactRefs :
        valid(validateAttemptArtifactRefs(artifactRefs, cardId, current.nodeId));
      const card = this.requireCard(cardId);
      if (worker?.status === "blocked") {
        if (card.status !== "running") throw new Error("Blocked receipt requires a running task");
      } else {
        assertValidTaskTransition(card.status, status);
      }
      if (status === "done" && this.db.prepare(`
        SELECT 1 FROM card_inbox WHERE card_id = ? AND status IN ('queued','claimed')
      `).get(cardId)) throw new Error("Cannot finish with open inbox messages");
      if (status === "cancelled") {
        if (this.db.prepare(`
          SELECT 1 FROM card_inbox WHERE card_id = ? AND status = 'claimed' AND applying_at IS NOT NULL
        `).get(cardId)) throw new Error("Cannot cancel while applying an inbox message");
        this.db.prepare(`
          UPDATE card_inbox SET status = 'withdrawn', withdraw_reason = 'task_cancelled',
            updated_at = MAX(updated_at, ?) WHERE card_id = ? AND status = 'queued'
        `).run(nowMs, cardId);
      }
      const terminal = status === "done" || status === "failed" || status === "cancelled";
      const json = JSON.stringify(refs);
      const row = this.db.prepare(`
        UPDATE task_attempts SET phase = ?, artifact_refs_json = ?, updated_at = MAX(updated_at, ?)
        WHERE card_id = ? AND attempt_id = ? AND phase IN ('preparing','ready') RETURNING *
      `).get(terminal ? "closed" : current.phase, json, nowMs, cardId, attemptId);
      if (!row) throw new Error("Attempt conflict");
      this.db.prepare(`
        UPDATE task_ledger SET status = ?, summary = COALESCE(?, summary),
          artifact_refs_json = ?, updated_at = MAX(updated_at, ?) WHERE task_id = ?
      `).run(status, summary ?? null, json, nowMs, cardId);
      return { card: this.requireCard(cardId), attempt: decodeAttempt(row) };
    });
  }
}
