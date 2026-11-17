import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { canonicalLearningPlanJson } from "../src/learning-plan/learning-plan.catalog-basis.js";
import { createFileCourseCatalogRepository } from "../src/course-catalog/course-catalog.file-repository.js";
import { canonicalCourseCatalogMetadata, createCourseCatalogMetadataRepository, projectCourseCatalogMetadata } from "../src/course-catalog/course-catalog.metadata.js";
import { courseCatalogAccessView } from "../src/course-catalog/course-catalog.access.js";
import { assertCanonicalMetadataStructure, canonicalLearningSourceDraft, canonicalLearningSourceSnapshot,
  createCanonicalLearningSourceSnapshot, hashCanonicalLearningSourceDraft } from "../src/learning-source/learning-source.canonical.js";
import { normalizeCanonicalLearningSourceDraft } from "../src/learning-source/learning-source.canonical.js";
import { projectLearningMetadataDisplay } from "../src/learning-source/learning-source.display.js";
import { publicSourceUrlIssues, containsSourceLink } from "../src/learning-source/learning-source.public-url.js";
import { learningSourceRegistrationRequestFingerprint } from "../src/learning-source/learning-source.registration-request.js";
import { hashLearningSourceMetadataDraft, projectLearningPlanSourceMetadata } from "../src/learning-source/learning-source.metadata.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { canonicalLearningPlanCandidate, canonicalLearningPlanMetadataHash, normalizeCanonicalLearningPlanInputs, type CanonicalLearningPlanCandidate } from "../src/learning-plan/learning-plan.canonical.js";
import { learningPlanMetadataHash } from "../src/learning-plan/learning-plan.metadata.js";
import { createLearningPlanConfirmationReceipt, learningPlanConfirmationRequestHash, readLearningPlanConfirmationReceipt,
  restoreLearningPlanConfirmationResult, type LearningPlanConfirmationRequest } from "../src/learning-plan/learning-plan.confirmation-contract.js";
import type { LearningPlanConfirmResult } from "../src/learning-plan/learning-plan.repository.js";
import type { UserLearningSource } from "../src/learning-source/learning-source.types.js";

const privateUrl = "https://private.invalid/player?token=fixture-only";
const publicUrl = "https://www.ebsi.co.kr/";
const identity = { providerId: "fixture", providerName: "제공처", externalId: null };
const draft = () => ({ title: "기초 강좌", subjectCode: "수학", orderConfirmed: true as const, source: identity,
  items: [{ title: "첫 강의", sequence: 1, durationSeconds: 120, source: identity }, { title: "둘째 강의", sequence: 2, durationSeconds: 180, source: identity }] });
const source = () => createCanonicalLearningSourceSnapshot({ kind: "user", sourceId: "source-1", versionId: "version-1", versionNumber: 1,
  ownerStudentId: "student-1", visibility: "private", title: draft().title, subjectCode: draft().subjectCode, source: identity,
  items: draft().items.map(item => ({ itemId: `item-${item.sequence}`, ...item })) });
const candidate = (): CanonicalLearningPlanCandidate => ({ snapshotSchema: "metadata-v1", format: "sources-v1", sourceSnapshots: [source()],
  items: [], assignments: [], normalizedDays: [], conditions: { note: "이전 계획 조건" }, catalogSnapshot: [], excludedItems: [],
  progressSnapshot: null, carryoverCandidates: [] });
const request = (): LearningPlanConfirmationRequest => ({ studentId: "student-1", proposalId: "proposal-1", capability: "sources-v1",
  expectedBasis: { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, catalogHash: "a".repeat(64) } });

test("canonical 신규 정규화는 주소 없는 기존 해시와 같고 원문형 snapshot도 같은 표현", () => {
  const value = draft();
  assert.deepEqual(canonicalLearningSourceDraft({ ...value, items: [...value.items].reverse() }), value);
  assert.equal(hashCanonicalLearningSourceDraft(value), hashLearningSourceMetadataDraft(value));
  assert.equal(hashCanonicalLearningSourceDraft(value), createHash("sha256").update(canonicalLearningPlanJson({ schema: "source-metadata-v1", draft: value })).digest("hex"));
  assert.deepEqual(source(), projectLearningPlanSourceMetadata(source()));
  assert.equal(canonicalLearningPlanMetadataHash([source()]), learningPlanMetadataHash([source()]));
});

