import type { DriverLaunch, DriverToolPort, EngineSession, WorkerDriverV2 } from "@holt/contracts";
import { bounded } from "./process.js";
import { CliAdapter, identity, output, prompt } from "./cli.js";
import { decodeNdjson, ProtocolFault, record } from "./ndjson.js";

export class CodexCliAdapter extends CliAdapter implements WorkerDriverV2 {
  readonly engine = "codex";
  async open(input: DriverLaunch, _tools: DriverToolPort): Promise<EngineSession> {
    const { writeTimeoutMs, turnTimeoutMs, exitTimeoutMs } = this.deadlines();
    const launch = await this.launcher(input);
    let thread: string | undefined, active: ReturnType<typeof launch> | undefined;
    let closed = false;
    return {
      async step(step) {
        if (closed || active) throw new ProtocolFault();
        const args = ["exec", "--json", "--sandbox", "read-only", "--model", input.model];
        if (thread) args.push("resume", thread);
        const child = active = launch([...args, "-"]);
        try {
          let deadline = performance.now() + turnTimeoutMs;
          const remaining = () => {
            const ms = deadline - performance.now();
            if (ms <= 0) throw new ProtocolFault();
            return ms;
          };
          await bounded(child.write(prompt(input, step, !thread), true), Math.min(writeTimeoutMs, remaining()), child.signal);
          let bound = false, text: unknown, result;
          let state: "idle" | "started" | "completed" = "idle";
          const frames = decodeNdjson(child.stdout, child.diagnostics);
          while (true) {
            const ms = remaining();
            const next = await bounded(frames.next(), ms, child.signal);
            if (next.done) break;
            const frame = next.value;
            if (state === "completed" || closed) throw new ProtocolFault();
            if (!bound) {
              if (frame.type !== "thread.started") throw new ProtocolFault();
              const id = identity(frame.thread_id);
              if (thread && thread !== id) throw new ProtocolFault();
              thread = id;
              bound = true;
              continue;
            }
            if (frame.thread_id !== undefined && frame.thread_id !== thread) throw new ProtocolFault();
            switch (frame.type) {
              case "turn.started":
                if (state !== "idle") throw new ProtocolFault();
                state = "started";
                break;
              case "item.started":
              case "item.updated":
              case "item.completed": {
                if (state !== "started") throw new ProtocolFault();
                const item = record(frame.item);
                if (item.type !== "agent_message" && item.type !== "reasoning") throw new ProtocolFault();
                if (frame.type === "item.completed" && item.type === "agent_message") text = item.text;
                break;
              }
              case "turn.completed":
                if (state !== "started") throw new ProtocolFault();
                state = "completed";
                deadline = performance.now() + exitTimeoutMs;
                result = output(text, frame.usage, step);
                break;
              case "turn.failed":
              case "error": throw new ProtocolFault();
              default: throw new ProtocolFault();
            }
          }
          if (!result || await bounded(child.exit, remaining(), child.signal) !== 0 || closed) throw new ProtocolFault();
          if (await child.stop() !== "stopped" || closed) throw new ProtocolFault();
          active = undefined;
          return result;
        } catch {
          closed = true;
          await child.stop();
          throw new ProtocolFault();
        }
      },
      async stop() {
        closed = true;
        return active ? active.stop() : "stopped";
      },
    };
  }
}
