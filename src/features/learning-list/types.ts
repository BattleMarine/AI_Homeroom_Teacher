import type { LearningSourceMetadataDraft, LearningSourceIssue, LearningSourceDuplicates, SourceIdentity, LearningSourceMetadataSnapshot } from "../../../apps/api/src/learning-source/learning-source.types";

// 입력 초안은 서버 검증 전이므로 빠진 값과 잘못된 값도 그대로 보존한다.
export type SourceDraft = { title?: unknown; subjectCode?: unknown; orderConfirmed?: unknown;
  source?: SourceDetailsDraft | null; items?: SourceItemDraft[] };
export type SourceDetailsDraft = { providerId?: unknown; providerName?: unknown; externalId?: unknown; url?: unknown };
export type SourceItemDraft = { title?: unknown; sequence?: unknown; durationSeconds?: unknown; startPoint?: { mode: "from-start" | "resume"; positionSeconds: number }; source?: SourceDetailsDraft | null };
// 화면 입력은 URL을 보존하고, 새 전송 메타데이터는 주소 필드가 없는 별도 타입으로 다룬다.
export type SourceMetadataInput = { title?: unknown; subjectCode?: unknown; orderConfirmed?: unknown;
  source?: Omit<SourceDetailsDraft, "url"> | null;
  items?: Array<Omit<SourceItemDraft, "source"> & { source?: Omit<SourceDetailsDraft, "url"> | null }> };
export type SourceAccessInput = { sourceUrl?: unknown; items?: Array<{ sequence: unknown; url: unknown }> };
export type SourceDetails = SourceIdentity;
export type NormalizedDraft = LearningSourceMetadataDraft;
export type SourceIssue = LearningSourceIssue;
export type UserSource = LearningSourceMetadataSnapshot;
export type ReviewResponse = { kind: "reviewed"; draft: NormalizedDraft; metadataHash: string; reviewToken: string;
  expiresAt: string; stateChanged: false; duplicates: LearningSourceDuplicates };
export type SourceDuplicates = LearningSourceDuplicates;
export type SourceDuplicateMatch = SourceDuplicates["matches"][number];
export type RestoredDuplicate = { source: UserSource; sources: UserSource[] };
export type RegisterResponse = { kind: "registered"; source: UserSource; replayed: boolean; planChanged: false };
export type Binding = { studentId: string; bindingToken: string };
