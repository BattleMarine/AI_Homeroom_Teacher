import type { CourseCatalogRepository } from "../course-catalog/course-catalog.types.js";
import type { LearningSourceRepository } from "./learning-source.types.js";
import type { LearningPlanSourceSelection } from "../learning-plan/learning-plan.repository.js";
import { LearningPlanRepositoryError } from "../learning-plan/learning-plan.repository.js";
import { LearningPlanInputError } from "../learning-plan/learning-plan.calendar.js";
import { normalizeLearningPlanCatalogs } from "../learning-plan/learning-plan.catalog.js";
import { normalizeLearningSourceDraft } from "./learning-source.normalize.js";
import { matches, type Schema } from "../llm-chat/learning-plan-tools.js";
import { normalizeLearningPlanSources } from "../learning-plan/learning-plan.sources.js";
import { projectLearningPlanSourceMetadata } from "./learning-source.metadata.js";
import { projectLearningPlanCatalogMetadata, learningPlanMetadataHash } from "../learning-plan/learning-plan.metadata.js";

export const candidateQuerySchema: Schema = { type: "object", properties: { query: { type: "string", minLength: 1, maxLength: 200 }, subjectCode: { type: "string", minLength: 1, maxLength: 100 } }, additionalProperties: false };
const text: Schema = { anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }] };
const metadata: Schema = { anyOf: [{ type: "null" }, { type: "object", additionalProperties: false, properties: {
  providerId: text, providerName: text, externalId: text,
} }] };
export const sourceDraftSchema: Schema = { type: "object", additionalProperties: false, properties: { title: text,
  subjectCode: { anyOf: [{ type: "string", maxLength: 100 }, { type: "null" }] }, orderConfirmed: { type: "boolean" }, source: metadata,
  items: { type: "array", maxItems: 1000, items: { type: "object", additionalProperties: false, properties: { title: text,
    sequence: { anyOf: [{ type: "integer", minimum: 0, maximum: 100000 }, { type: "null" }] },
    durationSeconds: { anyOf: [{ type: "integer", minimum: 1, maximum: 2147483647 }, { type: "null" }] }, source: metadata,
    startPoint: { type: "object", required: ["mode", "positionSeconds"], additionalProperties: false, properties: {
      mode: { type: "string", enum: ["from-start", "resume"] }, positionSeconds: { type: "integer", minimum: 0, maximum: 2147483647 },
    } } } } } } };
export function prepareLearningSourceDraft(value: unknown) {
  if (!matches(sourceDraftSchema, value)) throw new LearningPlanInputError("INVALID_DRAFT_CONTEXT", "초안의 필드와 입력 크기를 확인해주세요.");
  const draft = { ...structuredClone(value as Record<string, unknown>), orderConfirmed: false };
  const normalized = normalizeLearningSourceDraft(draft);
  return { draft, issues: normalized.kind === "invalid" ? normalized.issues : [], requiresOrderConfirmation: true as const };
}
export type LearningSourceCandidate = { selection: LearningPlanSourceSelection; title: string; subjectCode: string; visibility: "private" | "public";
  providerName: string | null; itemCount: number; totalDurationSeconds: number; reason: string };
