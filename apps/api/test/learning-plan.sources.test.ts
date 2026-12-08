import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import type { UserLearningSource } from "../src/learning-source/learning-source.types.js";
import { learningPlanSourceHash, normalizeLearningPlanSources } from "../src/learning-plan/learning-plan.sources.js";
import { createLearningPlanService } from "../src/learning-plan/learning-plan.service.js";
import { buildLearningPlanView } from "../src/llm-chat/learning-plan-view.js";
import { createChatService } from "../src/llm-chat/llm-chat.js";
import { createSourcePlanToolSession } from "../src/llm-chat/source-plan-tools.js";
import type { LearningSourceCandidates } from "../src/learning-source/learning-source.candidates.js";
import type { LearningPlanRepository, LearningPlanVersion, LearningPlanHeader, LearningPlanSaveProposalInput, LearningPlanProgress, LearningPlanCompletion } from "../src/learning-plan/learning-plan.repository.js";
import { LearningPlanRepositoryError } from "../src/learning-plan/learning-plan.repository.js";
import { validateLearningPlanSegments } from "../src/learning-plan/learning-plan.segment-validation.js";
import { sourcePlanWire } from "../src/learning-plan/learning-plan.source-routes.js";
import { createMetadataSourceFixture } from "./helpers/canonical-source-fixture.js";
import type { LearningStartPoint } from "../src/learning-source/learning-source.start-point.js";
import { projectLearningPlanCandidateMetadata } from "../src/learning-plan/learning-plan.metadata.js";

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

