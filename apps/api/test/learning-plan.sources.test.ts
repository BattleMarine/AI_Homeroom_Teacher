import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import type { UserLearningSource } from "../src/learning-source/learning-source.types.js";
import { learningPlanSourceHash, normalizeLearningPlanSources } from "../src/learning-plan/learning-plan.sources.js";
import { createLearningPlanService } from "../src/learning-plan/learning-plan.service.js";
import { buildLearningPlanView } from "../src/llm-chat/learning-plan-view.js";
import type { LearningPlanRepository, LearningPlanVersion, LearningPlanHeader, LearningPlanSaveProposalInput, LearningPlanProgress } from "../src/learning-plan/learning-plan.repository.js";
import { LearningPlanRepositoryError } from "../src/learning-plan/learning-plan.repository.js";
import { validateLearningPlanSegments } from "../src/learning-plan/learning-plan.segment-validation.js";
import { sourcePlanWire } from "../src/learning-plan/learning-plan.source-routes.js";
import { createMetadataSourceFixture } from "./helpers/canonical-source-fixture.js";

test("응답 해시 변환은 계약 필드만 바꾸고 원본·피드백 JSON을 보존", () => {
  const payload = { catalogHash: "사용자 자료", nested: { catalogHash: "보존" } };
  const input = { basis: { catalogHash: "basis" }, proposal: { expectedBasis: { catalogHash: "proposal" } },
    version: { catalogHash: "version", candidate: payload }, completion: { payload } };
  const before = structuredClone(input);
  assert.deepEqual(sourcePlanWire(input), { basis: { sourceHash: "basis" }, proposal: { expectedBasis: { sourceHash: "proposal" } },
    version: { sourceHash: "version", candidate: payload }, completion: { payload } });
  assert.deepEqual(input, before);
});
test("개인 계획의 사전 검증 400·크기 초과 413에도 캐시를 차단", async () => {
  const app = buildApp();
  try {
    for (const [payload, expected] of [[{ extra: true }, 400], [{ bindingToken: "x", sourceSelections: [], extra: "x".repeat(1048576) }, 413]] as const) {
      const response = await app.inject({ method: "POST", url: "/api/source-learning-plans/proposals/create", payload });
      assert.equal(response.statusCode, expected); assert.equal(response.headers["cache-control"], "no-store");
    }
  } finally { await app.close(); }
});