test("canonical 필수 보완 진단은 원래 행의 누락 시간·중복 순서를 반환하고 값을 복제하지 않음", () => {
  const result = normalizeCanonicalLearningSourceDraft({ title: "", subjectCode: "수학", items: [
    { title: "강의", sequence: 2, durationSeconds: "60" }, { title: "강의", sequence: 2, durationSeconds: 30 } ] });
  assert.equal(result.kind, "invalid"); if (result.kind !== "invalid") throw new Error("거절 필요");
  for (const [field, rowIndex] of [["title", undefined], ["orderConfirmed", undefined], ["durationSeconds", 0], ["sequence", 1]] as const)
    assert.ok(result.issues.some(issue => issue.field === field && issue.rowIndex === rowIndex));
  const value = { ...draft(), title: ` ${"가".repeat(500)} ` };
  const valid = normalizeCanonicalLearningSourceDraft(value); assert.equal(valid.kind, "valid");
  if (valid.kind === "valid") assert.equal(valid.draft.title.length, 500);
});

test("원문 자유텍스트 URL·공백은 구조검사와 저장 hash에 보존하며 신규 ingress 거절은 유지", () => {
  const original = source(); const { snapshotSchema: _schema, metadataHash: _hash, ...body } = original;
  body.title = `  수강 안내 ${privateUrl} 원래 제목  `;
  body.items[0].title = `첫 내용 ${publicUrl} 이어서`;
  const before = structuredClone(body), snapshot = createCanonicalLearningSourceSnapshot(body);
  assert.equal(snapshot.title, body.title); assert.equal(snapshot.items[0].title, body.items[0].title);
  assert.deepEqual(body, before); assert.deepEqual(canonicalLearningSourceSnapshot(snapshot), snapshot);
  assert.notEqual(snapshot.metadataHash, original.metadataHash);
  assert.ok(publicSourceUrlIssues({ ...draft(), title: body.title }).length > 0);
});

test("canonical 구조는 명시 접근키·구형 hash·표시 사본·알 수 없는 source 필드를 거절", () => {
  for (const value of [{ url: null }, { deep: { sourceUrl: publicUrl } }, { playbackTargetId: null }, { contentHash: "a" },
    { access: {} }, { createdAt: "date" }, projectLearningMetadataDisplay(draft())]) assert.throws(() => assertCanonicalMetadataStructure(value));
  assert.throws(() => canonicalLearningSourceDraft({ ...draft(), extra: "중복" }));
  assert.throws(() => canonicalLearningSourceDraft({ ...draft(), source: { ...identity, extra: "중복" } }));
  assert.throws(() => canonicalLearningSourceDraft({ ...draft(), items: [{ ...draft().items[0], source: { url: null } }] }));
});

test("snapshot의 시간·순서·귀속·ID·원문 변조는 실제 hash로 검출", () => {
  for (const mutate of [
    (s: ReturnType<typeof source>) => { s.items[0].durationSeconds++; },
    (s: ReturnType<typeof source>) => { s.items[0].sequence = 3; },
    (s: ReturnType<typeof source>) => { s.ownerStudentId = "student-2"; },
    (s: ReturnType<typeof source>) => { s.items[0].itemId = "other-item"; },
    (s: ReturnType<typeof source>) => { s.title += " 변경"; },
  ]) { const value = source(); mutate(value); assert.throws(() => canonicalLearningSourceSnapshot(value)); }
  const value = source(); value.items[1].itemId = value.items[0].itemId;
  assert.throws(() => canonicalLearningSourceSnapshot(value));
  for (const seconds of [0, -1, 1.2, Number.MAX_SAFE_INTEGER]) {
    const value = draft(); value.items[0].durationSeconds = seconds; assert.throws(() => canonicalLearningSourceDraft(value));
  }
});

test("외부 사본은 URL 구간을 가리고 앞뒤 설명·저장본을 보존하며 난독화도 차단", () => {
  const original = { title: `이전 설명 ${privateUrl} 이후 설명`, nested: { title: `이전 ${publicUrl} 이후`, url: privateUrl },
    encoded: `이전 ${encodeURIComponent(privateUrl)} 이후`, base64: `이전 ${Buffer.from(privateUrl).toString("base64")} 이후`,
    spaced: "이전 h t t p s : / / private.invalid / player 이후" };
  const before = structuredClone(original), display = projectLearningMetadataDisplay(original);
  const value = display.value as Record<string, any>;
  assert.equal(display.projectionSchema, "metadata-display-v1");
  assert.equal(value.title, "이전 설명 [링크 비공개] 이후 설명");
  assert.equal(value.nested.title, "이전 [링크 비공개] 이후"); assert.equal("url" in value.nested, false);
  assert.equal(value.encoded, "이전 [링크 비공개] 이후"); assert.equal(value.base64, "이전 [링크 비공개] 이후");
  assert.equal(containsSourceLink(JSON.stringify(display)), false); assert.deepEqual(original, before);
  assert.throws(() => assertCanonicalMetadataStructure(display));
});

