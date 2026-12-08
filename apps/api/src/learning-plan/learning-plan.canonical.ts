import { createHash } from "node:crypto";
import { canonicalLearningPlanJson } from "./learning-plan.catalog-basis.js";
import { LearningPlanInputError } from "./learning-plan.calendar.js";
import { assertCanonicalMetadataStructure, canonicalLearningSourceSnapshot } from "../learning-source/learning-source.canonical.js";
import type { LearningSourceMetadataSnapshot } from "../learning-source/learning-source.types.js";
import { isLearningStartPoint, sameLearningStartPoint } from "../learning-source/learning-source.start-point.js";
import { canonicalCourseCatalogMetadata, type CourseCatalogMetadata } from "../course-catalog/course-catalog.metadata.js";
import type { LearningPlanCandidate } from "./learning-plan.repository.js";
import type { LearningPlanCatalogItem, LearningPlanExcludedItem } from "./learning-plan.types.js";
import { normalizeLearningPlanCatalogs } from "./learning-plan.catalog.js";

export type CanonicalLearningPlanCatalogSelection = { subjectCode: string; catalog: CourseCatalogMetadata };
export type CanonicalLearningPlanCandidate = Omit<LearningPlanCandidate, "snapshotSchema" | "sourceSnapshots" | "catalogSnapshot"> & {
  snapshotSchema: "metadata-v1";
  sourceSnapshots?: LearningSourceMetadataSnapshot[];
  catalogSnapshot: CanonicalLearningPlanCatalogSelection[];
};
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function normalizeCanonicalLearningPlanSources(sources: readonly LearningSourceMetadataSnapshot[]) {
  const sourceSnapshots = sources.map(canonicalLearningSourceSnapshot).sort((a, b) => compare(a.sourceId, b.sourceId) || compare(a.versionId, b.versionId));
  if (new Set(sourceSnapshots.map(source => source.sourceId)).size !== sourceSnapshots.length)
    throw new LearningPlanInputError("INVALID_SOURCE_SELECTION", "원본이 중복되었습니다.");
  const items: LearningPlanCatalogItem[] = sourceSnapshots.flatMap(source => source.items.map(item => ({
    reference: { kind: "user" as const, sourceId: source.sourceId, versionId: source.versionId, itemId: item.itemId },
    courseId: `user:${source.sourceId}:${source.versionId}`, lessonId: `user:${item.itemId}`, subjectCode: source.subjectCode,
    sequence: item.sequence, durationSeconds: item.durationSeconds, lessonType: "lecture" as const,
    ...(item.startPoint === undefined ? {} : { startPoint: item.startPoint }),
  })));
  const totalDurationSeconds = items.reduce((sum, item) => sum + item.durationSeconds, 0);
  if (!Number.isSafeInteger(totalDurationSeconds)) throw new LearningPlanInputError("UNSAFE_DURATION_TOTAL", "총 학습 시간 범위를 초과합니다.");
  return { kind: "normalized" as const, sourceSnapshots, items, totalDurationSeconds, excludedItems: [] as LearningPlanExcludedItem[] };
}

export function canonicalLearningPlanMetadataHash(sources: readonly LearningSourceMetadataSnapshot[], catalogs: readonly CanonicalLearningPlanCatalogSelection[] = []): string {
  const { sourceSnapshots } = normalizeCanonicalLearningPlanSources(sources);
  const courseIds = new Set<string>();
  const catalogSnapshot = catalogs.map(selection => {
    assertCanonicalMetadataStructure(selection);
    if (typeof selection.subjectCode !== "string" || !selection.subjectCode.trim() || selection.subjectCode !== selection.subjectCode.trim()
      || Object.keys(selection).some(key => !["subjectCode", "catalog"].includes(key))) throw new LearningPlanInputError("INVALID_CATALOG", "과목·공개 원본 선택을 확인해주세요.");
    const catalog = canonicalCourseCatalogMetadata(selection.catalog);
    if (courseIds.has(catalog.course.id)) throw new LearningPlanInputError("INVALID_CATALOG", "공개 원본이 중복되었습니다.");
    courseIds.add(catalog.course.id);
    return { subjectCode: selection.subjectCode, catalog };
  }).sort((a, b) => compare(a.catalog.course.id, b.catalog.course.id) || compare(a.subjectCode, b.subjectCode));
  return createHash("sha256").update(canonicalLearningPlanJson({ snapshotSchema: "metadata-v1", sourceSnapshots, catalogSnapshot })).digest("hex");
}

