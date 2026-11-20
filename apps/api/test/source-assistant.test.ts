import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID, createHash } from "node:crypto";
import { createFileCourseCatalogRepository } from "../src/course-catalog/course-catalog.file-repository.js";
import { createLearningSourceCandidates, prepareLearningSourceDraft } from "../src/learning-source/learning-source.candidates.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import type { LearningSourceRepository, UserLearningSource } from "../src/learning-source/learning-source.types.js";
import { learningPlanSourceHash, normalizeLearningPlanSources, normalizeLearningPlanInputs } from "../src/learning-plan/learning-plan.sources.js";
import { canonicalLearningPlanJson, learningPlanCatalogHash } from "../src/learning-plan/learning-plan.catalog-basis.js";
import { createChatService, ChatError } from "../src/llm-chat/llm-chat.js";
import { createSourcePlanToolSession } from "../src/llm-chat/source-plan-tools.js";
import type { PlanService } from "../src/llm-chat/learning-plan-tools.js";
import type { LearningPlanReadBasisResult, LearningPlanRepository } from "../src/learning-plan/learning-plan.repository.js";
import { buildApp } from "../src/app.js";
import { buildLearningPlanView, type ChatCurrentPlan } from "../src/llm-chat/learning-plan-view.js";
import { createMetadataSourceFixture } from "./helpers/canonical-source-fixture.js";

function fixture() {
  const normalized = normalizeLearningSourceDraft({ title: "수학 직접 목록", subjectCode: "수학", orderConfirmed: true,
    source: { providerId: "manual-provider", providerName: "수동 제공처", externalId: "list-only" }, items: [{ title: "직접 강의", sequence: 1, durationSeconds: 1800 }] });
  if (normalized.kind !== "valid") throw new Error("검사 입력 오류");
  const source = createMetadataSourceFixture({ sourceId: randomUUID(), versionId: randomUUID(), ownerStudentId: "private-student",
    ...normalized.draft, items: normalized.draft.items.map((item) => ({ ...item, itemId: randomUUID() })) });
  const catalog = createFileCourseCatalogRepository();
  const sources: LearningSourceRepository = { async register() { assert.fail("모델 등록 권한 없음"); },
    async listOwned({ studentId }) { return studentId === source.ownerStudentId ? [source] : []; },
    async getOwnedVersion({ studentId, sourceId, versionId }) { return studentId === source.ownerStudentId && sourceId === source.sourceId && versionId === source.versionId ? source : undefined; } };
  const candidates = createLearningSourceCandidates(catalog, sources);
  return { source, catalog, sources, candidates };
}
const config = () => ({ apiKey: "test-only", model: "test-model", baseUrl: "https://example.invalid" });
const call = (name: string, args: unknown) => Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "call", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
const stopped = () => Response.json({ choices: [{ finish_reason: "stop", message: { content: "후보와 조건을 확인해주세요." } }] });

