import { createHash } from "node:crypto";
import type { LearningSourceDraft, LearningSourceDuplicates, LearningSourceDuplicateMatch, SourceMetadata, UserLearningSource } from "./learning-source.types.js";
import { sameLearningStartPoint } from "./learning-source.start-point.js";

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

type Composition = Pick<LearningSourceDraft, "source" | "items">;
function orderedItems(items: Composition["items"]) {
  return [...items].sort((a, b) => a.sequence - b.sequence);
}

/** 목록 제공처와 전체 강의의 상대 순서·제목·원래 길이만 비교한다. */
export function matchLearningSourceComposition(draft: Composition, source: Composition) {
  const providerId = draft.source?.providerId;
  if (!providerId || !providerId.trim() || providerId !== source.source?.providerId ||
    !draft.items.length || draft.items.length !== source.items.length) return undefined;
  const requested = orderedItems(draft.items), existing = orderedItems(source.items);
  if (requested.some((item, index) => item.title !== existing[index].title || item.durationSeconds !== existing[index].durationSeconds)) return undefined;
  return { startPointsDiffer: requested.some((item, index) => !sameLearningStartPoint(item.startPoint, existing[index].startPoint)) };
}

/** 후보 여부와 확인 기준만 계산하며 기존 원본이나 내용을 변경하지 않는다. */
export function findLearningSourceDuplicates(input: {
  studentId: string; draft: LearningSourceDraft; contentHash: string; sources: Array<UserLearningSource & { hidden?: true }>;
}): LearningSourceDuplicates {
  const course = stableId(input.draft.source);
  const items = itemIds(input.draft);
  // 강좌 식별도 없고 일부 강의 식별도 빠졌다면 검색된 후보와 별개로 전체 판정은 불명이다.
  const fullyIdentified = !!course || (items.size > 0 && input.draft.items.every(item => !!stableId(item.source, input.draft.source?.providerId)));

  const matches: LearningSourceDuplicateMatch[] = [];
  for (const source of input.sources) {
    // 저장소 외 호출에서도 다른 학생의 개인 목록을 후보에 포함하지 않는다.
    if (source.ownerStudentId !== input.studentId) continue;
    const composition = matchLearningSourceComposition(input.draft, source);
    if (source.hidden && !composition) continue;
    const existingCourse = source.hidden ? undefined : stableId(source.source);
    const courseMatch = !!course && !!existingCourse && keyOf(course) === keyOf(existingCourse);
    const existingItems = source.hidden ? undefined : itemIds(source);
    const overlap = [...items.entries()].filter(([key]) => existingItems?.has(key))
      .sort(([a], [b]) => compare(a, b)).map(([, id]) => id);
    if (courseMatch || overlap.length || composition) matches.push({ sourceId: source.sourceId, versionId: source.versionId,
      title: source.title, matchedBy: { course: courseMatch, items: overlap, ...(composition && { sameComposition: true }) },
      ...(source.hidden && { hidden: true }), ...(composition?.startPointsDiffer && { startPointsDiffer: true }) });
  }
  matches.sort((a, b) => compare(a.sourceId, b.sourceId) || compare(a.versionId, b.versionId));
  const basis = matches.map(({ sourceId, versionId, matchedBy, hidden, startPointsDiffer }) => ({ sourceId, versionId, matchedBy,
    ...(hidden && { hidden }), ...(startPointsDiffer && { startPointsDiffer }) }));
  const confirmation = matches.length ? createHash("sha256").update(JSON.stringify({
    studentId: input.studentId, contentHash: input.contentHash, matches: basis,
  })).digest("hex") : null;
  return { status: fullyIdentified ? "checked" : "unidentified", matches, confirmation };
}
