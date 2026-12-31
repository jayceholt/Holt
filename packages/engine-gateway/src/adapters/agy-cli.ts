import type { DriverLaunch, DriverStepInput, DriverStepResult, DriverToolPort, EngineSession,
  WorkerDriverV2, WorkerTokenUsage } from "@holt/contracts";
import { CliAdapter, identity, output, prompt } from "./cli.js";
import { decodeNdjson, ProtocolFault, record } from "./ndjson.js";
import { bounded } from "./process.js";

interface Pending {
  step: DriverStepInput;
  resolve(result: DriverStepResult): void;
  reject(error: ProtocolFault): void;
  received: boolean;
}

function usageMeter() {
  const previous: Record<"inputTokens" | "outputTokens" | "cacheReadTokens", number | null> = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  return (usage: WorkerTokenUsage) => {
    function delta(key: keyof typeof previous) {
      const current = usage[key];
      const baseline = previous[key];
      previous[key] = current;
      if (current === null || baseline === null) return null;
      const change = current - baseline;
      if (change < 0) throw new ProtocolFault();
      return change;
    }
    return { inputTokens: delta("inputTokens"), outputTokens: delta("outputTokens"),
      cacheReadTokens: delta("cacheReadTokens") };
  };
}

export class AgyCliAdapter extends CliAdapter implements WorkerDriverV2 {
  readonly engine = "agy";
  async open(input: DriverLaunch, _tools: DriverToolPort): Promise<EngineSession & { fault: AbortSignal }> {
    const launch = await this.launcher(input);
    const { writeTimeoutMs, turnTimeoutMs } = this.deadlines();
    const child = launch(["--model", input.model, "--input-format", "stream-json", "--output-format", "stream-json"]);
    const fault = new AbortController();
    const measure = usageMeter();
    let conversation: string | undefined, pending: Pending | undefined, closed = false;
    let expectedSessionTurn = 1;
    function fail() {
      if (closed) return;
      closed = true;
      pending?.reject(new ProtocolFault());
      fault.abort(new ProtocolFault());
      void child.stop();
    }
    async function read() {
      for await (const frame of decodeNdjson(child.stdout, child.diagnostics)) {
        if (closed || pending?.received) throw new ProtocolFault();
        if (frame.event === "init") {
          const init = record(frame.init);
          if (conversation || init.model !== input.model || init.cwd !== input.worktreeDir ||
              !Array.isArray(init.tools) || init.tools.length) throw new ProtocolFault();
          conversation = identity(frame.conversation_id);
          continue;
        }
        if (!pending || !conversation || (frame.conversation_id !== undefined && frame.conversation_id !== conversation))
          throw new ProtocolFault();
        if (frame.event === "step_update") {
          const update = record(frame.step_update);
          if (update.conversation_id !== conversation || update.step_type === "tool") throw new ProtocolFault();
          continue;
        }
        if (frame.event !== "result") throw new ProtocolFault();
        const result = record(frame.result);
        if (result.conversation_id !== conversation || result.status !== "SUCCESS" ||
            !Number.isSafeInteger(result.num_turns) || result.num_turns !== expectedSessionTurn) throw new ProtocolFault();
        const value = output(result.response, result.usage, pending.step);
        pending.received = true;
        pending.resolve({ ...value, tokenUsage: measure(value.tokenUsage) });
      }
      fail();
    }
    void read().catch(fail);
    void child.exit.then(fail);
    return {
      fault: fault.signal,
      async step(step) {
        if (closed || pending) throw new ProtocolFault();
        const message = { content: prompt(input, step, expectedSessionTurn === 1) };
        const answer = new Promise<DriverStepResult>((resolve, reject) => {
          pending = { step, resolve, reject, received: false };
        });
        try {
          const write = bounded(child.write(JSON.stringify({ event: "user", message }) + "\n"), writeTimeoutMs, child.signal);
          const [result] = await bounded(Promise.all([answer, write]), turnTimeoutMs, child.signal);
          await new Promise<void>(resolve => setImmediate(resolve));
          if (closed) throw new ProtocolFault();
          expectedSessionTurn++;
          return result;
        } catch {
          fail();
          await child.stop();
          throw new ProtocolFault();
        } finally { pending = undefined; }
      },
      async stop() {
        closed = true;
        pending?.reject(new ProtocolFault());
        return child.stop();
      },
    };
  }
}
