import assert from "node:assert/strict";
import test from "node:test";
import crypto, { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import Fastify from "fastify";
import { buildApp } from "../src/app.js";
import { createChatService, registerChatRoutes, type ChatConfig } from "../src/llm-chat/llm-chat.js";
import { createSourcePlanToolSession } from "../src/llm-chat/source-plan-tools.js";
import { createStudentBinding } from "../src/llm-chat/student-binding.js";
import { registerSourceLinkPrivacy } from "../src/learning-source/learning-source.privacy-http.js";
import { createFileCourseCatalogRepository } from "../src/course-catalog/course-catalog.file-repository.js";
import { createLearningSourceCandidates } from "../src/learning-source/learning-source.candidates.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { LearningSourceRepositoryError } from "../src/learning-source/learning-source.types.js";
import { findLearningSourceDuplicates } from "../src/learning-source/learning-source.duplicates.js";
import { normalizeLearningPlanInputs, learningPlanSourceHash } from "../src/learning-plan/learning-plan.sources.js";
import { learningPlanMetadataHash } from "../src/learning-plan/learning-plan.metadata.js";
import { hashLearningSourceMetadataDraft } from "../src/learning-source/learning-source.metadata.js";
import { learningPlanConfirmationView } from "../src/learning-plan/learning-plan.confirm-view.js";
import { projectLearningPlanSourceMetadata } from "../src/learning-source/learning-source.metadata.js";
import { isVerifiedPublicSourceUrl, publicSourceUrlIssues, projectPublicSourceLinks } from "../src/learning-source/learning-source.public-url.js";
import type { LearningSourceRepository, UserLearningSource } from "../src/learning-source/learning-source.types.js";
import type { LearningPlanRepository } from "../src/learning-plan/learning-plan.repository.js";
import type { PlanService } from "../src/llm-chat/learning-plan-tools.js";
import { createMetadataSourceFixture } from "./helpers/canonical-source-fixture.js";
import { legacySourceDraftHash } from "../src/db/legacy-plan-fingerprints.js";

const publicUrl = "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S20260000004";
const privateUrl = "https://example.invalid/watch?session=privacy-fixture&sig=privacy-fixture";
const draft = { title: "검사용 목록", subjectCode: "검증", orderConfirmed: true, items: [{ title: "검사용 강의", sequence: 1, durationSeconds: 120 }] };
const config = (): ChatConfig => ({ apiKey: "fixture-only", model: "gpt-6-luna", baseUrl: "https://example.invalid" });
const stopped = () => Response.json({ choices: [{ finish_reason: "stop", message: { content: "검사용 안내" } }] });
const toolCall = (name: string, args: unknown) => Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: null,
  tool_calls: [{ id: "fixture-call", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
const encodings = [privateUrl, encodeURIComponent(privateUrl), encodeURIComponent(encodeURIComponent(privateUrl)),
  privateUrl.replace(/:/g, "&#58;").replace(/\//g, "&sol;"), privateUrl.replace(/:/g, "\\u003a").replace(/\//g, "\\u002f"),
  privateUrl.replace(/\//g, "\\/"), privateUrl.replace(":", ":\n"), Buffer.from(privateUrl).toString("base64url"),
  "//example.invalid/watch?token=privacy-fixture", "example.invalid/watch?sig=privacy-fixture"];
let deeplyEncoded = privateUrl; for (let i = 0; i < 24; i++) deeplyEncoded = encodeURIComponent(deeplyEncoded);
encodings.push(deeplyEncoded);

test("공개 링크는 확정된 제공처·경로·공개ID 문법만 허용하고 우회 주소는 거절", () => {
  for (const url of [publicUrl, publicUrl.replace("www.", ""), "https://www.ebsi.co.kr/"]) assert.equal(isVerifiedPublicSourceUrl(url), true);
  for (const url of [...encodings, publicUrl+"&token=privacy-fixture", publicUrl+"#privacy-fixture", publicUrl+"&courseId=S1",
    publicUrl.replace("courseId", "%63ourseId"), publicUrl.replace("S20260000004", "member-id"), publicUrl.replace("www.ebsi", "evil.ebsi"),
    publicUrl.replace("www.ebsi.co.kr", "www.ebsi.co.kr.evil.invalid"), publicUrl.replace(".kr/", ".kr:443/"),
    publicUrl.replace("https://", "http://"), publicUrl.replace("https://", "https://user@"), "https://www.ebsi.co.kr/player?lessonId=LS1"]) {
    assert.equal(isVerifiedPublicSourceUrl(url), false); assert.ok(publicSourceUrlIssues({ source: { url } }).length > 0);
  }
  assert.deepEqual(publicSourceUrlIssues({ source: { url: null }, items: draft.items }), []);
});

test("주소가 아닌 프로토콜 식별자를 보존하고 정규화된 저장본은 바꾸지 않는다", () => {
  const normalized = normalizeLearningSourceDraft(draft); assert.equal(normalized.kind, "valid");
  if (normalized.kind !== "valid") return;
  const opaque = { bindingToken: "fixture.binding", reviewToken: "fixture.review", duplicateConfirmation: "a".repeat(64), idempotencyKey: "fixture-retry",
    sourceId: "00000000-0000-4000-8000-000000000001", externalId: "stable.example.id", providerId: "provider.example", model: "gpt-6-luna", contentHash: normalized.contentHash };
  assert.deepEqual(publicSourceUrlIssues(opaque), []); assert.deepEqual(projectPublicSourceLinks(opaque), opaque);
  const { contentHash: _rawHash, ...modelOpaque } = opaque;
  assert.deepEqual(projectPublicSourceLinks(opaque, true), modelOpaque);
  const original = structuredClone(normalized);
  const projected = projectPublicSourceLinks(normalized) as typeof normalized;
  assert.equal(projected.draft.source.url, undefined); assert.equal(projected.contentHash, normalized.contentHash); assert.deepEqual(normalized, original);
  assert.equal(normalizeLearningSourceDraft(normalized.draft).kind, "valid");
  for (const value of encodings) for (const field of ["title", "providerName", "externalId", "comment"]) assert.ok(publicSourceUrlIssues({ [field]: value }).length);
  for (const title of ["1. Introduction", "Chapter 1. Overview", "01. 기본 학습"]) {
    assert.deepEqual(publicSourceUrlIssues({ title }), []); assert.deepEqual(projectPublicSourceLinks({ title }), { title });
  }
});

test("주소로 오인되는 학생 결속 토큰도 발급·제출되며 만료·위조·다른 위치는 거절한다", async (t) => {
  let now = Date.UTC(2027, 0, 4);
  const random = t.mock.method(crypto, "randomBytes", (size: number) => {
    const bytes = Buffer.alloc(size);
    // 이 합성 키와 nonce가 만드는 유효한 서명은 기존 주소 검사에서 걸린다.
    if (size === 32) bytes.writeUInt16LE(816);
    return bytes;
  });
  syncBuiltinESMExports();
  let binding: ReturnType<typeof createStudentBinding>;
  let issued;
  try { binding = createStudentBinding(() => now); issued = binding.issue("fixture"); }
  finally { random.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(publicSourceUrlIssues({ bindingToken: issued.bindingToken }).length > 0, "주소 검사에서 오인되는 서명으로 검사해야 합니다.");
  assert.equal(binding.verify(issued.bindingToken), "fixture");

  const app = Fastify();
  registerSourceLinkPrivacy(app);
  let replies = 0;
  const chat = createChatService({ config, fetch: async () => { replies++; return stopped(); } });
  registerChatRoutes(app, chat, { binding: { verify: binding.verify, issue(studentId) { assert.equal(studentId, "fixture"); return issued; } },
    directory: { async listStudentTargets() { return []; }, async assertStudentExists(id) { assert.equal(id, "fixture"); } } });
  app.post("/api/privacy-unbound-fixture", { schema: { body: { type: "object", required: ["bindingToken"], properties: { bindingToken: { type: "string" } } } } },
    async () => assert.fail("결속 검증을 선언하지 않은 필드는 주소 검사를 받아야 합니다."));
  app.get("/api/privacy-token-display-fixture", async () => ({ bindingToken: issued.bindingToken, source: { bindingToken: privateUrl, url: privateUrl } }));
  try {
    const bind = await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "fixture" } });
    assert.equal(bind.statusCode, 200); assert.deepEqual(bind.json(), issued);
    const post = (payload: object) => app.inject({ method: "POST", url: "/api/llm-chat/messages", payload });
    const messages = [{ role: "user", content: "확인" }];
    assert.equal((await post({ bindingToken: bind.json().bindingToken, messages })).statusCode, 200);
    const [payload, signature] = issued.bindingToken.split(".");
    const badSignature = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
    for (const bindingToken of [`${payload}.${badSignature}`, privateUrl]) {
      const response = await post({ bindingToken, messages });
      assert.equal(response.statusCode, 401); assert.equal(response.json().code, "STUDENT_BINDING_INVALID");
    }
    const nested = await post({ bindingToken: issued.bindingToken, messages: [{ ...messages[0], bindingToken: privateUrl }] });
    assert.equal(nested.statusCode, 422); assert.equal(nested.json().code, "PUBLIC_SOURCE_URL_REQUIRED");
    const objectToken = await post({ bindingToken: { url: privateUrl }, messages });
    assert.equal(objectToken.statusCode, 422); assert.equal(objectToken.json().code, "PUBLIC_SOURCE_URL_REQUIRED");
    const unbound = await app.inject({ method: "POST", url: "/api/privacy-unbound-fixture", payload: { bindingToken: issued.bindingToken } });
    assert.equal(unbound.statusCode, 422); assert.equal(unbound.json().code, "PUBLIC_SOURCE_URL_REQUIRED");
    const metadata = await app.inject("/api/privacy-token-display-fixture");
    assert.equal(metadata.statusCode, 200); assert.equal(metadata.json().source.url, null);
    assert.equal(metadata.body.includes(privateUrl), false); assert.equal(metadata.body.includes(issued.bindingToken), false);
    now += 3_600_000;
    const expired = await post({ bindingToken: issued.bindingToken, messages });
    assert.equal(expired.statusCode, 401); assert.equal(expired.json().code, "STUDENT_BINDING_INVALID");
    assert.equal(replies, 1);
  } finally { await app.close(); }
});

function fixture() {
  const normalized = normalizeLearningSourceDraft(draft); assert.equal(normalized.kind, "valid");
  if (normalized.kind !== "valid") throw new Error("검사 입력 오류");
  const source = createMetadataSourceFixture({ ...normalized.draft, sourceId: randomUUID(), versionId: randomUUID(), ownerStudentId: "fixture",
    items: normalized.draft.items.map(item => ({ ...item, itemId: randomUUID() })) });
  let stores = 0;
  const sources: LearningSourceRepository = { async findDuplicates() { return { status: "unidentified", matches: [], confirmation: null }; },
    async register() { stores++; throw new Error("검사 저장 금지"); },
    async listOwned() { return [source]; }, async getOwnedVersion({ studentId }) { return studentId === "fixture" ? source : undefined; } };
  return { source, sources, stores: () => stores };
}

test("실제 Fastify는 등록·초안·대화·피드백의 URL을 저장/모델 호출 전에 정적422로 거절", async () => {
  const f = fixture(); let requests = 0;
  const chat = createChatService({ config, fetch: async () => { requests++; return stopped(); } });
  const app = buildApp({ chatService: chat, learningSourceRepository: f.sources, learningPlanRepository: {} as LearningPlanRepository,
    learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload });
    const bindingToken = (await post("/api/llm-chat/bind", { studentId: "fixture" })).json().bindingToken;
    const safe = await post("/api/learning-source-reviews", { bindingToken, draft, access: { sourceUrl: publicUrl } });
    assert.equal(safe.statusCode, 200); assert.equal(safe.json().draft.source.url, undefined); assert.equal(safe.json().access.sourceUrl, publicUrl);
    for (const value of encodings) {
      for (const [url, input] of [
        ["/api/learning-source-reviews", { draft: { ...draft, source: { url: value } } }],
        ["/api/learning-sources", { draft: { ...draft, title: value }, reviewToken: safe.json().reviewToken, idempotencyKey: "fixture-key" }],
        ["/api/learning-source-drafts", { draft: { ...draft, source: { url: value } } }],
        ["/api/source-learning-plans/messages", { messages: [{ role: "user", content: value }] }],
        ["/api/llm-chat/messages", { messages: [{ role: "user", content: "질문" }, { role: "assistant", content: value }, { role: "user", content: "다음" }] }],
        ["/api/source-learning-plans/messages", { messages: [{ role: "user", content: "목록" }], draftContext: { ...draft, title: value } }],
        ["/api/source-learning-plans/feedback", { itemKey: "fixture-item", idempotencyKey: "fixture-key", feedback: { understandingLevel: 3, focusLevel: 3, comment: value } }],
      ] as const) {
        const res = await post(url, { bindingToken, ...input }); assert.equal(res.statusCode, 422, url);
        assert.ok(["PUBLIC_SOURCE_URL_REQUIRED", "INVALID_SOURCE_DRAFT", "ACCESS_SEPARATION_REQUIRED"].includes(res.json().code));
        assert.equal(res.body.includes("privacy-fixture"), false); assert.equal(res.body.includes(value), false);
      }
    }
    assert.equal(requests, 0); assert.equal(f.stores(), 0);
    const normal = await post("/api/source-learning-plans/messages", { bindingToken, messages: [{ role: "user", content: "하루 총시간을 알려주세요" }] });
    assert.equal(normal.statusCode, 200); assert.equal(requests, 1);
    const publicChat = await post("/api/source-learning-plans/messages", { bindingToken, messages: [{ role: "user", content: publicUrl }] });
    assert.equal(publicChat.statusCode, 422); assert.equal(requests, 1);
  } finally { await app.close(); }
});

test("HTTP 원본/계획·오류의 보호 사본은 위험 링크를 숨기고 기존 객체/hash/공개ID를 보존", async () => {
  const f = fixture(); const before = structuredClone(f.source);
  const app = buildApp({ learningSourceRepository: f.sources, learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  app.get("/api/privacy-fixture", async () => ({ source: f.source, candidate: { sourceSnapshots: [f.source] }, feedback: { comment: privateUrl }, publicSource: { url: publicUrl } }));
  app.get("/api/privacy-failure", async () => { throw new Error(privateUrl); });
  try {
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "fixture" } })).json().bindingToken;
    for (const url of ["/api/learning-sources/query", `/api/learning-sources/${f.source.sourceId}/versions/${f.source.versionId}/query`]) {
      const res = await app.inject({ method: "POST", url, payload: { bindingToken } }); assert.equal(res.statusCode, 200);
      assert.equal(res.body.includes("privacy-fixture"), false); assert.equal(res.body.includes('"contentHash"'), false);
    }
    const view = await app.inject("/api/privacy-fixture"); assert.equal(view.json().source.source.url, undefined);
    assert.equal(view.json().publicSource.url, publicUrl); assert.equal(view.json().source.sourceId, f.source.sourceId);
    const error = await app.inject("/api/privacy-failure"); assert.equal(error.statusCode, 500); assert.equal(error.body.includes("privacy-fixture"), false);
    assert.deepEqual(f.source, before); assert.equal(f.stores(), 0);
  } finally { await app.close(); }
});

