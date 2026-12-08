import { createCanonicalLearningSourceSnapshot } from "../../src/learning-source/learning-source.canonical.js";
import type { LearningSourceMetadataSnapshot, SourceIdentity } from "../../src/learning-source/learning-source.types.js";

/** 구형 fixture의 명시 주소/감사 필드만 제거해 신규 저장 계약 입력을 만든다. 제품 변환기는 아니다. */
export function createMetadataSourceFixture(value: {
  sourceId: string; versionId: string; ownerStudentId: string; title: string; subjectCode: string;
  source?: Partial<SourceIdentity> | null;
  items: Array<Omit<LearningSourceMetadataSnapshot["items"][number], "source"> & { source?: Partial<SourceIdentity> | null }>;
}): LearningSourceMetadataSnapshot {
  const identity = (s?: Partial<SourceIdentity> | null): SourceIdentity => ({ providerId: s?.providerId ?? null,
    providerName: s?.providerName ?? null, externalId: s?.externalId ?? null });
  return createCanonicalLearningSourceSnapshot({ kind: "user", sourceId: value.sourceId, versionId: value.versionId, versionNumber: 1,
    ownerStudentId: value.ownerStudentId, visibility: "private", title: value.title, subjectCode: value.subjectCode, source: identity(value.source),
    items: value.items.map(item => ({ itemId: item.itemId, title: item.title, sequence: item.sequence, durationSeconds: item.durationSeconds,
      source: identity(item.source), ...(item.startPoint === undefined ? {} : { startPoint: item.startPoint }) })) });
}
