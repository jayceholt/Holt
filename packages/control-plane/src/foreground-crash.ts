// Child process owned by E2E-07/08. Stop automatic claims to isolate each crash window.
import { createControlPlaneRuntime, createForegroundFetch, localBearer } from "./index.js";
const [, , dbFile, endpoint, phase] = process.argv;
const runtime = await createControlPlaneRuntime({ dbFile, llm: createForegroundFetch({
  endpoint: endpoint!, model: "test", apiKey: "test-local-token" }),
  auth: localBearer("test-local-token", { actorId: "user", principalId: "user", scopes: [] }) });
await runtime.orchestrator.stop();
process.on("message", () => {
  if (phase !== "pending") {
    const row = runtime.store.ingressInbox.claimNext({ nowMs: Date.now() })!;
    if (phase === "committed") runtime.store.ingressCompletion.commitProcessed(row, {
      kind: "quick", sessionId: "chat", reply: { replyId: "reply", channel: "web_client", conversationKey: "chat",
        mode: "instant_reply", summary: "durable", createdAt: Date.now(), artifactRefs: [], notifyLevel: "silent" },
    });
  }
  process.exit(0);
});
process.send!(runtime.url);