test("모델 전송은 원본 조회·현재계획 tool 결과/초안/JSON arguments의 모든 링크를 제거하고 숫자·식별자를 유지", async () => {
  const f = fixture(); const before = structuredClone(f.source);
  let calls = 0;
  const candidates = createLearningSourceCandidates(createFileCourseCatalogRepository(), f.sources);
  const chat = createChatService({ config, fetch: async (_url, request) => {
    const body = JSON.parse(request!.body as string); calls++;
    assert.equal(body.model, "gpt-6-luna"); assert.equal(JSON.stringify(body.messages).includes("privacy-fixture"), false);
    assert.equal(JSON.stringify(body.messages).includes('"contentHash"'), false); assert.equal(JSON.stringify(body.messages).includes('"access"'), false);
    assert.equal(JSON.stringify(body.messages).includes("ebsi.co.kr"), false);
    if (calls === 1) return toolCall("get_learning_source", { selection: { kind: "user", sourceId: f.source.sourceId, versionId: f.source.versionId } });
    const tool = JSON.parse(body.messages.at(-1).content); assert.equal(tool.source.items[0].durationSeconds, 120);
    assert.equal(tool.source.sourceId, f.source.sourceId); assert.equal(tool.source.source.url, undefined);
    assert.equal(tool.source.contentHash, undefined); assert.equal(tool.source.createdAt, undefined); assert.match(tool.source.metadataHash, /^[a-f0-9]{64}$/); return stopped();
  } });
  const session = createSourcePlanToolSession("fixture", {} as PlanService, candidates, draft);
  await chat.complete([{ role: "user", content: "조회해주세요" }], session);
  assert.equal(calls, 2); assert.deepEqual(f.source, before);
  const embedded = { role: "assistant", tool_calls: [{ id: "fixture-call", function: { name: "prepare_learning_source_draft", arguments: JSON.stringify({ draft: { ...draft, source: { url: publicUrl } } }) } }] };
  const projected = projectPublicSourceLinks(embedded, true) as typeof embedded;
  assert.equal(projected.tool_calls[0].id, "fixture-call"); assert.equal(JSON.parse(projected.tool_calls[0].function.arguments).draft.source.url, undefined);
});

