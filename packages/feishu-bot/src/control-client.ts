import type { ApprovalResolutionV1, ControlPlaneError, IngressAccepted, PostedResult, WorkspaceSnapshot } from "@holt/contracts";
import type { FeishuIngressRequest } from "@holt/ingress-adapter";

export interface ControlClientOptions {
  cpBaseUrl: string; cpOrigin: string; fetch?: typeof fetch; timeoutMs?: number;
}
export type ControlCallOutcome<T> =
  | { status: "ok"; data: T }
  | { status: "card_archived" }
  | { status: "version_conflict" } | { status: "choice_expired" } | { status: "idempotency_conflict" }
  | { status: "auth_error"; httpStatus: 401 | 403 }
  | { status: "bad_request"; httpStatus: number }
  | { status: "retryable"; reason: string };

export class ControlPlaneClient {
  constructor(private readonly options: ControlClientOptions) {}
  submitFeishuPrompt(bearerToken: string, request: FeishuIngressRequest, idempotencyKey: string) {
    return this.call<IngressAccepted>(bearerToken, "/v1/ingress/feishu", request, idempotencyKey);
  }
  decideApproval(bearerToken: string, approvalId: string,
    input: { expectedRevision: 1; decision: "approve" | "reject" }, idempotencyKey: string) {
    return this.call<ApprovalResolutionV1>(bearerToken, "/v1/approvals/" + encodeURIComponent(approvalId) + "/decide", input, idempotencyKey);
  }
  pickDisambiguation(bearerToken: string, choiceId: string,
    input: { expectedRevision: 1; cardId: string }, idempotencyKey: string) {
    return this.call<PostedResult>(bearerToken, "/v1/disambiguations/" + encodeURIComponent(choiceId) + "/pick", input, idempotencyKey);
  }
  getWorkspace(bearerToken: string) {
    return this.call<WorkspaceSnapshot>(bearerToken, "/v1/workspace");
  }
  private async call<T>(token: string, path: string, body?: unknown, key?: string): Promise<ControlCallOutcome<T>> {
    const { cpBaseUrl, cpOrigin, fetch: request = fetch, timeoutMs = 5000 } = this.options;
    try {
      const response = await request(new URL(path, cpBaseUrl), {
        method: key === undefined ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: "Bearer " + token, ...(key === undefined ? {} :
          { Origin: cpOrigin, "Content-Type": "application/json", "Idempotency-Key": key }) },
        body: JSON.stringify(body),
      });
      const { status: httpStatus } = response;
      if (response.ok) return { status: "ok", data: await response.json() as T };
      const error = await response.json().catch(() => null) as ControlPlaneError | null;
      const code = error?.error?.code;
      if (httpStatus === 401 || httpStatus === 403) return { status: "auth_error", httpStatus };
      if (httpStatus === 429 || httpStatus >= 500) return { status: "retryable", reason: "http_" + httpStatus };
      if (httpStatus === 409 && code === "CARD_ARCHIVED") return { status: "card_archived" };
      if (httpStatus === 409 && code === "VERSION_CONFLICT") return { status: "version_conflict" };
      if (httpStatus === 409 && code === "IDEMPOTENCY_CONFLICT") return { status: "idempotency_conflict" };
      if (httpStatus === 410 && code === "CHOICE_EXPIRED") return { status: "choice_expired" };
      return { status: "bad_request", httpStatus };
    } catch { return { status: "retryable", reason: "transport" }; }
  }
}
