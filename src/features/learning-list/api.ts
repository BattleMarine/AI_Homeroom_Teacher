import type { NormalizedDraft, RegisterResponse, ReviewResponse, SourceAccessInput, SourceDraft, SourceDuplicates, SourceIssue, UserSource } from "./types";

export class LearningListError extends Error {
  constructor(public status: number, public code: string, message: string, public issues: SourceIssue[] = [], public duplicates?: SourceDuplicates) { super(message); }
}
export function validDuplicates(value: unknown): value is SourceDuplicates {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as SourceDuplicates;
  return (data.status === "checked" || data.status === "unidentified") && Array.isArray(data.matches) &&
    data.matches.every(item => !!item && typeof item.sourceId === "string" && !!item.sourceId && typeof item.versionId === "string" && !!item.versionId &&
      typeof item.title === "string" && !!item.matchedBy && typeof item.matchedBy.course === "boolean" && Array.isArray(item.matchedBy.items) &&
      item.matchedBy.items.every(id => !!id && typeof id.providerId === "string" && typeof id.externalId === "string") &&
      (item.matchedBy.sameComposition === undefined || item.matchedBy.sameComposition === true) &&
      (item.hidden === undefined || (item.hidden === true && item.matchedBy.sameComposition === true)) &&
      (item.startPointsDiffer === undefined || (item.startPointsDiffer === true && item.matchedBy.sameComposition === true))) &&
    (data.matches.length ? typeof data.confirmation === "string" && !!data.confirmation : data.confirmation === null);
}
async function request<T>(path: string, body: unknown, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, { method: "POST", cache: "no-store", signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const value: unknown = await response.json().catch(() => null);
  const data = value && typeof value === "object" ? value as Record<string, unknown> : {};
  if (!response.ok) throw new LearningListError(response.status, typeof data.code === "string" ? data.code : "REQUEST_FAILED",
    typeof data.message === "string" ? data.message : "목록 요청에 실패했습니다. 다시 시도해주세요.",
    Array.isArray(data.issues) ? data.issues.filter((issue): issue is SourceIssue => !!issue && typeof issue === "object" &&
      typeof issue.field === "string" && typeof issue.code === "string" && typeof issue.message === "string" &&
      (issue.rowIndex === undefined || Number.isInteger(issue.rowIndex) && issue.rowIndex >= 0)) : [], validDuplicates(data.duplicates) ? data.duplicates : undefined);
  if (!value || typeof value !== "object") throw new LearningListError(502, "INVALID_RESPONSE", "서버 응답을 확인하지 못했습니다.");
  return value as T;
}
export const learningListApi = {
  review: (bindingToken: string, draft: SourceDraft, signal: AbortSignal, metadataOnly?: boolean, access?: SourceAccessInput) =>
    request<ReviewResponse>("/api/learning-source-reviews", { bindingToken, draft, ...(metadataOnly ? { metadataOnly: true } : {}), ...(access === undefined ? {} : { access }) }, signal),
  async restore(bindingToken: string, reviewToken: string, draft: NormalizedDraft, sourceId: string, versionId: string, signal: AbortSignal) {
    const response = await request<{ restored?: unknown }>("/api/learning-source-reviews/restore", { bindingToken, reviewToken, draft, sourceId, versionId }, signal);
    if (response.restored !== true) throw new LearningListError(502, "INVALID_RESPONSE", "목록의 숨김 해제 결과를 확인하지 못했습니다.");
    return { restored: true as const };
  },
  register: (bindingToken: string, draft: SourceDraft, reviewToken: string, idempotencyKey: string, signal: AbortSignal, duplicateConfirmation?: string, metadataOnly?: boolean, access?: SourceAccessInput) =>
    request<RegisterResponse>("/api/learning-sources", { bindingToken, draft, reviewToken, idempotencyKey, ...(duplicateConfirmation === undefined ? {} : { duplicateConfirmation }), ...(metadataOnly ? { metadataOnly: true } : {}), ...(access === undefined ? {} : { access }) }, signal),
  query: (bindingToken: string, signal: AbortSignal) => request<{ sources: UserSource[] }>("/api/learning-sources/query", { bindingToken }, signal),
  async hide(bindingToken: string, sourceId: string, signal: AbortSignal) {
    const response = await request<{ hidden?: unknown }>(`/api/learning-sources/${encodeURIComponent(sourceId)}/hide`, { bindingToken }, signal);
    if (response.hidden !== true) throw new LearningListError(502, "INVALID_RESPONSE", "목록 숨기기 결과를 확인하지 못했습니다. 목록을 다시 조회해주세요.");
    return { hidden: true as const };
  },
  queryVersion: (bindingToken: string, sourceId: string, versionId: string, signal: AbortSignal) =>
    request<{ source: UserSource }>(`/api/learning-sources/${encodeURIComponent(sourceId)}/versions/${encodeURIComponent(versionId)}/query`, { bindingToken }, signal),
};
export type LearningListApi = typeof learningListApi;