export function createLearningSourceCandidates(catalog: CourseCatalogRepository, sources: LearningSourceRepository) {
  async function ownedCandidates(studentId: string): Promise<LearningSourceCandidate[]> {
    return normalizeLearningPlanSources(await sources.listOwned({ studentId })).sourceSnapshots.map(source => ({
      selection: { kind: "user", sourceId: source.sourceId, versionId: source.versionId }, title: source.title, subjectCode: source.subjectCode,
      visibility: "private", providerName: source.source.providerName, itemCount: source.items.length,
      totalDurationSeconds: source.items.reduce((sum, item) => sum + item.durationSeconds, 0), reason: "학생이 등록한 비공개 목록",
    }));
  }
  function matching(candidates: LearningSourceCandidate[], input: { query?: string; subjectCode?: string }) {
    const query = input.query?.trim().toLocaleLowerCase();
    return candidates.filter((item) => (!input.subjectCode || item.subjectCode === input.subjectCode) && (!query || `${item.title} ${item.subjectCode} ${item.providerName ?? ""}`.toLocaleLowerCase().includes(query)))
      .map((item) => ({ ...item, reason: query || input.subjectCode ? `${item.reason} · 명시한 검색 조건과 일치` : item.reason }));
  }
  return {
    async queryOwned(studentId: string, input: { query: string }) {
      if (!matches(candidateQuerySchema, input) || !input.query.trim()) throw new LearningPlanInputError("INVALID_CANDIDATE_QUERY", "원본 식별 검색어를 확인해주세요.");
      return matching(await ownedCandidates(studentId), input);
    },
    async get(studentId: string, selection: LearningPlanSourceSelection) {
      if (selection.kind === "user") { const source = await sources.getOwnedVersion({ studentId, sourceId: selection.sourceId, versionId: selection.versionId });
        if (!source) throw new LearningPlanRepositoryError("NOT_FOUND", "접근 가능한 원본이 없습니다."); return projectLearningPlanSourceMetadata(source); }
      const found = await catalog.getCourseCatalog(selection.courseId);
      if (!found) throw new LearningPlanRepositoryError("NOT_FOUND", "공개 원본이 없습니다.");
      if (selection.subjectCode !== found.course.primarySubject) throw new LearningPlanInputError("SUBJECT_COURSE_MISMATCH", "공개 강좌의 과목이 다릅니다.");
      const metadataCatalog = projectLearningPlanCatalogMetadata([{ subjectCode: selection.subjectCode, catalog: found }])[0].catalog;
      const metadataHash = learningPlanMetadataHash([], [{ subjectCode: selection.subjectCode, catalog: metadataCatalog }]);
      return { snapshotSchema: "metadata-v1", kind: "catalog", sourceId: metadataCatalog.course.id, versionId: metadataHash, versionNumber: null,
        visibility: "public", title: metadataCatalog.course.title, subjectCode: metadataCatalog.course.primarySubject,
        source: { providerId: metadataCatalog.course.provider.id, providerName: metadataCatalog.course.provider.name, externalId: null },
        items: metadataCatalog.lessons.map(item => ({ itemId: item.id, title: item.title, sequence: item.sequence, durationSeconds: item.duration.seconds,
          source: { providerId: metadataCatalog.course.provider.id, providerName: metadataCatalog.course.provider.name, externalId: null } })), metadataHash };
    },
    async query(studentId: string, input: { query?: string; subjectCode?: string }) {
      if (!matches(candidateQuerySchema, input)) throw new LearningPlanInputError("INVALID_CANDIDATE_QUERY", "검색 조건을 확인해주세요.");
      const candidates: LearningSourceCandidate[] = [];
      for (const course of await catalog.listCourses()) {
        const found = await catalog.getCourseCatalog(course.id); if (!found) throw new LearningPlanRepositoryError("NOT_FOUND", "공개 원본을 찾을 수 없습니다.");
        const norm = normalizeLearningPlanCatalogs([{ subjectCode: course.primarySubject, catalog: found }], ["lecture", "mock_exam"]);
        if (norm.kind !== "normalized") throw new LearningPlanInputError("INVALID_CATALOG", "공개 원본의 메타데이터가 유효하지 않습니다.");
        candidates.push({ selection: { kind: "catalog", subjectCode: course.primarySubject, courseId: course.id }, title: course.title, subjectCode: course.primarySubject,
          visibility: "public", providerName: course.provider.name, itemCount: norm.items.length, totalDurationSeconds: norm.totalDurationSeconds, reason: "접근 가능한 공개 강좌" });
      }
      return matching([...candidates, ...await ownedCandidates(studentId)], input);
    },
  };
}
export type LearningSourceCandidates = ReturnType<typeof createLearningSourceCandidates>;
