import { randomUUID } from "node:crypto";
import { isValidSegmentId, type TriggerRecord, type TriggerRunRecord, type TriggerRunView,
  type TriggerWrite } from "@holt/contracts";
import { computeInitialNextFireAt, parseCron } from "@holt/trigger-scheduler";
import { check, fail } from "./errors.js";
import type { Command } from "./http-router.js";
import type { CommandContext, ControlPlaneOptions, Principal, TriggerAccess } from "./ports.js";

type TriggerCommand = Extract<Command, { op: `trigger${string}` }>;
type Store = ControlPlaneOptions["store"];

function authorize(access: TriggerAccess, actor: Principal, operation: "read" | "write", record: TriggerRecord) {
  const { spaceId, principalId } = record.policy.scope;
  if (spaceId !== access.spaceId || principalId !== actor.principalId) fail("NOT_FOUND");
  if (!access.authorize(actor, operation, record.scriptGateCommand)) fail("FORBIDDEN");
  if (operation === "write" && record.policy.mode === "inspection" &&
      !access.canCreateInspectionCard?.(actor)) fail("FORBIDDEN");
}

export function authorizeTriggerReplay(options: ControlPlaneOptions, actor: Principal, saved: TriggerRecord) {
  const access = options.triggerAccess ?? fail("UNAVAILABLE");
  const current = options.store.triggers.get(saved.triggerId) ?? fail("NOT_FOUND");
  for (const record of [current, saved]) {
    authorize(access, actor, "write", record);
  }
}

function outcome(store: Store, seq: number): TriggerRunView["outcome"] {
  const event = store.cardRouting.getByInboxSeq(seq, "result");
  if (event?.eventKind !== "result") return null;
  const result = event.payload;
  switch (result.kind) {
    case "wake_report": return { kind: result.kind, summary: result.summary };
    case "delivered": return { kind: result.kind, cardId: result.delivery.cardId };
    case "rejected": return { kind: result.kind, code: result.code };
    default: return null;
  }
}

function runView(store: Store, run: TriggerRunRecord): TriggerRunView {
  const { wakeId, scheduledAt, triggerRevision, status, attempts, inboxSeq, errorCode } = run;
  return { wakeId, scheduledAt, triggerRevision, status, attempts, inboxSeq, errorCode,
    ingressStatus: inboxSeq === null ? null : store.ingressInbox.getBySeq(inboxSeq)?.status ?? null,
    outcome: inboxSeq === null ? null : outcome(store, inboxSeq) };
}

function integer(value: string) {
  check(/^\d+$/.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}

export function readTrigger(options: ControlPlaneOptions, actor: Principal,
  op: "triggerList" | "triggerDetail" | "triggerRuns", id: string, query: URLSearchParams) {
  const { store } = options;
  const access = options.triggerAccess ?? fail("UNAVAILABLE");
  const cursor = op === "triggerList" ? "after" : "before";
  for (const key of query.keys()) {
    check(op !== "triggerDetail" && (key === "limit" || key === cursor) && query.getAll(key).length === 1);
  }
  const limit = integer(query.get("limit") ?? "50");
  check(limit >= 1 && limit <= 100);
  if (op === "triggerList") {
    if (!access.authorize(actor, "read")) fail("FORBIDDEN");
    const after = query.get("after") ?? undefined;
    check(after === undefined || isValidSegmentId(after));
    const rows = store.triggers.list(access.spaceId, actor.principalId, after, limit + 1);
    const triggers = rows.slice(0, limit);
    for (const row of triggers) authorize(access, actor, "read", row);
    return { triggers, nextAfter: rows.length > limit ? triggers.at(-1)!.triggerId : null };
  }
  const before = query.has("before") ? integer(query.get("before")!) : undefined;
  const record = store.triggers.get(id) ?? fail("NOT_FOUND");
  authorize(access, actor, "read", record);
  if (op === "triggerDetail") return record;
  const rows = store.triggers.listRuns(id, before, limit + 1);
  const runs = rows.slice(0, limit).map(run => runView(store, run));
  return { runs, nextBefore: rows.length > limit ? runs.at(-1)!.scheduledAt : null };
}

function configured(body: TriggerWrite, triggerId: string, spaceId: string, principalId: string,
  revision: number, now: number, createdAt: number): TriggerRecord {
  const { enabled, policy, scriptGateCommand, suggestedGoal, misfire } = body;
  const scope = { spaceId, principalId, channel: "cli", conversationKey: "trigger:" + triggerId } as const;
  const schedule = body.cron === undefined ? { runAt: body.runAt } : { cron: body.cron };
  return { ...schedule, triggerId, enabled, policy: { ...policy, scope }, scriptGateCommand, suggestedGoal,
    misfire, catchUpLimit: body.catchUpLimit ?? (misfire === "catch_up" ? 3 : 1),
    revision, createdAt, updatedAt: now, nextFireAt: null };
}

export function writeTrigger(options: ControlPlaneOptions, ctx: CommandContext, command: TriggerCommand) {
  const access = options.triggerAccess ?? fail("UNAVAILABLE");
  const { store: { triggers }, principal, id } = ctx;
  const now = options.now?.() ?? Date.now();
  let record: TriggerRecord;
  if (command.op === "triggerCreate") {
    record = configured(command.body, "trg-" + randomUUID(), access.spaceId, principal.principalId, 1, now, now);
  } else {
    const current = triggers.get(id) ?? fail("NOT_FOUND");
    authorize(access, principal, "write", current);
    if (current.revision !== command.body.expectedRevision) fail("VERSION_CONFLICT", current.revision);
    // Runs retain their trigger ID across revisions, so changing gates requires a new trigger.
    if (command.op === "triggerUpdate") check(command.body.scriptGateCommand === current.scriptGateCommand);
    const revision = current.revision + 1;
    check(Number.isSafeInteger(revision));
    record = command.op === "triggerUpdate"
      ? configured(command.body, id, access.spaceId, principal.principalId, revision, now, current.createdAt)
      : { ...current, enabled: command.op === "triggerResume", revision, updatedAt: now, nextFireAt: null };
  }
  authorize(access, principal, "write", record);
  check(access.hasGate(record.scriptGateCommand));
  try {
    if (record.enabled) record = { ...record, nextFireAt: computeInitialNextFireAt(record, now) };
    else if (record.cron !== undefined) parseCron(record.cron);
    else if (command.op !== "triggerPause") check(record.runAt > now);
  } catch { fail("INVALID_REQUEST"); }
  if (command.op === "triggerCreate") triggers.createInTx(record);
  else if (!triggers.replaceInTx(record, command.body.expectedRevision)) {
    fail("VERSION_CONFLICT", triggers.get(id)?.revision);
  }
  return triggers.get(record.triggerId)!;
}