function source(startPoints: readonly (LearningStartPoint | undefined)[] = []): UserLearningSource {
  const result = normalizeLearningSourceDraft({ title: "직접 목록", subjectCode: "개인 과목", orderConfirmed: true,
    items: [4200, 1800, 1000].map((durationSeconds, sequence) => ({ title: `항목 ${sequence}`, durationSeconds, sequence,
      ...(startPoints[sequence] === undefined ? {} : { startPoint: startPoints[sequence] }) })) });
  if (result.kind !== "valid") throw new Error("검사 입력 오류");
  return createMetadataSourceFixture({ sourceId: randomUUID(), versionId: randomUUID(), ownerStudentId: "student",
    ...result.draft, items: result.draft.items.map((item) => ({ ...item, itemId: randomUUID() })) });
}
/** 실제 계산을 사용하고 저장 경계만 대체한다. SQL·동시성 검사를 대신하지 않는다. */
function fixture(original = source()) {
  const state: { plan: LearningPlanHeader | null; version: LearningPlanVersion | null; saved: LearningPlanSaveProposalInput[]; progress: LearningPlanProgress[]; completions: LearningPlanCompletion[] } = {
    plan: null, version: null, saved: [], progress: [], completions: [],
  };
  const repo: LearningPlanRepository = {
    async readBasis(input) {
      const sourceSnapshots = (input.sourceSelections ?? []).map((choice) => {
        if (choice.kind !== "user" || input.studentId !== "student" || choice.sourceId !== original.sourceId || choice.versionId !== original.versionId) throw new LearningPlanRepositoryError("NOT_FOUND", "원본 없음");
        return original;
      });
      return { ...state, sourceSnapshots, catalogSnapshot: [], dailyUsage: [{ studyDate: "2026-10-30", spentSeconds: state.progress.length ? 2100 : 0 }],
        historicalItems: state.version?.candidate.items ?? [], basis: { planId: state.plan?.planId ?? null, currentVersionId: state.plan?.currentVersionId ?? null,
          planRevision: state.plan?.planRevision ?? 0, completionRevision: state.plan?.completionRevision ?? 0, catalogHash: learningPlanSourceHash(sourceSnapshots) } };
    },
    async saveProposal(input) { state.saved.push(structuredClone(input)); return { proposalId: "proposal", targetPlanId: "plan", studentId: input.studentId, expectedBasis: input.expectedBasis, createdAt: "2026-10-30T00:00:00Z", expiresAt: "2026-10-30T00:30:00Z" }; },
    async readPlan() { if (!state.plan || !state.version) return undefined;
      return { plan: state.plan, version: state.version, assignments: state.version.candidate.assignments, progress: state.progress, dailyUsage: [], historicalItems: state.version.candidate.items, completions: state.completions }; },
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
test("기한 없는 견적은 정확한 원본 버전과 실제 잔여만 사용하고 제안·현재 계획을 쓰지 않는다", async () => {
  const f = fixture(source([{ mode: "resume", positionSeconds: 2700 }, { mode: "resume", positionSeconds: 1800 }]));
  const { deadlineDate, ...input } = f.input;
  const conditions = { restWeekdays: [6, 7], maxItemsPerDay: 1 };
  const initial = await f.service.estimate({ ...input, ...conditions });
  assert.equal(initial.kind, "estimated");
  if (initial.kind !== "estimated") return;
  assert.deepEqual(initial.conditions, { startDate: "2026-10-30", availableSecondsPerDay: 3000, dateOverrides: [], ...conditions });
  assert.equal(initial.completionDate, "2026-11-02");
  assert.equal(initial.studyDayCount, 2);
  assert.equal(initial.calendarDayCount, 4);
  assert.equal(initial.totalDurationSeconds, 2500);
  assert.deepEqual(f.state.saved, []);
  assert.equal(f.state.plan, null);

  const proposed = await f.service.create({ ...input, deadlineDate, ...conditions });
  assert.equal(proposed.kind, "proposed");
  if (proposed.kind !== "proposed") return;
  f.activate();
  const itemKey = proposed.candidate.items[0].itemKey;
  f.state.progress = [{ planId: "plan", itemKey, positionSeconds: 3500, carryoverSinceDate: null }];
  const before = structuredClone(f.state);
  const estimate = await f.service.estimate({ ...input, ...conditions });
  assert.equal(estimate.kind, "estimated");
  if (estimate.kind === "estimated") {
    assert.equal(estimate.totalDurationSeconds, 1700);
    assert.deepEqual(estimate.assignments.map(({ date, startOffsetSeconds, endOffsetSeconds }) => [date, startOffsetSeconds, endOffsetSeconds]), [
      ["2026-10-30", 3500, 4200], ["2026-11-02", 0, 1000],
    ]);
    assert.equal(estimate.assignments[0].itemKey, itemKey);
  }
  const sameDay = await f.service.estimate({ ...input, ...conditions, deadlineDate: "2026-10-30" });
  assert.equal(sameDay.kind, "not-plannable");
  if (sameDay.kind === "not-plannable") assert.equal(sameDay.code, "INSUFFICIENT_CAPACITY");
  await assert.rejects(() => f.service.estimate({ ...input, ...conditions,
    sourceSelections: [{ ...input.sourceSelections[0], versionId: "다른 버전" }] }), { code: "NOT_FOUND" });
  assert.deepEqual(f.state, before);
});
test("기존 계획의 한 조건만 바꾸면 다른 제약을 유지하고 명시 해제는 별도로 적용한다", async () => {
  const f = fixture();
  const proposed = await f.service.create({ ...f.input, restWeekdays: [6, 7], maxItemsPerDay: 1 });
  assert.equal(proposed.kind, "proposed");
  f.activate();
  const read = await f.service.read({ studentId: "student" });
  assert.equal(read.days.find(({ date }) => date === "2026-10-31")?.totalSeconds, 0);
  assert.ok(read.days.every(({ maxItemsPerDay }) => maxItemsPerDay === 1));
  const base = { studentId: "student", planId: "plan", expectedBasis: read.basis };
  await assert.rejects(() => f.service.rebalance({ ...base, availableSecondsPerDay: 3000, restWeekdays: [6, 6] }, { skipUnchangedUsualLimit: true }),
    { code: "INVALID_REST_WEEKDAYS" });
  const rebalance = await f.service.rebalance({ ...base, availableSecondsPerDay: 3000, restWeekdays: [] }, { skipUnchangedUsualLimit: true });
  assert.equal(rebalance.kind, "proposed");
  if (rebalance.kind === "proposed") {
    assert.equal(rebalance.candidate.conditions.restWeekdays, undefined);
    assert.equal(rebalance.candidate.conditions.maxItemsPerDay, 1);
    assert.equal(rebalance.candidate.normalizedDays.find(({ date }) => date === "2026-10-31")?.capacitySeconds, 3000);
  }
  const noLimit = await f.service.rebalance({ ...base, maxItemsPerDay: null });
  assert.equal(noLimit.kind, "proposed");
  if (noLimit.kind === "proposed") {
    assert.deepEqual(noLimit.candidate.conditions.restWeekdays, [6, 7]);
    assert.equal(noLimit.candidate.conditions.maxItemsPerDay, undefined);
    assert.ok(noLimit.candidate.normalizedDays.every(day => !Object.hasOwn(day, "maxItemsPerDay")));
  }
});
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
test("원본 시작점으로 남은 구간만 편성하고 실제 진도·완료·소비와 분리한다", async () => {
  const points = [{ mode: "resume", positionSeconds: 2700 }, { mode: "resume", positionSeconds: 1800 }, { mode: "from-start", positionSeconds: 0 }] as const;
  const f = fixture(source(points));
  const proposed = await f.service.create(f.input);
  assert.equal(proposed.kind, "proposed"); if (proposed.kind !== "proposed") return;
  const candidate = proposed.candidate;
  const [partial, full, fresh] = candidate.items;
  assert.deepEqual(candidate.items.map(item => item.startPoint), points);
  assert.deepEqual(candidate.sourceSnapshots?.[0].items.map(item => item.startPoint), points);
  assert.deepEqual(candidate.items.map(item => item.durationSeconds), [4200, 1800, 1000]);
  assert.deepEqual(candidate.progressSnapshot, { progress: [], dailyUsage: [{ studyDate: "2026-10-30", spentSeconds: 0 }] });
  assert.deepEqual(candidate.assignments.map(item => [item.itemKey, item.startOffsetSeconds, item.endOffsetSeconds]),
    [[partial.itemKey, 2700, 4200], [fresh.itemKey, 0, 1000]]);
  assert.equal(validateLearningPlanSegments({ items: candidate.items, assignments: candidate.assignments, days: candidate.normalizedDays, progress: [] }).kind, "valid");
  const invalid = structuredClone(candidate);
  invalid.assignments[0].startOffsetSeconds = 0; invalid.assignments[0].durationSeconds = 4200;
  const coverage = validateLearningPlanSegments({ items: invalid.items, assignments: invalid.assignments, days: invalid.normalizedDays, progress: [] });
  assert.ok(coverage.kind === "invalid" && coverage.issues.some(issue => issue.code === "SEGMENT_COVERAGE_MISMATCH"));
  delete invalid.items[0].startPoint;
  assert.throws(() => projectLearningPlanCandidateMetadata(invalid), { code: "INVALID_CANDIDATE" });

  f.activate();
  const read = await f.service.read({ studentId: "student" });
  const view = buildLearningPlanView(read, new Date("2026-10-30T00:00:00Z"));
  assert.deepEqual(view.items.map(({ actualPositionSeconds, positionSeconds, remainingSeconds, completed, feedbackSubmitted }) =>
    [actualPositionSeconds, positionSeconds, remainingSeconds, completed, feedbackSubmitted]),
    [[0, 2700, 1500, false, false], [0, 1800, 0, false, false], [0, 0, 1000, false, false]]);
  assert.deepEqual(view.reviewSuggestions, []); assert.equal(view.today.spentSeconds, 0);
  assert.deepEqual(read.completions, []); assert.deepEqual(read.progress, []);
  assert.equal(view.assignments.some(item => item.itemKey === full.itemKey), false);
  const segment = read.assignments.find(item => item.itemKey === partial.itemKey)!;
  const move = await f.service.adjust({ studentId: "student", planId: "plan", expectedBasis: read.basis,
    moves: [{ segmentKey: segment.segmentKey, date: segment.date, order: segment.order }] });
  assert.equal(move.kind, "proposed");
  if (move.kind === "proposed") assert.equal(move.candidate.assignments.find(item => item.itemKey === partial.itemKey)?.startOffsetSeconds, 2700);

  for (const actualPosition of [800, 3100]) {
    f.state.progress = [{ planId: "plan", itemKey: partial.itemKey, positionSeconds: actualPosition, carryoverSinceDate: null }];
    const latest = await f.service.read({ studentId: "student" });
    const effective = Math.max(2700, actualPosition);
    const shown = buildLearningPlanView(latest).items[0];
    assert.equal(shown.actualPositionSeconds, actualPosition); assert.equal(shown.positionSeconds, effective);
    const rebalanced = await f.service.rebalance({ studentId: "student", planId: "plan", expectedBasis: latest.basis });
    assert.equal(rebalanced.kind, "proposed");
    if (rebalanced.kind !== "proposed") continue;
    assert.equal(rebalanced.candidate.assignments.find(item => item.itemKey === partial.itemKey)?.startOffsetSeconds, effective);
    assert.equal(rebalanced.candidate.assignments.some(item => item.itemKey === full.itemKey), false);
    assert.equal(rebalanced.candidate.progressSnapshot?.progress[0].positionSeconds, actualPosition);
  }
});
test("모든 시작점이 원본 끝이면 원래 자료가 있는 빈 일정을 제안한다", async () => {
  const f = fixture(source([4200, 1800, 1000].map(positionSeconds => ({ mode: "resume", positionSeconds }))));
  const result = await f.service.create(f.input);
  assert.equal(result.kind, "proposed");
  if (result.kind !== "proposed") return;
  assert.equal(result.candidate.items.length, 3);
  assert.deepEqual(result.candidate.assignments, []);
  assert.deepEqual(result.candidate.progressSnapshot?.progress, []);
  assert.deepEqual(f.state.completions, []);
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
  const toolSession = createSourcePlanToolSession("student", f.service, {} as LearningSourceCandidates);
  const lookup = await toolSession.execute("read_current_plan", { reason: { kind: "identify-move-target", target: `${segment.date} 항목 0` } });
  assert.equal(lookup.result.kind, "read");
  assert.ok((lookup.modelResult as { assignments: typeof fresh.assignments }).assignments.some(({ segmentKey }) => segmentKey === segment.segmentKey));
  const adjust = await toolSession.execute("propose_adjust_plan", { moves: [{ segmentKey: segment.segmentKey, date: segment.date, order: segment.order }] });
  assert.equal(adjust.result.kind, "proposed");
  const view = buildLearningPlanView(fresh); assert.equal(view.items[0].lessonTitle, "항목 0"); assert.equal(view.items[0].metadataMissing, false); assert.equal(view.items[0].lectureNumber, null);
  await f.service.rebalance({ studentId: "student", planId: "plan", expectedBasis: fresh.basis, sourceSelections: [] });
  assert.equal(f.state.saved.at(-1)!.candidate.format, "sources-v1"); assert.deepEqual(f.state.saved.at(-1)!.candidate.items, []);
  assert.deepEqual(f.state.saved.at(-1)!.candidate.progressSnapshot!.progress, [{ itemKey: key, positionSeconds: 2100 }]);
  await assert.rejects(createLearningPlanService(f.repo).read({ studentId: "student" }), (e: any) => e.code === "PLAN_FORMAT_UNSUPPORTED");
});
test("첫 피드백으로 기존 복습 구간만 현재 뷰에 나타나며 모델과 학습 상태는 그대로 유지", async () => {
  const f = fixture(); assert.equal((await f.service.create(f.input)).kind, "proposed"); f.activate();
  const { itemKey, durationSeconds } = f.state.version!.candidate.items[0];
  f.state.progress = [{ planId: "plan", itemKey, positionSeconds: durationSeconds, carryoverSinceDate: "2026-10-29" }];
  f.state.completions = [{ planId: "plan", itemKey, payload: null, completedAt: "2026-10-30T00:10:00Z",
    completionRevision: 1, feedbackSubmittedAt: null, feedbackRevision: null }];
  f.state.plan!.completionRevision = 1;
  let feedbackWrites = 0;
  const repository: LearningPlanRepository = { ...f.repo, async recordCompletion(input) {
    assert.equal(++feedbackWrites, 1); assert.equal(input.studentId, "student"); assert.equal(input.planId, "plan"); assert.equal(input.itemKey, itemKey);
    assert.equal(input.idempotencyKey, "first-feedback");
    const completion = { ...f.state.completions[0], payload: input.payload, feedbackSubmittedAt: "2026-10-30T00:11:00Z", feedbackRevision: 2 };
    f.state.completions[0] = completion; f.state.plan!.completionRevision = 2;
    return { completion, replayed: false };
  } };
  let calls = 0;
  const chatService = createChatService({ config: () => ({ apiKey: "test-only", model: "test-model", baseUrl: "https://example.invalid" }),
    fetch: async (_url, request) => {
      if (++calls === 1) return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [
        { id: "read", type: "function", function: { name: "read_current_plan", arguments: JSON.stringify({ reason: { kind: "explicit-plan-read", view: "plan" } }) } },
      ] } }] });
      const body = JSON.parse(request!.body as string);
      const message = body.messages.at(-1);
      assert.equal(message.role, "tool");
      assert.doesNotMatch(message.content, /reviewSuggestions|understandingLevel|개인 피드백 본문/);
      assert.equal(JSON.parse(message.content).items[0].lessonTitle, "항목 0");
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "현재 계획이에요." } }] });
    } });
  const app = buildApp({ chatService, learningPlanRepository: repository,
    learningSourceRepository: { async register() { assert.fail(); }, async listOwned() { assert.fail(); }, async getOwnedVersion() { assert.fail(); } },
    learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: "student" } })).json().bindingToken;
    const post = (path: string, payload = {}) => app.inject({ method: "POST", url: `/api/source-learning-plans/${path}`, payload: { bindingToken, ...payload } });
    const before = (await post("current")).json();
    assert.deepEqual(before.learningView.reviewSuggestions, []);
    const feedback = { understandingLevel: 2, focusLevel: 4, comment: "개인 피드백 본문" };
    const saved = await post("feedback", { itemKey, idempotencyKey: "first-feedback", feedback });
    assert.equal(saved.statusCode, 200);
    assert.deepEqual(saved.json(), { completion: f.state.completions[0], replayed: false });
    const stateAfterFeedback = structuredClone(f.state);
    const result = await post("current"); assert.equal(result.statusCode, 200);
    const current = result.json();
    assert.deepEqual(current.learningView.reviewSuggestions, [
      { itemKey, startOffsetSeconds: 0, endOffsetSeconds: 3000 }, { itemKey, startOffsetSeconds: 3000, endOffsetSeconds: 4200 },
    ]);
    assert.deepEqual(current.learningView.days, before.learningView.days);
    assert.deepEqual(current.learningView.today, before.learningView.today);
    assert.deepEqual(current.assignments, before.assignments);
    assert.deepEqual(current.dailyUsage, before.dailyUsage);
    assert.deepEqual(current.progress, before.progress);
    assert.equal(current.learningView.items[0].completed, true);
    assert.equal(current.completions[0].completedAt, before.completions[0].completedAt);
    assert.equal(current.basis.completionRevision, 2);
    assert.deepEqual((await post("current")).json(), current);
    assert.equal(calls, 0);
    assert.equal((await post("messages", { messages: [{ role: "user", content: "현재 계획을 알려줘." }] })).statusCode, 200);
    assert.equal(calls, 2); assert.deepEqual(f.state, stateAfterFeedback);
  } finally { await app.close(); }
});

