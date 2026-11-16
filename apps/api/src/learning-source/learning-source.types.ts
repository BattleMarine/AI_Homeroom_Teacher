export type SourceMetadata = { providerId: string | null; providerName: string | null; externalId: string | null; url: string | null };
/** 편성 메타데이터에는 접근 주소를 포함하지 않는다. */
export type SourceIdentity = Omit<SourceMetadata, "url">;
export type LearningSourceMetadataDraft = { title: string; subjectCode: string; orderConfirmed: true; source: SourceIdentity;
  items: Array<{ title: string; sequence: number; durationSeconds: number; source: SourceIdentity }> };
export type LearningSourceAccessInput = { sourceUrl?: string | null; items?: Array<{ sequence: number; url: string | null }> };
export type LearningSourceAccess = { revision: number; sourceUrl: string | null; items: Array<{ itemId: string; url: string | null }> };
export type LearningSourceAccessReplacement = Omit<LearningSourceAccess, "revision">;
export type LearningSourceDraft = { title: string; subjectCode: string; orderConfirmed: true; source: SourceMetadata;
  items: Array<{ title: string; sequence: number; durationSeconds: number; source: SourceMetadata }> };
export type LearningSourceIssue = { rowIndex?: number; field: string; code: string; message: string };
export type UserLearningSource = { kind: "user"; sourceId: string; versionId: string; versionNumber: 1; ownerStudentId: string;
  visibility: "private"; title: string; subjectCode: string; source: SourceMetadata;
  items: Array<{ itemId: string; title: string; sequence: number; durationSeconds: number; source: SourceMetadata }>;
  contentHash: string; createdAt: string };
export type LearningSourceMetadataSnapshot = {
  snapshotSchema: "metadata-v1"; kind: "user"; sourceId: string; versionId: string; versionNumber: 1;
  ownerStudentId: string; visibility: "private"; title: string; subjectCode: string; source: SourceIdentity;
  items: Array<{ itemId: string; title: string; sequence: number; durationSeconds: number; source: SourceIdentity }>;
  metadataHash: string;
};
export type LearningPlanSourceSnapshot = UserLearningSource | LearningSourceMetadataSnapshot;
export type CatalogLearningSource = { kind: "catalog"; sourceId: string; versionId: string; versionNumber: null; ownerStudentId: null;
  visibility: "public"; title: string; subjectCode: string; source: SourceMetadata;
  items: Array<{ itemId: string; title: string; sequence: number; durationSeconds: number; source: SourceMetadata;
    legacyReference: { courseId: string; lessonId: string; lessonType: string; lectureNumber: number | null } }>;
  contentHash: string; createdAt: null };
export type LearningSourceDuplicateMatch = {
  sourceId: string; versionId: string; title: string;
  matchedBy: { course: boolean; items: Array<{ providerId: string; externalId: string }> };
};
export type LearningSourceDuplicates = {
  status: "checked" | "unidentified";
  matches: LearningSourceDuplicateMatch[];
  confirmation: string | null;
};
export interface LearningSourceRepository {
  register(input: { studentId: string; draft: LearningSourceDraft; contentHash: string; idempotencyKey: string; duplicateConfirmation?: string; access?: LearningSourceAccessInput;
    legacyContentHash?: string }): Promise<{ source: UserLearningSource; replayed: boolean }>;
  /** 지원하지 않는 대역에서는 호출자가 저장 기반 없음으로 처리한다. */
  findDuplicates?(input: { studentId: string; draft: LearningSourceDraft; contentHash: string }): Promise<LearningSourceDuplicates>;
  listOwned(input: { studentId: string }): Promise<UserLearningSource[]>;
  getOwnedVersion(input: { studentId: string; sourceId: string; versionId: string }): Promise<UserLearningSource | undefined>;
  readAccess?(input: { studentId: string; sourceId: string; versionId: string }): Promise<LearningSourceAccess>;
  replaceAccess?(input: { studentId: string; sourceId: string; versionId: string; expectedRevision: number; access: LearningSourceAccessReplacement }): Promise<LearningSourceAccess>;
}
export class LearningSourceRepositoryError extends Error {
  constructor(public code: "NOT_FOUND" | "IDEMPOTENCY_CONFLICT" | "INVALID_CANDIDATE" | "SOURCE_DUPLICATE_CONFIRMATION_REQUIRED" | "ACCESS_CONFLICT", message: string,
    public details?: { duplicates: LearningSourceDuplicates }) { super(message); }
}