/** 실제 메타데이터를 공통 편성 입력으로 만든다. 주소나 표시 사본으로 강의를 만들어내지 않는다. */
export function normalizeCanonicalLearningPlanInputs(sources: readonly LearningSourceMetadataSnapshot[], catalogs: readonly CanonicalLearningPlanCatalogSelection[]) {
  const user = normalizeCanonicalLearningPlanSources(sources);
  const catalogSnapshot = catalogs.map(selection => ({ subjectCode: selection.subjectCode, catalog: canonicalCourseCatalogMetadata(selection.catalog) }));
  const catalog = catalogSnapshot.length ? normalizeLearningPlanCatalogs(catalogSnapshot, ["lecture", "mock_exam"])
    : { kind: "normalized" as const, items: [], excludedItems: [], totalDurationSeconds: 0 };
  if (catalog.kind !== "normalized") throw new LearningPlanInputError("INVALID_CATALOG", "공개 원본의 실제 메타데이터를 확인해주세요.");
  const items = [...catalog.items, ...user.items];
  const courseIds = [...catalogSnapshot.map(selection => selection.catalog.course.id), ...user.sourceSnapshots.map(source => `user:${source.sourceId}:${source.versionId}`)];
  if (new Set(items.map(item => item.lessonId)).size !== items.length || new Set(courseIds).size !== courseIds.length)
    throw new LearningPlanInputError("SOURCE_ID_COLLISION", "공개 식별자와 개인 원본 계산 식별자가 충돌합니다.");
  const totalDurationSeconds = catalog.totalDurationSeconds + user.totalDurationSeconds;
  if (!Number.isSafeInteger(totalDurationSeconds)) throw new LearningPlanInputError("UNSAFE_DURATION_TOTAL", "총 학습 시간 범위를 초과합니다.");
  return { ...user, items, excludedItems: catalog.excludedItems, totalDurationSeconds };
}

/** 저장 표현만 검사한다. 시간·순서·범위·진도 검증은 기존 도메인/저장 경계에서 계속 수행한다. */
export function canonicalLearningPlanCandidate(candidate: CanonicalLearningPlanCandidate): CanonicalLearningPlanCandidate {
  assertCanonicalMetadataStructure(candidate);
  const arrays = ["items", "assignments", "normalizedDays", "catalogSnapshot", "excludedItems", "carryoverCandidates"] as const;
  const keys = ["snapshotSchema", "format", "sourceSnapshots", "conditions", "progressSnapshot", ...arrays];
  if (candidate?.snapshotSchema !== "metadata-v1" || (candidate.format !== undefined && candidate.format !== "sources-v1")
    || Object.keys(candidate).some(key => !keys.includes(key)) || arrays.some(key => !Array.isArray(candidate[key]))
    || !candidate.conditions || typeof candidate.conditions !== "object" || Array.isArray(candidate.conditions)
    || (candidate.sourceSnapshots !== undefined && !Array.isArray(candidate.sourceSnapshots))
    || (candidate.format === "sources-v1" && !Array.isArray(candidate.sourceSnapshots))
    || (candidate.format !== "sources-v1" && (candidate.sourceSnapshots?.length ?? 0) > 0)
    || (candidate.progressSnapshot !== null && (!candidate.progressSnapshot || !Array.isArray(candidate.progressSnapshot.progress)
      || !Array.isArray(candidate.progressSnapshot.dailyUsage))))
    throw new LearningPlanInputError("INVALID_CANDIDATE", "단일 메타데이터 저장 표현을 확인해주세요.");
  canonicalLearningPlanMetadataHash(candidate.sourceSnapshots ?? [], candidate.catalogSnapshot);
  const originalStarts = new Map((candidate.sourceSnapshots ?? []).flatMap(source =>
    source.items.map(item => [JSON.stringify([source.sourceId, source.versionId, item.itemId]), item.startPoint] as const)));
  for (const item of candidate.items) {
    const ref = item.reference;
    const original = ref ? originalStarts.get(JSON.stringify([ref.sourceId, ref.versionId, ref.itemId])) : undefined;
    if ((Object.hasOwn(item, "startPoint") && !isLearningStartPoint(item.startPoint, item.durationSeconds)) || !sameLearningStartPoint(item.startPoint, original))
      throw new LearningPlanInputError("INVALID_CANDIDATE", "계획 항목의 시작점과 원본 시작점이 일치해야 합니다.");
  }
  return structuredClone(candidate);
}