test("복습 제안은 정상 이해·미완료·누락 원본과 실제 범위 밖 구간을 제외", async () => {
  const f = fixture(); await f.service.create(f.input); f.activate();
  const { itemKey, durationSeconds } = f.state.version!.candidate.items[0];
  f.state.progress = [{ planId: "plan", itemKey, positionSeconds: durationSeconds, carryoverSinceDate: null }];
  f.state.completions = [{ planId: "plan", itemKey, payload: { understandingLevel: 2 }, completedAt: "2026-10-30T00:10:00Z",
    completionRevision: 1, feedbackSubmittedAt: "2026-10-30T00:11:00Z", feedbackRevision: 2 }];
  const snapshot = await f.service.read({ studentId: "student" });
  const exclude = (change: (plan: typeof snapshot) => void) => {
    const copy = structuredClone(snapshot); change(copy);
    assert.deepEqual(buildLearningPlanView(copy).reviewSuggestions, []);
  };
  for (const level of [0, 1.5, 3, 4, 5, "2", null]) exclude((plan) => { plan.completions[0].payload = { understandingLevel: level }; });
  exclude((plan) => { plan.completions = []; });
  exclude((plan) => { plan.progress = []; });
  exclude((plan) => { plan.progress[0].positionSeconds = durationSeconds - 1; });
  exclude((plan) => { plan.version.candidate.sourceSnapshots = []; });
  exclude((plan) => { plan.version.candidate.sourceSnapshots![0].ownerStudentId = "other"; });
  exclude((plan) => { plan.version.candidate.sourceSnapshots![0].items[0].durationSeconds--; });
  exclude((plan) => { plan.version.versionId = "historical-version"; });
  exclude((plan) => { plan.assignments = []; });
  const segment = snapshot.assignments.find((entry) => entry.itemKey === itemKey)!;
  for (const [startOffsetSeconds, endOffsetSeconds] of [[-1, 1], [0, 0], [3, 2], [0.5, 2], [0, durationSeconds + 1]]) {
    exclude((plan) => { plan.assignments = [{ ...segment, startOffsetSeconds, endOffsetSeconds, durationSeconds: endOffsetSeconds - startOffsetSeconds }]; });
  }
  const before = structuredClone(snapshot);
  assert.equal(buildLearningPlanView(snapshot).reviewSuggestions.length, 2);
  assert.deepEqual(snapshot, before);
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

test("계획에서 원본 빼기는 정확한 버전만 제외하는 제안이며 기존 일정 조건과 실제 기록은 보존", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-02T12:00:00+09:00") });
  const f = fixture();
  const conditions = { startDate: f.input.startDate, deadlineDate: f.input.deadlineDate,
    availableSecondsPerDay: f.input.availableSecondsPerDay, dateOverrides: [{ date: "2026-11-05", totalSeconds: 1800 }] };
  await f.service.create({ ...f.input, ...conditions }); f.activate();
  f.state.progress = [{ planId: "plan", itemKey: f.state.version!.candidate.items[0].itemKey, positionSeconds: 2100, carryoverSinceDate: null }];
  const before = structuredClone({ plan: f.state.plan, version: f.state.version, progress: f.state.progress });
  const app = buildApp({ learningPlanRepository: f.repo, learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const post = (url: string, payload: object) => app.inject({ method: "POST", url, payload });
    const bindingToken = (await post("/api/llm-chat/bind", { studentId: "student" })).json().bindingToken;
    const current = (await post("/api/source-learning-plans/current", { bindingToken })).json();
    const selection = f.input.sourceSelections[0];
    const path = "/api/source-learning-plans/proposals/remove-source";
    assert.equal((await post(path, { bindingToken, expectedBasis: { ...current.basis, planRevision: 99 }, selection })).statusCode, 409);
    assert.equal((await post(path, { bindingToken, expectedBasis: current.basis, selection: { ...selection, versionId: randomUUID() } })).statusCode, 422);
    assert.equal((await post(path, { bindingToken, expectedBasis: current.basis, selection, availableSecondsPerDay: 10 })).statusCode, 400);
    assert.equal(f.state.saved.length, 1);
    const result = await post(path, { bindingToken, expectedBasis: current.basis, selection });
    assert.equal(result.statusCode, 200);
    const proposal = result.json();
    assert.equal(proposal.kind, "proposed");
    assert.deepEqual(proposal.candidate.conditions, conditions);
    assert.deepEqual(proposal.candidate.sourceSnapshots, []);
    assert.deepEqual(proposal.candidate.assignments, []);
    assert.deepEqual(proposal.diff.removedSourceIds, [selection.sourceId]);
    assert.deepEqual(proposal.candidate.progressSnapshot.progress, before.progress.map(({ itemKey, positionSeconds }) => ({ itemKey, positionSeconds })));
    assert.deepEqual({ plan: f.state.plan, version: f.state.version, progress: f.state.progress }, before);
  } finally { await app.close(); }
});

test("담임 대화는 목록 숨기기를 실행할 수 없고 계획 제외 대상 이름을 확인한 뒤에만 제안", async () => {
  const f = fixture();
  await f.service.create(f.input); f.activate();
  const open = (content: string) => createSourcePlanToolSession("student", f.service, {} as LearningSourceCandidates, undefined, false, [{ role: "user", content }]);
  const ambiguous = open("그 목록 좀 지워줘.");
  assert.ok(!ambiguous.definitions!.some(tool => /hide|delete/.test(tool.function.name)));
  const params = { selectionMode: "remove", sourceSelections: f.input.sourceSelections };
  for (const selectionEvidence of [undefined, "직접 목록을 학습 계획에서 빼줘."]) {
    const refused = await ambiguous.execute("propose_rebalance_plan", { ...params, ...(selectionEvidence === undefined ? {} : { selectionEvidence }) });
    assert.equal(refused.result.code, "PLAN_EXCLUSION_TARGET_UNCLEAR");
    assert.equal(refused.card, undefined);
  }
  assert.equal(f.state.saved.length, 1);
  const request = "직접 목록을 학습 계획에서 빼줘.";
  const allowed = await open(request).execute("propose_rebalance_plan", { ...params, selectionEvidence: request });
  assert.equal(allowed.card?.kind, "proposed");
  assert.deepEqual(allowed.card?.candidate.sourceSnapshots, []);
  assert.equal(f.state.version!.candidate.sourceSnapshots![0].sourceId, f.original.sourceId);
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
