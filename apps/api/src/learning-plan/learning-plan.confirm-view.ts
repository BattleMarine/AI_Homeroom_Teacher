import type { LearningPlanConfirmResult } from "./learning-plan.repository.js";
import { projectLearningPlanCandidateMetadata, learningPlanMetadataHash } from "./learning-plan.metadata.js";

/** 확정 저장 결과는 변경하지 않는다. 구형 재시도는 표시 변환 실패로 적용 영수증을 잃지 않는다. */
export function learningPlanConfirmationView(result: LearningPlanConfirmResult) {
  try {
    const candidate = projectLearningPlanCandidateMetadata(result.version.candidate);
    const catalogHash = learningPlanMetadataHash(candidate.sourceSnapshots ?? [], candidate.catalogSnapshot);
    return { ...result, version: { ...result.version, candidate, catalogHash }, basis: { ...result.basis, catalogHash } };
  } catch (error) {
    if (!result.replayed) throw error;
    return { planId: result.planId, replayed: true as const, basis: { ...result.basis },
      version: { versionId: result.version.versionId, planId: result.version.planId, versionNumber: result.version.versionNumber,
        kind: result.version.kind, candidate: null },
      metadataUnavailable: { code: "METADATA_REPAIR_REQUIRED", message: "기존 확정은 유지됩니다. 안전한 상세 표시를 위해 메타데이터를 보완하고 현재 계획을 다시 확인해주세요." } };
  }
}
