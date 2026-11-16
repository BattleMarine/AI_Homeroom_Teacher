import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { createFileCourseCatalogRepository } from "../src/course-catalog/course-catalog.file-repository.js";
import { catalogToLearningSource } from "../src/learning-source/learning-source.catalog.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { createLearningSourceReview } from "../src/learning-source/learning-source.review.js";
import { LearningSourceRepositoryError, type LearningSourceRepository, type UserLearningSource } from "../src/learning-source/learning-source.types.js";

const draft = { title: " 목록 ", subjectCode: " 공부 ", orderConfirmed: true, items: [
  { title: " 둘 ", sequence: 2, durationSeconds: 120, source: { providerId: "  ", url: " https://example.org/a " } },
  { title: " 하나 ", sequence: 1, durationSeconds: 60 },
] };
const httpDraft = { ...draft, items: draft.items.map(({ source: _source, ...item }) => item) };
test("정규화는 확인한 순서로 정렬하고 공백·null과 해시를 일관되게 처리", () => {
  const original = structuredClone(draft); const result = normalizeLearningSourceDraft(draft);
  assert.equal(result.kind, "valid"); if (result.kind !== "valid") return;
  assert.deepEqual(result.draft.items.map((item) => item.title), ["하나", "둘"]);
  assert.equal(result.draft.items[1].source.providerId, null);
  assert.equal(result.draft.items[1].source.url, "https://example.org/a");
  const again = normalizeLearningSourceDraft(result.draft);
  assert.equal(again.kind, "valid"); if (again.kind === "valid") assert.equal(again.contentHash, result.contentHash);
  assert.deepEqual(draft, original);
});
test("누락·중복·문자열 숫자·잘못된 URL을 실제 행으로 반환", () => {
  const result = normalizeLearningSourceDraft({ title: "", subjectCode: "a", items: [
    { title: "x", sequence: 1, durationSeconds: "60", source: { url: "javascript:alert(1)" } },
    { title: "y", sequence: 1, durationSeconds: 1 },
  ] });
  assert.equal(result.kind, "invalid"); if (result.kind !== "invalid") return;
  for (const [field, row] of [["title", undefined], ["orderConfirmed", undefined], ["durationSeconds", 0], ["source.url", 0], ["sequence", 1]] as const)
    assert.ok(result.issues.some((issue) => issue.field === field && issue.rowIndex === row));
});
test("검토 서명은 학생·내용·만료·다른 프로세스를 검증", () => {
  let now = 1000; const service = createLearningSourceReview(() => now); const issued = service.issue("a", "hash");
  assert.equal(service.verify(issued.reviewToken, "a", "hash"), true);
  assert.equal(service.verify(issued.reviewToken, "b", "hash"), false);
  assert.equal(service.verify(issued.reviewToken, "a", "other"), false);
  assert.equal(createLearningSourceReview(() => now).verify(issued.reviewToken, "a", "hash"), false);
  now += 30 * 60 * 1000; assert.equal(service.verify(issued.reviewToken, "a", "hash"), false);
});
test("기존 실제 카탈로그 변환은 원본 ID·유형·시간과 입력을 보존", async () => {
  const repo = createFileCourseCatalogRepository(); const catalog = await repo.getDefaultCourseCatalog(); const before = structuredClone(catalog);
  const result = catalogToLearningSource(catalog);
  assert.equal(result.sourceId, catalog.course.id); assert.equal(result.kind, "catalog");
  assert.equal(result.items.length, catalog.lessons.length);
  assert.deepEqual(result.items.map((item) => [item.itemId, item.durationSeconds, item.legacyReference.lessonType]),
    [...catalog.lessons].sort((a, b) => a.sequence - b.sequence).map((lesson) => [lesson.id, lesson.duration.seconds, lesson.lessonType]));
  assert.deepEqual(catalog, before);
});
test("HTTP 검토·등록·재시도·학생 격리는 같은 결속과 저장 경계로 처리", async () => {
  const draft = httpDraft;
  const saved = new Map<string, { hash: string; source: UserLearningSource }>();
  const repository: LearningSourceRepository = {
    async findDuplicates() { return { status: "unidentified", matches: [], confirmation: null }; },
    async register(input) { const key = `${input.studentId}/${input.idempotencyKey}`; const old = saved.get(key);
      if (old && old.hash !== input.contentHash) throw new LearningSourceRepositoryError("IDEMPOTENCY_CONFLICT", "키 충돌");
      if (old) return { source: old.source, replayed: true };
      const source: UserLearningSource = { kind: "user", sourceId: randomUUID(), versionId: randomUUID(), versionNumber: 1,
        ownerStudentId: input.studentId, visibility: "private", title: input.draft.title, subjectCode: input.draft.subjectCode,
        source: input.draft.source, items: input.draft.items.map((item) => ({ ...item, itemId: randomUUID() })), contentHash: input.contentHash, createdAt: new Date().toISOString() };
      saved.set(key, { hash: input.contentHash, source }); return { source, replayed: false }; },
    async listOwned({ studentId }) { return [...saved.values()].map((entry) => entry.source).filter((source) => source.ownerStudentId === studentId); },
    async getOwnedVersion({ studentId, sourceId, versionId }) { return [...saved.values()].map((entry) => entry.source).find((source) => source.ownerStudentId === studentId && source.sourceId === sourceId && source.versionId === versionId); },
  };
  const app = buildApp({ learningSourceRepository: repository, learningPlanStudentDirectory: {
    async listStudentTargets() { return []; }, async assertStudentExists(id) { if (!["a", "b"].includes(id)) throw new Error("없는 학생"); },
  } });
  try {
    const bind = async (studentId: string) => (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId } })).json().bindingToken as string;
    const a = await bind("a"), b = await bind("b");
    const send = (url: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url, payload });
    const review = await send("/api/learning-source-reviews", { bindingToken: a, draft });
    assert.equal(review.statusCode, 200); assert.equal(review.headers["cache-control"], "no-store"); assert.equal(review.json().stateChanged, false); assert.equal(saved.size, 0);
    const token = review.json().reviewToken;
    assert.equal((await send("/api/learning-sources", { bindingToken: b, draft, reviewToken: token, idempotencyKey: "key" })).statusCode, 409);
    assert.equal((await send("/api/learning-sources", { bindingToken: a, draft: { ...draft, title: "변조" }, reviewToken: token, idempotencyKey: "key" })).statusCode, 409);
    const first = await send("/api/learning-sources", { bindingToken: a, draft, reviewToken: token, idempotencyKey: "key" });
    assert.equal(first.statusCode, 201); assert.equal(first.json().planChanged, false);
    const retry = await send("/api/learning-sources", { bindingToken: a, draft, reviewToken: token, idempotencyKey: "key" });
    assert.equal(retry.statusCode, 200); assert.equal(retry.json().replayed, true); assert.equal(retry.json().source.sourceId, first.json().source.sourceId);
    const changed = { ...draft, title: "다른 목록" };
    const changedReview = await send("/api/learning-source-reviews", { bindingToken: a, draft: changed });
    assert.equal((await send("/api/learning-sources", { bindingToken: a, draft: changed, reviewToken: changedReview.json().reviewToken, idempotencyKey: "key" })).statusCode, 409);
    const renewed = await send("/api/learning-source-reviews", { bindingToken: a, draft });
    assert.equal((await send("/api/learning-sources", { bindingToken: a, draft, reviewToken: renewed.json().reviewToken, idempotencyKey: "key" })).json().source.sourceId, first.json().source.sourceId);
    const target = first.json().source;
    assert.equal((await send(`/api/learning-sources/${target.sourceId}/versions/${target.versionId}/query`, { bindingToken: b })).statusCode, 404);
    assert.equal((await send("/api/learning-sources/query", { bindingToken: b })).json().sources.length, 0);
    assert.equal((await send("/api/learning-source-reviews", { bindingToken: a, draft: { ...draft, extra: 1 } })).statusCode, 400);
    const invalid = await send("/api/learning-source-reviews", { bindingToken: a, draft: { ...draft, items: [{ title: "x", sequence: 0 }] } });
    assert.equal(invalid.statusCode, 422); assert.equal(invalid.json().issues[0].field, "durationSeconds");
  } finally { await app.close(); }
});
test("저장 기반이 없으면 메모리 성공으로 대체하지 않는다", async () => {
  const app = buildApp();
  try { const response = await app.inject({ method: "POST", url: "/api/learning-source-reviews", payload: { bindingToken: "x", draft } });
    assert.equal(response.statusCode, 503); assert.equal(response.headers["cache-control"], "no-store");
  } finally { await app.close(); }
});
test("새 검토·등록은 목록 및 항목 URL의 자격 정보를 원문 없이 거절하고 저장하지 않음", async () => {
  const draft = httpDraft;
  let registerCalls = 0;
  const repository: LearningSourceRepository = {
    async findDuplicates() { return { status: "unidentified", matches: [], confirmation: null }; },
    async register() { registerCalls++; return assert.fail("거절된 요청은 저장하지 않아야 합니다."); },
    async listOwned() { return []; },
    async getOwnedVersion() { return undefined; },
  };
  const app = buildApp({ learningSourceRepository: repository, learningPlanStudentDirectory: {
    async listStudentTargets() { return []; }, async assertStudentExists() {},
  } });
  try {
    const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url, payload });
    const bound = await post("/api/llm-chat/bind", { studentId: "fixture" }); assert.equal(bound.statusCode, 200);
    const bindingToken = bound.json().bindingToken;
    const safeDraft = { ...draft, source: { url: "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S20260000004" } };
    const reviewed = await post("/api/learning-source-reviews", { bindingToken, draft: safeDraft });
    assert.equal(reviewed.statusCode, 200); assert.equal(reviewed.json().draft.source.url, undefined);
    assert.equal(reviewed.json().access.sourceUrl, safeDraft.source.url);
    const username = "https://fixture-user@example.org/list";
    const encodedPassword = "https://:%66ixture-password@example.org/lesson";
    const cases = [
      { value: { ...draft, source: { url: username } }, rowIndex: undefined, marker: "fixture-user" },
      // 첫 행의 sequence가 2이므로 정렬된 위치가 아닌 원래 행 0을 반환해야 한다.
      { value: { ...draft, items: [{ ...draft.items[0], source: { url: encodedPassword } }, draft.items[1]] }, rowIndex: 0, marker: "ixture-password" },
    ];
    for (const { value, rowIndex, marker } of cases) {
      for (const url of ["/api/learning-source-reviews", "/api/learning-sources"]) {
        const response = await post(url, { bindingToken, draft: value,
          ...(url === "/api/learning-sources" ? { reviewToken: reviewed.json().reviewToken, idempotencyKey: "fixture-key" } : {}) });
        assert.equal(response.statusCode, 422); assert.equal(response.headers["cache-control"], "no-store");
        const body = response.json(); assert.equal(body.code, "INVALID_SOURCE_DRAFT"); assert.equal(body.issues.length, 1);
        assert.equal(body.issues[0].field, "source.url"); assert.equal(body.issues[0].code, "URL_CREDENTIALS_NOT_ALLOWED");
        assert.equal(body.issues[0].rowIndex, rowIndex); assert.equal(response.body.includes(marker), false);
        assert.equal(body.draft, undefined); assert.equal(body.reviewToken, undefined); assert.equal(body.contentHash, undefined);
        assert.equal(registerCalls, 0);
      }
    }
    const mixed = await post("/api/learning-source-reviews", { bindingToken, draft: { ...cases[0].value, title: "" } });
    assert.equal(mixed.statusCode, 422);
    assert.deepEqual(mixed.json().issues.map(({ field, code }: { field: string; code: string }) => [field, code]),
      [["title", "INVALID_TEXT"], ["source.url", "URL_CREDENTIALS_NOT_ALLOWED"]]);
    assert.equal(mixed.body.includes("fixture-user"), false); assert.equal(registerCalls, 0);
  } finally { await app.close(); }
});
test("요청 검증과 크기 제한에서 먼저 거절해도 캐시를 차단한다", async () => {
  const app = buildApp();
  try {
    const malformed = await app.inject({ method: "POST", url: "/api/learning-source-reviews", payload: { extra: true } });
    assert.equal(malformed.statusCode, 400); assert.equal(malformed.headers["cache-control"], "no-store");
    const oversized = await app.inject({ method: "POST", url: "/api/learning-source-reviews", payload: { bindingToken: "x", draft: "x".repeat(1048576) } });
    assert.equal(oversized.statusCode, 413); assert.equal(oversized.headers["cache-control"], "no-store");
  } finally { await app.close(); }
});