function source(): UserLearningSource {
  const result = normalizeLearningSourceDraft({ title: "직접 목록", subjectCode: "개인 과목", orderConfirmed: true,
    items: [4200, 1800, 1000].map((durationSeconds, sequence) => ({ title: `항목 ${sequence}`, durationSeconds, sequence })) });
  if (result.kind !== "valid") throw new Error("검사 입력 오류");
  return createMetadataSourceFixture({ sourceId: randomUUID(), versionId: randomUUID(), ownerStudentId: "student",
    ...result.draft, items: result.draft.items.map((item) => ({ ...item, itemId: randomUUID() })) });
}
/** 실제 계산을 사용하고 저장 경계만 대체한다. SQL·동시성 검사를 대신하지 않는다. */
function fixture() {
  const original = source();
  const state: { plan: LearningPlanHeader | null; version: LearningPlanVersion | null; saved: LearningPlanSaveProposalInput[]; progress: LearningPlanProgress[] } = { plan: null, version: null, saved: [], progress: [] };
  const repo: LearningPlanRepository = {
    async readBasis(input) {
      const sourceSnapshots = (input.sourceSelections ?? []).map((choice) => {
        if (choice.kind !== "user" || input.studentId !== "student" || choice.sourceId !== original.sourceId || choice.versionId !== original.versionId) throw new LearningPlanRepositoryError("NOT_FOUND", "원본 없음");
        return original;
      });
      return { ...state, sourceSnapshots, catalogSnapshot: [], completions: [], dailyUsage: [{ studyDate: "2026-10-30", spentSeconds: state.progress.length ? 2100 : 0 }],
        historicalItems: state.version?.candidate.items ?? [], basis: { planId: state.plan?.planId ?? null, currentVersionId: state.plan?.currentVersionId ?? null,
          planRevision: state.plan?.planRevision ?? 0, completionRevision: state.plan?.completionRevision ?? 0, catalogHash: learningPlanSourceHash(sourceSnapshots) } };
    },
    async saveProposal(input) { state.saved.push(structuredClone(input)); return { proposalId: "proposal", targetPlanId: "plan", studentId: input.studentId, expectedBasis: input.expectedBasis, createdAt: "2026-10-30T00:00:00Z", expiresAt: "2026-10-30T00:30:00Z" }; },
    async readPlan() { if (!state.plan || !state.version) return undefined;
      return { plan: state.plan, version: state.version, assignments: state.version.candidate.assignments, progress: state.progress, dailyUsage: [], historicalItems: state.version.candidate.items, completions: [] }; },
    async confirmProposal(input) { assert.equal(input.expectedFormat, "sources-v1"); throw new LearningPlanRepositoryError("BASIS_CONFLICT", "검사 충돌"); },
    async recordProgress() { throw new Error("기록 저장은 별도 검사"); }, async recordCompletion() { throw new Error("기록 저장은 별도 검사"); },
  };
  function activate() {
    const saved = state.saved.at(-1)!;
    state.plan = { planId: "plan", studentId: "student", currentVersionId: "version", planRevision: 1, completionRevision: 0 };
    state.version = { versionId: "version", planId: "plan", versionNumber: 1, kind: saved.kind, scope: saved.scope, reason: saved.reason,
      diff: saved.diff, candidate: saved.candidate, catalogHash: saved.expectedBasis.catalogHash, createdAt: "2026-10-30T00:00:00Z" };
  }
  const service = createLearningPlanService(repo, () => new Date("2026-10-30T00:00:00Z"), "sources-v1");
  const input = { studentId: "student", selections: [], sourceSelections: [{ kind: "user" as const, sourceId: original.sourceId, versionId: original.versionId }],
    startDate: "2026-10-30", deadlineDate: "2026-11-12", availableSecondsPerDay: 3000 };
  return { original, state, repo, activate, service, input };
}
test("원본 hash는 배열 순서와 독립적이고 실제 시간·식별자·메타데이터 변경을 감지", () => {
  const a = source(), b = source(); const copy = structuredClone([a,b]);
  assert.equal(learningPlanSourceHash([a,b]), learningPlanSourceHash([b, { ...a, items: [...a.items].reverse() }]));
  assert.throws(() => normalizeLearningPlanSources([a,a]));
  assert.throws(() => normalizeLearningPlanSources([{ ...a, items: a.items.map((item, i) => i ? item : { ...item, durationSeconds: 1 }) }]));
  const changedId = { ...a, items: a.items.map((item, i) => i ? item : { ...item, itemId: randomUUID() }) };
  assert.throws(() => learningPlanSourceHash([changedId]));
  assert.notEqual(learningPlanSourceHash([a]), learningPlanSourceHash([createMetadataSourceFixture(changedId)]));
  assert.deepEqual([a,b], copy);
});
test("개인 목록 생성·부분 수강·재편성은 공통 엔진과 안정적 참조를 사용", async () => {
  const f = fixture(); assert.equal((await f.service.create(f.input)).kind, "proposed");
  assert.equal(f.state.plan, null); f.activate();
  const before = f.state.version!.candidate; const key = before.items[0].itemKey;
  assert.equal(before.format, "sources-v1"); assert.deepEqual(before.catalogSnapshot, []);
  assert.equal(before.items[0].reference!.itemId, f.original.items[0].itemId);
  f.state.progress = [{ planId: "plan", itemKey: key, positionSeconds: 2100, carryoverSinceDate: "2026-10-20" }];
  const current = await f.service.read({ studentId: "student" }); const snapshot = JSON.stringify(f.state.version);
  const proposalCount = f.state.saved.length;
  await assert.rejects(f.service.rebalance({ studentId: "student", planId: "plan", expectedBasis: { ...current.basis, completionRevision: 999 } }), (e: any) => e.code === "BASIS_CONFLICT");
  assert.equal(f.state.saved.length, proposalCount);
  const result = await f.service.rebalance({ studentId: "student", planId: "plan", expectedBasis: current.basis, todayTime: { mode: "additional", seconds: 900 } });
  assert.equal(result.kind, "proposed"); assert.equal(JSON.stringify(f.state.version), snapshot);
  const next = f.state.saved.at(-1)!.candidate;
  assert.equal(next.items[0].itemKey, key); assert.equal(next.items[0].carryoverSinceDate, "2026-10-20");
  assert.equal(next.assignments.filter((segment) => segment.itemKey === key).reduce((sum, segment) => sum+segment.durationSeconds, 0), 2100);
  assert.equal(next.assignments[0].startOffsetSeconds, 2100);
  assert.equal(validateLearningPlanSegments({ items: next.items, days: next.normalizedDays, assignments: next.assignments, ...next.progressSnapshot! }).kind, "valid");
  f.activate(); const fresh = await f.service.read({ studentId: "student" }); const segment = fresh.assignments[0];
  assert.equal((await f.service.adjust({ studentId: "student", planId: "plan", expectedBasis: fresh.basis, moves: [{ segmentKey: segment.segmentKey, date: segment.date, order: segment.order }] })).kind, "proposed");
  const view = buildLearningPlanView(fresh); assert.equal(view.items[0].lessonTitle, "항목 0"); assert.equal(view.items[0].metadataMissing, false); assert.equal(view.items[0].lectureNumber, null);
  await f.service.rebalance({ studentId: "student", planId: "plan", expectedBasis: fresh.basis, sourceSelections: [] });
  assert.equal(f.state.saved.at(-1)!.candidate.format, "sources-v1"); assert.deepEqual(f.state.saved.at(-1)!.candidate.items, []);
  assert.deepEqual(f.state.saved.at(-1)!.candidate.progressSnapshot!.progress, [{ itemKey: key, positionSeconds: 2100 }]);
  await assert.rejects(createLearningPlanService(f.repo).read({ studentId: "student" }), (e: any) => e.code === "PLAN_FORMAT_UNSUPPORTED");
});
test("새 HTTP는 공유 학생 결속·sourceHash wire·원본 소유 검사를 사용", async () => {
  const f = fixture(); const app = buildApp({ learningPlanRepository: f.repo, learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const token = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "student" } })).json().bindingToken;
    const { studentId, selections, ...conditions } = f.input;
    const result = await app.inject({ method: "POST", url: "/api/source-learning-plans/proposals/create", payload: { ...conditions, bindingToken: token } });
    assert.equal(result.statusCode, 200); assert.equal(result.headers["cache-control"], "no-store");
    assert.ok(result.json().proposal.expectedBasis.sourceHash); assert.equal(JSON.stringify(result.json()).includes('"catalogHash"'), false);
    const confirmed = await app.inject({ method: "POST", url: "/api/source-learning-plans/proposals/proposal/confirm", payload: { bindingToken: token, expectedBasis: result.json().proposal.expectedBasis } });
    assert.equal(confirmed.statusCode, 409); assert.equal(confirmed.json().code, "BASIS_CONFLICT");
    f.activate();
    const current = await app.inject({ method: "POST", url: "/api/source-learning-plans/current", payload: { bindingToken: token } });
    assert.equal(current.statusCode, 200); assert.ok(current.json().version.sourceHash); assert.equal(current.json().learningView.items[0].lessonTitle, "항목 0");
    const wrong = await app.inject({ method: "POST", url: "/api/source-learning-plans/proposals/create", payload: { ...conditions, bindingToken: token, studentId: "other" } }); assert.equal(wrong.statusCode, 400);
    const old = await app.inject({ method: "POST", url: "/api/llm-chat/current", payload: { bindingToken: token } }); assert.equal(old.statusCode, 422);
    const oldRecord = await app.inject({ method: "POST", url: "/api/learning-plans/plan/progress", payload: { studentId: "student", itemKey: f.state.version!.candidate.items[0].itemKey, idempotencyKey: "event", positionSeconds: 1, spentSeconds: 1 } });
    assert.equal(oldRecord.statusCode, 422); assert.equal(oldRecord.json().code, "PLAN_FORMAT_UNSUPPORTED");
    const other = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "other" } })).json().bindingToken;
    const forbidden = await app.inject({ method: "POST", url: "/api/source-learning-plans/current", payload: { bindingToken: other } }); assert.equal(forbidden.statusCode, 404);
  } finally { await app.close(); }
});

