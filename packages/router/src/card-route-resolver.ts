import { types } from "node:util";
import {
  isSafePathSegment, isValidSegmentId, makeScopeKey, parseArtifactUri, validateRoutingScope,
  type CardAnchorRecord, type CardAnchorStore, type CardCatalogPort, type CardId, type CardRouteProjection,
  type CardRouteResolver, type FastCardRoute, type InboundEnvelope, type MatchedCard,
  type MatchEvidence, type RoutingScope, type TaskId,
} from "@holt/contracts";
import { isPlainRecord } from "@holt/ingress-adapter";
import { RouterDispatchError } from "./errors.js";

export interface WorkspacePathConfig {
  readonly rootPath: string;
  readonly caseSensitive?: boolean;
}

export interface LegacyTaskLineagePort {
  resolveCardId(scope: RoutingScope, taskId: TaskId): CardId | undefined;
}

export interface CardRouteResolverOptions {
  readonly catalog: CardCatalogPort;
  readonly anchors: Pick<CardAnchorStore, "get">;
  readonly workspaces?: Readonly<Record<string, WorkspacePathConfig>>;
  readonly legacyLineage?: LegacyTaskLineagePort;
}

function invalid(code: "INVALID_CONFIG" | "INVALID_MESSAGE", field: string): never {
  throw new RouterDispatchError(code, `Invalid card routing ${field}`, Object.create(null));
}

// Snapshot own data only, including non-enumerable properties. Never consult inherited hints.
function snapshot<T extends object>(input: T, field: string, config = false): T {
  const code = config ? "INVALID_CONFIG" : "INVALID_MESSAGE";
  if (types.isProxy(input) || !isPlainRecord(input)) invalid(code, field);
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) invalid(code, field);
    result[key] = descriptor.value;
  }
  return result;
}

function checkMethod<A extends unknown[], R>(port: object, name: string): (...args: A) => R {
  if (!port || typeof port !== "object" || types.isProxy(port) || Array.isArray(port)) {
    invalid("INVALID_CONFIG", name);
  }
  for (let obj: object | null = port; obj !== null && obj !== Object.prototype; obj = Object.getPrototypeOf(obj)) {
    if (types.isProxy(obj)) invalid("INVALID_CONFIG", name);
    const descriptor = Object.getOwnPropertyDescriptor(obj, name);
    if (!descriptor) continue;
    if (!Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "function" ||
        types.isProxy(descriptor.value)) invalid("INVALID_CONFIG", name);
    const fn = descriptor.value;
    return (...args) => Reflect.apply(fn, port, args);
  }
  invalid("INVALID_CONFIG", name);
}

function denseArray<T>(raw: readonly T[], field: string): T[] {
  if (types.isProxy(raw) || !Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) {
    invalid("INVALID_MESSAGE", field);
  }
  const shadow = Object.getOwnPropertyDescriptor(raw, "toJSON");
  if (shadow && (shadow.enumerable || !Object.hasOwn(shadow, "value") || shadow.value !== undefined)) {
    invalid("INVALID_MESSAGE", field);
  }
  if (Reflect.ownKeys(raw).length !== raw.length + 1 + Number(!!shadow)) invalid("INVALID_MESSAGE", field);
  const result: T[] = [];
  for (let i = 0; i < raw.length; i++) {
    const d = Object.getOwnPropertyDescriptor(raw, String(i));
    if (!d || !Object.hasOwn(d, "value") || types.isProxy(d.value)) invalid("INVALID_MESSAGE", field);
    result.push(d.value);
  }
  return result;
}

function readAttachments(input: InboundEnvelope["attachments"]) {
  return denseArray(input, "attachments").map(item => snapshot(item, "attachment"));
}

function strings<T extends string>(raw: readonly T[], field: string) {
  const values = denseArray(raw, field);
  if (values.some(value => typeof value !== "string")) invalid("INVALID_MESSAGE", field);
  return Object.freeze(values);
}

