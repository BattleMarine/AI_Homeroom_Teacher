import { LearningPlanInputError } from "./learning-plan.calendar.js";
import type { UserLearningSource } from "../learning-source/learning-source.types.js";
import type { LearningPlanCatalogItem, LearningPlanCatalogSelection } from "./learning-plan.types.js";
import type { LearningPlanSourceSelection, LearningPlanSelection, UserLearningPlanSourceSelection } from "./learning-plan.repository.js";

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
/** 공통 호출명은 유지하되 구형 저장 표현/해시는 해석하지 않는다. */
export {
  normalizeCanonicalLearningPlanSources as normalizeLearningPlanSources,
  canonicalLearningPlanMetadataHash as learningPlanSourceHash,
  normalizeCanonicalLearningPlanInputs as normalizeLearningPlanInputs,
} from "./learning-plan.canonical.js";