test("공통 현재 계획 조회는 실제 부재만 별도 404로 반환하고 대상·원본·버전 실패와 구분", async () => {
  const f = fixture();
  let failure: "source" | "storage" | "revision" | undefined; let active = true;
  const repo: LearningPlanRepository = { ...f.repo,
    async readPlan(input) {
      if (failure === "storage") throw new Error("검사 저장소 실패 원문");
      if (input.versionId === "missing-version") return undefined;
      return f.repo.readPlan(input);
    },
    async readBasis(input) {
      if (failure === "source") throw new LearningPlanRepositoryError("NOT_FOUND", "현재 계획의 원본이 없습니다.");
      const basis = await f.repo.readBasis(input);
      if (failure === "revision" && basis.plan) return { ...basis, plan: { ...basis.plan, completionRevision: basis.plan.completionRevision + 1 } };
      return basis;
    },
  };
  const app = buildApp({ learningPlanRepository: repo, learningPlanStudentDirectory: { async listStudentTargets() { return []; },
    async assertStudentExists() { if (!active) throw new LearningPlanRepositoryError("NOT_FOUND", "학생 대상이 없습니다."); } } });
  try {
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload });
    const token = (await post("/api/llm-chat/bind", { studentId: "student" })).json().bindingToken;
    const binding = { bindingToken: token };
    const current = async (status: number, code: string, extra: object = {}) => {
      const response = await post("/api/source-learning-plans/current", { ...binding, ...extra });
      assert.equal(response.statusCode, status); assert.equal(response.json().code, code);
      assert.equal(response.headers["cache-control"], "no-store");
      return response;
    };
    await current(404, "LEARNING_PLAN_NOT_FOUND");
    const legacy = await post("/api/llm-chat/current", binding);
    assert.equal(legacy.statusCode, 404); assert.equal(legacy.json().code, "NOT_FOUND");
    const rebalance = await post("/api/source-learning-plans/proposals/rebalance", { ...binding, expectedBasis: {
      planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, sourceHash: learningPlanSourceHash([]),
    } });
    assert.equal(rebalance.statusCode, 404); assert.equal(rebalance.json().code, "NOT_FOUND"); assert.equal(f.state.saved.length, 0);
    active = false; await current(404, "NOT_FOUND"); active = true;
    await current(401, "STUDENT_BINDING_INVALID", { bindingToken: "invalid" });

    assert.equal((await f.service.create(f.input)).kind, "proposed"); f.activate();
    failure = "source"; await current(404, "NOT_FOUND");
    failure = "storage"; assert.doesNotMatch((await current(500, "LEARNING_PLAN_INTERNAL_ERROR")).body, /검사 저장소 실패 원문/);
    failure = "revision"; await current(409, "BASIS_CONFLICT");
    failure = undefined; await current(404, "NOT_FOUND", { versionId: "missing-version" });
    assert.equal((await post("/api/source-learning-plans/current", binding)).statusCode, 200);
    assert.equal(f.state.saved.length, 1);
  } finally { await app.close(); }
});
