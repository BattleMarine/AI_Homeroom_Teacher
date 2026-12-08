import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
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

test("알려진 목록 제공처의 강의 제목·원래 길이 전체를 순서대로 대조한다", () => {
  const agreed = normalizeLearningSourceDraft({ title: "새 목록 이름", subjectCode: "국어", orderConfirmed: true,
    source: { providerId: "ajou-moca" }, items: [
      { title: "첫째", sequence: 1, durationSeconds: 90, startPoint: { mode: "resume", positionSeconds: 15 } },
      { title: "둘째", sequence: 2, durationSeconds: 120, startPoint: { mode: "from-start", positionSeconds: 0 } },
    ] });
  if (agreed.kind !== "valid") throw new Error("검증 자료 오류");
  const scan = (sources: Parameters<typeof findLearningSourceDuplicates>[0]["sources"]) =>
    findLearningSourceDuplicates({ studentId: "owner", draft: agreed.draft, contentHash: agreed.contentHash, sources });
  const makeSource = (sourceId: string, draft: typeof agreed.draft, ownerStudentId = "owner") => createMetadataSourceFixture({ ...draft, sourceId,
    versionId: `${sourceId}-version`, ownerStudentId, items: draft.items.map((item, index) => ({ ...item, itemId: `${sourceId}-${index}` })) });
  const oldDraft = structuredClone(agreed.draft);
  oldDraft.title = "기존 목록 이름";
  oldDraft.items[0].startPoint = { mode: "from-start", positionSeconds: 0 };
  const active = makeSource("active", oldDraft), hidden = makeSource("hidden", oldDraft);
  const otherOwner = makeSource("other-owner", oldDraft, "other");
  const unknown = makeSource("unknown", { ...oldDraft, source: { ...oldDraft.source, providerId: null, providerName: "아주 MOCA" } });
  const otherProvider = makeSource("different-provider", { ...oldDraft, source: { ...oldDraft.source, providerId: "other" } });
  const reverse = makeSource("reverse", { ...oldDraft, items: oldDraft.items.map(item => ({ ...item, sequence: 3 - item.sequence })) });
  const short = makeSource("short", { ...oldDraft, items: oldDraft.items.slice(0, 1) });
  const title = makeSource("title", { ...oldDraft, items: oldDraft.items.map(item => ({ ...item, title: item.title + " 강의" })) });
  const duration = makeSource("duration", { ...oldDraft, items: oldDraft.items.map(item => ({ ...item, durationSeconds: item.durationSeconds + 1 })) });
  const found = scan([otherOwner, unknown, otherProvider, reverse, short, title, duration, { ...hidden, hidden: true }, active]);
  assert.equal(found.status, "unidentified");
  assert.deepEqual(found.matches, [
    { sourceId: active.sourceId, versionId: active.versionId, title: active.title, matchedBy: { course: false, items: [], sameComposition: true }, startPointsDiffer: true },
    { sourceId: hidden.sourceId, versionId: hidden.versionId, title: hidden.title, matchedBy: { course: false, items: [], sameComposition: true }, hidden: true, startPointsDiffer: true },
  ]);
  assert.notEqual(found.confirmation, scan([active, hidden]).confirmation);
  assert.equal(scan([makeSource("same-start", agreed.draft)]).matches[0].startPointsDiffer, undefined);
});

test("외부 식별자만 겹치는 활성 목록의 확인 지문을 보존하고 숨김 목록은 제외한다", () => {
  const query = make("p", "c", null, "l");
  const candidate = saved(query, "owner", "a");
  candidate.items[0].durationSeconds++;
  const scan = (source: UserLearningSource & { hidden?: true }) =>
    findLearningSourceDuplicates({ studentId: "owner", draft: query.draft, contentHash: query.contentHash, sources: [source] });
  const matchedBy = { course: true, items: [{ providerId: "p", externalId: "l" }] };
  const basis = { sourceId: candidate.sourceId, versionId: candidate.versionId, matchedBy };
  const oldConfirmation = createHash("sha256").update(JSON.stringify({ studentId: "owner", contentHash: query.contentHash, matches: [basis] })).digest("hex");
  assert.deepEqual(scan(candidate), { status: "checked", matches: [{ ...basis, title: candidate.title }], confirmation: oldConfirmation });
  assert.deepEqual(scan({ ...candidate, hidden: true }), { status: "checked", matches: [], confirmation: null });
});
