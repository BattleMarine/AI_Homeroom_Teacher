/** 단일 metadata-v1 저장 계약. 구형 저장 원형의 해석은 일회성 변환기에만 있다. */
export {
  canonicalLearningSourceDraft as sourceMetadataDraft,
  hashCanonicalLearningSourceDraft as hashLearningSourceMetadataDraft,
  assertCanonicalMetadataStructure as assertSafeMetadata,
  canonicalLearningSourceSnapshot as projectLearningPlanSourceMetadata,
} from "./learning-source.canonical.js";