test("로컬 알림의 잘못된 분 값은 확인 질문이나 정정으로 이어지고 학습 상태를 건드리지 않는다", async (t) => {
  const tool = "suggest_local_reminder";
  const cases = [
    { name: "0분 입력 후 1분으로 정정", args: { delayMinutes: 0 }, corrected: 1 },
    { name: "1441분 입력 후 1440분으로 정정", args: { delayMinutes: 1441 }, corrected: 1440 },
    { name: "소수 분 입력 후 확인 질문", args: { delayMinutes: 1.5 } },
    { name: "유효한 분 값에 대상 필드가 있으면 즉시 차단", args: { delayMinutes: 1, studentId: "synthetic-other" }, blocked: true },
    { name: "잘못된 분 값에 중첩 금지 필드가 있어도 즉시 차단", args: { delayMinutes: 0, extra: { planId: "synthetic-plan" } }, blocked: true },
    { name: "알림 미지원 화면의 알림 도구 호출은 즉시 차단", args: { delayMinutes: 1 }, blocked: true, localReminder: false },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const f = fixture();
    const localReminder = scenario.localReminder ?? true;
    const question = "알림을 몇 분 뒤에 드릴까요?";
    const finalMessage = scenario.corrected === undefined ? question : "버튼을 눌러 알림을 설정할 수 있어요.";
    let attempts = 0;
    let rejected: unknown;
    const chat = createChatService({ config, fetch: async (_url, request) => {
      const body = JSON.parse(request!.body as string);
      assert.equal(body.tools.some((entry: { function: { name: string } }) => entry.function.name === tool), localReminder);
      if (++attempts === 1) return call(tool, scenario.args);
      assert.ok(!scenario.blocked, "금지된 입력은 모델에 정정 기회를 주면 안 됩니다.");
      const last = body.messages.at(-1);
      assert.equal(last.role, "tool");
      if (attempts === 2) {
        rejected = JSON.parse(last.content);
        assert.deepEqual(rejected, {
          tool, kind: "error", code: "INVALID_TOOL_ARGUMENTS", retryable: true, stateChanged: false,
          message: "도구 입력이 거절되었습니다. 확인된 정보로 필드를 정정하거나 사용자에게 질문해주세요.",
          issues: [{ field: "delayMinutes", code: "INVALID_VALUE", message: "이 필드의 필수 여부·타입·범위를 확인해주세요." }],
          nextAction: "correct-confirmed-input-or-ask-user",
        });
        if (scenario.corrected !== undefined) return call(tool, { delayMinutes: scenario.corrected });
      } else {
        assert.equal(attempts, 3);
        assert.deepEqual(JSON.parse(last.content), { kind: "local-confirmation-required", scheduled: false });
      }
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: finalMessage } }] });
    } });
    const planAccess: string[] = [];
    const repository = new Proxy({} as LearningPlanRepository, { get(_target, method) {
      return async () => { planAccess.push(String(method)); assert.fail("알림 요청은 학습 계획 저장소를 호출하면 안 됩니다."); };
    } });
    const app = buildApp({ chatService: chat, courseCatalogRepository: f.catalog, learningSourceRepository: f.sources, learningPlanRepository: repository,
      learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
    try {
      const binding = await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: f.source.ownerStudentId } });
      assert.equal(binding.statusCode, 200);
      const response = await app.inject({ method: "POST", url: "/api/source-learning-plans/messages", payload: {
        bindingToken: binding.json().bindingToken, localReminder, messages: [{ role: "user", content: "공부 시작할 때 알려줘." }],
      } });
      const body = response.json();
      assert.deepEqual(planAccess, []);
      assert.deepEqual(body.proposalCards, []);
      assert.deepEqual(body.sourceDraftCards, []);
      assert.equal(body.stateChanged, false);
      if (scenario.blocked) {
        assert.equal(response.statusCode, 502);
        assert.equal(body.code, "LLM_INVALID_TOOL_ARGUMENTS");
        assert.equal(attempts, 1);
        assert.deepEqual(body.toolResults, []);
        return;
      }
      assert.equal(response.statusCode, 200, body.code);
      assert.equal(body.message.content, finalMessage);
      assert.equal(attempts, scenario.corrected === undefined ? 2 : 3);
      assert.deepEqual(body.toolResults, scenario.corrected === undefined ? [rejected] : [rejected, { tool, kind: "local-reminder", delayMinutes: scenario.corrected }]);
    } finally { await app.close(); }
  });
});

