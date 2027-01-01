import { isValidSegmentId, type RouteAnchor } from "@holt/contracts";

export function extractPromptAnchors(text: string): Pick<RouteAnchor, "explicitCommand" | "explicitTaskId"> {
  const [first, second] = text.trim().split(/\s+/, 2);
  switch (first) {
    case "/new": return { explicitCommand: "new" };
    case "/status": return { explicitCommand: "status" };
    case "/cancel": return { explicitCommand: "cancel" };
  }
  const token = first === "/steer" ? second : first;
  if (!token?.startsWith("#")) return {};
  const id = token.slice(1);
  if (!isValidSegmentId(id)) return {};
  return first === "/steer"
    ? { explicitCommand: "steer", explicitTaskId: id }
    : { explicitTaskId: id };
}
