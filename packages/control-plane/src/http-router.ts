import type { IncomingMessage } from "node:http";
import type { ArchiveCardRequest, CardMessageRequest, ChatRequest, DecideApprovalRequest,
  NewAttemptRequest, PickRequest, ReassignCardRequest, RerouteRequest, StopCardRequest,
  TriggerWrite, WithdrawRequest } from "@holt/contracts";
import { isValidSegmentId } from "@holt/contracts";
import { check, ControlPlaneFault, fail } from "./errors.js";

const paths = {
  triggers: "triggerCreate", "triggers/:id": "triggerDetail", "triggers/:id/runs": "triggerRuns",
  "triggers/:id/update": "triggerUpdate", "triggers/:id/pause": "triggerPause",
  "triggers/:id/resume": "triggerResume",
  chat: "chat", workspace: "workspace", events: "events",
  "cards/:id/messages": "messages", "messages/:id/withdraw": "withdraw",
  "messages/:id/reroute": "reroute", "disambiguations/:id/pick": "pick",
  "cards/:id/new_attempt": "newAttempt", "cards/:id/stop": "stop",
  "cards/:id/reassign": "reassign", "cards/:id/archive": "archive",
  "approvals/:id/decide": "decide", "mailbox/:id/ack": "ack",
} as const;
export type Operation = "triggerList" | typeof paths[keyof typeof paths];

type TriggerRevision = { readonly expectedRevision: number };

interface Requests {
  triggerCreate: TriggerWrite;
  triggerUpdate: TriggerWrite & TriggerRevision;
  triggerPause: TriggerRevision;
  triggerResume: TriggerRevision;
  chat: ChatRequest;
  messages: CardMessageRequest;
  withdraw: WithdrawRequest;
  reroute: RerouteRequest;
  pick: PickRequest;
  stop: StopCardRequest;
  archive: ArchiveCardRequest;
  reassign: ReassignCardRequest;
  newAttempt: NewAttemptRequest;
  decide: DecideApprovalRequest;
  ack: Record<string, never>;
}
export type Command = { [K in keyof Requests]: { op: K; body: Requests[K] } }[keyof Requests];

export function route(req: IncomingMessage) {
  const path = req.url!.split("?")[0]!;
  const parts = path.split("/");
  const [, version, resource, encoded, action] = parts;
  if (!path.startsWith("/") || version !== "v1") fail("NOT_FOUND");
  const pattern = resource === "triggers" && parts.length === 4 ? "triggers/:id" :
    parts.length === 5 ? resource + "/:id/" + action : path.slice(4);
  if (!Object.hasOwn(paths, pattern)) fail("NOT_FOUND");
  const op: Operation = pattern === "triggers" && req.method === "GET" ? "triggerList" : paths[pattern as keyof typeof paths];
  let id = "";
  if (encoded !== undefined) {
    try { id = decodeURIComponent(encoded); } catch { fail("INVALID_REQUEST"); }
    check(id.trim() && !/[\x00-\x1f\x7f/\\%]/.test(id) && ![".", ".."].includes(id.trim()));
    if (resource === "cards" || resource === "triggers") check(isValidSegmentId(id));
  }
  const read = op === "workspace" || op === "events" || op === "triggerList" ||
    op === "triggerDetail" || op === "triggerRuns";
  if (req.method !== (read ? "GET" : "POST")) {
    throw new ControlPlaneFault("INVALID_REQUEST", undefined, 405);
  }
  if (resource === "triggers" && !read) check(!req.url!.includes("?"));
  return { op, id, canonicalPath: "/v1/" + pattern.replace(":id", () => encodeURIComponent(id)) } as const;
}

type Body = Record<string, unknown>;
function fields(value: unknown, ...names: string[]): asserts value is Body {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(k => names.includes(k)));
}
function text(v: unknown): v is string {
  return typeof v === "string" && !!v.trim() && !/[\0\p{Surrogate}]/u.test(v);
}
function segment(v: unknown): v is string { return text(v) && isValidSegmentId(v); }
function engine(v: unknown) { return v === "pi" || v === "codex" || v === "agy"; }

