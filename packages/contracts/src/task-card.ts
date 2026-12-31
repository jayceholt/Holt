import { types } from "node:util";
import {
  isSafePathSegment, isValidSegmentId, parseArtifactUri,
  type ArtifactUri, type NodeId, type SessionId, type TaskId, type TimestampMs,
} from "./primitives.js";
import type { WorkerEngine } from "./node.js";
import type { TaskStatus, WorkerReceipt } from "./ledger.js";
import type { ValidationResult } from "./validators.js";

export type CardId = TaskId;

export function parseCardId(value: string): CardId {
  if (typeof value !== "string" || !isValidSegmentId(value)) throw new Error("Invalid CardId");
  return value as CardId;
}

export type AttemptId = string;

export interface EngineModel {
  readonly engine: WorkerEngine;
  readonly model: string;
}

export interface StaticPrefixSpec {
  readonly staticPrefixHash: string;
  readonly promptVersion: string;
  readonly toolsetVersion: string;
  readonly staticInputsRef: string;
}

export interface TaskCardSpec {
  readonly taskKind: string;
  readonly expectedHorizon: "short" | "long";
  readonly scopeSummary: string;
  readonly paths: readonly string[];
  readonly acceptanceCriteria: readonly string[];
  readonly preferred: EngineModel;
  readonly fallbacks: readonly EngineModel[];
  readonly prefix: StaticPrefixSpec;
}

export interface TaskCard extends TaskCardSpec {
  readonly cardId: CardId;
  readonly sessionId: SessionId;
  readonly revision: number;
  readonly status: TaskStatus;
  readonly goal: string;
  readonly constraints: readonly string[];
  readonly workspaceRef: string;
  readonly activeAttemptId?: AttemptId;
  readonly artifactRefs: readonly ArtifactUri[];
  readonly createdAt: TimestampMs;
  readonly updatedAt: TimestampMs;
}

export type AttemptPhase = "preparing" | "ready" | "superseded" | "closed";

export interface TaskAttempt {
  readonly attemptId: AttemptId;
  readonly cardId: CardId;
  readonly cardRevision: number;
  readonly nodeId: NodeId;
  readonly engine: WorkerEngine;
  readonly model: string;
  readonly worktreeRef: string;
  readonly phase: AttemptPhase;
  readonly prefix: StaticPrefixSpec;
  readonly artifactRefs: readonly ArtifactUri[];
  readonly createdAt: TimestampMs;
  readonly updatedAt: TimestampMs;
}

export type TaskCardDigest = Readonly<Pick<TaskCard,
  "cardId" | "sessionId" | "status" | "scopeSummary" | "paths"
>>;

export interface AttemptReceipt {
  readonly attemptId: AttemptId;
  readonly receipt: WorkerReceipt;
}

function invalid(field: string): ValidationResult<never> {
  return { ok: false, errors: [field + " is invalid"] };
}

function plain(value: unknown): value is object {
  if (!value || typeof value !== "object" || types.isProxy(value) ||
      types.isModuleNamespaceObject(value) || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === null || proto === Object.prototype) && !Object.hasOwn(value, "__proto__");
}

function own(input: object, key: string | number): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function clean(value: unknown): value is string {
  return typeof value === "string" && !/[\0\p{Surrogate}]/u.test(value);
}

function nonblank(value: unknown): value is string {
  return clean(value) && value.trim().length > 0;
}

function trimmedNonblank(value: unknown): value is string {
  return clean(value) && value.length > 0 && value === value.trim();
}

function snapshotArray<T>(input: unknown, read: (item: unknown) => T | undefined): readonly T[] | undefined {
  if (types.isProxy(input) || !Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype ||
      Reflect.ownKeys(input).length !== input.length + 1) return undefined;
  const result: T[] = [];
  for (let i = 0; i < input.length; i++) {
    const value = read(own(input, i));
    if (value === undefined) return undefined;
    // Define indices directly to bypass inherited setters.
    Object.defineProperty(result, i, {
      __proto__: null, value, enumerable: true, writable: true, configurable: true,
    } as PropertyDescriptor);
  }
  return Object.freeze(result);
}

export function isCanonicalRepoRelativePath(value: unknown): value is string {
  return clean(value) && !value.includes("\\") && value.split("/").every(isSafePathSegment);
}

