import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { createFileCourseCatalogRepository } from "../src/course-catalog/course-catalog.file-repository.js";
import { projectCourseCatalogMetadata } from "../src/course-catalog/course-catalog.metadata.js";
import { createMetadataSourceFixture } from "./helpers/canonical-source-fixture.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { createLearningSourceReview } from "../src/learning-source/learning-source.review.js";
import { LearningSourceRepositoryError, type LearningSourceRepository, type UserLearningSource } from "../src/learning-source/learning-source.types.js";

const draft = { title: " 목록 ", subjectCode: " 공부 ", orderConfirmed: true, items: [
  { title: " 둘 ", sequence: 2, durationSeconds: 120, source: { providerId: "  " } },
  { title: " 하나 ", sequence: 1, durationSeconds: 60 },
] };
const httpDraft = { ...draft, items: draft.items.map(({ source: _source, ...item }) => item) };
test("숨김 해제 HTTP는 검토 근거와 소유 학생·원본 버전을 확인하고 명시 요청만 반영한다", async () => {
  const submitted = { ...httpDraft, source: { providerId: "ajou-moca", providerName: "아주 MOCA", externalId: null } };
  const normalized = normalizeLearningSourceDraft(submitted);
  assert.equal(normalized.kind, "valid");
  if (normalized.kind !== "valid") return;
  const source = createMetadataSourceFixture({ ...normalized.draft, ownerStudentId: "owner", sourceId: randomUUID(), versionId: randomUUID(),
    items: normalized.draft.items.map(item => ({ ...item, itemId: randomUUID() })) });
  const expected = structuredClone(source);
  let hidden = true, attempts = 0;
  const repo: LearningSourceRepository = {
    async register() { assert.fail("숨김 해제가 별도 목록을 등록하면 안 됩니다."); },
    async listOwned({ studentId }) { return studentId === "owner" && !hidden ? [source] : []; },
    async getOwnedVersion({ studentId, sourceId, versionId }) {
      return studentId === "owner" && !hidden && sourceId === source.sourceId && versionId === source.versionId ? source : undefined;
    },
    async findDuplicates({ studentId }) {
      return { status: "unidentified", confirmation: studentId === "owner" ? "a".repeat(64) : null, matches: studentId === "owner" ? [{ sourceId: source.sourceId, versionId: source.versionId,
        title: source.title, matchedBy: { sameComposition: true, course: false, items: [] }, ...(hidden ? { hidden: true } : {}) }] : [] };
    },
    async restoreDuplicate(input) {
      attempts++;
      assert.equal(input.studentId, "owner");
      assert.equal(input.contentHash, normalized.contentHash);
      assert.deepEqual(input.draft, normalized.draft);
      if (input.sourceId !== source.sourceId || input.versionId !== source.versionId) return false;
      hidden = false; return true;
    },
  };
  const app = buildApp({ learningSourceRepository: repo, learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const send = (url: string, payload: object) => app.inject({ method: "POST", url, payload });
    const bind = async (studentId: string) => (await send("/api/llm-chat/bind", { studentId })).json().bindingToken;
    const [bindingToken, other] = await Promise.all([bind("owner"), bind("other")]);
    const listPath = "/api/learning-sources/query";
    assert.deepEqual((await send(listPath, { bindingToken })).json().sources, []);
    const result = await send("/api/learning-source-reviews", { bindingToken, draft: submitted });
    assert.equal(result.statusCode, 200);
    const review = result.json();
    assert.equal(review.duplicates.matches[0].hidden, true);
    assert.equal(attempts, 0);
    const request = { bindingToken, reviewToken: review.reviewToken, draft: review.draft, sourceId: source.sourceId, versionId: source.versionId };
    const restorePath = "/api/learning-source-reviews/restore";
    assert.equal((await send(restorePath, { ...request, bindingToken: other })).statusCode, 409);
    assert.equal((await send(restorePath, { ...request, reviewToken: "forged-review" })).statusCode, 409);
    assert.equal((await send(restorePath, { ...request, draft: { ...review.draft, title: "다른 검토" } })).statusCode, 409);
    assert.equal(attempts, 0);
    assert.equal((await send(restorePath, { ...request, versionId: randomUUID() })).statusCode, 404);
    assert.equal(hidden, true);
    for (let index = 0; index < 2; index++) {
      const restored = await send(restorePath, request);
      assert.equal(restored.statusCode, 200);
      assert.deepEqual(restored.json(), { restored: true });
    }
    assert.deepEqual((await send(listPath, { bindingToken })).json().sources.map((row: UserLearningSource) => row.sourceId), [source.sourceId]);
    const versionPath = `/api/learning-sources/${source.sourceId}/versions/${source.versionId}/query`;
    assert.equal((await send(versionPath, { bindingToken })).json().source.versionId, source.versionId);
    assert.equal((await send(versionPath, { bindingToken: other })).statusCode, 404);
    assert.deepEqual(source, expected);
  } finally { await app.close(); }
});

test("본인 등록 목록 숨기기는 대상을 격리하고 저장된 같은 이름의 다른 버전을 수정하지 않는다", async () => {
  const normalized = normalizeLearningSourceDraft(draft);
  assert.equal(normalized.kind, "valid");
  if (normalized.kind !== "valid") return;
  const sources = Array.from({ length: 2 }, () => createMetadataSourceFixture({ ...normalized.draft, ownerStudentId: "owner", sourceId: randomUUID(),
    versionId: randomUUID(), items: normalized.draft.items.map(item => ({ ...item, itemId: randomUUID() })) }));
  const original = structuredClone(sources);
  const hidden = new Set<string>();
  const repository: LearningSourceRepository = {
    async register() { assert.fail("목록 숨기기는 등록을 실행할 수 없습니다."); },
    async listOwned({ studentId }) { return sources.filter(row => row.ownerStudentId === studentId && !hidden.has(row.sourceId)); },
    async getOwnedVersion({ studentId, sourceId, versionId }) {
      return sources.find(row => row.ownerStudentId === studentId && row.sourceId === sourceId && row.versionId === versionId && !hidden.has(sourceId));
    },
    async hideOwned({ studentId, sourceId }) {
      if (!sources.some(row => row.ownerStudentId === studentId && row.sourceId === sourceId)) return false;
      hidden.add(sourceId); return true;
    },
  };
  const app = buildApp({ learningSourceRepository: repository, learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload });
    const bind = async (studentId: string) => (await post("/api/llm-chat/bind", { studentId })).json().bindingToken;
    const [bindingToken, other] = await Promise.all([bind("owner"), bind("other")]);
    const path = `/api/learning-sources/${sources[0].sourceId}/hide`;
    assert.equal((await post(path, { bindingToken: other })).statusCode, 404);
    assert.equal((await post(path, { bindingToken: other, studentId: "owner" })).statusCode, 400);
    assert.equal(hidden.size, 0);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await post(path, { bindingToken });
      assert.equal(response.statusCode, 200); assert.deepEqual(response.json(), { hidden: true });
    }
    const list = (await post("/api/learning-sources/query", { bindingToken })).json().sources;
    assert.deepEqual(list.map((row: UserLearningSource) => row.sourceId), [sources[1].sourceId]);
    assert.equal((await post(`/api/learning-sources/${sources[0].sourceId}/versions/${sources[0].versionId}/query`, { bindingToken })).statusCode, 404);
    assert.deepEqual(sources, original);
  } finally { await app.close(); }
});

