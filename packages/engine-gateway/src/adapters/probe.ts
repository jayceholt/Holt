import { spawn } from "node:child_process";
import { safeBinary, type CliExecutable } from "./executable.js";
import { bounded, type ProcessTreePort } from "./process.js";

export class ProbeStopFault extends Error {}

export async function runProbe(exe: CliExecutable, args: readonly string[], timeoutMs: number, tree?: ProcessTreePort) {
  if (!tree || !safeBinary(exe, process.platform) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error("Invalid probe");
  const child = spawn(exe.file, [...exe.prefixArgs, ...args], {
    shell: false, windowsHide: true, detached: process.platform !== "win32", env: {}, stdio: ["ignore", "pipe", "pipe"],
  });
  const chunks: Buffer[] = [];
  let total = 0, failed = false;
  const exit = new Promise<number | null>(resolve => {
    const fail = () => { failed = true; resolve(null); };
    child.once("error", fail);
    child.once("exit", resolve);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("error", fail).on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > 65536) fail();
        else if (stream === child.stdout) chunks.push(chunk);
      });
    }
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  // A descendant may hold the pipes open. Reap the tree before awaiting close.
  const code = await bounded(exit, timeoutMs).catch(() => null);
  const pid = child.pid;
  try {
    if (pid) {
      let gone = false;
      if (code !== null) {
        try { gone = await bounded(tree.confirmedGone(pid)); }
        catch { /* Still attempt containment cleanup when inspection fails. */ }
      }
      if (gone !== true) await bounded(tree.terminate(pid));
      await bounded(closed);
      if (await bounded(tree.confirmedGone(pid)) !== true) throw new ProbeStopFault();
    }
  } catch {
    throw new ProbeStopFault("Probe tree stop unconfirmed");
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
  }
  return { exitCode: failed || code !== 0 ? null : 0, stdout: Buffer.concat(chunks).toString("utf8") };
}
