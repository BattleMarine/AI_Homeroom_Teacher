import assert from "node:assert/strict";
import test from "node:test";
import { findLearningSourceDuplicates } from "../src/learning-source/learning-source.duplicates.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import type { UserLearningSource } from "../src/learning-source/learning-source.types.js";
import { createMetadataSourceFixture } from "./helpers/canonical-source-fixture.js";

const make = (providerId: string | null, externalId: string | null, itemProvider: string | null, itemId: string | null, url: string | null = null) => {
  const result = normalizeLearningSourceDraft({ title: "목록", subjectCode: "국어", orderConfirmed: true,
    source: { providerId, externalId }, items: [{ title: "강의", sequence: 1, durationSeconds: 60,
      source: { providerId: itemProvider, externalId: itemId } }] });
  assert.equal(result.kind, "valid");
  if (result.kind !== "valid") throw new Error("검증 자료 오류");
  return { ...result, access: { sourceUrl: url } };
};
function saved(input: ReturnType<typeof make>, ownerStudentId: string, sourceId: string): UserLearningSource {
  return createMetadataSourceFixture({ sourceId, versionId: `${sourceId}-version`, ownerStudentId,
    title: input.draft.title, subjectCode: input.draft.subjectCode, source: input.draft.source,
    items: input.draft.items.map(item => ({ ...item, itemId: `${sourceId}-item` })) });
}

test("제공처 범위의 강좌와 강의 ID만 비교하고 항목 제공처는 원본에서 보완한다", () => {
  const query = make("provider-a", "course", null, "lesson", "https://example.invalid/one");
  const same = saved(make("provider-a", "course", null, "lesson", "https://example.invalid/two"), "student-a", "a");
  const otherCourse = saved(make("provider-a", "other-course", "provider-a", "lesson"), "student-a", "b");
  const otherProvider = saved(make("provider-b", "course", null, "lesson"), "student-a", "c");
  const otherOwner = saved(query, "student-b", "d");
  const original = structuredClone(same);
  const found = findLearningSourceDuplicates({ studentId: "student-a", draft: query.draft, contentHash: query.contentHash,
    sources: [otherOwner, otherProvider, otherCourse, same] });
  assert.equal(found.status, "checked"); assert.deepEqual(found.matches.map(x => x.sourceId), ["a", "b"]);
  assert.equal(found.matches[0].matchedBy.course, true); assert.equal(found.matches[1].matchedBy.course, false);
  assert.deepEqual(found.matches[1].matchedBy.items, [{ providerId: "provider-a", externalId: "lesson" }]);
  assert.match(found.confirmation!, /^[a-f0-9]{64}$/);
  assert.deepEqual(same, original); // 별도 접근 주소가 달라도 식별자 기반 판정과 원본을 바꾸지 않는다.
});

test("확인 기준은 학생·정규화 초안·후보와 근거를 고정하고 후보 입력 순서에는 무관하다", () => {
  const query = make("p", "c", null, "l"); const a = saved(query, "owner", "a"), b = saved(query, "owner", "b");
  const build = (sources: UserLearningSource[], contentHash = query.contentHash) =>
    findLearningSourceDuplicates({ studentId: "owner", draft: query.draft, contentHash, sources });
  assert.equal(build([a, b]).confirmation, build([b, a]).confirmation);
  assert.notEqual(build([a]).confirmation, build([a, b]).confirmation);
  assert.notEqual(build([a]).confirmation, build([a], "different-hash").confirmation);
  const changed = structuredClone(a); changed.source.externalId = "other";
  assert.notEqual(build([a]).confirmation, build([changed]).confirmation);
});

test("URL·제목만 같으면 중복 판정하지 않고 안정 ID 누락을 구별한다", () => {
  const unknown = make(null, null, null, null, "https://example.invalid/same");
  const candidate = saved(unknown, "owner", "a");
  assert.deepEqual(findLearningSourceDuplicates({ studentId: "owner", draft: unknown.draft, contentHash: unknown.contentHash, sources: [candidate] }),
    { status: "unidentified", matches: [], confirmation: null });
  const identified = make("p", "course", null, null, "https://example.invalid/same");
  assert.deepEqual(findLearningSourceDuplicates({ studentId: "owner", draft: identified.draft, contentHash: identified.contentHash, sources: [candidate] }),
    { status: "checked", matches: [], confirmation: null });
});

test("강좌 ID 없이 일부 강의 ID만 있으면 후보를 찾더라도 판별 불가를 유지한다", () => {
  const query = make(null, null, "p", "lesson");
  const draft = structuredClone(query.draft);
  draft.items.push({ title: "식별자 없는 강의", sequence: 2, durationSeconds: 60,
    source: { providerId: null, providerName: null, externalId: null } });
  const existing = saved(query, "owner", "a");
  const result = findLearningSourceDuplicates({ studentId: "owner", draft, contentHash: "fixture-hash", sources: [existing] });
  assert.equal(result.status, "unidentified"); assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].matchedBy.course, false); assert.ok(result.confirmation);
});
