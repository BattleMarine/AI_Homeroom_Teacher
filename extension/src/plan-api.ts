import { ChatApiError, type chatRequest } from "../../src/features/llm-chat/llm-chat.api";
import { sendSourceChat } from "../../src/features/learning-list/source-chat";

declare const __EXTENSION_API_ORIGIN__: string;
const fixed = new Set(["/api/source-learning-plans/current", "/api/source-learning-plans/proposals/create",
  "/api/source-learning-plans/proposals/rebalance", "/api/source-learning-plans/proposals/adjust", "/api/source-learning-plans/proposals/remove-source",
  "/api/source-learning-plans/progress", "/api/source-learning-plans/feedback", "/api/source-learning-plans/messages", "/api/source-learning-plans/consultations/resume", "/api/source-learning-plans/consultations/answer", "/api/source-learning-plans/consultations/request-status",
  "/api/source-learning-plans/consultations/select-option",
  "/api/learning-sources/candidates/query", "/api/learning-sources/candidates/recommend", "/api/learning-sources/candidates/get"]);
function allowed(path: string) { return fixed.has(path) || /^\/api\/source-learning-plans\/proposals\/[A-Za-z0-9_-]{1,200}\/confirm$/.test(path)
  || /^\/api\/learning-sources\/[A-Za-z0-9_-]{1,200}\/versions\/[A-Za-z0-9_-]{1,200}\/access\/query$/.test(path)
  || /^\/api\/learning-sources\/catalogs\/[A-Za-z0-9_-]{1,200}\/access\/query$/.test(path); }
export const planFetch: typeof fetch = async (input, init) => {
  if (typeof input !== "string" || !allowed(input) || init?.method !== "POST") throw new Error("허용하지 않는 요청입니다.");
  const timeout = input === "/api/source-learning-plans/messages" ? 70000 : 30000;
  try { return await fetch(__EXTENSION_API_ORIGIN__ + input, { ...init, credentials: "omit", redirect: "error", cache: "no-store",
    signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout) }); }
  catch { throw new Error("서버 연결 또는 응답을 확인하지 못했습니다. 상태를 확인하고 다시 시도해주세요."); }
};
export const planRequest: typeof chatRequest = async <T,>(path: string, signal: AbortSignal, body?: unknown): Promise<T> => {
  const response = await planFetch(path, { method: "POST", signal, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const value = await response.json().catch(() => null);
  if (!response.ok) throw new ChatApiError(response.status, typeof value?.code === "string" ? value.code : "REQUEST_FAILED",
    typeof value?.message === "string" ? value.message : "서버 요청에 실패했습니다. 다시 시도해주세요.");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ChatApiError(502, "INVALID_RESPONSE", "올바른 서버 응답을 받지 못했습니다.");
  return value as T;
};
export const planChat: typeof sendSourceChat = (body, signal) => sendSourceChat({ ...body, localReminder:true }, signal, planFetch);