const clean = (v: unknown) => typeof v === "string" && !!v.trim() && !/[\p{Cc}\p{Surrogate}]/u.test(v);
const timestamp = (v: number) => Number.isFinite(v) && v >= 0;

function snapshotCard(raw: CardRouteProjection): CardRouteProjection {
  const card = snapshot(raw, "card");
  if (!isValidSegmentId(card.cardId) || !Number.isSafeInteger(card.revision) || card.revision < 0 ||
      ![card.cardNo, card.title, card.brief, card.workspaceId].every(clean) ||
      !["open", "working", "waiting", "archived"].includes(card.state) ||
      (card.kind !== "interactive" && card.kind !== "inspection") ||
      (card.mergedInto !== undefined && !isValidSegmentId(card.mergedInto)) ||
      !timestamp(card.updatedAt) || (card.closedAt !== undefined && !timestamp(card.closedAt))) {
    invalid("INVALID_MESSAGE", "card");
  }
  for (const key of ["mergedInto", "closedAt"]) {
    if (!Object.hasOwn(card, key) && key in raw) invalid("INVALID_MESSAGE", key);
  }
  return Object.freeze({
    ...card, __proto__: null,
    filePaths: strings(card.filePaths, "filePaths"),
    artifactNames: strings(card.artifactNames, "artifactNames"),
    artifactRefs: strings(card.artifactRefs, "artifactRefs"),
  });
}

function snapshotAnchor(raw: CardAnchorRecord): CardAnchorRecord {
  const record = snapshot(raw, "anchor record");
  if (!isValidSegmentId(record.cardId) || !clean(record.anchorId) || !clean(record.scopeKey) ||
      !clean(record.bindingToken) || !timestamp(record.updatedAt) ||
      (record.anchorKind !== "thread" && record.anchorKind !== "reply")) invalid("INVALID_MESSAGE", "anchor record");
  return Object.freeze(record);
}

const unsafe = /[\p{Cc}\p{Surrogate}]|%(?:2f|5c|00)/iu;
const absolute = /^(?:[a-z]:)?\//i;
const fold = (value: string, sensitive: boolean) => sensitive ? value : value.toLowerCase();
const posix = (value: string) => value.replaceAll("\\", "/");

function relative(path: string) {
  return !unsafe.test(path) && path.split("/").every(isSafePathSegment);
}

function workspace(config: WorkspacePathConfig): Required<WorkspacePathConfig> {
  const { rootPath, caseSensitive = true } = snapshot(config, "workspace", true);
  if (typeof rootPath !== "string" || typeof caseSensitive !== "boolean") invalid("INVALID_CONFIG", "workspace");
  const path = posix(rootPath);
  const rest = path.replace(absolute, "");
  if (!absolute.test(path) || path.includes("//") || (rest && !relative(rest.replace(/\/$/, "")))) {
    invalid("INVALID_CONFIG", "rootPath");
  }
  return { rootPath: rest ? path.replace(/\/$/, "") : path, caseSensitive };
}

function unavailable(reason: Extract<FastCardRoute, { kind: "unavailable" }>["reason"]): FastCardRoute {
  return Object.freeze({ kind: "unavailable", reason });
}

function target({ cardId, revision, cardNo, title }: CardRouteProjection, evidence: MatchEvidence[]): MatchedCard {
  return Object.freeze({ cardId, revision, cardNo, title, evidence: Object.freeze(evidence) });
}

function writable(card: CardRouteProjection) {
  return card.state !== "archived" && card.mergedInto === undefined;
}