test("표시 사본은 점 포함 ID·JWT 토큰·hash·필드 경로를 보존하되 ID의 실제 주소는 숨김", () => {
  const ids = { providerId: "provider.example", externalId: "external.example:lesson.1", courseId: "course.example",
    studentId: "student.example", itemKey: "item.example:1", reviewToken: "header.payload.signature", bindingToken: "header.payload.signature",
    metadataHash: "a".repeat(64), catalogHash: "b".repeat(64), field: "draft.source.url" };
  assert.deepEqual(projectLearningMetadataDisplay(ids).value, ids);
  const malicious = { externalId: privateUrl, providerId: "https%3A%2F%2Fprivate.invalid%2Fplayer", title: privateUrl };
  const display = projectLearningMetadataDisplay(malicious).value as Record<string, string>;
  assert.equal(display.externalId, "[링크 비공개]"); assert.equal(display.providerId, "[링크 비공개]");
  assert.equal(display.title, "[링크 비공개]");
});

test("실제 파일 카탈로그 전체 ID·순서·시간 보존과 별도 access 계약", async () => {
  const repository = createFileCourseCatalogRepository(), metadata = createCourseCatalogMetadataRepository(repository);
  let total = 0;
  for (const course of await repository.listCourses()) {
    const raw = (await repository.getCourseCatalog(course.id))!, before = structuredClone(raw);
    const projected = (await metadata.getCourseCatalog(course.id))!;
    assert.equal("sourceUrl" in projected.course, false);
    assert.deepEqual(projected.lessons.map(l => [l.id, l.sequence, l.duration.seconds]), raw.lessons.map(l => [l.id, l.sequence, l.duration.seconds]));
    assert.deepEqual(canonicalCourseCatalogMetadata(projected), projected); assert.deepEqual(raw, before); total += raw.lessons.length;
    assert.equal(canonicalLearningPlanMetadataHash([], [{ subjectCode: course.primarySubject, catalog: projected }]),
      learningPlanMetadataHash([], [{ subjectCode: course.primarySubject, catalog: raw }]));
  }
  assert.equal(total, (await Promise.all((await repository.listCourses()).map(c => repository.getCourseCatalog(c.id)))).reduce((sum, c) => sum + c!.lessons.length, 0));
  assert.ok(total > 0);
  const missing = await metadata.getCourseCatalog("missing"); assert.equal(missing, undefined);
  assert.deepEqual(courseCatalogAccessView({ sourceUrl: publicUrl, items: [{ itemId: "actual-lesson-id", url: privateUrl }] }),
    { sourceUrl: publicUrl, items: [{ itemId: "actual-lesson-id", url: null }] });
  assert.throws(() => courseCatalogAccessView({ sourceUrl: null, items: [{ itemId: "x", url: null }, { itemId: "x", url: null }] }));
});

test("카탈로그 저장 메타데이터는 원문 URL은 보존하되 구형 접근키와 식별자·순서 오류를 거절", async () => {
  const raw = await createFileCourseCatalogRepository().getDefaultCourseCatalog();
  const original = structuredClone(raw); raw.course.title += ` ${privateUrl}`;
  raw.course.sourceUrl = privateUrl; raw.lessons[0].playbackTargetId = "mock-video:legacy";
  const metadata = projectCourseCatalogMetadata(raw);
  assert.equal(metadata.course.title, raw.course.title); assert.equal("playbackTargetId" in metadata.lessons[0], false);
  assert.notEqual(canonicalLearningPlanMetadataHash([], [{ subjectCode: raw.course.primarySubject, catalog: metadata }]),
    canonicalLearningPlanMetadataHash([], [{ subjectCode: original.course.primarySubject, catalog: projectCourseCatalogMetadata(original) }]));
  assert.throws(() => canonicalCourseCatalogMetadata(raw));
  for (const mutate of [
    (c: typeof metadata) => { c.lessons[0].courseId = "other"; },
    (c: typeof metadata) => { c.lessons[1].sequence = c.lessons[0].sequence; },
    (c: typeof metadata) => { c.lessons[0].duration.seconds = 0; },
  ]) { const c = structuredClone(metadata); mutate(c); assert.throws(() => canonicalCourseCatalogMetadata(c)); }
});