test("모델이 위험 링크를 도구 인수에 생성하면 실행·다음 제공사 호출 전에 중단", async () => {
  let executed = 0, called = 0;
  const chat = createChatService({ config, fetch: async () => { called++; return toolCall("prepare_learning_source_draft", { draft: { ...draft, source: { url: privateUrl } } }); } });
  await assert.rejects(chat.complete([{ role: "user", content: "목록 정리" }], { validate() {}, async execute() { executed++; throw new Error("실행 금지"); } }),
    (error: { code: string }) => error.code === "PUBLIC_SOURCE_URL_REQUIRED");
  assert.equal(executed, 0); assert.equal(called, 1);
});

function currentFixture() {
  const f = fixture(); const normalized = normalizeLearningPlanInputs([f.source], []); assert.equal(normalized.kind, "normalized");
  if (normalized.kind !== "normalized") throw new Error("검사 입력 오류");
  const plan = { planId: "fixture-plan", studentId: "fixture", currentVersionId: "fixture-version", planRevision: 1, completionRevision: 1 };
  const candidate = { snapshotSchema: "metadata-v1" as const, format: "sources-v1" as const, catalogSnapshot: [], sourceSnapshots: [f.source], items: normalized.items.map(item => ({ ...item, itemKey: randomUUID() })),
    conditions: { startDate: "2026-11-17", deadlineDate: "2026-11-30", availableSecondsPerDay: 600, dateOverrides: [] }, assignments: [], normalizedDays: [], excludedItems: [],
    progressSnapshot: { progress: [], dailyUsage: [] }, carryoverCandidates: [] };
  const basis = { planId: plan.planId, currentVersionId: plan.currentVersionId, planRevision: 1, completionRevision: 1, catalogHash: learningPlanSourceHash([f.source]) };
  const version = { versionId: plan.currentVersionId, planId: plan.planId, versionNumber: 1, kind: "create" as const, scope: {}, reason: "검증", diff: {},
    catalogHash: basis.catalogHash, candidate, createdAt: "2026-11-17T00:00:00Z" };
  const progress = [{ planId: plan.planId, itemKey: candidate.items[0].itemKey, positionSeconds: 20, carryoverSinceDate: null }];
  let saves = 0, records = 0;
  const repo: LearningPlanRepository = { async readPlan() { return { plan, version, assignments: [], completions: [], progress, dailyUsage: [], historicalItems: candidate.items }; },
    async readBasis() { return { plan, version, basis, sourceSnapshots: [f.source], catalogSnapshot: [], completions: [], progress, dailyUsage: [], historicalItems: candidate.items }; },
    async saveProposal(input) { saves++; return { proposalId: "fixture-proposal", studentId: input.studentId, targetPlanId: plan.planId,
      expectedBasis: input.expectedBasis, createdAt: "2026-11-17T00:00:00Z", expiresAt: "2026-12-01T00:00:00Z" }; }, async confirmProposal() { throw new Error("확정 금지"); },
    async recordProgress(input) { records++; return { replayed: true, completionRevision: 1, progress: progress[0], completion: null,
      event: { ...input, eventId: "fixture-event", studyDate: "2026-11-17", createdAt: "2026-11-17T00:00:00Z", executionRevision: 1 } }; }, async recordCompletion() { throw new Error("검사 범위 아님"); } };
  return { ...f, plan, candidate, basis, version, progress, repo, saves: () => saves, records: () => records };
}

