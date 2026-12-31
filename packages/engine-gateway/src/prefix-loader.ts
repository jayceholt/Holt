import { computeStaticPrefixHash, type StaticPrefixSpec } from "@holt/contracts";
import type { PrefixLoaderPort } from "./ports.js";

export class WorkerPrefixMismatchError extends Error {
  readonly code = "WORKER_PREFIX_MISMATCH";
  constructor() {
    super("WORKER_PREFIX_MISMATCH");
  }
}

export async function loadVerifiedStaticPrefix(loader: PrefixLoaderPort, spec: StaticPrefixSpec): Promise<readonly string[]> {
  const expected = spec.staticPrefixHash;
  const segments = Object.freeze([...await loader.load(spec)]);
  if (computeStaticPrefixHash(segments) !== expected) throw new WorkerPrefixMismatchError();
  return segments;
}
