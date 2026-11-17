import { canonicalCourseCatalogMetadata } from "../course-catalog/course-catalog.metadata.js";
import type { LearningPlanCatalogSelection } from "./learning-plan.types.js";
export {
  normalizeCanonicalLearningPlanSources as normalizeLearningPlanMetadataSources,
  canonicalLearningPlanMetadataHash as learningPlanMetadataHash,
  normalizeCanonicalLearningPlanInputs as normalizeLearningPlanMetadataInputs,
  canonicalLearningPlanCandidate as projectLearningPlanCandidateMetadata,
} from "./learning-plan.canonical.js";

/** 저장소의 카탈로그도 새 메타데이터 표현인지 검증한다. 구형 주소를 읽으며 투영하지 않는다. */
export function projectLearningPlanCatalogMetadata(snapshot: readonly LearningPlanCatalogSelection[]) {
  return snapshot.map(selection => ({ subjectCode: selection.subjectCode, catalog: canonicalCourseCatalogMetadata(selection.catalog) }));
}
