import assert from "node:assert/strict";
import test from "node:test";
import type {
  ApprovalResolution, ForegroundLlmPort, ForegroundLlmPortV1,
  ApprovalResolutionV1, ArchiveCardRequest, ControlEventInput, ControlEventMap,
  ControlPlaneEvent, ControlPlaneEventV1, CreateSessionRequest, CreateSessionResponse,
  DecideApprovalRequest, IngressAccepted, IngressAcceptedResponse, NewAttemptRequest,
  PickRequest, ReassignCardRequest, RerouteRequest, RouteAnchor, SendMessageRequest,
  SendMessageResponse, StopCardRequest, SubmitApprovalRequest, TurnResult,
  WithdrawRequest, WorkspaceSnapshotV1,
} from "./index.js";

const accepted: IngressAccepted = {
  accepted: true, inboxSeq: 1, sourceEventId: "source", turnId: "turn",
  status: "pending", deduplicated: false, acceptedAt: 42,
};

test("202 confirms ingress before routing", () => {
  const legacy: IngressAcceptedResponse = accepted;
  assert.equal(legacy.accepted, true);
  assert.equal("routeDecision" in accepted, false);
});

const delta: ControlEventMap["chat.delta"] = {
  inboxSeq: 1, turnId: "turn", claimNo: 2, sessionId: "s", index: 0, delta: "Hi",
};

test("V1 delta carries claim and chunk order", () => {
  const event: ControlPlaneEventV1 = {
    type: "chat.delta", data: delta, attention: "live", eventId: "12", timestamp: 43,
  };
  assert.deepEqual([event.data.claimNo, event.data.index], [2, 0]);
});

test("both card anchor spellings remain available", () => {
  const old: RouteAnchor = { cardId: "c" };
  const current: RouteAnchor = { explicitCardId: "c" };
  assert.equal(old.cardId, current.explicitCardId);
});

type Assert<T extends true> = T;
type RequiredKeys<T> = {
  [K in keyof T]-?: Omit<T, K> extends T ? false : true
}[keyof T];
type AllRequired = Assert<RequiredKeys<IngressAccepted>>;

type Events = ControlEventMap;

// A complete choice structurally satisfies the shorter choose receipt.
type OtherKeys<K> = Exclude<keyof Events,
  K | (K extends "route.receipt" ? "route.disambiguate" : never)>;
type EventChecks = Assert<{
  [K in keyof Events]:
    { type: K; data: Events[K] } extends ControlEventInput
      ? Extract<Events[OtherKeys<K>], Extract<ControlEventInput, { type: K }>["data"]> extends never
        ? true : false
      : false
}[keyof Events]>;

function payload(event: ControlPlaneEventV1) {
  switch (event.type) {
    case "chat.delta": return event.data.delta;
    case "chat.settled": return event.data.ok ? event.data.reply : event.data.code;
    case "route.receipt": return event.data.kind;
    case "route.disambiguate": return event.data.candidates;
    case "card.updated": return event.data.currentAttemptId;
    case "card.inbox.updated": return event.data.messageId;
    case "attempt.updated": return event.data.stopRequested;
    case "approval.requested": return event.data.riskLevel;
    case "approval.resolved": return event.data.outcome;
    case "mailbox.report": return event.data.mailboxId;
    default: return event satisfies never;
  }
}

test("choice receipt identifies the choice and disambiguation supplies candidates", () => {
  const envelope = { eventId: "13", timestamp: 44, attention: "strong" } as const;
  const receipt = {
    inboxSeq: 1, turnId: "turn", claimNo: 2, revision: 1, kind: "choose", choiceId: "choice",
  } as const;
  const candidates = [{ cardId: "c", title: "Card" }];
  assert.equal(payload({ ...envelope, type: "route.receipt", data: receipt }), "choose");
  assert.deepEqual(payload({
    ...envelope, eventId: "14", type: "route.disambiguate",
    data: { ...receipt, candidates, expiresAt: 100 },
  }), candidates);
});

type LegacyResolution = Assert<ApprovalResolution["source"] extends "human" | "timeout" | "task" ? true : false>;
type LegacySummary = Assert<ReturnType<ForegroundLlmPort["summarizeReceipt"]> extends Promise<{ readonly text: string }> ? true : false>;
type V1Summary = Assert<ReturnType<ForegroundLlmPortV1["summarizeReceipt"]> extends Promise<string> ? true : false>;

function turnBranch(result: TurnResult) {
  switch (result.kind) {
    case "quick": return result.reply;
    case "posted": return result.messageId;
    case "choose": return result.candidates;
    case "failed": return result.retryable;
    default: return result satisfies never;
  }
}