function validate(op: keyof Requests, b: unknown): Body {
  fields(b, ...allowed[op]);
  if (op === "triggerCreate" || op === "triggerUpdate") {
    if (op === "triggerUpdate") check(Number.isSafeInteger(b.expectedRevision) && Number(b.expectedRevision) >= 1);
    check(typeof b.enabled === "boolean" && segment(b.scriptGateCommand) && b.scriptGateCommand.length <= 64);
    check(text(b.suggestedGoal) && !/\p{Cc}/u.test(b.suggestedGoal) && b.suggestedGoal.length <= 1024);
    check((b.cron === undefined) !== (b.runAt === undefined));
    if (b.cron !== undefined) check(text(b.cron));
    else check(Number.isSafeInteger(b.runAt) && Number(b.runAt) >= 0 && Number(b.runAt) <= 8640000000000000);
    fields(b.policy, "mode", "suppressActiveDuplicate");
    check(b.policy.mode === "report" ? b.policy.suppressActiveDuplicate === undefined :
      b.policy.mode === "inspection" && typeof b.policy.suppressActiveDuplicate === "boolean");
    check(b.misfire === "skip" || b.misfire === "fire_once" || b.misfire === "catch_up");
    if (b.catchUpLimit !== undefined) check(b.misfire === "catch_up"
      ? Number.isInteger(b.catchUpLimit) && Number(b.catchUpLimit) >= 1 && Number(b.catchUpLimit) <= 10
      : b.catchUpLimit === 1);
    return b;
  }
  if (op === "ack") return b;
  if (op === "chat" || op === "messages") {
    if (op === "chat") check(text(b.conversationKey) && (b.clientSessionId === undefined || segment(b.clientSessionId)));
    check(text(b.text));
    if (Buffer.byteLength(b.text) > 65536) fail("PAYLOAD_TOO_LARGE");
    if (b.attachments !== undefined) {
      check(Array.isArray(b.attachments) && b.attachments.length <= 16);
      for (const a of b.attachments) {
        fields(a, "kind", "uri", "name", "mimeType");
        check(text(a.uri) && text(a.kind) && ["url","image","file","audio_transcript"].includes(a.kind)
          && (a.name === undefined || text(a.name)) && (a.mimeType === undefined || text(a.mimeType)));
      }
    }
    return b;
  }
  check(Number.isSafeInteger(b.expectedRevision) && Number(b.expectedRevision) >= 1);
  switch (op) {
    case "pick": check(b.expectedRevision === 1 && segment(b.cardId)); break;
    case "reroute": check(segment(b.targetCardId)); break;
    case "decide":
      check(b.reason === undefined || typeof b.reason === "string");
      if (b.decision === "edit_args") check(b.editedArgs && typeof b.editedArgs === "object" && !Array.isArray(b.editedArgs));
      else check((b.decision === "approve" || b.decision === "reject") && b.editedArgs === undefined);
      break;
    case "triggerPause": case "triggerResume": case "withdraw": break;
    default:
      check(segment(b.expectedAttemptId) || (op !== "stop" && b.expectedAttemptId === null));
      if (op === "reassign") check(segment(b.nodeId) && engine(b.engine));
      if (op === "newAttempt") check((b.goal === undefined || text(b.goal)) && (b.engine === undefined || engine(b.engine)));
  }
  return b;
}
const card = ["expectedRevision", "expectedAttemptId"];
const trigger = ["cron","runAt","enabled","scriptGateCommand","suggestedGoal","policy","misfire","catchUpLimit"];
const allowed: Record<keyof Requests, string[]> = {
  triggerCreate: trigger, triggerUpdate: [...trigger, "expectedRevision"],
  triggerPause: ["expectedRevision"], triggerResume: ["expectedRevision"],
  ack: [], chat: ["conversationKey","clientSessionId","text","attachments"],
  messages: ["text","attachments"], withdraw: ["expectedRevision"], reroute: ["expectedRevision","targetCardId"],
  pick: ["expectedRevision","cardId"], newAttempt: [...card,"goal","engine"], stop: card,
  archive: card, reassign: [...card,"nodeId","engine"], decide: ["expectedRevision","decision","reason","editedArgs"],
};

export async function readPost(req: IncomingMessage, op: keyof Requests) {
  const key = req.headers["idempotency-key"];
  check(typeof key === "string" && key.trim() && key.length <= 128 && !/\p{Cc}/u.test(key)
    && req.headersDistinct["idempotency-key"]?.length === 1);
  if (req.headersDistinct["content-type"]?.length !== 1 ||
    req.headers["content-type"]?.split(";")[0]!.trim().toLowerCase() !== "application/json") {
    throw new ControlPlaneFault("INVALID_REQUEST", undefined, 415);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 262144) fail("PAYLOAD_TOO_LARGE");
    chunks.push(chunk);
  }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { fail("INVALID_REQUEST"); }
  return { key, command: { op, body: validate(op, body) } as Command };
}
