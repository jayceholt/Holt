import { createHash } from "node:crypto";
import { types } from "node:util";
import type {
  ApprovalCallKey,
  ApprovalTimeoutPolicy,
  HookVerdictAction,
  JsonValue,
  RiskLevel,
  SafeToolProposal,
  SecretGuardResult,
  ToolArgs,
} from "@holt/contracts";

export const APPROVAL_TTL_MS = 86_400_000;
export const APPROVAL_HOT_GRACE_MS = 60_000;
export const APPROVAL_SWEEP_LIMIT = 32;
export const APPROVAL_MAX_IDLE_MS = 30_000;
export const APPROVAL_PROPOSAL_DOMAIN = "holt.approval.v1";

export const RISK_LEVEL_ORDER: Readonly<Record<RiskLevel, number>> = Object.freeze({
  L0_READ: 0,
  L1_LOCAL_REVERSIBLE: 1,
  L2_EXTERNAL_WRITE: 2,
  L3_HIGH_SENSITIVE: 3,
});

type HighRisk = "L2_EXTERNAL_WRITE" | "L3_HIGH_SENSITIVE";

export function isValidRiskLevel(value: unknown): value is RiskLevel {
  return typeof value === "string" && Object.hasOwn(RISK_LEVEL_ORDER, value);
}

export function mergeRiskLevel(reported: unknown, classified: unknown): RiskLevel {
  if (!isValidRiskLevel(reported) || !isValidRiskLevel(classified)) {
    throw new Error("Invalid risk level");
  }
  return RISK_LEVEL_ORDER[reported] > RISK_LEVEL_ORDER[classified] ? reported : classified;
}

export function isHighRiskLevel(risk: RiskLevel): risk is HighRisk {
  return risk === "L2_EXTERNAL_WRITE" || risk === "L3_HIGH_SENSITIVE";
}

export function isValidTimeoutPolicy(value: unknown): value is ApprovalTimeoutPolicy {
  return value === "keep_waiting" || value === "auto_cancel" || value === "downgrade";
}

export function resolveTimeoutPolicy(
  riskLevel: HighRisk,
  configured: ApprovalTimeoutPolicy = "auto_cancel",
  supportsSafeDowngrade = false,
): ApprovalTimeoutPolicy {
  if (!isHighRiskLevel(riskLevel) || !isValidTimeoutPolicy(configured)) {
    throw new Error("Invalid approval timeout configuration");
  }
  if (configured !== "downgrade") return configured;
  if (riskLevel === "L3_HIGH_SENSITIVE") {
    throw new Error("L3_HIGH_SENSITIVE forbids downgrade");
  }
  return supportsSafeDowngrade === true ? "downgrade" : "auto_cancel";
}

export function evaluateApprovalPolicy(
  riskLevel: RiskLevel,
  secretResult: SecretGuardResult,
): HookVerdictAction {
  if (!isValidRiskLevel(riskLevel)) return "deny_silent";
  if (typeof secretResult !== "object" || secretResult === null || types.isProxy(secretResult)) {
    return "deny_silent";
  }
  const descriptor = Object.getOwnPropertyDescriptor(secretResult, "kind");
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return "deny_silent";
  const kind: unknown = descriptor.value;
  if (kind !== "clean" && kind !== "rewrite") return "deny_silent";
  if (isHighRiskLevel(riskLevel)) return "require_human_approval";
  return kind === "clean" ? "allow" : "allow_with_modified_args";
}

interface SnapshotOptions {
  maxDepth?: number;
  maxNodes?: number;
  maxBytes?: number;
}

const forbiddenKeys = new Set(["__proto__", "constructor", "prototype", "toJSON"]);

const intrinsicChecks = [
  types.isAnyArrayBuffer, types.isArgumentsObject, types.isArrayBufferView,
  types.isAsyncFunction, types.isBigIntObject, types.isBooleanObject, types.isBoxedPrimitive,
  types.isCryptoKey, types.isDataView, types.isDate, types.isExternal, types.isGeneratorObject,
  types.isKeyObject, types.isMap, types.isMapIterator, types.isModuleNamespaceObject,
  types.isNativeError, types.isNumberObject, types.isPromise, types.isRegExp,
  types.isSet, types.isSetIterator, types.isStringObject, types.isSymbolObject,
  types.isTypedArray, types.isWeakMap, types.isWeakSet,
];

const weakRefDeref = WeakRef.prototype.deref;
const finalizationUnregister = FinalizationRegistry.prototype.unregister;
const isRawJson: ((value: unknown) => boolean) | undefined =
  typeof (JSON as unknown as { isRawJSON?: unknown }).isRawJSON === "function"
    ? (JSON as unknown as { isRawJSON: (value: unknown) => boolean }).isRawJSON
    : undefined;

function isWeakRefObject(value: object): boolean {
  try {
    weakRefDeref.call(value);
    return true;
  } catch {
    return false;
  }
}

function isFinalizationRegistryObject(value: object): boolean {
  try {
    finalizationUnregister.call(value, {});
    return true;
  } catch {
    return false;
  }
}