function matchFiles(card: CardRouteProjection, ws: Required<WorkspacePathConfig> | undefined,
                    tokens: Set<string>, add: (card: CardRouteProjection, evidence: MatchEvidence) => void) {
  const key = (value: string) => fold(value, ws?.caseSensitive ?? true);
  const paths = new Map<string, string>();
  const names = new Map<string, string>();
  for (const file of card.filePaths) {
    const path = posix(file);
    if (!relative(path)) continue;
    paths.set(key(path), path);
    const name = path.slice(path.lastIndexOf("/") + 1);
    names.set(key(name), name);
  }
  const artifacts = new Set(card.artifactNames);
  for (const token of tokens) {
    if (unsafe.test(token)) continue;
    let path = posix(token);
    if (path.indexOf("/") < 0) {
      if (path === ".." || /^[a-z]:/i.test(path)) continue;
      const name = names.get(key(path));
      if (name) add(card, { kind: "file_name", value: name });
      if (artifacts.has(token)) add(card, { kind: "artifact_name", value: token });
      continue;
    }
    // A qualified path must match in full, even when its basename is unique.
    if (absolute.test(path)) {
      if (!ws) continue;
      const prefix = ws.rootPath.endsWith("/") ? ws.rootPath : ws.rootPath + "/";
      if (key(path.slice(0, prefix.length)) !== key(prefix)) continue;
      path = path.slice(prefix.length);
    }
    if (!relative(path)) continue;
    const canonical = paths.get(key(path));
    if (canonical) add(card, { kind: "file_path", value: canonical });
  }
}

export class DefaultCardRouteResolver implements CardRouteResolver {
  private readonly getVisible: CardCatalogPort["getVisible"];
  private readonly listActive: CardCatalogPort["listActive"];
  private readonly anchorsGet: CardAnchorStore["get"];
  private readonly resolveCardId?: LegacyTaskLineagePort["resolveCardId"];
  private readonly workspaces = new Map<string, Required<WorkspacePathConfig>>();

  constructor(options: CardRouteResolverOptions) {
    const { catalog, anchors, legacyLineage, workspaces } = snapshot(options, "options", true);
    this.getVisible = checkMethod(catalog, "getVisible");
    this.listActive = checkMethod(catalog, "listActive");
    checkMethod(catalog, "listRecentHistory");
    this.anchorsGet = checkMethod(anchors, "get");
    if (legacyLineage !== undefined) this.resolveCardId = checkMethod(legacyLineage, "resolveCardId");
    if (workspaces !== undefined) {
      for (const [id, config] of Object.entries(snapshot(workspaces, "workspaces", true))) {
        this.workspaces.set(id, workspace(config));
      }
    }
  }

  private explicit(scope: RoutingScope, id: CardId): FastCardRoute {
    if (typeof id !== "string" || !isValidSegmentId(id)) return unavailable("invalid_target");
    const raw = this.getVisible(scope, id);
    const card = raw === undefined ? undefined : snapshotCard(raw);
    if (!card || card.cardId !== id || !writable(card)) return unavailable("target_unavailable");
    return Object.freeze({ kind: "direct", via: "explicit_card", target: target(card, []) });
  }

