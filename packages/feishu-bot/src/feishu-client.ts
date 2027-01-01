import { FeishuApiError, requestFeishu, type TenantTokenProvider, type TenantTokenOptions } from "./tenant-token.js";
export { FeishuApiError };
export interface FeishuClientOptions extends Pick<TenantTokenOptions, "baseUrl" | "fetch" | "timeoutMs"> {
  tokenProvider: Pick<TenantTokenProvider, "getToken" | "invalidate">;
}
type Card = { card: unknown; uuid?: string };
const messages = "im/v1/messages";
function interactive({ card, uuid }: Card) {
  return { msg_type: "interactive", content: JSON.stringify(card), ...(uuid && { uuid }) };
}
export class FeishuClient {
  constructor(private readonly options: FeishuClientOptions) {}
  sendCard(input: Card & { chatId: string }) {
    return this.post(messages + "?receive_id_type=chat_id", { receive_id: input.chatId, ...interactive(input) });
  }
  replyCard(input: Card & { messageId: string; replyInThread?: boolean }) {
    return this.post(messages + "/" + encodeURIComponent(input.messageId) + "/reply",
      { ...interactive(input), ...(input.replyInThread && { reply_in_thread: true }) });
  }
  async patchCard({ messageId, card }: { messageId: string; card: unknown }) {
    await this.call(messages + "/" + encodeURIComponent(messageId), { content: JSON.stringify(card) }, "PATCH");
  }
  private async post(path: string, body: unknown) {
    const messageId = (await this.call(path, body, "POST")).data?.message_id;
    if (typeof messageId !== "string" || !messageId.trim()) throw new FeishuApiError(false);
    return { messageId };
  }
  private async call(path: string, body: unknown, method: string) {
    const { tokenProvider } = this.options;
    for (let attempt = 0; ; attempt++) {
      const token = await tokenProvider.getToken();
      const { ok, result, status } = await requestFeishu(this.options, path, body, method, token);
      if (ok) return result;
      if (status === 429 || status >= 500) throw new FeishuApiError(true);
      if (status === 401 || [99991661, 99991663, 99991664, 99991668].includes(result.code ?? -1)) {
        tokenProvider.invalidate(token);
        if (!attempt) continue;
      }
      throw new FeishuApiError(false);
    }
  }
}