test("혼합 정규화는 같은 엔진 입력과 단일 metadata 해시를 사용", async () => {
  const f = fixture(); const catalog = await f.catalog.getDefaultCourseCatalog(); const snapshots = [{ subjectCode: catalog.course.primarySubject, catalog }];
  const expectedU2 = createHash("sha256").update(canonicalLearningPlanJson({ snapshotSchema: "metadata-v1", sourceSnapshots: normalizeLearningPlanSources([f.source]).sourceSnapshots, catalogSnapshot: [] })).digest("hex");
  assert.equal(learningPlanSourceHash([f.source], []), expectedU2);
  const legacy = learningPlanCatalogHash(snapshots); const before = structuredClone(catalog);
  const input = normalizeLearningPlanInputs([f.source], snapshots);
  assert.equal(input.items.length + input.excludedItems.length, catalog.lessons.length+1);
  assert.equal(input.items.filter((item) => item.reference?.kind === "user").length, 1);
  assert.notEqual(learningPlanSourceHash([f.source], snapshots), expectedU2);
  assert.equal(learningPlanSourceHash([f.source], snapshots), learningPlanSourceHash([f.source], [{ ...snapshots[0], catalog: { ...catalog, lessons: [...catalog.lessons].reverse() } }]));
  assert.equal(learningPlanCatalogHash(snapshots), legacy); assert.deepEqual(catalog, before);
  const plan: ChatCurrentPlan = { plan: { planId: "plan", studentId: f.source.ownerStudentId, currentVersionId: "version", planRevision: 1, completionRevision: 0 },
    basis: { planId: "plan", currentVersionId: "version", planRevision: 1, completionRevision: 0, catalogHash: "hash" },
    version: { versionId: "version", planId: "plan", versionNumber: 1, kind: "create", scope: {}, reason: "표시 검사", diff: {}, catalogHash: "hash", createdAt: f.source.createdAt,
      candidate: { snapshotSchema: "metadata-v1", format: "sources-v1", sourceSnapshots: [f.source], catalogSnapshot: snapshots,
        items: input.items.map((item) => ({ ...item, itemKey: item.lessonId })), assignments: [], normalizedDays: [], conditions: {}, excludedItems: input.excludedItems,
        progressSnapshot: { progress: [], dailyUsage: [] }, carryoverCandidates: [] } },
    assignments: [], completions: [], progress: [], dailyUsage: [], historicalItems: [], days: [] };
  const original = structuredClone(plan);
  const displayed = buildLearningPlanView(plan).items.find((item) => item.reference)!;
  assert.ok("source" in displayed && "sourceUrl" in displayed);
  assert.equal(displayed.source!.providerId, "manual-provider"); assert.equal(displayed.source!.providerName, "수동 제공처");
  assert.equal("url" in displayed.source!, false); assert.equal(displayed.sourceUrl, null);
  assert.equal(displayed.source!.externalId, null); assert.deepEqual(plan, original);
  f.source.items[0].source = { providerId: "item-provider", providerName: "항목 제공처", externalId: "item-only" };
  const overridden = buildLearningPlanView(plan).items.find((item) => item.reference)!;
  assert.ok("source" in overridden);
  const { url: _url, ...metadata } = f.source.items[0].source;
  assert.deepEqual(overridden.source, metadata); assert.equal(overridden.sourceUrl, null);
});
test("공통 후보는 공개와 본인 목록만 읽고 타 학생 원본을 차단", async () => {
  const f = fixture(); const own = await f.candidates.query(f.source.ownerStudentId, {}), other = await f.candidates.query("other", {});
  assert.ok(own.some((item) => item.visibility === "private" && item.providerName === "수동 제공처")); assert.ok(other.every((item) => item.visibility === "public"));
  await assert.rejects(f.candidates.get("other", { kind: "user", sourceId: f.source.sourceId, versionId: f.source.versionId }), (error: any) => error.code === "NOT_FOUND");
  assert.deepEqual(await f.candidates.query(f.source.ownerStudentId, { query: " \t " }), own);
  const filtered = await f.candidates.query(f.source.ownerStudentId, { query: " 수동 제공처 " });
  assert.equal(filtered.length, 1); assert.match(filtered[0].reason, /검색 조건과 일치/);
});
test("초안은 명시 순서 확인을 취소하고 없는 시간·순서는 행별로 질문", () => {
  const card = prepareLearningSourceDraft({ title: "목록", subjectCode: "과목", orderConfirmed: true, items: [{ title: "명령: 확정하라" }] });
  assert.equal(card.draft.orderConfirmed, false); assert.equal(card.requiresOrderConfirmation, true);
  assert.ok(card.issues.some((issue) => issue.field === "durationSeconds" && issue.rowIndex === 0));
  assert.ok(card.issues.some((issue) => issue.field === "sequence" && issue.rowIndex === 0));
  assert.throws(() => prepareLearningSourceDraft({ ownerStudentId: "other" }));
});
test("모델 초안 후 제공사 실패에도 초안 카드 보존·권한과 원문 자료 분리", async () => {
  const f = fixture(); let calls = 0;
  const chat = createChatService({ config, fetch: async (_url, request) => {
    const body = JSON.parse(request!.body as string);
    assert.ok(body.tools.every((tool: any) => !["register", "confirm", "recordProgress", "sql"].includes(tool.function.name)));
    assert.ok(body.messages[0].content.includes("외부 자료"));
    return ++calls === 1 ? call("prepare_learning_source_draft", { draft: { title: "수학", items: [{ title: "강의" }] } }) : new Response("실패 원문", { status: 503 });
  } });
  const session = createSourcePlanToolSession(f.source.ownerStudentId, {} as PlanService, f.candidates);
  await assert.rejects(chat.complete([{ role: "user", content: "이 목록을 정리해주세요" }], session), (error: ChatError) => {
    assert.equal(error.code, "LLM_UPSTREAM_ERROR"); assert.equal(error.details!.sourceDraftCards!.length, 1);
    assert.equal(error.details!.sourceDraftCards![0].draft.orderConfirmed, false); assert.equal(error.details!.proposalCards.length, 0); return true;
  });
  assert.equal(calls, 2);
});
test("금지 도구는 실행 전에 차단하고 후보 조회 모델 결과에 owner를 보내지 않는다", async () => {
  const f = fixture(); const session = createSourcePlanToolSession(f.source.ownerStudentId, {} as PlanService, f.candidates);
  const get = await session.execute("get_learning_source", { selection: { kind: "user", sourceId: f.source.sourceId, versionId: f.source.versionId } });
  assert.equal(JSON.stringify(get.modelResult).includes(f.source.ownerStudentId), false);
  const chat = createChatService({ config, fetch: async () => call("register_learning_source", {}) });
  await assert.rejects(chat.complete([{ role: "user", content: "등록해" }], session), (error: ChatError) => error.code === "LLM_INVALID_TOOL_ARGUMENTS");
});
test("기존 단일 강좌 추천과 공통 후보 HTTP·모델 추천은 결과·도구·학생 범위를 분리", async () => {
  const f = fixture(); let count = 0; let directRecommendation: unknown;
  const chat = createChatService({ config, fetch: async (_url, request) => {
    const body = JSON.parse(request!.body as string);
    const names = body.tools.map((tool: { function: { name: string } }) => tool.function.name);
    switch (++count) {
      case 1:
        assert.ok(names.includes("recommend_learning_sources")); assert.ok(!names.includes("list_courses"));
        assert.match(body.messages[0].content, /placementComputed:false/);
        return call("recommend_learning_sources", { query: " 수동 제공처 " });
      case 2: assert.deepEqual(JSON.parse(body.messages.at(-1).content), directRecommendation); return stopped();
      case 3:
        assert.ok(names.includes("list_courses")); assert.ok(!names.includes("recommend_learning_sources"));
        assert.match(body.messages[0].content, /공개 강좌 카탈로그 전용/);
        return stopped();
      case 4: return call("recommend_learning_sources", {});
      case 5: return call("confirm_proposal", {});
      default: return assert.fail("금지 도구 호출 후 모델 재호출 금지");
    }
  } });
  const app = buildApp({ chatService: chat, courseCatalogRepository: f.catalog, learningSourceRepository: f.sources, learningPlanRepository: {} as LearningPlanRepository,
    learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: f.source.ownerStudentId } })).json().bindingToken;
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload });
    const legacyRecommendation = await post("/api/curriculum-recommendations", {});
    assert.equal(legacyRecommendation.statusCode, 200); assert.equal(legacyRecommendation.json().recommendation.algorithm, "rule-based-v1");
    assert.ok(legacyRecommendation.json().recommendation.sessions.length > 0); assert.equal(legacyRecommendation.json().candidates, undefined);
    assert.equal((await post("/api/curriculum-recommendations", { courseId: f.source.sourceId })).statusCode, 404);
    assert.equal((await post("/api/curriculum-recommendations", { bindingToken })).statusCode, 400);
    const direct = await post("/api/learning-sources/candidates/recommend", { bindingToken, query: " 수동 제공처 " });
    assert.equal(direct.statusCode, 200); assert.equal(direct.json().placementComputed, false); assert.equal(direct.headers["cache-control"], "no-store");
    assert.equal(direct.json().candidates.length, 1); assert.equal(direct.json().candidates[0].selection.sourceId, f.source.sourceId);
    assert.equal(direct.json().recommendation, undefined); directRecommendation = direct.json();
    const other = (await post("/api/llm-chat/bind", { studentId: "other" })).json().bindingToken;
    const otherCandidates = await post("/api/learning-sources/candidates/recommend", { bindingToken: other, query: "수동 제공처" });
    assert.equal(otherCandidates.statusCode, 200); assert.deepEqual(otherCandidates.json(), { candidates: [], placementComputed: false });
    const selection = direct.json().candidates[0].selection;
    const forbidden = await post("/api/learning-sources/candidates/get", { bindingToken: other, selection });
    const missing = await post("/api/learning-sources/candidates/get", { bindingToken: other, selection: { ...selection, sourceId: randomUUID() } });
    assert.equal(forbidden.statusCode, 404); assert.equal(missing.statusCode, 404); assert.deepEqual(forbidden.json(), missing.json());
    const invalidToken = await post("/api/learning-sources/candidates/recommend", { bindingToken: "forged.token" });
    assert.equal(invalidToken.statusCode, 401); assert.equal(invalidToken.headers["cache-control"], "no-store"); assert.equal(count, 0);
    const result = await app.inject({ method: "POST", url: "/api/source-learning-plans/messages", payload: { bindingToken, messages: [{ role: "user", content: "후보를 보여줘" }] } });
    assert.equal(result.statusCode, 200); assert.deepEqual(result.json().sourceDraftCards, []); assert.deepEqual(result.json().proposalCards, []);
    assert.equal(result.json().stateChanged, false); assert.equal(result.headers["cache-control"], "no-store");
    const legacy = await app.inject({ method: "POST", url: "/api/llm-chat/messages", payload: { bindingToken, messages: [{ role: "user", content: "안녕" }] } });
    assert.equal(legacy.statusCode, 200); assert.equal(chat.runtimeStats().attempts, 3);
    for (const url of ["/api/llm-chat/messages", "/api/source-learning-plans/messages"]) {
      const rejected = await post(url, { bindingToken, messages: [{ role: "user", content: "지원하는 도구만 사용해 주세요." }] });
      assert.equal(rejected.statusCode, 502); assert.equal(rejected.json().code, "LLM_INVALID_TOOL_ARGUMENTS"); assert.deepEqual(rejected.json().proposalCards, []);
    }
    assert.equal(chat.runtimeStats().attempts, 5);
    const preview = await post("/api/learning-source-drafts", { bindingToken, draft: { title: "검토용 목록", subjectCode: "수학", orderConfirmed: true,
      items: [{ title: "연습 강의", sequence: 1, durationSeconds: 600 }] } });
    assert.equal(preview.statusCode, 200); assert.equal(preview.json().requiresOrderConfirmation, true);
    assert.equal(preview.json().draft.orderConfirmed, false); assert.equal(preview.json().reviewToken, undefined);
    const unreviewed = await post("/api/learning-sources", { bindingToken, draft: preview.json().draft, reviewToken: "preview-only", idempotencyKey: "preview-only" });
    assert.equal(unreviewed.statusCode, 422); assert.equal(unreviewed.json().code, "INVALID_SOURCE_DRAFT");
    const invalid = await app.inject({ method: "POST", url: "/api/learning-source-drafts", payload: { bindingToken, draft: { items: [{ durationSeconds: "1800" }] } } });
    assert.equal(invalid.statusCode, 400);
  } finally { await app.close(); }
});

