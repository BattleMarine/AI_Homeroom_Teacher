import type { SourceDraft, SourceIssue } from "./types";

export type SourceDraftCard = { draft: SourceDraft; issues: SourceIssue[]; requiresOrderConfirmation: true };
export type SourceChatMessage = { role: "user" | "assistant"; content: string };
export type ConsultationConditions = {
  availableSecondsPerDay: number;
  startDate: string;
  deadlineDate?: string;
  restWeekdays?: number[];
  maxItemsPerDay?: number;
  dateOverrides?: Array<{ date: string; totalSeconds: number }>;
};
export type SourceChatConsultation = {
  token: string;
  estimate?: {
    kind: "estimated";
    completionDate: string | null;
    studyDayCount: number;
    calendarDayCount: number;
    totalDurationSeconds: number;
    conditions: ConsultationConditions;
  };
  question?: string;
  adopted?: Partial<ConsultationConditions>;
  dateBasis?: { baseDate: string; deadlineDate: string; mode: "after" | "inclusive" | "within"; days: number };
};
type ConsultationInput = { selection: { kind: "user"; sourceId: string; versionId: string }; token?: string };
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
