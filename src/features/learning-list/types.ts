import type { LearningSourceDraft, LearningSourceMetadataDraft, LearningSourceIssue, LearningSourceDuplicates, SourceMetadata, LearningPlanSourceSnapshot } from "../../../apps/api/src/learning-source/learning-source.types";

// 입력 초안은 서버 검증 전이므로 빠진 값과 잘못된 값도 그대로 보존한다.
export type SourceDraft = { title?: unknown; subjectCode?: unknown; orderConfirmed?: unknown;
  source?: SourceDetailsDraft | null; items?: SourceItemDraft[] };
export type SourceDetailsDraft = { providerId?: unknown; providerName?: unknown; externalId?: unknown; url?: unknown };
export type SourceItemDraft = { title?: unknown; sequence?: unknown; durationSeconds?: unknown; source?: SourceDetailsDraft | null };
export type SourceDetails = SourceMetadata;
export type NormalizedDraft = LearningSourceDraft | LearningSourceMetadataDraft;
export type SourceIssue = LearningSourceIssue;
export type UserSource = LearningPlanSourceSnapshot;
export type ReviewResponse = { kind: "reviewed"; draft: NormalizedDraft; contentHash?: string; metadataHash?: string; reviewToken: string;
  expiresAt: string; stateChanged: false; duplicates: LearningSourceDuplicates };
export type SourceDuplicates = LearningSourceDuplicates;
export type RegisterResponse = { kind: "registered"; source: UserSource; replayed: boolean; planChanged: false };
export type Binding = { studentId: string; bindingToken: string };
