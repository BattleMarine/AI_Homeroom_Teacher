import { createHash } from "node:crypto";
import { canonicalLearningPlanJson } from "../learning-plan/learning-plan.catalog-basis.js";
import { LearningPlanInputError } from "../learning-plan/learning-plan.calendar.js";
import { normalizeLearningSourceDraft } from "./learning-source.normalize.js";
import { publicSourceUrlIssues } from "./learning-source.public-url.js";
import type { LearningSourceMetadataDraft, LearningSourceMetadataSnapshot, LearningPlanSourceSnapshot, SourceIdentity } from "./learning-source.types.js";

const identity = (value: SourceIdentity): SourceIdentity => ({ providerId: value.providerId, providerName: value.providerName, externalId: value.externalId });
const digest = (value: unknown) => createHash("sha256").update(canonicalLearningPlanJson(value)).digest("hex");
export function sourceMetadataDraft(value: LearningSourceMetadataDraft): LearningSourceMetadataDraft {
  assertSafeMetadata(value);
  const normalized = normalizeLearningSourceDraft(value);
  if (normalized.kind !== "valid") throw new LearningPlanInputError("INVALID_SOURCE_METADATA", "학습 메타데이터의 제목·순서·시간을 확인해주세요.");
  const draft: LearningSourceMetadataDraft = { title: normalized.draft.title, subjectCode: normalized.draft.subjectCode, orderConfirmed: true,
    source: identity(normalized.draft.source), items: normalized.draft.items.map(item => ({ title: item.title, sequence: item.sequence,
      durationSeconds: item.durationSeconds, source: identity(item.source) })) };
  assertSafeMetadata(draft);
  return draft;
}
export function hashLearningSourceMetadataDraft(value: LearningSourceMetadataDraft): string {
  return digest({ schema: "source-metadata-v1", draft: sourceMetadataDraft(value) });
}
export function assertSafeMetadata(value: unknown) {
  const accessKey = (entry: unknown): boolean => Array.isArray(entry) ? entry.some(accessKey) : !!entry && typeof entry === "object" &&
    Object.entries(entry).some(([key, item]) => ["url", "sourceUrl", "playbackTargetId", "contentHash", "createdAt", "access"].includes(key) || accessKey(item));
  if (accessKey(value) || publicSourceUrlIssues(value).length) throw new LearningPlanInputError("METADATA_REPAIR_REQUIRED", "학습 메타데이터에 접근 주소가 섞여 있습니다. 원본을 보존하고 메타데이터를 보완한 뒤 다시 제안해주세요.");
}
/** 구형 원본은 URL을 포함한 원래 해시로 먼저 검증한다. 신규 투영에는 원형 해시를 복제하지 않는다. */
export function projectLearningPlanSourceMetadata(source: LearningPlanSourceSnapshot): LearningSourceMetadataSnapshot {
  const rawDraft = { title: source.title, subjectCode: source.subjectCode, source: source.source, orderConfirmed: true as const,
    items: source.items.map(({ title, sequence, durationSeconds, source }) => ({ title, sequence, durationSeconds, source })) };
  const normalized = normalizeLearningSourceDraft(rawDraft);
  const existingMetadata = "snapshotSchema" in source && source.snapshotSchema === "metadata-v1";
  if (normalized.kind !== "valid" || (!existingMetadata && normalized.contentHash !== (source as { contentHash: string }).contentHash))
    throw new LearningPlanInputError("SOURCE_CONTENT_CHANGED", "원본의 실제 메타데이터와 무결성 기준이 다릅니다.");
  if (!source.sourceId || !source.versionId || source.kind !== "user" || source.versionNumber !== 1 || !source.ownerStudentId || source.visibility !== "private")
    throw new LearningPlanInputError("INVALID_SOURCE_METADATA", "원본의 학생·버전 귀속을 확인해주세요.");
  const draft = sourceMetadataDraft({ ...rawDraft, source: identity(source.source),
    items: rawDraft.items.map(item => ({ ...item, source: identity(item.source) })) });
  const ids = new Set<string>();
  const items = [...source.items].sort((a,b) => a.sequence-b.sequence).map(item => {
    if (!item.itemId || ids.has(item.itemId)) throw new LearningPlanInputError("INVALID_SOURCE_ITEM", "원본 항목 식별자가 중복되었습니다.");
    ids.add(item.itemId);
    const normalizedItem = draft.items.find(entry => entry.sequence === item.sequence)!;
    return { itemId: item.itemId, ...normalizedItem };
  });
  const metadata = { snapshotSchema: "metadata-v1" as const, kind: "user" as const, sourceId: source.sourceId, versionId: source.versionId,
    versionNumber: 1 as const, ownerStudentId: source.ownerStudentId, visibility: "private" as const, title: draft.title, subjectCode: draft.subjectCode, source: draft.source, items };
  assertSafeMetadata(metadata);
  const metadataHash = digest(metadata);
  if (existingMetadata && (source.metadataHash !== metadataHash || canonicalLearningPlanJson(source) !== canonicalLearningPlanJson({ ...metadata, metadataHash })))
    throw new LearningPlanInputError("SOURCE_CONTENT_CHANGED", "편성 메타데이터의 실제 내용과 해시가 다릅니다.");
  return { ...metadata, metadataHash };
}