export function validateEngineModel(input: unknown): ValidationResult<EngineModel> {
  if (!plain(input)) return invalid("EngineModel");
  const engine = own(input, "engine");
  const model = own(input, "model");
  if (engine !== "pi" && engine !== "codex" && engine !== "agy") return invalid("engine");
  if (!nonblank(model)) return invalid("model");
  return { ok: true, value: Object.freeze({ engine, model }) };
}

export function validateStaticPrefixSpec(input: unknown): ValidationResult<StaticPrefixSpec> {
  if (!plain(input)) return invalid("StaticPrefixSpec");
  const staticPrefixHash = own(input, "staticPrefixHash");
  const promptVersion = own(input, "promptVersion");
  const toolsetVersion = own(input, "toolsetVersion");
  const staticInputsRef = own(input, "staticInputsRef");
  if (typeof staticPrefixHash !== "string" || !/^[0-9a-f]{64}$/.test(staticPrefixHash)) {
    return invalid("staticPrefixHash");
  }
  if (!nonblank(promptVersion)) return invalid("promptVersion");
  if (!nonblank(toolsetVersion)) return invalid("toolsetVersion");
  if (!nonblank(staticInputsRef)) return invalid("staticInputsRef");
  return { ok: true, value: Object.freeze({ staticPrefixHash, promptVersion, toolsetVersion, staticInputsRef }) };
}

function pairKey({ engine, model }: EngineModel): string {
  return engine + ":" + model;
}

export function validateTaskCardSpec(input: unknown): ValidationResult<TaskCardSpec> {
  if (!plain(input)) return invalid("TaskCardSpec");
  const taskKind = own(input, "taskKind");
  const expectedHorizon = own(input, "expectedHorizon");
  const scopeSummary = own(input, "scopeSummary");
  if (!nonblank(taskKind)) return invalid("taskKind");
  if (expectedHorizon !== "short" && expectedHorizon !== "long") return invalid("expectedHorizon");
  if (typeof scopeSummary !== "string" || scopeSummary.length > 1024 ||
      !trimmedNonblank(scopeSummary) || Array.from(scopeSummary).length > 512) {
    return invalid("scopeSummary");
  }

  const paths = snapshotArray(own(input, "paths"), item =>
    isCanonicalRepoRelativePath(item) ? item : undefined);
  if (!paths || new Set(paths).size !== paths.length) return invalid("paths");
  const acceptanceCriteria = snapshotArray(own(input, "acceptanceCriteria"), item =>
    trimmedNonblank(item) ? item : undefined);
  if (!acceptanceCriteria?.length) return invalid("acceptanceCriteria");

  const preferred = validateEngineModel(own(input, "preferred"));
  if (!preferred.ok) return preferred;
  const seen = new Set([pairKey(preferred.value)]);
  const fallbacks = snapshotArray(own(input, "fallbacks"), item => {
    const result = validateEngineModel(item);
    if (!result.ok) return undefined;
    const key = pairKey(result.value);
    if (seen.has(key)) return undefined;
    seen.add(key);
    return result.value;
  });
  if (!fallbacks) return invalid("fallbacks");
  const prefix = validateStaticPrefixSpec(own(input, "prefix"));
  if (!prefix.ok) return prefix;
  return { ok: true, value: Object.freeze({
    taskKind, expectedHorizon, scopeSummary, paths, acceptanceCriteria,
    preferred: preferred.value, fallbacks, prefix: prefix.value,
  }) };
}

export function validateAttemptArtifactRefs(
  input: unknown, cardId: CardId, nodeId: NodeId,
): ValidationResult<readonly ArtifactUri[]> {
  if (!isValidSegmentId(cardId)) return invalid("cardId");
  if (!isValidSegmentId(nodeId)) return invalid("nodeId");
  const refs = snapshotArray(input, uri => {
    if (!clean(uri)) return undefined;
    try {
      const parsed = parseArtifactUri(uri);
      if (parsed.taskId === cardId && parsed.nodeId === nodeId) return uri as ArtifactUri;
    } catch {
      return undefined;
    }
    return undefined;
  });
  return refs ? { ok: true, value: refs } : invalid("artifactRefs");
}