test("기존 주소 포함 자료는 조회·실제진도를 유지하고 주소 없는 새 제안·모델 조회를 지원", async () => {
  const f = currentFixture(), before = structuredClone({ source: f.source, version: f.version, progress: f.progress });
  let requests = 0;
  const chat = createChatService({ config, fetch: async (_url, req) => {
    requests++; const body = JSON.parse(req!.body as string); assert.equal(JSON.stringify(body.messages).includes("privacy-fixture"), false);
    if (requests === 1) return toolCall("read_current_plan", { reason: { kind: "explicit-plan-read", view: "progress" } });
    const tool = JSON.parse(body.messages.at(-1).content); assert.equal(tool.items[0].durationSeconds, 120); assert.equal(tool.items[0].positionSeconds, 20);
    assert.equal(tool.items[0].sourceUrl, undefined); return stopped();
  } });
  const app = buildApp({ chatService: chat, learningSourceRepository: f.sources, learningPlanRepository: f.repo,
    learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "fixture" } })).json().bindingToken;
    const post = (path: string, body: object) => app.inject({ method: "POST", url: "/api/source-learning-plans"+path, payload: { bindingToken, ...body } });
    const current = await post("/current", {}); assert.equal(current.statusCode, 200); assert.equal(current.body.includes("privacy-fixture"), false);
    assert.deepEqual(current.json().progress, f.progress); assert.equal(current.json().basis.sourceHash, learningPlanMetadataHash([f.source]));
    const recorded = await post("/progress", { itemKey: f.candidate.items[0].itemKey, idempotencyKey: "fixture-key", positionSeconds: 20, spentSeconds: 7 });
    assert.equal(recorded.statusCode, 200); assert.equal(f.records(), 1);
    const proposal = await post("/proposals/rebalance", { expectedBasis: current.json().basis, fromDate: "2026-11-17" });
    assert.equal(proposal.statusCode, 200); assert.equal(proposal.json().candidate.snapshotSchema, "metadata-v1"); assert.equal(f.saves(), 1);
    assert.equal(proposal.body.includes("privacy-fixture"), false); assert.equal(proposal.body.includes(f.source.contentHash), false);
    const messages = await post("/messages", { messages: [{ role: "user", content: "현재 진도를 알려줘" }] }); assert.equal(messages.statusCode, 200); assert.equal(requests, 2);
    assert.deepEqual({ source: f.source, version: f.version, progress: f.progress }, before);
  } finally { await app.close(); }
});