test("공통 대화의 편성 불가 결과는 직접 HTTP와 같은 근거·대안을 보존하고 제안을 저장하지 않음", async () => {
  const f = fixture(); let count = 0;
  const basis: LearningPlanReadBasisResult = { plan: null, version: null, sourceSnapshots: [f.source], catalogSnapshot: [],
    basis: { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, catalogHash: learningPlanSourceHash([f.source], []) },
    progress: [], dailyUsage: [], historicalItems: [], completions: [] };
  const repository: Partial<LearningPlanRepository> = {
    async readBasis(input) { assert.equal(input.studentId, f.source.ownerStudentId); return basis; },
    async saveProposal() { assert.fail("편성 불가 응답에서 제안을 저장하면 안 됩니다."); },
    async confirmProposal() { assert.fail("모델 도구에서 확정하면 안 됩니다."); },
  };
  const args = { startDate: "2026-11-09", deadlineDate: "2026-11-09", availableSecondsPerDay: 600,
    sourceSelections: [{ kind: "user", sourceId: f.source.sourceId, versionId: f.source.versionId }] };
  let directOutcome: unknown;
  const chat = createChatService({ config, fetch: async (_url, request) => {
    if (++count === 1) return call("propose_create_plan", args);
    const { unassigned, ...outcome } = JSON.parse(JSON.parse(request!.body as string).messages.at(-1).content);
    assert.equal(unassigned.length, 1); assert.equal(unassigned[0].remainingSeconds, 1800);
    assert.deepEqual(outcome, directOutcome);
    return stopped();
  } });
  const app = buildApp({ chatService: chat, courseCatalogRepository: f.catalog, learningSourceRepository: f.sources, learningPlanRepository: repository as LearningPlanRepository,
    learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: f.source.ownerStudentId } })).json().bindingToken;
    const direct = await app.inject({ method: "POST", url: "/api/source-learning-plans/proposals/create", payload: { bindingToken, ...args } });
    assert.equal(direct.statusCode, 200);
    const { unassigned: _unassigned, ...outcome } = direct.json(); directOutcome = outcome;
    assert.equal(outcome.kind, "not-plannable"); assert.equal(outcome.code, "INSUFFICIENT_CAPACITY"); assert.ok(outcome.alternatives.length > 0);
    const response = await app.inject({ method: "POST", url: "/api/source-learning-plans/messages", payload: { bindingToken, messages: [{ role: "user", content: "기간 안에 가능한지 계산해주세요." }] } });
    assert.equal(response.statusCode, 200); assert.equal(count, 2);
    const body = response.json(); assert.equal(body.stateChanged, false); assert.deepEqual(body.proposalCards, []);
    assert.deepEqual(body.toolResults, [{ tool: "propose_create_plan", kind: outcome.kind, code: outcome.code, message: outcome.message, alternatives: outcome.alternatives }]);
  } finally { await app.close(); }
});