  resolve(envelope: Readonly<InboundEnvelope>, scope: RoutingScope): FastCardRoute {
    const validated = validateRoutingScope(scope);
    if (!validated.ok) throw new RangeError(validated.errors.join(", "));
    scope = validated.value;
    const message = snapshot(envelope, "envelope");
    const anchor = snapshot(message.anchor, "anchor");
    const attachments = readAttachments(message.attachments);
    const { cardId, explicitTaskId, explicitBroadcast } = anchor;
    if (cardId !== undefined) {
      if (explicitTaskId !== undefined || explicitBroadcast !== undefined) return unavailable("invalid_target");
      return this.explicit(scope, cardId);
    }
    if (explicitTaskId !== undefined) {
      if (!isValidSegmentId(explicitTaskId)) return unavailable("invalid_target");
      const mapped = this.resolveCardId?.(scope, explicitTaskId);
      return mapped === undefined ? unavailable("legacy_task_unmapped") : this.explicit(scope, mapped);
    }

    if (typeof message.text !== "string") return unavailable("invalid_target");
    const active = denseArray(this.listActive(scope), "active cards").map(snapshotCard)
      .filter(card => card.kind === "interactive" && writable(card));
    const matches = new Map<CardId, { card: CardRouteProjection; evidence: MatchEvidence[] }>();
    function add(card: CardRouteProjection, item: MatchEvidence) {
      let match = matches.get(card.cardId);
      if (!match) {
        match = { card, evidence: [] };
        matches.set(card.cardId, match);
      }
      if (!match.evidence.some(e => e.kind === item.kind && e.value === item.value)) {
        match.evidence.push(Object.freeze(item));
      }
    }

    const uris = new Set<string>();
    const tokens = new Set<string>();
    const numbers = new Set<string>();
    for (const word of message.text.split(/\s+/u)) {
      if (!word) continue;
      const unwrapped = word.replace(/^["'\x60<>()[\]{}「【（]+|["'\x60<>()[\]{}」】）]+$/gu, "");
      if (!unwrapped) continue;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(unwrapped)) {
        if (/^artifact:\/\//i.test(unwrapped)) {
          const cleaned = unwrapped.replace(/[,;，。！？：；]+$/u, "");
          if (cleaned) uris.add(cleaned);
        }
        continue;
      }
      if (unsafe.test(word)) continue;
      if (/[/\\]/.test(word) || /^[a-z]:/i.test(unwrapped)) {
        const pathToken = unwrapped.replace(/[,;，。！？：；]+$/u, "");
        if (pathToken) tokens.add(pathToken);
        continue;
      }
      for (const chunk of word.split(/["'\x60<>()[\]{},;，。！？：；（）【】「」]+/u)) {
        if (!chunk || /^[a-z][a-z0-9+.-]*:/i.test(chunk)) continue;
        const prose = chunk.replace(/(?<![A-Za-z0-9_/-])#([A-Za-z][A-Za-z0-9_-]*-\d+)(?![A-Za-z0-9_/-])/g,
          (_, number: string) => {
            numbers.add(number.toUpperCase());
            return " ";
          });
        if (prose === chunk) tokens.add(chunk);
        if (/[^\x00-\x7f]/.test(prose)) {
          for (const part of prose.match(/[A-Za-z0-9._-]+/g) ?? []) tokens.add(part);
        }
      }
    }
    for (const { uri, name } of attachments) {
      if (typeof uri === "string" && /^artifact:\/\//i.test(uri)) uris.add(uri);
      if (typeof name === "string" && name) tokens.add(name);
    }
    for (const uri of uris) {
      try { parseArtifactUri(uri); } catch { return unavailable("invalid_target"); }
      for (const card of active) {
        if (card.artifactRefs.some(ref => ref === uri)) add(card, { kind: "artifact_uri", value: uri });
      }
    }
    for (const number of numbers) {
      const found = active.filter(card => /^[A-Za-z0-9_-]+$/.test(card.cardNo) && card.cardNo.toUpperCase() === number);
      if (!found.length) return unavailable("target_unavailable");
      for (const card of found) add(card, { kind: "card_no", value: card.cardNo });
    }
    for (const card of active) matchFiles(card, this.workspaces.get(card.workspaceId), tokens, add);

    const expectedScopeKey = makeScopeKey(scope);
    let stale = false;
    for (const [kind, id] of [["thread", anchor.feishuThreadId], ["reply", anchor.replyToMessageId]] as const) {
      if (typeof id !== "string" || !id.trim() || /[\0\p{Surrogate}]/u.test(id)) continue;
      const raw = this.anchorsGet(scope, kind, id);
      if (raw === undefined) continue;
      const record = snapshotAnchor(raw);
      if (record.anchorKind !== kind || record.anchorId !== id || record.scopeKey !== expectedScopeKey) {
        invalid("INVALID_MESSAGE", "anchor record");
      }
      const card = active.find(c => c.cardId === record.cardId);
      if (card) add(card, { kind: `${kind}_anchor`, value: id });
      else stale = true;
    }

    const candidates = Array.from(matches.values(), m => target(m.card, m.evidence));
    if (candidates.length > 1) return Object.freeze({ kind: "ambiguous", candidates: Object.freeze(candidates) });
    if (candidates[0]) return Object.freeze({ kind: "direct", via: "hard_match", target: candidates[0] });
    return stale ? unavailable("stale_anchor") : Object.freeze({ kind: "needs_llm" });
  }
}