test("중복 preview·새 등록 확인·후보 변경409와 동일키 replay·식별불명을 HTTP에서 구분", async () => {
  const f = fixture(); const existing = createMetadataSourceFixture({ ...f.source, source: { ...f.source.source, providerId: "fixture-provider", externalId: "S1" }, title: privateUrl });
  let list = [existing], inserted = 0; const saved = new Map<string, { hash: string; source: UserLearningSource }>();
  const repo: LearningSourceRepository = { ...f.sources,
    async findDuplicates(input) { return findLearningSourceDuplicates({ ...input, sources: list }); },
    async register(input) {
      const old = saved.get(input.idempotencyKey);
      if (old) { if (old.hash !== input.contentHash) throw new LearningSourceRepositoryError("IDEMPOTENCY_CONFLICT", "검사 충돌"); return { source: old.source, replayed: true }; }
      const duplicates = findLearningSourceDuplicates({ ...input, sources: list });
      if (duplicates.matches.length && input.duplicateConfirmation !== duplicates.confirmation)
        throw new LearningSourceRepositoryError("SOURCE_DUPLICATE_CONFIRMATION_REQUIRED", "기존 목록을 확인해주세요.", { duplicates });
      const source = createMetadataSourceFixture({ ...existing, ...input.draft, sourceId: randomUUID(), versionId: randomUUID(),
        items: input.draft.items.map(item => ({ ...item, itemId: randomUUID() })) });
      saved.set(input.idempotencyKey, { hash: input.contentHash, source }); inserted++; return { source, replayed: false };
    } };
  const app = buildApp({ learningSourceRepository: repo, learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "fixture" } })).json().bindingToken;
    const post = (url: string, input: object) => app.inject({ method: "POST", url, payload: { bindingToken, ...input } });
    const input = { ...draft, source: { providerId: "fixture-provider", externalId: "S1" } };
    const reviewed = await post("/api/learning-source-reviews", { draft: input }); assert.equal(reviewed.statusCode, 200);
    const duplicates = reviewed.json().duplicates; assert.equal(duplicates.status, "checked"); assert.equal(duplicates.matches.length, 1);
    assert.equal(duplicates.matches[0].title, "[링크 비공개]"); assert.equal(duplicates.matches[0].matchedBy.course, true);
    const register = { draft: input, reviewToken: reviewed.json().reviewToken, idempotencyKey: "fixture-register" };
    const rejected = await post("/api/learning-sources", register); assert.equal(rejected.statusCode, 409); assert.equal(rejected.json().code, "SOURCE_DUPLICATE_CONFIRMATION_REQUIRED"); assert.equal(inserted, 0);
    list = [...list, { ...existing, sourceId: randomUUID(), versionId: randomUUID() }];
    const changed = await post("/api/learning-sources", { ...register, duplicateConfirmation: duplicates.confirmation }); assert.equal(changed.statusCode, 409);
    assert.notEqual(changed.json().duplicates.confirmation, duplicates.confirmation); assert.equal(inserted, 0);
    const confirmed = { ...register, duplicateConfirmation: changed.json().duplicates.confirmation };
    const first = await post("/api/learning-sources", confirmed); assert.equal(first.statusCode, 201); assert.equal(first.json().planChanged, false);
    list = []; const replay = await post("/api/learning-sources", confirmed); assert.equal(replay.statusCode, 200); assert.equal(replay.json().replayed, true); assert.equal(inserted, 1);
    assert.equal(replay.json().source.sourceId, first.json().source.sourceId);
    const unidentified = await post("/api/learning-source-reviews", { draft }); assert.equal(unidentified.statusCode, 200);
    assert.deepEqual(unidentified.json().duplicates, { status: "unidentified", matches: [], confirmation: null });
    const invalid = await post("/api/learning-sources", { ...register, duplicateConfirmation: "invalid" }); assert.equal(invalid.statusCode, 400); assert.equal(inserted, 1);
    delete repo.findDuplicates; const missing = await post("/api/learning-source-reviews", { draft }); assert.equal(missing.statusCode, 503);
    assert.equal(missing.json().code, "SOURCE_DUPLICATE_CHECK_UNAVAILABLE");
    repo.findDuplicates = async () => { throw new Error(privateUrl); }; const failed = await post("/api/learning-source-reviews", { draft });
    assert.equal(failed.statusCode, 500); assert.equal(failed.body.includes("privacy-fixture"), false); assert.equal(inserted, 1);
  } finally { await app.close(); }
});

