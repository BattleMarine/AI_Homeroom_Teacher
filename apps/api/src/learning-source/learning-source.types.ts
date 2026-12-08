import type { LearningStartPoint } from "./learning-source.start-point.js";

/** 편성 메타데이터에는 접근 주소를 포함하지 않는다. */
export type SourceIdentity = { providerId: string | null; providerName: string | null; externalId: string | null };
export type SourceMetadata = SourceIdentity;
export type LearningSourceMetadataDraft = { title: string; subjectCode: string; orderConfirmed: true; source: SourceIdentity;
  items: Array<{ title: string; sequence: number; durationSeconds: number; source: SourceIdentity; startPoint?: LearningStartPoint }> };
export type LearningSourceAccessInput = { sourceUrl?: string | null; items?: Array<{ sequence: number; url: string | null }> };
export type LearningSourceAccess = { revision: number; sourceUrl: string | null; items: Array<{ itemId: string; url: string | null }> };
export type LearningSourceAccessReplacement = Omit<LearningSourceAccess, "revision">;
export type LearningSourceDraft = LearningSourceMetadataDraft;
export type LearningSourceIssue = { rowIndex?: number; field: string; code: string; message: string };
export type LearningSourceMetadataSnapshot = {
  snapshotSchema: "metadata-v1"; kind: "user"; sourceId: string; versionId: string; versionNumber: 1;
  ownerStudentId: string; visibility: "private"; title: string; subjectCode: string; source: SourceIdentity;
  items: Array<LearningSourceMetadataDraft["items"][number] & { itemId: string }>;
  metadataHash: string;
};
export type LearningPlanSourceSnapshot = LearningSourceMetadataSnapshot;
export type UserLearningSource = LearningSourceMetadataSnapshot;
export type LearningSourceDuplicateMatch = {
  sourceId: string; versionId: string; title: string;
  matchedBy: { course: boolean; items: Array<{ providerId: string; externalId: string }>; sameComposition?: true };
  hidden?: true;
  startPointsDiffer?: true;
};
export type LearningSourceDuplicates = {
  status: "checked" | "unidentified";
  matches: LearningSourceDuplicateMatch[];
  confirmation: string | null;
};
export interface LearningSourceRepository {
  register(input: { studentId: string; draft: LearningSourceMetadataDraft; contentHash: string; idempotencyKey: string; duplicateConfirmation?: string; access?: LearningSourceAccessInput;
    requestFingerprint: { requestSchema: "legacy-source-draft-v1" | "source-metadata-access-request-v1"; requestHash: string };
    legacyRequestHash?: string }): Promise<{ source: LearningSourceMetadataSnapshot; replayed: boolean }>;
  /** 지원하지 않는 대역에서는 호출자가 저장 기반 없음으로 처리한다. */
  findDuplicates?(input: { studentId: string; draft: LearningSourceMetadataDraft; contentHash: string }): Promise<LearningSourceDuplicates>;
  listOwned(input: { studentId: string }): Promise<LearningSourceMetadataSnapshot[]>;
  getOwnedVersion(input: { studentId: string; sourceId: string; versionId: string }): Promise<LearningSourceMetadataSnapshot | undefined>;
  /** 소유자의 목록에서만 숨긴다. 이미 숨긴 원본도 성공으로 반환한다. */
  hideOwned?(input: { studentId: string; sourceId: string }): Promise<boolean>;
  /** 검토한 구성과 일치하는 소유 원본의 지정 버전만 다시 표시한다. */
  restoreDuplicate?(input: { studentId: string; draft: LearningSourceMetadataDraft; contentHash: string; sourceId: string; versionId: string }): Promise<boolean>;
  readAccess?(input: { studentId: string; sourceId: string; versionId: string }): Promise<LearningSourceAccess>;
  replaceAccess?(input: { studentId: string; sourceId: string; versionId: string; expectedRevision: number; access: LearningSourceAccessReplacement }): Promise<LearningSourceAccess>;
}
export class LearningSourceRepositoryError extends Error {
  constructor(public code: "NOT_FOUND" | "IDEMPOTENCY_CONFLICT" | "INVALID_CANDIDATE" | "SOURCE_DUPLICATE_CONFIRMATION_REQUIRED" | "ACCESS_CONFLICT" | "ACCESS_SEPARATION_REQUIRED", message: string,
    public details?: { duplicates: LearningSourceDuplicates }) { super(message); }
}
