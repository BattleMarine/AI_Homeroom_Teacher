import type { LearningPlanCandidate } from "../learning-plan/learning-plan.repository.js";
import type { LegacyUserLearningSource } from "./legacy-types.js";
import { projectCourseCatalogMetadata } from "../course-catalog/course-catalog.metadata.js";
import { canonicalLearningPlanCandidate, canonicalLearningPlanMetadataHash, type CanonicalLearningPlanCandidate } from "../learning-plan/learning-plan.canonical.js";
import { createCanonicalLearningSourceSnapshot, canonicalLearningSourceSnapshot } from "../learning-source/learning-source.canonical.js";
import { classifyLegacyAddress } from "./legacy-address.js";
import { legacySourceContentHash } from "./legacy-plan-fingerprints.js";

export class LegacyProjectionError extends Error {
  constructor() { super("기존 계획의 원형 또는 접근 정보를 안전하게 변환할 수 없습니다."); this.name = "LegacyProjectionError"; }
}

export type LegacyAccessReferences = {
  courses: ReadonlyMap<string, string | null>; lessons: ReadonlyMap<string, string | null>;
  sources: ReadonlyMap<string, string | null>; sourceItems: ReadonlyMap<string, string | null>;
};

function verifyUrl(value: unknown, expected: string | null | undefined): void {
  const address = classifyLegacyAddress(value);
  if (address.kind === "empty") return;
  if (address.kind === "unknown" || expected === undefined) throw new LegacyProjectionError();
}
function identity(value: unknown, expected: string | null | undefined) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new LegacyProjectionError();
  const x = value as Record<string, unknown>;
  if (Object.keys(x).some(k => !["providerId", "providerName", "externalId", "url"].includes(k))) throw new LegacyProjectionError();
  verifyUrl(x.url, expected);
  return { providerId: x.providerId ?? null, providerName: x.providerName ?? null, externalId: x.externalId ?? null } as {
    providerId: string | null; providerName: string | null; externalId: string | null };
}

/** 변환기 전용 투영. 읽기 전용 사전검사 후, 알려진 주소만 분리하고 자유 텍스트를 보존한다. */
export function projectLegacyCandidate(candidate: LearningPlanCandidate, refs: LegacyAccessReferences): CanonicalLearningPlanCandidate {
  try {
    const catalogs = candidate.catalogSnapshot.map(({ subjectCode, catalog }) => {
      const course = catalog.course;
      if ("sourceUrl" in course) verifyUrl(course.sourceUrl, refs.courses.get(course.id));
      for (const lesson of catalog.lessons) {
        if ("sourceUrl" in lesson) verifyUrl(lesson.sourceUrl, refs.lessons.get(lesson.id));
        if ("playbackTargetId" in lesson && lesson.playbackTargetId != null && lesson.playbackTargetId !== "" && lesson.playbackTargetId !== `mock-video:${lesson.id}`)
          throw new LegacyProjectionError();
      }
      const clean = projectCourseCatalogMetadata(catalog);
      // 투영 대상에 예기치 못한 필드가 있다면 소실시키지 않는다.
      const courseKeys = new Set([...Object.keys(clean.course), "sourceUrl"]);
      if (Object.keys(course).some(k => !courseKeys.has(k))) throw new LegacyProjectionError();
      for (let i = 0; i < catalog.lessons.length; i++) {
        const original = catalog.lessons[i], projected = clean.lessons.find(x => x.id === original.id);
        if (!projected || Object.keys(original).some(k => !new Set([...Object.keys(projected), "sourceUrl", "playbackTargetId"]).has(k)))
          throw new LegacyProjectionError();
      }
      return { subjectCode, catalog: clean };
    });
    const sources = candidate.format === "sources-v1" ? (candidate.sourceSnapshots ?? []).map(source => {
      if ("snapshotSchema" in source && source.snapshotSchema === "metadata-v1") return canonicalLearningSourceSnapshot(source);
      const legacy = source as unknown as LegacyUserLearningSource;
      if (legacySourceContentHash(legacy) !== legacy.contentHash) throw new LegacyProjectionError();
      const allowed = new Set(["kind", "sourceId", "versionId", "versionNumber", "ownerStudentId", "visibility", "title", "subjectCode", "source", "items", "contentHash", "createdAt"]);
      if (Object.keys(legacy).some(key => !allowed.has(key))) throw new LegacyProjectionError();
      const sourceIdentity = identity(legacy.source, refs.sources.get(legacy.versionId));
      const items = legacy.items.map(item => {
        if (Object.keys(item).some(key => !["itemId", "title", "sequence", "durationSeconds", "source"].includes(key))) throw new LegacyProjectionError();
        return { itemId: item.itemId, title: item.title, sequence: item.sequence, durationSeconds: item.durationSeconds,
          source: identity(item.source, refs.sourceItems.get(item.itemId)) };
      });
      return createCanonicalLearningSourceSnapshot({ kind: legacy.kind, sourceId: legacy.sourceId, versionId: legacy.versionId,
        versionNumber: legacy.versionNumber, ownerStudentId: legacy.ownerStudentId, visibility: legacy.visibility,
        title: legacy.title, subjectCode: legacy.subjectCode, source: sourceIdentity, items });
    }) : undefined;
    const assignments = candidate.assignments.map(item => ({ ...item, segmentKey: item.segmentKey ?? item.itemKey,
      startOffsetSeconds: item.startOffsetSeconds ?? 0, endOffsetSeconds: item.endOffsetSeconds ?? item.durationSeconds }));
    const result = { ...structuredClone(candidate), snapshotSchema: "metadata-v1" as const, catalogSnapshot: catalogs,
      assignments, progressSnapshot: candidate.progressSnapshot ?? null, carryoverCandidates: candidate.carryoverCandidates ?? [],
      ...(sources === undefined ? {} : { sourceSnapshots: sources }) } as CanonicalLearningPlanCandidate;
    return canonicalLearningPlanCandidate(result);
  } catch { throw new LegacyProjectionError(); }
}

export function legacyProjectedMetadataHash(candidate: CanonicalLearningPlanCandidate): string {
  return canonicalLearningPlanMetadataHash(candidate.sourceSnapshots ?? [], candidate.catalogSnapshot);
}