test("실제 프로세스 Fastify 기본 오류·직렬화·잘못된 요청 로그에 링크 원문이 남지 않음", async () => {
  const script = `import {buildApp} from './src/app.ts'; const marker=${JSON.stringify(privateUrl)};
    const app=buildApp(); app.get('/api/privacy-fail',async()=>{throw new Error(marker)});
    await app.inject('/api/privacy-fail');
    await app.inject({method:'POST',url:'/api/learning-source-reviews',headers:{'content-type':'application/json'},payload:'{"x":"'+marker+'" invalid'});
    await app.inject('/api/missing?next='+encodeURIComponent(marker)); await app.close();`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const [code] = await once(child, "exit"); assert.equal(code, 0); assert.equal(output.includes("privacy-fixture"), false);
});

test("실제 TCP HTTP 절대형 request-target도 입력·출력 보호를 우회하지 못함", async () => {
  const f = fixture(); const app = buildApp({ learningSourceRepository: f.sources,
    learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  let stored = 0;
  app.post("/api/privacy-input", async () => { stored++; return { accepted: true }; });
  app.log.level = "silent";
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address(); assert.ok(address && typeof address !== "string");
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "fixture" } })).json().bindingToken;
    const request = (path: string, body: object) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = http.request({ hostname: "127.0.0.1", port: address.port, path, method: "POST", headers: {
        "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, response => {
        let text = ""; response.on("data", chunk => { text += chunk; }); response.on("end", () => resolve({ status: response.statusCode!, body: text }));
      }); req.on("error", reject); req.end(payload);
    });
    for (const prefix of ["", "http://example.invalid", "https://example.invalid"]) {
      const rejected = await request(prefix+"/api/privacy-input", { feedback: { comment: privateUrl } }); assert.equal(rejected.status, 422);
      const read = await request(prefix+"/api/learning-sources/query", { bindingToken }); assert.equal(read.status, 200);
      assert.equal(read.body.includes("privacy-fixture"), false); assert.equal(rejected.body.includes("privacy-fixture"), false);
    }
    assert.equal(stored, 0);
  } finally { await app.close(); }
});

