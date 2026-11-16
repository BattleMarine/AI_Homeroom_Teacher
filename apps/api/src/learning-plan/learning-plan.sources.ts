import { createHash } from "node:crypto";
import { canonicalLearningPlanJson } from "./learning-plan.catalog-basis.js";
import { LearningPlanInputError } from "./learning-plan.calendar.js";
import { normalizeLearningSourceDraft } from "../learning-source/learning-source.normalize.js";
import type { UserLearningSource } from "../learning-source/learning-source.types.js";
import type { LearningPlanCatalogItem, LearningPlanCatalogSelection } from "./learning-plan.types.js";
import type { LearningPlanSourceSelection, LearningPlanSelection, UserLearningPlanSourceSelection } from "./learning-plan.repository.js";
import { normalizeLearningPlanCatalogs } from "./learning-plan.catalog.js";

export function sourceSelectionsOf(sources: readonly Pick<UserLearningSource, "sourceId" | "versionId">[], catalogs: readonly LearningPlanCatalogSelection[] = []): LearningPlanSourceSelection[] {
  return [...sources.map(({ sourceId, versionId }) => ({ kind: "user" as const, sourceId, versionId })),
    ...catalogs.map(({ subjectCode, catalog }) => ({ kind: "catalog" as const, subjectCode, courseId: catalog.course.id }))];
}
export function splitLearningPlanSourceSelections(choices: readonly LearningPlanSourceSelection[]) {
  const selections: LearningPlanSelection[] = [], sourceSelections: UserLearningPlanSourceSelection[] = [];
  const seen = new Set<string>();
  for (const choice of choices) {
    const key = choice.kind === "catalog" ? `catalog:${choice.courseId}` : `user:${choice.sourceId}`;
    if (seen.has(key)) throw new LearningPlanInputError("DUPLICATE_SOURCE_SELECTION", "원본을 중복 선택할 수 없습니다.");
    seen.add(key);
    if (choice.kind === "catalog") selections.push({ courseId: choice.courseId, subjectCode: choice.subjectCode });
    else if (choice.kind === "user") sourceSelections.push(choice);
    else throw new LearningPlanInputError("INVALID_SOURCE_SELECTION", "지원하지 않는 원본 선택입니다.");
  }
  return { selections, sourceSelections };
}
/** 실제 원본 전체와 U1 내용 해시를 함께 검사한다. DB의 해시 열만 신뢰하지 않는다. */
export function normalizeLearningPlanSources(sources: readonly UserLearningSource[]) {
  const seen = new Set<string>();
  const items: LearningPlanCatalogItem[] = [];
  const sourceSnapshots = sources.map((source) => {
    if (source.kind !== "user" || seen.has(source.sourceId)) throw new LearningPlanInputError("INVALID_SOURCE_SELECTION", "개인 원본 선택이 중복되었거나 유효하지 않습니다.");
    seen.add(source.sourceId);
    const normalized = normalizeLearningSourceDraft({ title: source.title, subjectCode: source.subjectCode, source: source.source,
      orderConfirmed: true, items: source.items.map(({ title, sequence, durationSeconds, source }) => ({ title, sequence, durationSeconds, source })) });
    if (normalized.kind !== "valid" || normalized.contentHash !== source.contentHash) throw new LearningPlanInputError("SOURCE_CONTENT_CHANGED", "개인 원본의 실제 내용과 검토 해시가 다릅니다.");
    const itemIds = new Set<string>();
    for (const item of source.items) {
      if (!item.itemId || itemIds.has(item.itemId)) throw new LearningPlanInputError("INVALID_SOURCE_ITEM", "개인 원본 항목 식별자가 중복되었습니다.");
      itemIds.add(item.itemId);
      items.push({ reference: { kind: "user", sourceId: source.sourceId, versionId: source.versionId, itemId: item.itemId },
        courseId: `user:${source.sourceId}:${source.versionId}`, lessonId: `user:${item.itemId}`, subjectCode: source.subjectCode,
        sequence: item.sequence, durationSeconds: item.durationSeconds, lessonType: "lecture" });
    }
    return { ...structuredClone(source), items: [...source.items].map((item) => structuredClone(item)).sort((a, b) => a.sequence - b.sequence) };
  }).sort((a, b) => a.sourceId.localeCompare(b.sourceId) || a.versionId.localeCompare(b.versionId));
  const totalDurationSeconds = items.reduce((sum, item) => sum + item.durationSeconds, 0);
  if (!Number.isSafeInteger(totalDurationSeconds)) throw new LearningPlanInputError("UNSAFE_DURATION_TOTAL", "전체 잔여 시간 범위를 초과합니다.");
  return { kind: "normalized" as const, sourceSnapshots, items: items.sort((a,b) => a.courseId.localeCompare(b.courseId) || a.sequence-b.sequence),
    excludedItems: [] as import("./learning-plan.types.js").LearningPlanExcludedItem[], totalDurationSeconds };
}
export function learningPlanSourceHash(sources: readonly UserLearningSource[], catalogs: readonly LearningPlanCatalogSelection[] = []): string {
  const sourceSnapshots = normalizeLearningPlanSources(sources).sourceSnapshots;
  const catalogSnapshot = catalogs.map(({ subjectCode, catalog }) => ({ subjectCode, catalog: { course: catalog.course,
    lessons: [...catalog.lessons].sort((a,b) => a.sequence-b.sequence) } })).sort((a,b) => a.catalog.course.id.localeCompare(b.catalog.course.id));
  return createHash("sha256").update(canonicalLearningPlanJson(catalogs.length ? { format: "sources-v1", catalogSnapshot, sourceSnapshots } : sourceSnapshots)).digest("hex");
}
export function normalizeLearningPlanInputs(sources: readonly UserLearningSource[], catalogs: readonly LearningPlanCatalogSelection[]) {
  const user = normalizeLearningPlanSources(sources);
  const catalog = catalogs.length ? normalizeLearningPlanCatalogs(catalogs, ["lecture", "mock_exam"]) : { kind: "normalized" as const, items: [], excludedItems: [], totalDurationSeconds: 0 };
  if (catalog.kind !== "normalized") throw new LearningPlanInputError("INVALID_CATALOG", "공개 카탈로그가 유효하지 않습니다.");
  const items = [...catalog.items, ...user.items];
  if (new Set(items.map((item) => item.lessonId)).size !== items.length || new Set([...catalogs.map((entry) => entry.catalog.course.id), ...sources.map((entry) => `user:${entry.sourceId}:${entry.versionId}`)]).size !== catalogs.length+sources.length)
    throw new LearningPlanInputError("SOURCE_ID_COLLISION", "공개 식별자와 개인 원본 계산 식별자가 충돌합니다.");
  const totalDurationSeconds = catalog.totalDurationSeconds + user.totalDurationSeconds;
  if (!Number.isSafeInteger(totalDurationSeconds)) throw new LearningPlanInputError("UNSAFE_DURATION_TOTAL", "전체 시간 범위를 초과합니다.");
  return { ...user, items, excludedItems: catalog.excludedItems, totalDurationSeconds };
}
