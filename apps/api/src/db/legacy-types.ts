/** 일회성 이행과 기존 등록 요청 지문 검증에만 사용하는 구형 원본 표현이다. */
export type LegacySourceMetadata = { providerId: string | null; providerName: string | null; externalId: string | null; url: string | null };
export type LegacyUserLearningSource = { kind: "user"; sourceId: string; versionId: string; versionNumber: 1; ownerStudentId: string;
  visibility: "private"; title: string; subjectCode: string; source: LegacySourceMetadata;
  items: Array<{ itemId: string; title: string; sequence: number; durationSeconds: number; source: LegacySourceMetadata }>;
  contentHash: string; createdAt: string };