test("metadataOnly 등록은 원문 사본을 보존하고 주소없는검토와 독립 공개접근 입력을 분리", async () => {
  const f = fixture(); let written: Parameters<LearningSourceRepository["register"]>[0] | undefined;
  const repo: LearningSourceRepository = { ...f.sources, async register(input) {
    written = structuredClone(input);
    return { source: createMetadataSourceFixture({ ...f.source, ...input.draft,
      items: input.draft.items.map(item => ({ ...item, itemId: randomUUID() })) }), replayed: false };
  } };
  const app = buildApp({ learningSourceRepository: repo, learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  const input = { ...draft, source: { providerId: "fixture", externalId: "S1" }, items: draft.items.map(item => ({ ...item, source: { providerId: "fixture", externalId: "L1" } })) };
  const original = structuredClone(input);
  try {
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "fixture" } })).json().bindingToken;
    const post = (url: string, body: object) => app.inject({ method: "POST", url, payload: { bindingToken, ...body } });
    const reviewed = await post("/api/learning-source-reviews", { metadataOnly: true, draft: input }); assert.equal(reviewed.statusCode, 200);
    assert.equal(reviewed.json().contentHash, undefined); assert.equal(reviewed.json().snapshotSchema, "metadata-v1");
    assert.equal(reviewed.json().metadataHash, hashLearningSourceMetadataDraft(reviewed.json().draft));
    assert.equal(JSON.stringify(reviewed.json().draft).includes('"url"'), false);
    const registered = await post("/api/learning-sources", { metadataOnly: true, draft: reviewed.json().draft, reviewToken: reviewed.json().reviewToken,
      idempotencyKey: "fixture-meta", access: { sourceUrl: publicUrl, items: [{ sequence: 1, url: publicUrl }] } });
    assert.equal(registered.statusCode, 201); assert.ok(written);
    assert.equal(written!.draft.source.url, undefined); assert.equal(written!.access!.items![0].sequence, 1);
    assert.equal(registered.json().source.source.url, undefined); assert.equal(registered.json().source.contentHash, undefined);
    const invalid = await post("/api/learning-source-reviews", { metadataOnly: true, draft: { ...input, source: { ...input.source, url: null } } });
    assert.equal(invalid.statusCode, 422); assert.equal(invalid.json().code, "ACCESS_SEPARATION_REQUIRED");
    const personal = await post("/api/learning-source-reviews", { metadataOnly: true, draft: input, access: { sourceUrl: privateUrl } });
    assert.equal(personal.statusCode, 422); assert.equal(personal.body.includes("privacy-fixture"), false);
    assert.deepEqual(input, original);
  } finally { await app.close(); }
});

test("구형 공개URL 재시도는 metadata 재검토 토큰과 원문/키 지문을 함께 사용", async () => {
  const f = fixture(), legacyDraft = { ...draft, source: { url: publicUrl } }, legacyHash = legacySourceDraftHash(legacyDraft);
  let calls = 0;
  const repo: LearningSourceRepository = { ...f.sources, async register(input) {
    calls++; assert.deepEqual(input.requestFingerprint, { requestSchema: "legacy-source-draft-v1", requestHash: legacyHash });
    assert.equal(input.legacyRequestHash, legacyHash); assert.notEqual(input.contentHash, legacyHash);
    assert.equal(input.draft.source.url, undefined); assert.equal(input.access, undefined);
    return { source: f.source, replayed: true };
  } };
  const app = buildApp({ learningSourceRepository: repo, learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "fixture" } })).json().bindingToken;
    const post = (url: string, body: object) => app.inject({ method: "POST", url, payload: { bindingToken, ...body } });
    const rawReview = await post("/api/learning-source-reviews", { draft: legacyDraft });
    assert.equal(rawReview.statusCode, 422); assert.equal(rawReview.json().code, "ACCESS_SEPARATION_REQUIRED");
    // 만료된 과거 토큰 없이 주소 없는 같은 metadata를 재검토한다.
    const review = await post("/api/learning-source-reviews", { metadataOnly: true, draft }); assert.equal(review.statusCode, 200);
    const replay = await post("/api/learning-sources", { draft: legacyDraft, reviewToken: review.json().reviewToken, idempotencyKey: "old-public-key" });
    assert.equal(replay.statusCode, 200); assert.equal(replay.json().replayed, true); assert.equal(replay.json().source.sourceId, f.source.sourceId);
    assert.equal(replay.body.includes(legacyHash), false); assert.equal(replay.json().source.source.url, undefined); assert.equal(calls, 1);
  } finally { await app.close(); }
});

test("접근 조회 실패·접근테이블 부재는 현재 조회·재편성·진도를 차단하지 않고 replace는itemId를 사용", async () => {
  const f = currentFixture(); let replaceInput: Parameters<NonNullable<LearningSourceRepository["replaceAccess"]>>[0] | undefined;
  f.sources.readAccess = async () => { throw new Error("가상 접근테이블 없음"); };
  f.sources.replaceAccess = async input => { replaceInput = input; return { revision: 1, ...input.access }; };
  const app = buildApp({ learningSourceRepository: f.sources, learningPlanRepository: f.repo,
    learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "fixture" } })).json().bindingToken;
    const post = (url: string, payload: object = {}) => app.inject({ method: "POST", url, payload: { bindingToken, ...payload } });
    const access = `/api/learning-sources/${f.source.sourceId}/versions/${f.source.versionId}/access`;
    assert.equal((await post(access+"/query")).statusCode, 500);
    const current = await post("/api/source-learning-plans/current"); assert.equal(current.statusCode, 200);
    const changed = await post(access+"/replace", { expectedRevision: 0, access: { sourceUrl: publicUrl, items: [{ itemId: f.source.items[0].itemId, url: publicUrl }] } });
    assert.equal(changed.statusCode, 200); assert.equal(replaceInput!.access.items[0].itemId, f.source.items[0].itemId);
    const after = await post("/api/source-learning-plans/current"); assert.deepEqual(after.json().basis, current.json().basis);
    const proposal = await post("/api/source-learning-plans/proposals/rebalance", { expectedBasis: after.json().basis, fromDate: "2026-11-17" });
    assert.equal(proposal.statusCode, 200);
    const progress = await post("/api/source-learning-plans/progress", { itemKey: f.candidate.items[0].itemKey, idempotencyKey: "access-independent", positionSeconds: 20, spentSeconds: 7 });
    assert.equal(progress.statusCode, 200); assert.equal(f.records(), 1);
    const sequence = await post(access+"/replace", { expectedRevision: 1, access: { sourceUrl: publicUrl, items: [{ sequence: 1, url: publicUrl }] } }); assert.equal(sequence.statusCode, 422);
  } finally { await app.close(); }
});

