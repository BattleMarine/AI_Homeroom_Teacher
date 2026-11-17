import type { LearningPlanConfirmResult } from "./learning-plan.repository.js";
import { canonicalLearningPlanCandidate, type CanonicalLearningPlanCandidate } from "./learning-plan.canonical.js";

/** 확정 결과는 이미 전환된 역사 메타데이터다. 구형 원형/nullable 후보로 복구하지 않는다. */
export function learningPlanConfirmationView(result: LearningPlanConfirmResult): LearningPlanConfirmResult {
  return { ...structuredClone(result), version: { ...structuredClone(result.version),
    candidate: canonicalLearningPlanCandidate(result.version.candidate as CanonicalLearningPlanCandidate) } };
}
