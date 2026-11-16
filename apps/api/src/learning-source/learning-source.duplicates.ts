import { createHash } from "node:crypto";
import type { LearningSourceDraft, LearningSourceDuplicates, LearningSourceDuplicateMatch, SourceMetadata, UserLearningSource } from "./learning-source.types.js";

type StableId = { providerId: string; externalId: string };
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const keyOf = (id: StableId) => JSON.stringify([id.providerId, id.externalId]);

/** 제목·URL은 비교하지 않는다. 항목의 제공처가 없을 때만 강좌 제공처를 사용한다. */
function stableId(metadata: SourceMetadata | null | undefined, fallback?: string | null): StableId | undefined {
  const providerId = typeof metadata?.providerId === "string" ? metadata.providerId.trim() : "";
  const provider = providerId || (typeof fallback === "string" ? fallback.trim() : "");
  const externalId = typeof metadata?.externalId === "string" ? metadata.externalId.trim() : "";
  return provider && externalId ? { providerId: provider, externalId } : undefined;
}

function itemIds(source: { source: SourceMetadata; items: Array<{ source: SourceMetadata }> }) {
  const result = new Map<string, StableId>();
  for (const item of source.items) {
    const id = stableId(item.source, source.source?.providerId);
    if (id) result.set(keyOf(id), id);
  }
  return result;
}

/** 후보 여부와 확인 기준만 계산하며 기존 원본이나 내용을 변경하지 않는다. */
export function findLearningSourceDuplicates(input: {
  studentId: string; draft: LearningSourceDraft; contentHash: string; sources: UserLearningSource[];
}): LearningSourceDuplicates {
  const course = stableId(input.draft.source);
  const items = itemIds(input.draft);
  if (!course && !items.size) return { status: "unidentified", matches: [], confirmation: null };
  // 강좌 식별도 없고 일부 강의 식별도 빠졌다면 검색된 후보와 별개로 전체 판정은 불명이다.
  const fullyIdentified = !!course || input.draft.items.every(item => !!stableId(item.source, input.draft.source?.providerId));

  const matches: LearningSourceDuplicateMatch[] = [];
  for (const source of input.sources) {
    // 저장소 외 호출에서도 다른 학생의 개인 목록을 후보에 포함하지 않는다.
    if (source.ownerStudentId !== input.studentId) continue;
    const existingCourse = stableId(source.source);
    const courseMatch = !!course && !!existingCourse && keyOf(course) === keyOf(existingCourse);
    const existingItems = itemIds(source);
    const overlap = [...items.entries()].filter(([key]) => existingItems.has(key))
      .sort(([a], [b]) => compare(a, b)).map(([, id]) => id);
    if (courseMatch || overlap.length) matches.push({ sourceId: source.sourceId, versionId: source.versionId,
      title: source.title, matchedBy: { course: courseMatch, items: overlap } });
  }
  matches.sort((a, b) => compare(a.sourceId, b.sourceId) || compare(a.versionId, b.versionId));
  const basis = matches.map(({ sourceId, versionId, matchedBy }) => ({ sourceId, versionId, matchedBy }));
  const confirmation = matches.length ? createHash("sha256").update(JSON.stringify({
    studentId: input.studentId, contentHash: input.contentHash, matches: basis,
  })).digest("hex") : null;
  return { status: fullyIdentified ? "checked" : "unidentified", matches, confirmation };
}
