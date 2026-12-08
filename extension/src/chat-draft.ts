type Reply = { ok?: boolean; text?: unknown };
type Runtime = { sendMessage(message: unknown): Promise<Reply> };
const runtime = () => (globalThis as { chrome?: { runtime?: Runtime } }).chrome?.runtime;
async function request(message: Record<string, unknown>): Promise<Reply> {
  const api = runtime();
  if (!api) throw new Error();
  const response = await api.sendMessage({ type: "study-chat-draft", ...message });
  if (!response?.ok) throw new Error();
  return response;
}
export function chatDraftStore(studentId: string) {
  const owner = crypto.randomUUID();
  const send = (action: string, extra: Record<string, unknown> = {}) => request({ action, studentId, owner, ...extra });
  let queue = Promise.resolve();
  let latest = "";
  function serial<T>(action: () => Promise<T>): Promise<T> {
    const result = queue.then(action);
    queue = result.then(() => {}, () => {});
    return result;
  }
  return {
    open() { return serial(async () => { const result = await send("open"); if (typeof result.text !== "string") throw new Error(); latest = result.text; return result.text; }); },
    set(text: string) { latest = text; return serial(async () => { await send("set", { text }); }); },
    flush() { return serial(async () => { await send("set", { text: latest }); }); },
  };
}
export async function discardChatDraft() { await request({ action: "clear-student" }); }
