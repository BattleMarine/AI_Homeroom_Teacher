import type { ChatService } from "./llm-chat.js";
const budgets = new WeakMap<ChatService, { active: number; since: number; requests: number }>();
/** 같은 대화 전송기를 사용하는 모든 경로가 동시/빈도 한도를 공유한다. */
export function reserveChatRequest(service: ChatService): (() => void) | undefined {
  let budget = budgets.get(service);
  if (!budget) { budget = { active: 0, since: Date.now(), requests: 0 }; budgets.set(service, budget); }
  if (Date.now()-budget.since >= 60000) { budget.since = Date.now(); budget.requests = 0; }
  if (budget.active >= 2 || budget.requests >= 20) return undefined;
  budget.active++; budget.requests++;
  return () => { budget.active--; };
}
