import { createHash } from "node:crypto";
import { canonicalLearningPlanJson } from "./learning-plan.catalog-basis.js";
import { LearningPlanRepositoryError, type LearningPlanBasis, type LearningPlanConfirmResult, type LearningPlanVersion } from "./learning-plan.repository.js";
import { canonicalLearningPlanCandidate, canonicalLearningPlanMetadataHash, type CanonicalLearningPlanCandidate } from "./learning-plan.canonical.js";

/** 기능 범위다. 저장 형식은 capability와 관계없이 metadata-v1 하나다. */
export type LearningPlanCapability = "legacy" | "sources-v1";
export type LearningPlanConfirmationRequest = {
  studentId: string; proposalId: string; capability: LearningPlanCapability; expectedBasis: LearningPlanBasis;
};
export type LearningPlanConfirmationReceipt = {
  schema: "confirmation-receipt-v1"; planRevision: number; completionRevision: number; metadataHash: string;
};
export const learningPlanConfirmationRequestDomain = "learning-plan-confirm-request-v1";
const invalid = () => new LearningPlanRepositoryError("INVALID_CANDIDATE", "확정 요청 또는 당시 확정 근거의 구조를 확인해주세요.");
const id = (value: unknown) => typeof value === "string" && !!value.trim() && value === value.trim() && value.length <= 200;
const revision = (value: unknown, minimum = 0) => Number.isSafeInteger(value) && (value as number) >= minimum;
const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/** 최초 basis 전체를 그대로 결속한다. 전환 후 basis/현재 header에서 원요청을 추정하지 않는다. */
export function learningPlanConfirmationRequestHash(request: LearningPlanConfirmationRequest): string {
  const basis = request?.expectedBasis;
  if (!exact(request, ["studentId", "proposalId", "capability", "expectedBasis"]) || !id(request.studentId) || !id(request.proposalId)
    || !["legacy", "sources-v1"].includes(request.capability) || !exact(basis, ["planId", "currentVersionId", "planRevision", "completionRevision", "catalogHash"])
    || (basis.planId !== null && !id(basis.planId)) || (basis.currentVersionId !== null && !id(basis.currentVersionId))
    || !revision(basis.planRevision) || !revision(basis.completionRevision) || !hash(basis.catalogHash)) throw invalid();
  // 도메인 + 개행 + canonical JSON. 일회성 전환과 런타임에서 같은 함수를 사용한다.
  return createHash("sha256").update(`${learningPlanConfirmationRequestDomain}\n`).update(canonicalLearningPlanJson(request)).digest("hex");
}

export function readLearningPlanConfirmationReceipt(value: unknown): LearningPlanConfirmationReceipt {
  if (!exact(value, ["schema", "planRevision", "completionRevision", "metadataHash"]) || value.schema !== "confirmation-receipt-v1"
    || !revision(value.planRevision, 1) || !revision(value.completionRevision) || !hash(value.metadataHash)) throw invalid();
  return { schema: "confirmation-receipt-v1", planRevision: value.planRevision as number,
    completionRevision: value.completionRevision as number, metadataHash: value.metadataHash as string };
}

/** 확정 당시 revision을 보존한다. 원자적 저장/소유·원요청 검증은 repository 책임이다. */
export function createLearningPlanConfirmationReceipt(result: LearningPlanConfirmResult, expectedBasis: LearningPlanBasis): LearningPlanConfirmationReceipt {
  if (result.planId !== result.version.planId || result.basis.planId !== result.planId || result.basis.currentVersionId !== result.version.versionId
    || result.basis.catalogHash !== result.version.catalogHash) throw invalid();
  const candidate = canonicalLearningPlanCandidate(result.version.candidate as CanonicalLearningPlanCandidate);
  const metadataHash = canonicalLearningPlanMetadataHash(candidate.sourceSnapshots ?? [], candidate.catalogSnapshot);
  if (metadataHash !== result.version.catalogHash) throw invalid();
  const receipt = readLearningPlanConfirmationReceipt({ schema: "confirmation-receipt-v1", planRevision: result.basis.planRevision,
    completionRevision: result.basis.completionRevision, metadataHash });
  assertAppliedRevisions(receipt, result.version, expectedBasis);
  return receipt;
}

function assertAppliedRevisions(receipt: LearningPlanConfirmationReceipt, version: LearningPlanVersion, expectedBasis: LearningPlanBasis) {
  if (!expectedBasis || !revision(expectedBasis.planRevision) || !revision(expectedBasis.completionRevision)
    || receipt.planRevision !== version.versionNumber || receipt.planRevision !== expectedBasis.planRevision + 1
    || receipt.completionRevision !== expectedBasis.completionRevision) throw invalid();
}

/** 소유·capability·최초 request_hash 확인 이후 호출한다. 현재 header를 인자로 받지 않는다. */
export function restoreLearningPlanConfirmationResult(input: { planId: string; version: LearningPlanVersion;
  receipt: LearningPlanConfirmationReceipt; expectedBasis: LearningPlanBasis; replayed: boolean }): LearningPlanConfirmResult {
  const receipt = readLearningPlanConfirmationReceipt(input.receipt);
  if (!id(input.planId) || input.planId !== input.version.planId || !id(input.version.versionId)) throw invalid();
  assertAppliedRevisions(receipt, input.version, input.expectedBasis);
  const candidate = canonicalLearningPlanCandidate(input.version.candidate as CanonicalLearningPlanCandidate);
  const metadataHash = canonicalLearningPlanMetadataHash(candidate.sourceSnapshots ?? [], candidate.catalogSnapshot);
  if (input.version.catalogHash !== receipt.metadataHash || metadataHash !== receipt.metadataHash) throw invalid();
  return { planId: input.planId, version: { ...structuredClone(input.version), candidate }, replayed: input.replayed,
    basis: { planId: input.planId, currentVersionId: input.version.versionId, planRevision: receipt.planRevision,
      completionRevision: receipt.completionRevision, catalogHash: receipt.metadataHash } };
}
