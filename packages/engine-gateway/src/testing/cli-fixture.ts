import { closeSync } from "node:fs";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";

const args = process.argv.slice(2);
const mode = args[args.indexOf("--model") + 1]!;
const hang = () => setInterval(() => {}, 1000);
const send = (frame: unknown) => console.log(JSON.stringify(frame));
const usage = { input_tokens: 8, output_tokens: 2 };
if (args.includes("--version")) console.log("fixture 1");
else if (args.includes("--help")) console.log("--sandbox --json resume --input-format --output-format stream-json");
else if (mode === "noRead") hang();
else if (args[0] === "exec") {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const step = JSON.parse(raw);
  const first = !!step.systemStatic;
  assert.deepEqual(args, ["exec", "--json", "--sandbox", "read-only", "--model", mode,
    ...(first ? [] : ["resume", "thread-1"]), "-"]);
  send({ type: "thread.started", thread_id: !first && mode === "cross" ? "other" : "thread-1" });
  if (mode !== "missing" && mode !== "order") send({ type: "turn.started" });
  if (mode === "twice") send({ type: "turn.started" });
  if (mode === "failed" || mode === "error") send({ type: mode === "failed" ? "turn.failed" : "error" });
  if (mode.startsWith("item.")) {
    const [type, item] = mode.split(":");
    send({ type, item: { type: item, text: "fixture" } });
  }
  if (mode !== "empty") send({ type: "item.completed", item: { type: "agent_message", text: raw } });
  if (mode === "order") send({ type: "turn.started" });
  if (mode === "silent") hang();
  else if (mode !== "eof") send({ type: "turn.completed", usage });
  if (mode === "duplicate") send({ type: "turn.completed", usage });
  if (mode === "hangExit") hang();
  if (mode === "exit") process.exitCode = 1;
} else {
  assert.deepEqual(args, ["--model", mode, "--input-format", "stream-json", "--output-format", "stream-json"]);
  const conversation_id = "conversation-1";
  send({ event: "init", conversation_id, init: { model: mode === "mismatch" ? "other" : mode, cwd: process.cwd(), tools: [] } });
  let turns = 0, previous: unknown;
  if (mode === "epipe") {
    send({ event: "result", result: { conversation_id, num_turns: 1, response: "early", status: "SUCCESS", usage } });
    setTimeout(() => closeSync(0), 30);
    hang();
  } else {
    for await (const line of createInterface({ input: process.stdin })) {
      const frame = JSON.parse(line);
      assert.deepEqual(frame, { event: "user", message: { content: frame.message.content } });
      const step = JSON.parse(frame.message.content);
      assert.equal(!!step.systemStatic, ++turns === 1);
      if (mode === "eof") process.exit(0);
      if (mode === "silent") continue;
      if (mode === "late" && turns === 2) {
        await new Promise(resolve => setTimeout(resolve, 20));
        send(previous);
        continue;
      }
      send({ event: "step_update", step_update: { conversation_id: mode === "update" ? "other" : conversation_id } });
      const result = { event: "result", result: {
        conversation_id: mode === "cross" && turns > 1 ? "other" : conversation_id,
        response: frame.message.content, status: mode === "error" ? "ERROR" : "SUCCESS",
        num_turns: mode === "missing" ? undefined : mode === "skip" ? 2 : mode === "zero" ? 0 : mode === "fraction" ? 1.5 : turns,
        usage: mode === "gaps" ? {
          input_tokens: turns === 2 ? null : turns * 8,
          output_tokens: turns === 3 ? undefined : turns * 2,
          cached_input_tokens: turns === 1 ? null : turns * 3,
        } : { input_tokens: mode === "rollback" && turns === 2 ? 1 : turns * 8,
          output_tokens: mode === "negative" ? -1 : mode === "overflow" ? 1e100 : turns * 2, ...(mode === "cache" && { cached_input_tokens: turns ** 2 }) },
      } };
      previous = result;
      if (mode === "idle") setTimeout(() => process.stdout.end(), 80);
      if (mode === "unsolicited") setTimeout(() => send(result), 80);
      if (mode === "duplicate") process.stdout.write([result, result].map(x => JSON.stringify(x) + "\n").join(""));
      else send(result);
    }
  }
}
