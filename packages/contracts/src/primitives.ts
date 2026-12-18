/** Millisecond epoch timestamp (UTC). */
export type TimestampMs = number;

/** Stable identifier of an execution node in the Holt mesh. */
export type NodeId = string;

/** Stable identifier of a logical conversation/session. */
export type SessionId = string;

/** Stable identifier of an asynchronous worker task. */
export type TaskId = string;

/** Supported ingress/egress messaging channels. */
export type ChannelKind = "web_client" | "feishu" | "telegram" | "cli";

/** Action risk classification used by approval and policy gates. */
export type RiskLevel =
  | "L0_READ"
  | "L1_LOCAL_REVERSIBLE"
  | "L2_EXTERNAL_WRITE"
  | "L3_HIGH_SENSITIVE";

/** Canonical URI referencing an artifact stored under a node and task. */
export type ArtifactUri = `artifact://${string}/${string}/${string}`;

/** Decomposed components of a validated {@link ArtifactUri}. */
export interface ParsedArtifactUri {
  nodeId: NodeId;
  taskId: TaskId;
  relativePath: string;
}

const ARTIFACT_URI_PREFIX = "artifact://";
const SEGMENT_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;

/** Literal components shared by artifact and skill paths on all execution nodes. */
export function isSafePathSegment(segment: string): boolean {
  // No Win32 aliases, drive prefixes, streams, URI delimiters or encoded separators.
  return typeof segment === "string" && segment.length > 0 &&
    !/[\x00-\x1f<>:"/\\|?*#]|%[0-9a-f]{2}|[. ]$/i.test(segment) &&
    !WINDOWS_DEVICE.test(segment);
}

/**
 * Checks whether a value is a safe identifier segment (`nodeId` or `taskId`)
 * usable in Artifact URIs, workspace paths, and cross-node routing.
 */
export function isValidSegmentId(value: string): boolean {
  return (
    isSafePathSegment(value) &&
    SEGMENT_ID_PATTERN.test(value)
  );
}

/**
 * Validates an identifier segment (`nodeId` or `taskId`) used in an artifact URI.
 */
function validateSegmentId(label: string, value: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (value.includes("\0")) {
    throw new Error(`${label} must not contain null bytes`);
  }
  if (value === "." || value === "..") {
    throw new Error(`${label} must not be "." or ".."`);
  }
  if (!isValidSegmentId(value)) {
    throw new Error(`${label} must be a safe identifier segment`);
  }
}

/**
 * Validates a normalized POSIX relative path within an artifact directory.
 * Rejects traversal segments ("." / ".."), backslashes, null bytes,
 * leading/trailing slashes, and empty segments ("//").
 */
function validateArtifactRelativePath(relativePath: string): void {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new Error("relativePath must be a non-empty string");
  }
  if (relativePath.includes("\0")) {
    throw new Error("relativePath must not contain null bytes");
  }
  if (relativePath.includes("\\")) {
    throw new Error("relativePath must not contain backslashes");
  }
  if (relativePath.startsWith("/")) {
    throw new Error("relativePath must be relative and not start with '/'");
  }

  const segments = relativePath.split("/");
  for (const seg of segments) {
    if (!isSafePathSegment(seg)) {
      throw new Error(
        `relativePath contains invalid path segment "${seg}" in "${relativePath}"`,
      );
    }
  }
}

/**
 * Formats validated artifact URI components into a canonical {@link ArtifactUri}.
 */
export function formatArtifactUri(parts: ParsedArtifactUri): ArtifactUri {
  validateSegmentId("nodeId", parts.nodeId);
  validateSegmentId("taskId", parts.taskId);
  validateArtifactRelativePath(parts.relativePath);
  return `artifact://${parts.nodeId}/${parts.taskId}/${parts.relativePath}`;
}

/**
 * Parses and strictly validates an {@link ArtifactUri}.
 * Throws a descriptive Error if the URI is malformed or unsafe.
 */
export function parseArtifactUri(uri: string): ParsedArtifactUri {
  if (typeof uri !== "string") {
    throw new Error("Artifact URI must be a string");
  }
  if (uri.includes("\0")) {
    throw new Error("Artifact URI must not contain null bytes");
  }
  if (uri.includes("\\")) {
    throw new Error("Artifact URI must not contain backslashes");
  }
  if (!uri.startsWith(ARTIFACT_URI_PREFIX)) {
    throw new Error(
      `Artifact URI must start with "${ARTIFACT_URI_PREFIX}"; received "${uri}"`,
    );
  }

  const rest = uri.slice(ARTIFACT_URI_PREFIX.length);
  const firstSlash = rest.indexOf("/");
  if (firstSlash === -1) {
    throw new Error(`Artifact URI is missing taskId and relativePath: "${uri}"`);
  }

  const secondSlash = rest.indexOf("/", firstSlash + 1);
  if (secondSlash === -1) {
    throw new Error(`Artifact URI is missing relativePath: "${uri}"`);
  }

  const nodeId = rest.slice(0, firstSlash);
  const taskId = rest.slice(firstSlash + 1, secondSlash);
  const relativePath = rest.slice(secondSlash + 1);

  validateSegmentId("nodeId", nodeId);
  validateSegmentId("taskId", taskId);
  validateArtifactRelativePath(relativePath);

  return { nodeId, taskId, relativePath };
}

/**
 * Type guard that checks whether a string is a valid, safe {@link ArtifactUri}.
 */
export function isValidArtifactUri(uri: string): uri is ArtifactUri {
  try {
    parseArtifactUri(uri);
    return true;
  } catch {
    return false;
  }
}
