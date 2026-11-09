export type SourceMetadata = { providerId: string | null; providerName: string | null; externalId: string | null; url: string | null };
export type LearningSourceDraft = { title: string; subjectCode: string; orderConfirmed: true; source: SourceMetadata;
  items: Array<{ title: string; sequence: number; durationSeconds: number; source: SourceMetadata }> };
export type LearningSourceIssue = { rowIndex?: number; field: string; code: string; message: string };
export type UserLearningSource = { kind: "user"; sourceId: string; versionId: string; versionNumber: 1; ownerStudentId: string;
  visibility: "private"; title: string; subjectCode: string; source: SourceMetadata;
  items: Array<{ itemId: string; title: string; sequence: number; durationSeconds: number; source: SourceMetadata }>;
  contentHash: string; createdAt: string };
export type CatalogLearningSource = { kind: "catalog"; sourceId: string; versionId: string; versionNumber: null; ownerStudentId: null;
  visibility: "public"; title: string; subjectCode: string; source: SourceMetadata;
  items: Array<{ itemId: string; title: string; sequence: number; durationSeconds: number; source: SourceMetadata;
    legacyReference: { courseId: string; lessonId: string; lessonType: string; lectureNumber: number | null } }>;
  contentHash: string; createdAt: null };
export interface LearningSourceRepository {
  register(input: { studentId: string; draft: LearningSourceDraft; contentHash: string; idempotencyKey: string }): Promise<{ source: UserLearningSource; replayed: boolean }>;
  listOwned(input: { studentId: string }): Promise<UserLearningSource[]>;
  getOwnedVersion(input: { studentId: string; sourceId: string; versionId: string }): Promise<UserLearningSource | undefined>;
}
export class LearningSourceRepositoryError extends Error {
  constructor(public code: "NOT_FOUND" | "IDEMPOTENCY_CONFLICT" | "INVALID_CANDIDATE", message: string) { super(message); }
}
