import { LearningListError, validDuplicates, type LearningListApi } from "../../src/features/learning-list/api";
import type { Binding, RegisterResponse, ReviewResponse, SourceIssue, UserSource } from "../../src/features/learning-list/types";

declare const __EXTENSION_API_ORIGIN__: string;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const issues = (value: unknown): SourceIssue[] => Array.isArray(value) ? value.filter((issue): issue is SourceIssue =>
  object(issue) && typeof issue.field === "string" && typeof issue.code === "string" && typeof issue.message === "string" &&
  (issue.rowIndex === undefined || Number.isInteger(issue.rowIndex) && (issue.rowIndex as number) >= 0)) : [];
const paths = new Set(["/api/llm-chat/students", "/api/llm-chat/bind", "/api/learning-source-reviews", "/api/learning-source-reviews/restore", "/api/learning-sources", "/api/learning-sources/query"]);
async function request(path: string, signal: AbortSignal, body?: unknown): Promise<unknown> {
  if (!paths.has(path) && !/^\/api\/learning-sources\/[A-Za-z0-9_-]{1,200}\/(?:hide|versions\/[A-Za-z0-9_-]{1,200}\/query)$/.test(path)) throw new Error("지원하지 않는 요청입니다.");
  let response: Response;
  try { response = await fetch(__EXTENSION_API_ORIGIN__ + path, { method: body === undefined ? "GET" : "POST", credentials: "omit", redirect: "error", cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) }); }
  catch { throw new Error("서버 연결 또는 응답을 확인하지 못했습니다. 등록 시도는 같은 내용으로만 재시도하세요."); }
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const data = object(value) ? value : {};
    throw new LearningListError(response.status, typeof data.code === "string" ? data.code : "REQUEST_FAILED",
      typeof data.message === "string" ? data.message : `서버 요청 실패 (HTTP ${response.status})`, issues(data.issues), validDuplicates(data.duplicates) ? data.duplicates : undefined);
  }
  if (!object(value)) throw new Error("서버 응답을 확인하지 못했습니다.");
  return value;
}
const invalid = (): never => { throw new Error("서버 응답을 확인하지 못했습니다."); };
function normalized(value: unknown): boolean {
  const metadata = (v: unknown) => object(v) && [v.providerId, v.providerName, v.externalId].every(field => field === null || typeof field === "string") &&
    !Object.hasOwn(v, "url");
  return object(value) && typeof value.title === "string" && typeof value.subjectCode === "string" && value.orderConfirmed === true &&
    metadata(value.source) && Array.isArray(value.items) && value.items.every(row => object(row) && typeof row.title === "string" &&
      Number.isInteger(row.sequence) && Number.isInteger(row.durationSeconds) && metadata(row.source));
}
export async function students(signal: AbortSignal): Promise<Array<{ studentId: string }>> {
  const value = await request("/api/llm-chat/students", signal);
  if (!object(value) || !Array.isArray(value.students) || !value.students.every(s => object(s) && typeof s.studentId === "string" && !!s.studentId) ||
    new Set(value.students.map(s => s.studentId)).size !== value.students.length) return invalid();
  return value.students;
}
export async function bind(studentId: string, signal: AbortSignal): Promise<Binding> {
  const value = await request("/api/llm-chat/bind", signal, { studentId });
  if (!object(value) || value.studentId !== studentId || typeof value.bindingToken !== "string" || !value.bindingToken) return invalid();
  return { studentId, bindingToken: value.bindingToken };
}
export const sourceApi: LearningListApi = {
  async review(bindingToken, draft, signal, metadataOnly, access) {
    const value = await request("/api/learning-source-reviews", signal, { bindingToken, draft, ...(metadataOnly ? { metadataOnly: true } : {}), ...(access === undefined ? {} : { access }) });
    if (!object(value) || value.snapshotSchema !== "metadata-v1" || !normalized(value.draft)) return invalid();
    return value as ReviewResponse;
  },
  async restore(bindingToken, reviewToken, draft, sourceId, versionId, signal) {
    const value = await request("/api/learning-source-reviews/restore", signal, { bindingToken, reviewToken, draft, sourceId, versionId });
    if (!object(value) || value.restored !== true) throw new Error("목록의 숨김 해제 결과를 확인하지 못했습니다.");
    return { restored: true };
  },
  async register(bindingToken, draft, reviewToken, idempotencyKey, signal, duplicateConfirmation, metadataOnly, access) {
    return await request("/api/learning-sources", signal, { bindingToken, draft, reviewToken, idempotencyKey, ...(duplicateConfirmation === undefined ? {} : { duplicateConfirmation }), ...(metadataOnly ? { metadataOnly: true } : {}), ...(access === undefined ? {} : { access }) }) as RegisterResponse;
  },
  async query(bindingToken, signal) {
    const value = await request("/api/learning-sources/query", signal, { bindingToken });
    if (!object(value) || !Array.isArray(value.sources) || !value.sources.every(source => object(source) && source.kind === "user" &&
      typeof source.ownerStudentId === "string" && typeof source.title === "string" && typeof source.subjectCode === "string" &&
      typeof source.sourceId === "string" && typeof source.versionId === "string")) return invalid();
    return { sources: value.sources as UserSource[] };
  },
  async hide(bindingToken, sourceId, signal) {
    const value = await request(`/api/learning-sources/${encodeURIComponent(sourceId)}/hide`, signal, { bindingToken });
    if (!object(value) || value.hidden !== true) throw new Error("목록 숨기기 결과를 확인하지 못했습니다. 목록을 다시 조회해주세요.");
    return { hidden: true };
  },
  async queryVersion(bindingToken, sourceId, versionId, signal) {
    const value = await request(`/api/learning-sources/${encodeURIComponent(sourceId)}/versions/${encodeURIComponent(versionId)}/query`, signal, { bindingToken });
    if (!object(value) || !object(value.source) || value.source.kind !== "user" || value.source.sourceId !== sourceId || value.source.versionId !== versionId ||
      typeof value.source.ownerStudentId !== "string" || typeof value.source.title !== "string" || !object(value.source.source) || !Array.isArray(value.source.items) ||
      !value.source.items.every(row => object(row) && typeof row.itemId === "string" && typeof row.title === "string" && typeof row.durationSeconds === "number")) return invalid();
    return { source: value.source as UserSource };
  },
};
