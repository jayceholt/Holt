import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { parseArtifactUri, validateWorkerReceiptEnvelope, type WorkerReceiptEnvelope } from "@holt/contracts";
import type { ArtifactOwnershipPort, Verification } from "./ports.js";

const maxFileBytes = 16 * 1024 * 1024;
const maxReceiptBytes = 32 * 1024 * 1024;
const invalid = { kind: "invalid", code: "artifact_identity" } as const;
const unavailable = { kind: "unavailable" } as const;
export async function verifyArtifacts(port: ArtifactOwnershipPort, e: WorkerReceiptEnvelope): Promise<Verification> {
  if (!validateWorkerReceiptEnvelope(e).ok) return invalid;
  if (!e.artifactRefs.length) return { kind: "verified", recheck: () => "verified", read() { throw new RangeError(); } };
  try { return await port.verify({ fence: e.fence, refs: e.artifactRefs }); }
  catch { return unavailable; }
}

// A trusted producer seals each URI once, outside the writable worktree. Never
// learn a new identity from the file being checked (including after restart).
export interface Seal { dev: bigint; ino: bigint; ctimeNs: bigint; sha256: string }
export function localArtifacts(nodeId: string, root: string,
  lookup: (uri: string) => Seal | undefined): ArtifactOwnershipPort {
  function capture(uri: string, seal: Seal, remaining: number, snapshot?: Buffer) {
    const { taskId, relativePath } = parseArtifactUri(uri);
    const parts = [taskId, ...relativePath.split("/")];
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const handles = [openSync(root, flags | constants.O_DIRECTORY)];
    try {
      for (const [i, part] of parts.entries()) {
        const path = "/proc/self/fd/" + handles.at(-1) + "/" + part;
        handles.push(openSync(path, flags | (i === parts.length - 1 ? 0 : constants.O_DIRECTORY)));
      }
      const fd = handles.at(-1)!;
      const matches = () => {
        const st = fstatSync(fd, { bigint: true });
        return st.isFile() && st.nlink === 1n && st.dev === seal.dev && st.ino === seal.ino && st.ctimeNs === seal.ctimeNs;
      };
      if (!matches()) return;
      // The sealed inode and ctime bind the immutable bytes already read.
      // Keep file contents and hashing outside SQLite write transactions.
      if (snapshot) return snapshot;
      const { size } = fstatSync(fd, { bigint: true });
      if (size > BigInt(Math.min(maxFileBytes, remaining))) return;
      const bytes = Buffer.allocUnsafe(Number(size));
      for (let offset = 0; offset < bytes.length;) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null);
        if (!count) return;
        offset += count;
      }
      if (readSync(fd, Buffer.alloc(1), 0, 1, null)) return;
      if (matches() && createHash("sha256").update(bytes).digest("hex") === seal.sha256) return bytes;
    } finally { for (const fd of handles.reverse()) closeSync(fd); }
  }
  return { async verify({ fence, refs }) {
    if (process.platform !== "linux" || fence.nodeId !== nodeId) return unavailable;
    if (new Set(refs).size !== refs.length) return invalid;
    const snapshots: Buffer[] = [];
    const seals: Seal[] = [];
    function check(first: boolean) {
      let remaining = maxReceiptBytes;
      try {
        for (const [i, uri] of refs.entries()) {
          const parsed = parseArtifactUri(uri);
          if (parsed.nodeId !== nodeId || parsed.taskId !== fence.taskId ||
              !parsed.relativePath.startsWith("attempts/" + fence.attemptId + "/")) return invalid.kind;
          const seal = first ? lookup(uri) : seals[i];
          if (!seal) return unavailable.kind;
          const bytes = capture(uri, seal, remaining, snapshots[i]);
          if (!bytes) return invalid.kind;
          remaining -= bytes.length;
          if (first) { seals.push({ ...seal }); snapshots.push(bytes); }
        }
        return "verified" as const;
      } catch (error) {
        return ["ELOOP","ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") ? invalid.kind : unavailable.kind;
      }
    }
    const result = check(true);
    if (result !== "verified") return result === "invalid" ? invalid : unavailable;
    return { kind: "verified", recheck: () => check(false), read: index => Buffer.from(snapshots[index]!) };
  } };
}