function contracts(snapshot: WorkspaceSnapshotV1, event: ControlPlaneEventV1,
  legacy: ControlPlaneEvent, response: SendMessageResponse, approval: SubmitApprovalRequest,
  request: SendMessageRequest, session: CreateSessionRequest, created: CreateSessionResponse,
) {
  const check = <T>(_value: T) => {};
  check<string>(request.text);
  check<string>(session.senderId);
  check<string>(created.sessionId);
  check<string>(response.routeDecision.mode);
  check<string>(approval.decidedBy);
  check<number>(approval.decidedAt);
  if (legacy.type === "session.delta") check<string>(legacy.delta);
  // @ts-expect-error accepted is a literal
  check<IngressAccepted>({ ...accepted, accepted: false });
  // @ts-expect-error projections are immutable
  snapshot.cards.push(snapshot.cards[0]!);
  // @ts-expect-error revision is immutable
  snapshot.cards[0]!.revision++;

  const base = { expectedRevision: 1 } as const;
  check<DecideApprovalRequest>({ ...base, decision: "edit_args", editedArgs: {} });
  // @ts-expect-error edits require arguments
  check<DecideApprovalRequest>({ ...base, decision: "edit_args" });
  // @ts-expect-error approval cannot edit
  check<DecideApprovalRequest>({ ...base, decision: "approve", editedArgs: {} });
  // @ts-expect-error rejection cannot edit
  check<DecideApprovalRequest>({ ...base, decision: "reject", editedArgs: {} });
  // @ts-expect-error server identity
  check<DecideApprovalRequest>({ ...base, decision: "approve", decidedBy: "x" });
  // @ts-expect-error server time
  check<DecideApprovalRequest>({ ...base, decision: "reject", decidedAt: 1 });
  // @ts-expect-error revision required
  check<DecideApprovalRequest>({ decision: "approve" });
  // @ts-expect-error attempt fence required
  check<NewAttemptRequest>(base);
  // @ts-expect-error revision required
  check<ArchiveCardRequest>({ expectedAttemptId: null });
  // @ts-expect-error stop requires a live attempt
  check<StopCardRequest>({ ...base, expectedAttemptId: null });
  // @ts-expect-error reassign requires attempt fence
  check<ReassignCardRequest>({ ...base, nodeId: "n", engine: "pi" });
  // @ts-expect-error revision required
  check<WithdrawRequest>({});
  // @ts-expect-error revision required
  check<RerouteRequest>({ targetCardId: "c" });
  check<PickRequest>({ ...base, cardId: "c" });
  // @ts-expect-error choice is single-use
  check<PickRequest>({ expectedRevision: 2, cardId: "c" });

  const { claimNo, ...withoutClaim } = delta;
  const { index, ...withoutIndex } = delta;
  // @ts-expect-error missing claim
  check<Events["chat.delta"]>(withoutClaim);
  // @ts-expect-error missing chunk index
  check<Events["chat.delta"]>(withoutIndex);
  // @ts-expect-error success requires reply
  check<Events["chat.settled"]>({ ...delta, ok: true });
  // @ts-expect-error failure requires code
  check<Events["chat.settled"]>({ ...delta, ok: false });
  // @ts-expect-error attempt payload cannot update a card
  check<ControlEventInput>({ type: "card.updated", data: snapshot.attempts[0]! });
  // @ts-expect-error card payload cannot update an attempt
  check<ControlEventInput>({ type: "attempt.updated", data: snapshot.cards[0]! });

  check<ControlEventInput>({ type: "mailbox.report", data: snapshot.reports[0]! });
  // @ts-expect-error a mailbox report is not a routing receipt
  check<ControlEventInput>({ type: "route.receipt", data: snapshot.reports[0]! });
  if (event.type === "route.receipt" && event.data.kind === "choose") {
    // @ts-expect-error candidate details belong on disambiguation literals
    check<ControlEventInput>({ type: "route.receipt", data: { ...event.data, candidates: [], expiresAt: 100 } });
    // @ts-expect-error a receipt lacks candidates and expiry
    check<ControlEventInput>({ type: "route.disambiguate", data: event.data });
  }
  // @ts-expect-error a report requires mailbox metadata
  check<ControlEventInput>({ type: "mailbox.report", data: snapshot.attempts[0]! });
  check<Record<TurnResult["kind"], true>>({ quick: true, posted: true, choose: true, failed: true });
  check<Record<ApprovalResolutionV1["outcome"], true>>({ decided: true, expired: true, superseded: true });
}