test("구형 confirmed replay도 원래 기준으로 읽되 HTTP 사본만 주소없는 metadata로 반환", async () => {
  const f = currentFixture(), original = structuredClone(f.version); let calls = 0;
  f.repo.confirmProposal = async input => { calls++; assert.deepEqual(input.expectedBasis, f.basis);
    return { planId: f.plan.planId, version: f.version, basis: f.basis, replayed: true }; };
  const app = buildApp({ learningPlanRepository: f.repo, learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "fixture" } })).json().bindingToken;
    const { catalogHash: sourceHash, ...basis } = f.basis;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await app.inject({ method: "POST", url: "/api/source-learning-plans/proposals/old-confirmed/confirm", payload: { bindingToken, expectedBasis: { ...basis, sourceHash } } });
      assert.equal(response.statusCode, 200); assert.equal(response.json().replayed, true); assert.equal(response.json().version.versionId, f.version.versionId);
      assert.equal(response.json().version.candidate.snapshotSchema, "metadata-v1"); assert.equal(response.body.includes("privacy-fixture"), false);
      assert.equal(response.body.includes('"contentHash"'), false); assert.equal(response.json().basis.sourceHash, learningPlanMetadataHash([f.source]));
    }
    assert.deepEqual(f.version, original); assert.equal(f.saves(), 0); assert.equal(calls, 2);
  } finally { await app.close(); }
});

test("전환된 확정의 원문 텍스트·영수증·hash는 보존하고 외부 사본만 표시 표식을 추가", async () => {
  const f = currentFixture(); const result = { planId: f.plan.planId, version: { ...f.version,
    candidate: { ...f.version.candidate, conditions: { ...f.version.candidate.conditions, note: `설명 ${privateUrl} 이후` } } }, basis: f.basis, replayed: true };
  const original = structuredClone(result), receipt = learningPlanConfirmationView(result);
  assert.equal(receipt.replayed, true); assert.equal(receipt.version.versionId, result.version.versionId);
  assert.deepEqual(receipt.version.candidate, result.version.candidate); assert.deepEqual(receipt.basis, result.basis);
  assert.equal("metadataUnavailable" in receipt, false);
  const app = buildApp(); app.get("/api/metadata-text-fixture", async () => receipt);
  try {
    const response = await app.inject("/api/metadata-text-fixture"); assert.equal(response.statusCode, 200);
    assert.equal(response.json().version.candidate.conditions.note, "설명 [링크 비공개] 이후");
    assert.deepEqual(response.json().metadataProjection, { schema: "metadata-display-v1", hashRepresentsStoredMetadata: true });
    assert.deepEqual(response.json().basis, result.basis); assert.equal(response.body.includes("privacy-fixture"), false);
  } finally { await app.close(); }
  assert.deepEqual(result, original); assert.equal(f.saves(), 0);
});

test("원본 조회의 텍스트 주소만 표시 사본으로 가리고 원문 hash·참조는 보존", async () => {
  const f = fixture(), source = createMetadataSourceFixture({ ...f.source, title: `앞 설명 ${privateUrl} 뒤 설명` });
  const before = structuredClone(source), sources = { ...f.sources, async listOwned() { return [source]; } };
  const app = buildApp({ learningSourceRepository: sources, learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "fixture" } })).json().bindingToken;
    const response = await app.inject({ method: "POST", url: "/api/learning-sources/query", payload: { bindingToken } });
    assert.equal(response.statusCode, 200);
    const wire = response.json(); assert.equal(wire.sources[0].title, "앞 설명 [링크 비공개] 뒤 설명");
    assert.equal(wire.sources[0].metadataHash, source.metadataHash); assert.equal(wire.sources[0].sourceId, source.sourceId);
    assert.deepEqual(wire.metadataProjection, { schema: "metadata-display-v1", hashRepresentsStoredMetadata: true });
    assert.equal("metadataProjection" in wire.sources[0], false); assert.equal(response.body.includes("privacy-fixture"), false);
    assert.throws(() => projectLearningPlanSourceMetadata(wire.sources[0]), (e: any) => e.code === "SOURCE_CONTENT_CHANGED");
    assert.deepEqual(source, before);
  } finally { await app.close(); }
});
