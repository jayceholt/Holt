import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AssembledContext } from "@holt/contracts";
import { createForegroundFetch } from "./foreground-fetch.js";

export const context: AssembledContext = { scope: "foreground_router", systemStatic: ["Be concise."],
  staticPrefixHash: "", history: [], latestUserDynamic: { userInput: "hi", activeTaskSummaries: [],
    recalledMemory: [], spilledFileRefs: [] } };
export const card = { cardId: "A", title: "One", progress: "open", goal: "work", updatedAt: 1 };
export const delta = (content: string) => "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n";
export const done = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
export function answer(res: ServerResponse, content: string) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
}
type Request = { stream: boolean; messages: { role: string; content: string }[] };
export async function provider(respond: (res: ServerResponse, body: Request, n: number) => void | Promise<void>,
  run: (fixture: { llm: ReturnType<typeof createForegroundFetch>; calls: Request[]; endpoint: string }) => Promise<void>) {
  const calls: Request[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.headers.authorization !== "Bearer test-local-token") {
      res.writeHead(401).end(); return;
    }
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    calls.push(body);
    await respond(res, body, calls.length);
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No loopback address");
    const endpoint = "http://127.0.0.1:" + address.port + "/chat/completions";
    await run({ llm: createForegroundFetch({ endpoint, model: "test", apiKey: "test-local-token" }), calls, endpoint });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
