import { createHash } from "node:crypto";
import { canonicalLearningPlanJson } from "./learning-plan.catalog-basis.js";
import { LearningPlanInputError } from "./learning-plan.calendar.js";
import { normalizeLearningPlanCatalogs } from "./learning-plan.catalog.js";
import { assertSafeMetadata, projectLearningPlanSourceMetadata } from "../learning-source/learning-source.metadata.js";
import type { LearningPlanSourceSnapshot } from "../learning-source/learning-source.types.js";
import type { LearningPlanCandidate } from "./learning-plan.repository.js";
import type { LearningPlanCatalogSelection, LearningPlanCatalogItem } from "./learning-plan.types.js";

export function projectLearningPlanCatalogMetadata(snapshot: readonly LearningPlanCatalogSelection[]): LearningPlanCatalogSelection[] {
  const result = snapshot.map(({ subjectCode, catalog }) => {
    const c = catalog.course;
    return { subjectCode, catalog: { course: { id: c.id, provider: structuredClone(c.provider), instructor: structuredClone(c.instructor),
      title: c.title, primarySubject: c.primarySubject, includedSubjects: [...c.includedSubjects], curriculumYear: c.curriculumYear,
      lessonCount: c.lessonCount, orientationCount: c.orientationCount, contentLessonCount: c.contentLessonCount,
      totalDurationSeconds: c.totalDurationSeconds, status: c.status }, lessons: catalog.lessons.map(l => ({ id: l.id, courseId: l.courseId,
        sequence: l.sequence, lectureNumber: l.lectureNumber, title: l.title, lessonType: l.lessonType, subjectAreas: [...l.subjectAreas],
        unitNames: [...l.unitNames], duration: structuredClone(l.duration) })).sort((a,b) => a.sequence-b.sequence) } };
  });
  assertSafeMetadata(result);
  if (result.length && normalizeLearningPlanCatalogs(result, ["lecture", "mock_exam"]).kind !== "normalized")
    throw new LearningPlanInputError("INVALID_CATALOG", "공개 원본의 시간·순서·식별자를 확인해주세요.");
  return result;
}
export function normalizeLearningPlanMetadataSources(sources: readonly LearningPlanSourceSnapshot[]) {
  const sourceSnapshots = sources.map(projectLearningPlanSourceMetadata).sort((a,b) => a.sourceId.localeCompare(b.sourceId) || a.versionId.localeCompare(b.versionId));
  if (new Set(sourceSnapshots.map(source => source.sourceId)).size !== sourceSnapshots.length) throw new LearningPlanInputError("INVALID_SOURCE_SELECTION", "원본이 중복되었습니다.");
  const items: LearningPlanCatalogItem[] = sourceSnapshots.flatMap(source => source.items.map(item => ({
    reference: { kind: "user" as const, sourceId: source.sourceId, versionId: source.versionId, itemId: item.itemId },
    courseId: `user:${source.sourceId}:${source.versionId}`, lessonId: `user:${item.itemId}`, subjectCode: source.subjectCode,
    sequence: item.sequence, durationSeconds: item.durationSeconds, lessonType: "lecture" as const,
  })));
  const totalDurationSeconds = items.reduce((sum,item) => sum+item.durationSeconds,0);
  if (!Number.isSafeInteger(totalDurationSeconds)) throw new LearningPlanInputError("UNSAFE_DURATION_TOTAL", "총 학습 시간 범위를 초과합니다.");
  return { kind: "normalized" as const, sourceSnapshots, items, totalDurationSeconds, excludedItems: [] as import("./learning-plan.types.js").LearningPlanExcludedItem[] };
}
export function learningPlanMetadataHash(sources: readonly LearningPlanSourceSnapshot[], catalogs: readonly LearningPlanCatalogSelection[] = []): string {
  const sourceSnapshots = normalizeLearningPlanMetadataSources(sources).sourceSnapshots;
  const catalogSnapshot = projectLearningPlanCatalogMetadata(catalogs).sort((a,b) => a.catalog.course.id.localeCompare(b.catalog.course.id) || a.subjectCode.localeCompare(b.subjectCode));
  return createHash("sha256").update(canonicalLearningPlanJson({ snapshotSchema: "metadata-v1", sourceSnapshots, catalogSnapshot })).digest("hex");
}
export function normalizeLearningPlanMetadataInputs(sources: readonly LearningPlanSourceSnapshot[], catalogs: readonly LearningPlanCatalogSelection[]) {
  const user = normalizeLearningPlanMetadataSources(sources), catalogSnapshot = projectLearningPlanCatalogMetadata(catalogs);
  const catalog = catalogSnapshot.length ? normalizeLearningPlanCatalogs(catalogSnapshot,["lecture","mock_exam"]) : { kind: "normalized" as const, items: [], excludedItems: [], totalDurationSeconds: 0 };
  if (catalog.kind !== "normalized") throw new LearningPlanInputError("INVALID_CATALOG", "공개 원본을 확인해주세요.");
  const items = [...catalog.items,...user.items];
  if (new Set(items.map(item => item.lessonId)).size !== items.length) throw new LearningPlanInputError("SOURCE_ID_COLLISION", "원본 항목 식별자가 충돌합니다.");
  const totalDurationSeconds = catalog.totalDurationSeconds+user.totalDurationSeconds;
  if (!Number.isSafeInteger(totalDurationSeconds)) throw new LearningPlanInputError("UNSAFE_DURATION_TOTAL", "총 학습 시간 범위를 초과합니다.");
  return { ...user, items, excludedItems: catalog.excludedItems, totalDurationSeconds };
}
export function projectLearningPlanCandidateMetadata(candidate: LearningPlanCandidate): LearningPlanCandidate {
  if (candidate.snapshotSchema === "metadata-v1") assertSafeMetadata(candidate);
  const result = { ...structuredClone(candidate), snapshotSchema: "metadata-v1" as const,
    ...(candidate.format === "sources-v1" ? { sourceSnapshots: normalizeLearningPlanMetadataSources(candidate.sourceSnapshots ?? []).sourceSnapshots } : {}),
    catalogSnapshot: projectLearningPlanCatalogMetadata(candidate.catalogSnapshot) };
  assertSafeMetadata(result);
  return result;
}
