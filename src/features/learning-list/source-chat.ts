import type { SourceDraft, SourceIssue } from "./types";

export type SourceDraftCard = { draft: SourceDraft; issues: SourceIssue[]; requiresOrderConfirmation: true };
export type SourceChatMessage = { role: "user" | "assistant"; content: string };
export type StudyFacts = { kind: "capacity"; reason: "INSUFFICIENT_CAPACITY"; remainingSeconds: number; availableSeconds: number; minimumAdditionalSeconds: number; deadlineAlternative?: string };
export function readStudyFacts(value: unknown): StudyFacts | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const data = value as Record<string, unknown>;
  const seconds = (key: string) => Number.isSafeInteger(data[key]) && (data[key] as number) >= 0;
  const date = (entry: unknown) => typeof entry === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry);
  if (data.kind === "capacity" && data.reason === "INSUFFICIENT_CAPACITY" &&
    seconds("remainingSeconds") && seconds("availableSeconds") && seconds("minimumAdditionalSeconds") &&
    (data.deadlineAlternative === undefined || date(data.deadlineAlternative))) return data as StudyFacts;
  return undefined;
}
// 마감 확인 표현은 다양하지만 같은 정보를 묻는 경우 별도 카드로 반복하지 않는다.
export function repeatsConsultationQuestion(text: string, question: string): boolean {
  if (!text || !question) return false;
  if (text.includes(question)) return true;
  const asksDeadline = (value: string) => value.split(/[.!。\n]/).some(sentence =>
    (/[?？]/u.test(sentence) && /언제까지|며칠까지|몇\s*월\s*(?:며칠|까지)/u.test(sentence)) ||
    (/(마감|기한)/u.test(sentence) &&
      (/[?？]/u.test(sentence) && /(언제|날짜|며칠|어느\s*날)/u.test(sentence) ||
        /(?:알려|말씀해|정해)\s*(?:주세|주시겠)/u.test(sentence))));
  return asksDeadline(text) && asksDeadline(question);
}
// 서버 상담 메모는 별도로 유지하고, 전송하는 대화만 최근의 완전한 문답으로 제한한다.
export function recentConsultationMessages(messages: SourceChatMessage[]): SourceChatMessage[] {
  const latest = messages.at(-1);
  if (!latest || latest.role !== "user") return messages;
  const pairs: SourceChatMessage[][] = [];
  let length = latest.content.length;
  for (let index = messages.length - 2; index >= 1; index -= 2) {
    const user = messages[index - 1], assistant = messages[index];
    if (user.role !== "user" || assistant.role !== "assistant") break;
    const nextLength = length + user.content.length + assistant.content.length;
    if (pairs.length >= 15 || nextLength > 60000) break;
    pairs.unshift([user, assistant]); length = nextLength;
  }
  return [...pairs.flat(), latest];
}
export type ConsultationConditions = {
  availableSecondsPerDay: number;
  startDate: string;
  deadlineDate?: string;
  restWeekdays?: number[];
  maxItemsPerDay?: number;
  dateOverrides?: Array<{ date: string; totalSeconds: number }>;
};
export type SourceChatConsultation = {
  id: string;
  revision: number;
  conditions: Partial<ConsultationConditions>;
  displayed: Array<{ estimate: NonNullable<SourceChatConsultation["estimate"]>; dateBasis?: SourceChatConsultation["dateBasis"]; optionId?: string }>;
  comparison?: { id: string; selectedOptionId?: string };
  estimate?: {
    kind: "estimated";
    completionDate: string | null;
    studyDayCount: number;
    calendarDayCount: number;
    totalDurationSeconds: number;
    conditions: ConsultationConditions;
  };
  question?: string;
  confirmation?: { id: string; field: "deadlineDate"; dates: string[]; expiresAt: string };
  adopted?: Partial<ConsultationConditions>;
  dateBasis?: { baseDate: string; deadlineDate: string; mode: "after" | "inclusive" | "within"; days: number };
};
export function selectableComparison(consultation: SourceChatConsultation) {
  const { comparison, displayed } = consultation;
  if (typeof comparison?.id !== "string" || !comparison.id.trim() || displayed?.length !== 2 ||
    displayed.some(option => option?.estimate?.kind !== "estimated")) return null;
  const [first, second] = displayed;
  if (typeof first.optionId !== "string" || !first.optionId.trim() || typeof second.optionId !== "string" || !second.optionId.trim() ||
    first.optionId === second.optionId || (comparison.selectedOptionId !== undefined &&
      comparison.selectedOptionId !== first.optionId && comparison.selectedOptionId !== second.optionId)) return null;
  return { ...comparison, optionIds: [first.optionId, second.optionId] as const };
}
type ConsultationInput = { selection: { kind: "user"; sourceId: string; versionId: string }; id: string; revision: number; requestId?: string };
export class SourceChatError extends Error {
  constructor(message: string, public cards?: { proposalCards: unknown[]; sourceDraftCards: SourceDraftCard[]; toolResults: Array<{ message?: string }> },
    public code?: string) { super(message); }
}
export async function sendSourceChat<T>(body: { bindingToken: string; messages: SourceChatMessage[]; draftContext?: SourceDraft; localReminder?: boolean;
  consultation?: ConsultationInput }, signal: AbortSignal, transport: typeof fetch = fetch): Promise<T> {
  const response = await transport("/api/source-learning-plans/messages", { method: "POST", cache: "no-store", signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const cards = data?.stateChanged === false && Array.isArray(data.proposalCards) && Array.isArray(data.toolResults) && Array.isArray(data.sourceDraftCards)
      ? { proposalCards: data.proposalCards, toolResults: data.toolResults, sourceDraftCards: data.sourceDraftCards } : undefined;
    throw new SourceChatError(typeof data?.message === "string" ? data.message : "대화 요청에 실패했습니다.", cards,
      typeof data?.code === "string" ? data.code : undefined);
  }
  if (!data || typeof data !== "object") throw new SourceChatError("대화 응답을 확인하지 못했습니다.");
  return data as T;
}