test("카탈로그 metadata 조회 오류를 access/mock으로 대체하지 않음", async () => {
  const repository = createCourseCatalogMetadataRepository({ async listCourses() { throw new Error("metadata unavailable"); },
    async getCourseCatalog() { throw new Error("metadata unavailable"); }, async getDefaultCourseCatalog() { throw new Error("metadata unavailable"); } });
  await assert.rejects(repository.getCourseCatalog("course"), /metadata unavailable/);
  await assert.rejects(repository.listCourses(), /metadata unavailable/);
});

test("원문을 보존한 metadata 원본·실제 카탈로그를 공통 엔진 입력으로 만들며 누락·ID 충돌을 차단", async () => {
  const catalog = projectCourseCatalogMetadata(await createFileCourseCatalogRepository().getDefaultCourseCatalog());
  const snapshot = source(), { snapshotSchema: _schema, metadataHash: _hash, ...body } = snapshot;
  body.title = `원래 설명 ${privateUrl} 이후`;
  const sourceWithText = createCanonicalLearningSourceSnapshot(body);
  const input = normalizeCanonicalLearningPlanInputs([sourceWithText], [{ subjectCode: catalog.course.primarySubject, catalog }]);
  assert.equal(input.sourceSnapshots[0].title, body.title);
  const plannable = catalog.lessons.filter(l => l.lessonType !== "orientation");
  assert.equal(input.items.length, plannable.length + sourceWithText.items.length);
  assert.equal(input.totalDurationSeconds, plannable.reduce((sum, l) => sum + l.duration.seconds, 0) + sourceWithText.items.reduce((sum, item) => sum + item.durationSeconds, 0));
  assert.deepEqual(input.items.filter(item => item.reference).map(item => [item.reference!.itemId, item.sequence, item.durationSeconds]),
    sourceWithText.items.map(item => [item.itemId, item.sequence, item.durationSeconds]));
  assert.throws(() => normalizeCanonicalLearningPlanInputs([sourceWithText, sourceWithText], []));
  const collision = structuredClone(catalog); collision.lessons.find(l => l.lessonType === "lecture")!.id = `user:${sourceWithText.items[0].itemId}`;
  assert.throws(() => normalizeCanonicalLearningPlanInputs([sourceWithText], [{ subjectCode: catalog.course.primarySubject, catalog: collision }]),
    (error: any) => error.code === "SOURCE_ID_COLLISION");
});

test("proposal request hash는 도메인·학생·제안·capability·basis 전체와 결속", () => {
  const input = request(), original = structuredClone(input), baseline = learningPlanConfirmationRequestHash(input);
  assert.equal(baseline, createHash("sha256").update("learning-plan-confirm-request-v1\n" + canonicalLearningPlanJson(input)).digest("hex"));
  for (const update of [{ studentId: "student-2" }, { proposalId: "proposal-2" }, { capability: "legacy" as const }])
    assert.notEqual(learningPlanConfirmationRequestHash({ ...input, ...update }), baseline);
  for (const update of [{ planId: "plan-1" }, { currentVersionId: "version-1" }, { planRevision: 1 }, { completionRevision: 1 }, { catalogHash: "b".repeat(64) }])
    assert.notEqual(learningPlanConfirmationRequestHash({ ...input, expectedBasis: { ...input.expectedBasis, ...update } }), baseline);
  assert.deepEqual(input, original);
  assert.throws(() => learningPlanConfirmationRequestHash({ ...input, expectedBasis: { ...input.expectedBasis, extra: 1 } } as any));
  assert.throws(() => learningPlanConfirmationRequestHash({ ...input, capability: "metadata-v1" } as any));
});

