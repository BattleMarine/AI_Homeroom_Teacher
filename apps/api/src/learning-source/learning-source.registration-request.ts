import { createHash } from "node:crypto";
import { canonicalLearningPlanJson } from "../learning-plan/learning-plan.catalog-basis.js";
import { canonicalLearningSourceDraft } from "./learning-source.canonical.js";
import { normalizeLearningSourceAccess } from "./learning-source.access.js";
import { LearningSourceRepositoryError, type LearningSourceAccessInput, type LearningSourceMetadataDraft } from "./learning-source.types.js";

export const legacyLearningSourceRequestSchema = "legacy-source-draft-v1";
export const learningSourceRequestSchema = "source-metadata-access-request-v1";
export type LearningSourceRegistrationRequestFingerprint = { requestSchema: typeof learningSourceRequestSchema; requestHash: string };

/** 새 등록의 의미 입력. 검토 토큰·대화 binding·중복 확인값은 재시도 지문에서 제외한다. */
export function learningSourceRegistrationRequestFingerprint(input: {
  studentId: string; draft: LearningSourceMetadataDraft; access?: LearningSourceAccessInput;
}): LearningSourceRegistrationRequestFingerprint {
  if (typeof input.studentId !== "string" || !input.studentId.trim() || input.studentId !== input.studentId.trim() || input.studentId.length > 200)
    throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "등록할 학생 식별자를 확인해주세요.");
  const draft = canonicalLearningSourceDraft(input.draft);
  const access = normalizeLearningSourceAccess(input.access);
  const bySequence = new Map((access?.items ?? []).map(item => [item.sequence, item.url]));
  const sequences = new Set(draft.items.map(item => item.sequence));
  if ([...bySequence.keys()].some(sequence => !sequences.has(sequence)))
    throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "원본에 없는 접근 항목입니다.");
  // 생략과 명시적인 전체 비움은 접근 행/revision의 의미가 다르므로 구분한다.
  const normalizedAccess = access === undefined ? null : { sourceUrl: access.sourceUrl ?? null,
    items: draft.items.map(item => ({ sequence: item.sequence, url: bySequence.get(item.sequence) ?? null })) };
  const requestHash = createHash("sha256").update(`${learningSourceRequestSchema}\n`)
    .update(canonicalLearningPlanJson({ studentId: input.studentId, draft, access: normalizedAccess })).digest("hex");
  return { requestSchema: learningSourceRequestSchema, requestHash };
}