test("정규화는 확인한 순서로 정렬하고 공백·null과 해시를 일관되게 처리", () => {
  const original = structuredClone(draft); const result = normalizeLearningSourceDraft(draft);
  assert.equal(result.kind, "valid"); if (result.kind !== "valid") return;
  assert.deepEqual(result.draft.items.map((item) => item.title), ["하나", "둘"]);
  assert.equal(result.draft.items[1].source.providerId, null);
  assert.equal("url" in result.draft.items[1].source, false);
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
  for (const [field, row] of [["title", undefined], ["orderConfirmed", undefined], ["durationSeconds", 0], ["source", 0], ["sequence", 1]] as const)
    assert.ok(result.issues.some((issue) => issue.field === field && issue.rowIndex === row));
});
test("선택 시작점은 원래 길이와 별도로 정규화하고 생략은 기존 해시·형태를 보존한다", () => {
  const input = (startPoint: unknown) => ({ ...httpDraft, items: [{ ...httpDraft.items[0], startPoint }] });
  for (const startPoint of [null, { mode: "from-start", positionSeconds: 1 }, { mode: "resume", positionSeconds: 121 },
    { mode: "resume", positionSeconds: -1 }, { mode: "resume", positionSeconds: 0.5 }, { mode: "resume", positionSeconds: "0" },
    { mode: "resume", positionSeconds: Number.MAX_SAFE_INTEGER + 1 }, { mode: "resume", positionSeconds: 60, progressPercent: 50 }]) {
    const normalized = normalizeLearningSourceDraft(input(startPoint));
    assert.equal(normalized.kind, "invalid");
    if (normalized.kind === "invalid") assert.ok(normalized.issues.some(issue => issue.field === "startPoint" && issue.rowIndex === 0));
  }
  const oldDraft = { ...httpDraft, items: [httpDraft.items[0]] };
  const old = normalizeLearningSourceDraft(oldDraft);
  assert.equal(old.kind, "valid");
  if (old.kind !== "valid") return;
  assert.equal("startPoint" in old.draft.items[0], false);
  for (const startPoint of [{ mode: "from-start", positionSeconds: 0 }, { mode: "resume", positionSeconds: 0 }, { mode: "resume", positionSeconds: 120 }]) {
    const normalized = normalizeLearningSourceDraft(input(startPoint));
    assert.equal(normalized.kind, "valid");
    if (normalized.kind === "valid") {
      assert.deepEqual(normalized.draft.items[0].startPoint, startPoint);
      assert.equal(normalized.draft.items[0].durationSeconds, 120);
      assert.notEqual(normalized.contentHash, old.contentHash);
    }
  }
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
  const result = projectCourseCatalogMetadata(catalog);
  assert.equal(result.course.id, catalog.course.id);
  assert.equal(result.lessons.length, catalog.lessons.length);
  assert.deepEqual(result.lessons.map((item) => [item.id, item.duration.seconds, item.lessonType]),
    [...catalog.lessons].sort((a, b) => a.sequence - b.sequence).map((lesson) => [lesson.id, lesson.duration.seconds, lesson.lessonType]));
  assert.deepEqual(catalog, before);
});
test("HTTP 검토·등록·재시도·학생 격리는 같은 결속과 저장 경계로 처리", async () => {
  const draft = httpDraft;
  const saved = new Map<string, { hash: string; source: UserLearningSource }>();
  const repository: LearningSourceRepository = {
    async findDuplicates() { return { status: "unidentified", matches: [], confirmation: null }; },
    async register(input) { const key = `${input.studentId}/${input.idempotencyKey}`; const old = saved.get(key);
      if (old && old.hash !== input.requestFingerprint.requestHash) throw new LearningSourceRepositoryError("IDEMPOTENCY_CONFLICT", "키 충돌");
      if (old) return { source: old.source, replayed: true };
      const source = createMetadataSourceFixture({ sourceId: randomUUID(), versionId: randomUUID(), ownerStudentId: input.studentId,
        ...input.draft, items: input.draft.items.map((item) => ({ ...item, itemId: randomUUID() })) });
      saved.set(key, { hash: input.requestFingerprint.requestHash, source }); return { source, replayed: false }; },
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
    const startPoint = { mode: "resume", positionSeconds: 60 };
    const imported = { ...draft, items: [{ ...draft.items[0], startPoint }, draft.items[1]] };
    const reviewed = await send("/api/learning-source-reviews", { bindingToken: a, draft: imported });
    assert.equal(reviewed.statusCode, 200);
    assert.deepEqual(reviewed.json().draft.items[1].startPoint, startPoint);
    assert.equal("startPoint" in reviewed.json().draft.items[0], false);
    assert.notEqual(reviewed.json().metadataHash, review.json().metadataHash);
    const importedRequest = { bindingToken: a, draft: imported, reviewToken: reviewed.json().reviewToken, idempotencyKey: "start-point" };
    const created = await send("/api/learning-sources", importedRequest);
    assert.equal(created.statusCode, 201); assert.deepEqual(created.json().source.items[1].startPoint, startPoint);
    assert.equal((await send("/api/learning-sources", importedRequest)).json().replayed, true);
    const changedPoint = { ...imported, items: [{ ...imported.items[0], startPoint: { ...startPoint, positionSeconds: 61 } }, imported.items[1]] };
    assert.equal((await send("/api/learning-sources", { ...importedRequest, draft: changedPoint })).json().code, "REVIEW_CONFLICT");
    const changedPointReview = await send("/api/learning-source-reviews", { bindingToken: a, draft: changedPoint });
    assert.equal((await send("/api/learning-sources", { ...importedRequest, draft: changedPoint, reviewToken: changedPointReview.json().reviewToken })).json().code, "IDEMPOTENCY_CONFLICT");
    const raw = await send("/api/learning-source-reviews", { bindingToken: a, draft: { ...draft, items: [{ ...draft.items[0], progressPercent: 50 }] } });
    assert.equal(raw.statusCode, 400);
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
    const safeUrl = "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S20260000004";
    const reviewed = await post("/api/learning-source-reviews", { bindingToken, draft, access: { sourceUrl: safeUrl } });
    assert.equal(reviewed.statusCode, 200); assert.equal(reviewed.json().draft.source.url, undefined);
    assert.equal(reviewed.json().access.sourceUrl, safeUrl);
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