function confirmResult(): LearningPlanConfirmResult {
  const value = candidate(), metadataHash = canonicalLearningPlanMetadataHash(value.sourceSnapshots!, []);
  return { planId: "plan-1", basis: { planId: "plan-1", currentVersionId: "historical-version-1", planRevision: 3, completionRevision: 2, catalogHash: metadataHash }, replayed: false,
    version: { planId: "plan-1", versionId: "historical-version-1", versionNumber: 3, kind: "rebalance", scope: { fromDate: "2026-11-17" },
      reason: "당시 조정 근거", diff: { note: "원래 변경 설명" }, candidate: value, catalogHash: metadataHash, createdAt: "2026-11-17T00:00:00Z" } };
}
const confirmationBasis = () => ({ ...request().expectedBasis, planId: "plan-1", currentVersionId: "previous-version", planRevision: 2, completionRevision: 2 });
test("최소 receipt로 역사 version·당시 revision을 복구하며 현재 상태/재적용이 끼지 않음", () => {
  const result = confirmResult(), before = structuredClone(result), expectedBasis = confirmationBasis(), receipt = createLearningPlanConfirmationReceipt(result, expectedBasis);
  assert.deepEqual(Object.keys(receipt).sort(), ["schema", "planRevision", "completionRevision", "metadataHash"].sort());
  assert.deepEqual(restoreLearningPlanConfirmationResult({ planId: result.planId, version: result.version, receipt, expectedBasis, replayed: true }), { ...result, replayed: true });
  assert.deepEqual(result, before);
  assert.throws(() => restoreLearningPlanConfirmationResult({ planId: "other-plan", version: result.version, receipt, expectedBasis, replayed: true }));
  assert.throws(() => restoreLearningPlanConfirmationResult({ planId: result.planId, version: { ...result.version, catalogHash: "b".repeat(64) }, receipt, expectedBasis, replayed: true }));
});
test("receipt는 전체 후보 중복/잘못된 revision·hash를 거절하고 역사 본문의 변조도 검출", () => {
  const result = confirmResult(), expectedBasis = confirmationBasis(), receipt = createLearningPlanConfirmationReceipt(result, expectedBasis);
  for (const update of [{ planRevision: 0 }, { completionRevision: -1 }, { metadataHash: "bad" }, { candidate: result.version.candidate }])
    assert.throws(() => readLearningPlanConfirmationReceipt({ ...receipt, ...update }));
  for (const update of [{ planRevision: receipt.planRevision + 1 }, { completionRevision: receipt.completionRevision + 1 }])
    assert.throws(() => restoreLearningPlanConfirmationResult({ planId: result.planId, version: result.version, receipt: { ...receipt, ...update }, expectedBasis, replayed: true }));
  for (const update of [{ planRevision: result.basis.planRevision + 1 }, { completionRevision: result.basis.completionRevision + 1 }])
    assert.throws(() => createLearningPlanConfirmationReceipt({ ...result, basis: { ...result.basis, ...update } }, expectedBasis));
  assert.throws(() => restoreLearningPlanConfirmationResult({ planId: result.planId, version: { ...result.version, versionNumber: 4 }, receipt, expectedBasis, replayed: true }));
  result.version.candidate.sourceSnapshots![0].items[0].durationSeconds++;
  assert.throws(() => restoreLearningPlanConfirmationResult({ planId: result.planId, version: result.version, receipt, expectedBasis, replayed: true }));
});

test("신규 등록 지문은 정규화 metadata/access 의미를 결속하고 접근 순서·생략 의미를 구분", () => {
  const input = { studentId: "student-1", draft: draft(), access: { sourceUrl: publicUrl, items: [{ sequence: 2, url: null }, { sequence: 1, url: publicUrl }] } };
  const before = structuredClone(input), baseline = learningSourceRegistrationRequestFingerprint(input);
  assert.equal(baseline.requestSchema, "source-metadata-access-request-v1");
  assert.deepEqual(learningSourceRegistrationRequestFingerprint({ ...input, access: { ...input.access, items: [...input.access.items].reverse() } }), baseline);
  for (const update of [{ studentId: "student-2" }, { draft: { ...input.draft, title: "다른 제목" } }, { access: { sourceUrl: null, items: [] } }])
    assert.notEqual(learningSourceRegistrationRequestFingerprint({ ...input, ...update }).requestHash, baseline.requestHash);
  assert.notEqual(learningSourceRegistrationRequestFingerprint({ studentId: input.studentId, draft: input.draft }).requestHash,
    learningSourceRegistrationRequestFingerprint({ studentId: input.studentId, draft: input.draft, access: {} }).requestHash);
  assert.throws(() => learningSourceRegistrationRequestFingerprint({ ...input, access: { items: [{ sequence: 99, url: null }] } }));
  assert.throws(() => learningSourceRegistrationRequestFingerprint({ ...input, access: { sourceUrl: privateUrl } }));
  assert.deepEqual(input, before);
});

test("단일 plan DTO만 허용하되 과거 미기록 progressSnapshot null은 생성하지 않고 보존", () => {
  const value = candidate(); assert.deepEqual(canonicalLearningPlanCandidate(value), value);
  for (const update of [{ snapshotSchema: undefined }, { snapshotSchema: "legacy" }, { format: "metadata-v1" }, { sourceSnapshots: undefined }, { assignments: undefined }])
    assert.throws(() => canonicalLearningPlanCandidate({ ...value, ...update } as any));
  const publicCapability = structuredClone(value); delete publicCapability.format;
  assert.throws(() => canonicalLearningPlanCandidate(publicCapability));
  assert.equal(canonicalLearningPlanCandidate(value).progressSnapshot, null);
});