export function isPlainObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null || types.isProxy(value) || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return false;
  // Avoid invoking an own or inherited toStringTag getter during the brand check.
  if (Object.getOwnPropertySymbols(value).length || Symbol.toStringTag in value) return false;
  if (intrinsicChecks.some((check) => check(value))) return false;
  if (isWeakRefObject(value) || isFinalizationRegistryObject(value)) return false;
  if (isRawJson && isRawJson(value)) return false;
  return Object.prototype.toString.call(value) === "[object Object]";
}

export function dataValue(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
    throw new TypeError("Expected an enumerable data property");
  }
  return descriptor.value;
}

// Only stringify primitives. Object serialization could invoke accessors or toJSON.
function serialize(input: unknown, limits?: Required<SnapshotOptions>): string {
  const ancestors = new Set<object>();
  let nodes = limits?.maxNodes ?? Infinity;
  let bytes = limits?.maxBytes ?? Infinity;
  const chunks: string[] = [];

  function emit(token: string): void {
    bytes -= Buffer.byteLength(token);
    if (bytes < 0) throw new RangeError("JSON exceeds maxBytes");
    chunks.push(token);
  }

  function quote(value: string): void {
    if (value.length > bytes) throw new RangeError("JSON exceeds maxBytes");
    // In Unicode mode, valid surrogate pairs match a single non-surrogate code point.
    if (/[\0\uD800-\uDFFF]/u.test(value)) throw new TypeError("Invalid JSON string");
    emit(JSON.stringify(value));
  }

  function visit(value: unknown, depth: number): void {
    if (depth > (limits?.maxDepth ?? Infinity)) throw new RangeError("JSON exceeds maxDepth");
    if (--nodes < 0) throw new RangeError("JSON exceeds maxNodes");
    if (typeof value === "string") return quote(value);
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) {
      return emit(JSON.stringify(value));
    }
    if (typeof value !== "object" || types.isProxy(value) || types.isModuleNamespaceObject(value)) {
      throw new TypeError("Expected plain JSON data");
    }
    if (ancestors.has(value)) throw new TypeError("Circular JSON data");
    ancestors.add(value);
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || value.length > nodes) {
        throw new TypeError("Invalid array or too many nodes");
      }
      // Dense indices and the built-in length must account for every own key.
      if (Reflect.ownKeys(value).length !== value.length + 1) {
        throw new TypeError("Expected a dense JSON array");
      }
      emit("[");
      for (let i = 0; i < value.length; i++) {
        if (i) emit(",");
        visit(dataValue(value, String(i)), depth + 1);
      }
      emit("]");
    } else {
      if (!isPlainObject(value)) {
        throw new TypeError("Expected a plain object");
      }
      const keys = Reflect.ownKeys(value);
      if (keys.length > nodes) throw new RangeError("JSON exceeds maxNodes");
      const names = keys.map((key) => {
        if (typeof key !== "string" || forbiddenKeys.has(key)) throw new TypeError("Invalid JSON key");
        return key;
      });
      emit("{");
      for (const [i, key] of names.sort().entries()) {
        if (i) emit(",");
        quote(key);
        emit(":");
        visit(dataValue(value, key), depth + 1);
      }
      emit("}");
    }
    ancestors.delete(value);
  }

  visit(input, 0);
  return chunks.join("");
}

function snapshotLimit(options: SnapshotOptions, key: keyof SnapshotOptions, fallback: number): number {
  const descriptor = Object.getOwnPropertyDescriptor(options, key);
  if (!descriptor) return fallback;
  if (!Object.hasOwn(descriptor, "value")) throw new TypeError("Expected a data property");
  const value: unknown = descriptor.value;
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError("Invalid snapshot limits");
  }
  return value;
}

export function snapshotToolArgs(input: unknown, options: SnapshotOptions = {}): ToolArgs {
  if (!isPlainObject(options)) throw new TypeError("Invalid snapshot options");
  for (const key of Object.getOwnPropertyNames(options)) {
    if (!Object.hasOwn(Object.getOwnPropertyDescriptor(options, key)!, "value")) {
      throw new TypeError("Expected snapshot options to be data properties");
    }
  }
  const maxDepth = snapshotLimit(options, "maxDepth", 16);
  const maxNodes = snapshotLimit(options, "maxNodes", 10_000);
  const maxBytes = snapshotLimit(options, "maxBytes", 65_536);
  if (!isPlainObject(input)) {
    throw new TypeError("Expected a tool argument object");
  }
  const json = serialize(input, { maxDepth, maxNodes, maxBytes });
  // The reviver runs bottom-up on fresh objects, never on caller-owned data.
  return JSON.parse(json, (_key, value: JsonValue) => Object.freeze(value));
}

export function canonicalJson(value: JsonValue): string {
  return serialize(value);
}

export function computeProposalHash(input: ApprovalCallKey & {
  toolName: string;
  riskLevel: HighRisk;
  proposal: SafeToolProposal;
}): string {
  if (!isPlainObject(input)) {
    throw new TypeError("Invalid proposal input");
  }
  const fields = ["taskId", "attemptId", "toolCallId", "toolName", "riskLevel", "proposal"];
  const tuple = [APPROVAL_PROPOSAL_DOMAIN, ...fields.map((key) => dataValue(input, key))];
  return createHash("sha256").update(serialize(tuple)).digest("hex");
}

export function cleanText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/[\0\uD800-\uDFFF]/u.test(value);
}
