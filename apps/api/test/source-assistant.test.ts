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
import { missingCreatePlanEvidence, supportsConsultationDeadline } from "../src/llm-chat/create-plan-evidence.js";
import type { PlanService } from "../src/llm-chat/learning-plan-tools.js";
import type { LearningPlanReadBasisResult, LearningPlanRepository } from "../src/learning-plan/learning-plan.repository.js";
import { buildApp } from "../src/app.js";
import { buildLearningPlanView, type ChatCurrentPlan } from "../src/llm-chat/learning-plan-view.js";
import { createMetadataSourceFixture } from "./helpers/canonical-source-fixture.js";
import { consultationMemo, createPlanConsultations, emptyConsultationState, validatedConsultationState, type ConsultationState } from "../src/llm-chat/plan-consultation.js";
import { createProposalGate } from "../src/llm-chat/tool-input-error.js";

test("명확한 조건 답변과 미결 날짜 선택은 다른 질문을 추측하지 않고 제안까지만 처리한다", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-08T03:00:00Z") });
  const f = fixture();
  const selection = { kind: "user", sourceId: f.source.sourceId, versionId: f.source.versionId };
  let providerCalls = 0;
  const chat = createChatService({ config, fetch: async (_url, request) => {
    providerCalls++;
    const latest = JSON.parse(String(request?.body)).messages.at(-1);
    if (latest.role === "tool") return stopped();
    if (latest.content === "계획을 만들어줘" || latest.content === "어") return call("consult_learning_plan", { action: "propose" });
    if (latest.content === "31일 안에") return call("consult_learning_plan", {
      action: "record-conditions", changes: { deadline: { days: 31, mode: "within" } },
    });
    return stopped();
  } });
  const saved: Parameters<LearningPlanRepository["saveProposal"]>[0][] = [];
  const repository = {
    async readBasis(): Promise<LearningPlanReadBasisResult> {
      return { plan: null, version: null, progress: [], completions: [], historicalItems: [], dailyUsage: [], catalogSnapshot: [],
        sourceSnapshots: [f.source], basis: { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0,
          catalogHash: learningPlanSourceHash([f.source], []) } };
    },
    async saveProposal(input: Parameters<LearningPlanRepository["saveProposal"]>[0]) {
      saved.push(input);
      return { proposalId: randomUUID(), targetPlanId: "consultation-plan-fixture", studentId: input.studentId,
        expectedBasis: input.expectedBasis, createdAt: "2026-12-08T03:00:00Z", expiresAt: "2026-12-08T04:00:00Z" };
    },
    async confirmProposal() { assert.fail("조건 답변으로 계획을 확정할 수 없습니다."); },
    async recordProgress() { assert.fail("조건 답변은 수강 기록과 별개입니다."); },
  } as unknown as LearningPlanRepository;
  const app = buildApp({ chatService: chat, courseCatalogRepository: f.catalog, learningSourceRepository: f.sources, learningPlanRepository: repository,
    learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    async function bind(studentId: string) {
      const response = await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId } });
      assert.equal(response.statusCode, 200);
      return response.json().bindingToken;
    }
    const bindingToken = await bind(f.source.ownerStudentId);
    const otherToken = await bind("other-student");
    const path = "/api/source-learning-plans/";
    const inject = (suffix: string, payload: object) => app.inject({ method: "POST", url: path + suffix, payload: { bindingToken, ...payload } });
    function conversation() {
      const id = randomUUID();
      let revision = 0;
      const scope = () => ({ id, selection, revision });
      return { scope, async send(content: string) {
        const response = await inject("messages", { consultation: scope(), messages: [{ role: "user", content }] });
        assert.equal(response.statusCode, 200, response.body);
        const body = response.json();
        assert.equal(body.consultation.revision, ++revision);
        assert.equal(body.stateChanged, false);
        return body;
      } };
    }
    const clear = conversation();
    assert.match((await clear.send("계획을 만들어줘")).consultation.question, /몇 분/);
    const time = await clear.send("20분");
    assert.equal(time.consultation.conditions.availableSecondsPerDay, 1200);
    assert.match(time.consultation.question, /언제까지/);
    assert.equal(time.consultation.confirmation, undefined);
    const result = await clear.send("주말을 제외하고, 12월 31일 안에 끝내고 싶어.");
    assert.equal(result.consultation.question, undefined);
    assert.equal(result.consultation.confirmation, undefined);
    assert.equal(result.proposalCards.length, 1);
    assert.deepEqual(saved[0].candidate.conditions.restWeekdays, [6, 7]);
    assert.equal(saved[0].candidate.conditions.deadlineDate, "2026-12-31");
    assert.equal(saved[0].candidate.conditions.availableSecondsPerDay, 1200);
    assert.equal(providerCalls, 2, "필수 항목의 명확한 답변에는 제공사 요청이 필요 없다.");

    const fullDate = conversation();
    await fullDate.send("계획을 만들어줘");
    await fullDate.send("20분");
    const full = await fullDate.send("12월 31");
    assert.equal(full.proposalCards.length, 1);
    assert.equal(full.consultation.question, undefined);
    const beforeRepeatedDate = providerCalls;
    const repeated = await fullDate.send("26년 12월 31일");
    assert.equal(repeated.consultation.question, undefined);
    assert.equal(providerCalls, beforeRepeatedDate);
    const unbound = await fullDate.send("어");
    assert.equal(unbound.toolResults[0].kind, "not-applicable");
    assert.equal(saved.length, 2, "완료된 확인에 동의해도 추가 제안은 생기지 않는다.");

    async function asking() {
      const turn = conversation();
      await turn.send("계획을 만들어줘");
      await turn.send("20분");
      const asked = await turn.send("12월 31일로 할까요?");
      assert.deepEqual(asked.consultation.confirmation.dates, ["2026-12-31"]);
      return { turn, questionId: asked.consultation.confirmation.id };
    }
    const { turn, questionId } = await asking();
    const { revision: _revision, ...resumeScope } = turn.scope();
    const resumed = await inject("consultations/resume", resumeScope);
    assert.equal(resumed.json().consultation.confirmation.id, questionId);
    const answer = { ...turn.scope(), questionId, answer: { kind: "accept", date: "2026-12-31" } };
    const bad = await inject("consultations/answer", { ...answer, answer: { kind: "accept", date: "2026-12-30" } });
    assert.equal(bad.statusCode, 422);
    const wrong = await inject("consultations/answer", { ...answer, bindingToken: otherToken });
    assert.equal(wrong.statusCode, 404);
    const beforeAccept = providerCalls;
    const doubled = await Promise.all([inject("consultations/answer", answer), inject("consultations/answer", answer)]);
    assert.deepEqual(doubled.map(response => response.statusCode).sort(), [200, 409]);
    const accepted = doubled.find(response => response.statusCode === 200)!.json();
    assert.equal(accepted.consultation.confirmation, undefined);
    assert.equal(accepted.proposalCards.length, 1);
    assert.equal(accepted.stateChanged, false);
    assert.equal(providerCalls, beforeAccept);

    const free = await asking();
    const modified = await free.turn.send("아니, 30일로");
    assert.equal(modified.proposalCards.length, 1);
    assert.equal(modified.consultation.conditions.deadlineDate, "2026-12-30");
    const affirmative = await asking();
    assert.equal((await affirmative.turn.send("어")).proposalCards.length, 1);
    const unused = await asking();
    await unused.turn.send("오늘 좋은 일 있었어.");
    assert.equal((await unused.turn.send("어")).proposalCards.length, 0);
    const revise = await asking();
    const revised = await inject("consultations/answer", { ...revise.turn.scope(), questionId: revise.questionId, answer: { kind: "revise" } });
    assert.equal(revised.statusCode, 200);
    assert.equal(revised.json().consultation.confirmation, undefined);
    assert.deepEqual(revised.json().proposalCards, []);
    const relative = conversation();
    await relative.send("계획을 만들어줘");
    await relative.send("20분");
    const within = await relative.send("31일 안에");
    assert.equal(within.proposalCards[0].candidate.conditions.deadlineDate, "2027-01-08");
    const expiry = await asking();
    t.mock.timers.tick(16 * 60_000);
    const expired = await inject("consultations/answer", { ...expiry.turn.scope(), questionId: expiry.questionId, answer: { kind: "revise" } });
    assert.equal(expired.statusCode, 409);
    assert.equal(expired.json().code, "CONSULTATION_QUESTION_STALE");
    assert.equal(saved.length, 6);
  } finally { await app.close(); }
});

test("실사용 여섯 턴에서 연말·12월 말일·명시 날짜를 같은 마감으로 대조하고 제안을 한 번만 만든다", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-08T03:00:00Z") });
  assert.equal(supportsConsultationDeadline("2026-12-31", "연말 안에는 끝내고 싶어요.", "2026-12-08"), true);
  assert.equal(supportsConsultationDeadline("2026-12-30", "12월 말일까지로 해줘.", "2026-12-08"), false);
  assert.equal(supportsConsultationDeadline("2028-02-29", "2028년 2월 말일까지", "2026-12-08"), true);
  assert.equal(supportsConsultationDeadline("2026-12-31", "내년 연말까지", "2026-12-08"), false);
  assert.equal(supportsConsultationDeadline("2026-12-31", "12월 31일.", "2026-12-08", true), true);
  assert.equal(supportsConsultationDeadline("2026-12-31", "12월 31일에 알림만 줘.", "2026-12-08", true), false);
  const selection = { kind: "user" as const, sourceId: randomUUID(), versionId: randomUUID() };
  const proposals: Record<string, unknown>[] = [];
  const service = {
    async estimate() {
      return { kind: "estimated", conditions: { startDate: "2026-12-08", availableSecondsPerDay: 1200, dateOverrides: [] },
        totalDurationSeconds: 2400, completionDate: "2026-12-09", studyDayCount: 2, calendarDayCount: 2, assignments: [], warnings: [] };
    },
    async create(input: Record<string, unknown>) {
      proposals.push(input);
      return { kind: "proposed", candidate: { conditions: input }, warnings: [] };
    },
  } as unknown as PlanService;
  const legacy = { async execute() { assert.fail("일상 대화는 학습 도구를 조회하지 않는다."); } };
  const open = createPlanConsultations();
  const scenario = [
    ["계획을 만들어줘", { action: "propose" }],
    ["하루 20분 정도?", { action: "estimate", changes: { availableSecondsPerDay: 1200 } }],
    ["계획을 만들어줘", { action: "propose" }],
    ["연말 안에는 끝내고 싶은데", { action: "record-conditions", changes: { deadline: "2026-12-31" } }],
    ["12월 말일까지로 해줘", { action: "record-conditions", changes: { deadline: "2026-12-31" } }],
    ["12월 31일.", { action: "record-conditions", changes: { deadline: "2026-12-31" } }],
  ] as const;
  for (const skipFourthTool of [false, true]) {
    let state = emptyConsultationState();
    let revision = 0;
    proposals.length = 0;
    const execute = async (content: string, args?: Record<string, unknown>) => {
      const { session, finish } = open("student", { selection }, [{ role: "user", content }], service, legacy, createProposalGate(), state, revision++);
      const result = args ? (session.validate?.("consult_learning_plan", args), await session.execute("consult_learning_plan", args)) : undefined;
      state = finish().state;
      return result;
    };
    const kinds = [];
    for (const [index, [content, input]] of scenario.entries()) {
      if (index === 3 && skipFourthTool) {
        await execute(content);
        // 복구된 메모만으로 조건을 이어간다. 오래된 자연어 이력을 다시 읽지 않는다.
        for (let i = 0; i < 18; i++) await execute("공부와 무관한 일상 대화");
        assert.equal(proposals.length, 0);
        kinds.push(undefined);
      } else {
        kinds.push((await execute(content, input))?.result.kind);
      }
    }
    assert.deepEqual(kinds, ["needs-clarification", "estimated", "needs-clarification",
      skipFourthTool ? undefined : "proposed", skipFourthTool ? "proposed" : "conditions-recorded", "conditions-recorded"]);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0].availableSecondsPerDay, 1200);
    assert.equal(proposals[0].deadlineDate, "2026-12-31");
    assert.deepEqual(proposals[0].sourceSelections, [selection]);
  }
  let state = emptyConsultationState();
  for (const [content, input] of [
    ["하루 20분으로 계획을 만들어줘", { action: "propose", changes: { availableSecondsPerDay: 1200 } }],
    ["일단 그 계획 요청은 취소할게", { action: "cancel-pending-proposal" }],
    ["12월 말일까지로 해줘", { action: "record-conditions", changes: { deadline: "2026-12-31" } }],
  ] as const) {
    const { session, finish } = open("student", { selection }, [{ role: "user", content }], service, legacy, createProposalGate(), state);
    session.validate?.("consult_learning_plan", input);
    await session.execute("consult_learning_plan", input);
    state = finish().state;
  }
  assert.equal(state.pendingProposal, undefined);
  assert.equal(proposals.length, 1, "취소된 생성 요청은 날짜를 알려줘도 되살아나지 않는다.");
});

test("상담 메모는 비교안 선택과 실패를 구분하고 표시 조건을 복원한다", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-08T03:00:00Z") });
  const selection = { kind: "user" as const, sourceId: randomUUID(), versionId: randomUUID() };
  let created: Record<string, unknown> | undefined;
  const service = {
    async estimate(input: Record<string, unknown>) {
      const seconds = input.availableSecondsPerDay as number;
      if (seconds === 600) return { kind: "not-plannable", code: "LIMIT", message: "계산할 수 없어요.", alternatives: [] };
      return { kind: "estimated", conditions: { startDate: "2026-12-08", availableSecondsPerDay: seconds, dateOverrides: [] },
        totalDurationSeconds: 3600, completionDate: "2026-12-10", studyDayCount: 3, calendarDayCount: 3, assignments: [], warnings: [] };
    },
    async create(input: Record<string, unknown>) { created = input; return { kind: "proposed", candidate: { conditions: input }, warnings: [] }; },
  } as unknown as PlanService;
  const legacy = { async execute() { throw new Error("예상하지 않은 도구 호출"); } };
  const open = createPlanConsultations();
  let state = emptyConsultationState();
  const turn = async (text: string, calls: Record<string, unknown>[]) => {
    const session = open("student", { selection }, [{ role: "user", content: text }], service, legacy, createProposalGate(), state);
    for (const args of calls) await session.session.execute("consult_learning_plan", args);
    const result = session.finish();
    state = result.state;
    return result;
  };
  await turn("하루 20분과 30분을 비교해줘", [{ action: "compare", alternatives: [
    { changes: { availableSecondsPerDay: 1200 } },
    { changes: { availableSecondsPerDay: 1800 } },
  ] }]);
  assert.equal(state.displayed.length, 2);
  assert.deepEqual(consultationMemo(state).displayed.map(x => x.estimate.conditions.availableSecondsPerDay), [1200, 1800]);
  assert.deepEqual(consultationMemo(state).conditions, {});
  assert.throws(() => validatedConsultationState({ ...state, messages: [] }));
  assert.throws(() => validatedConsultationState({ ...state, displayed: [{ ...state.displayed[0], url: "원본 주소" }] }));
  const successfulComparison = structuredClone(state.displayed);
  await turn("하루 30분과 10분도 비교해줘", [{ action: "compare", alternatives: [
    { changes: { availableSecondsPerDay: 1800 } },
    { changes: { availableSecondsPerDay: 600 } },
  ] }]);
  assert.deepEqual(state.displayed, successfulComparison, "한 안만 계산에 성공하면 기존 비교를 유지한다.");
  const ambiguous = await turn("그렇게 짜줘", [{ action: "propose" }]);
  assert.match(ambiguous.question!, /두 안/);
  const both = await turn("첫 번째와 두 번째 중 어떤 걸로 짤까?", [{ action: "propose", basis: "displayed-first" }]);
  assert.match(both.question!, /두 안/);
  assert.equal(created, undefined);
  const selected = await turn("첫 번째로 짜줘", [{ action: "propose", basis: "displayed-first" }]);
  assert.match(selected.question!, /언제까지/);
  assert.equal(created, undefined);
  const dated = await turn("15일 뒤까지", [{ action: "record-conditions", changes: { deadline: { mode: "after", days: 15 } } }]);
  assert.equal(dated.state.pendingProposal, undefined);
  t.mock.timers.tick(86400_000);
  await turn("앞서 정한 기한 그대로 기억해줘", [{ action: "record-conditions", changes: { deadline: { mode: "after", days: 15 } } }]);
  // 비교안을 고른 후에도 선택 대상을 잊지 않아야 한다.
  assert.equal(created?.availableSecondsPerDay, 1200);
  assert.equal(created?.deadlineDate, "2026-12-23");
  const prior = structuredClone(state.displayed);
  await turn("하루 10분이면?", [{ action: "estimate", changes: { availableSecondsPerDay: 600 } }]);
  assert.deepEqual(state.displayed, prior);
  await turn("광합성이 뭐야?", []);
  assert.deepEqual(state.displayed, prior);

  state = emptyConsultationState();
  await turn("하루 20분, 하루 최대 한 강의", [{ action: "record-conditions",
    changes: { availableSecondsPerDay: 1200, maxItemsPerDay: 1 } }]);
  await turn("며칠 걸려?", [{ action: "estimate" }]);
  await turn("하루 강의 수 상한을 풀어줘", [{ action: "record-conditions", changes: { maxItemsPerDay: null } }]);
  await turn("12월 23일까지", [{ action: "record-conditions", changes: { deadline: "2026-12-23" } }]);
  await turn("그렇게 짜줘", [{ action: "propose" }]);
  assert.equal(created?.maxItemsPerDay, undefined, "이전 표시안을 사용해도 학생이 해제한 상한을 되살리지 않는다.");
  await turn("기한 없이 기간만 계산해줘", [{ action: "estimate", changes: { deadline: null } }]);
  assert.equal(consultationMemo(state).conditions.deadlineDate, undefined);
});

test("비교는 학생이 말한 순서의 두 안만 게시하고 애매하거나 낡은 선택은 제안을 만들지 않는다", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-08T03:00:00Z") });
  const selection = { kind: "user" as const, sourceId: randomUUID(), versionId: randomUUID() };
  const reads: number[] = [], proposals: number[] = [];
  const service = {
    async estimate(input: { availableSecondsPerDay: number }) {
      const seconds = input.availableSecondsPerDay;
      reads.push(seconds);
      const days = Math.ceil(5400 / seconds);
      return { kind: "estimated", conditions: { startDate: "2026-12-08", availableSecondsPerDay: seconds, dateOverrides: [] },
        totalDurationSeconds: 5400, completionDate: "2026-12-15", studyDayCount: days, calendarDayCount: days, assignments: [], warnings: [] };
    },
    async create(input: { availableSecondsPerDay: number }) {
      proposals.push(input.availableSecondsPerDay);
      return { kind: "proposed", candidate: { conditions: input }, warnings: [] };
    },
  } as unknown as PlanService;
  const open = createPlanConsultations();
  const legacy = { async execute() { throw new Error("원본 또는 계획을 추가 조회하면 안 됩니다."); } };
  const turn = (state: ConsultationState, text: string, revision: number) => open("student", { selection },
    [{ role: "user", content: text }], service, legacy, createProposalGate(), state, revision);
  const compare = turn(emptyConsultationState(), "45분이랑 15분을 각각 보여줘", 0);
  const attemptedSingle = await compare.session.execute("consult_learning_plan", { action: "estimate", changes: { availableSecondsPerDay: 900 } });
  assert.equal(attemptedSingle.result.kind, "compared");
  const attemptedReverse = await compare.session.execute("compare_learning_plan_options", { alternatives: [
    { changes: { availableSecondsPerDay: 900 } }, { changes: { availableSecondsPerDay: 2700 } },
  ] });
  assert.equal(attemptedReverse.result.kind, "compared");
  assert.deepEqual(reads, [2700, 900]);
  const first = compare.finish().state;
  const memo = consultationMemo(first);
  assert.deepEqual(memo.displayed.map(item => item.estimate.conditions.availableSecondsPerDay), [2700, 900]);
  assert.equal(new Set(memo.displayed.map(item => item.optionId)).size, 2);
  const ambiguous = turn(first, "짧은 쪽으로 짜줘", 1);
  assert.equal((await ambiguous.session.execute("consult_learning_plan", { action: "propose", basis: "displayed-second",
    changes: { deadline: "2026-12-31" } })).result.kind, "needs-clarification");
  assert.deepEqual(proposals, []);
  const stale = turn(first, "", 1);
  assert.throws(() => stale.selectComparisonOption(randomUUID(), memo.displayed[0].optionId!), { code: "CONSULTATION_COMPARISON_STALE" });
  assert.equal(stale.selectComparisonOption(memo.comparison!.id, memo.displayed[0].optionId!), true);
  assert.equal(consultationMemo(stale.finish().state).comparison?.selectedOptionId, memo.displayed[0].optionId);
  assert.deepEqual(proposals, []);
  const explicitlyFirst = turn(first, "앞에 거로 12월 31일까지 계획 짜줘", 1);
  assert.equal((await explicitlyFirst.session.execute("consult_learning_plan", { action: "propose", changes: { deadline: "2026-12-31" } })).result.kind, "proposed");
  assert.deepEqual(proposals, [2700]);
  const incomplete = turn({ ...emptyConsultationState(), comparisonPending: true }, "첫 번째로 12월 31일까지 짜줘", 1);
  assert.equal((await incomplete.session.execute("consult_learning_plan", { action: "propose", basis: "displayed-first",
    changes: { deadline: "2026-12-31" } })).result.kind, "needs-clarification");
  const equalDate = turn(emptyConsultationState(), "45분과 50분을 비교해줘", 0);
  assert.equal((await equalDate.answerLatest())?.result.kind, "compared");
  const equalChoice = turn(equalDate.finish().state, "빨리 끝나는 쪽으로 12월 31일까지 짜줘", 1);
  assert.equal((await equalChoice.session.execute("consult_learning_plan", { action: "propose", changes: { deadline: "2026-12-31" } })).result.kind,
    "needs-clarification");
  assert.deepEqual(proposals, [2700]);
});

test("여러 달의 지난 마감일을 말한 뒤 같은 달이라고 하면 연월을 추정하지 않는다", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-08T03:00:00Z") });
  const selection = { kind: "user" as const, sourceId: randomUUID(), versionId: randomUUID() };
  const service = { async create() { assert.fail("애매한 달을 가정해 제안하면 안 됩니다."); } } as unknown as PlanService;
  const legacy = { async execute() { assert.fail("상담과 무관한 도구 실행"); } };
  const open = createPlanConsultations();
  const state = emptyConsultationState();
  state.conditions.availableSecondsPerDay = { value: 1200, status: "adopted", turn: 1 };
  const request = (content: string, current: ConsultationState, revision: number) => open("student", { selection },
    [{ role: "user", content }], service, legacy, createProposalGate(), current, revision);
  const first = request("11월 20일까지나 12월 6일까지 끝나게 해줘", state, 1);
  const rejected = await first.session.execute("consult_learning_plan", { action: "propose", changes: { deadline: "2026-12-06" } });
  assert.equal(rejected.result.kind, "needs-clarification");
  const pending = first.finish().state;
  assert.equal(pending.deadlineCorrection?.baseMonth, undefined);
  const next = request("같은 달 18일로 해줘", pending, 2);
  assert.equal(await next.answerLatest(), undefined);
  const clarification = await next.session.execute("consult_learning_plan", { action: "propose", changes: { deadline: "2026-12-18" } });
  assert.equal(clarification.result.kind, "needs-clarification");
  assert.equal(next.finish().state.conditions.deadlineDate, undefined);
});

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

test("첨부 상담은 조회 견적·가정·채택·명시 제안을 분리하고 학생/버전/대화 상태를 격리한다", async () => {
  const f = fixture();
  const selection = { kind: "user", sourceId: f.source.sourceId, versionId: f.source.versionId };
  const today = new Date("2026-12-08T03:00:00Z");
  const originalDate = Date;
  const saved: Parameters<LearningPlanRepository["saveProposal"]>[0][] = [];
  const reads: unknown[] = [];
  let toolArguments: object = {};
  let providerRequests = 0;
  const repository = {
    async readBasis(input: Parameters<LearningPlanRepository["readBasis"]>[0]): Promise<LearningPlanReadBasisResult> {
      reads.push(input);
      assert.equal(input.studentId, f.source.ownerStudentId);
      assert.deepEqual(input.sourceSelections, [selection]);
      return { plan: null, version: null, progress: [], completions: [], historicalItems: [], dailyUsage: [], catalogSnapshot: [],
        sourceSnapshots: [f.source], basis: { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0,
          catalogHash: learningPlanSourceHash([f.source], []) } };
    },
    async saveProposal(input: Parameters<LearningPlanRepository["saveProposal"]>[0]) {
      saved.push(input);
      return { proposalId: "consultation-proposal", targetPlanId: "consultation-plan", studentId: input.studentId, expectedBasis: input.expectedBasis,
        createdAt: today.toISOString(), expiresAt: "2026-12-08T04:00:00Z" };
    },
    async confirmProposal() { assert.fail("메시지에서 확정 불가"); },
    async recordProgress() { assert.fail("메시지에서 진도 변경 불가"); },
  } as unknown as LearningPlanRepository;
  const chat = createChatService({ config, fetch: async (_url, init) => {
    providerRequests++;
    const request = JSON.parse(String(init?.body));
    assert.equal(request.tools.some((tool: { function: { name: string } }) => tool.function.name === "propose_create_plan"), false);
    assert.ok(!JSON.stringify(request).includes(f.source.versionId));
    return request.messages.at(-1).role === "tool" ? stopped() : call("consult_learning_plan", toolArguments);
  } });
  const app = buildApp({ chatService: chat, courseCatalogRepository: f.catalog, learningSourceRepository: f.sources, learningPlanRepository: repository,
    learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  globalThis.Date = new Proxy(originalDate, { construct(target, args, newTarget) {
    return Reflect.construct(target, args.length ? args : [today.getTime()], newTarget);
  } });
  try {
    const bind = async (studentId: string) => (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId } })).json().bindingToken;
    const bindingToken = await bind(f.source.ownerStudentId);
    const messages: { role: "user" | "assistant"; content: string }[] = [];
    let token: string | undefined;
    const send = (wire: object) => app.inject({ method: "POST", url: "/api/source-learning-plans/messages", payload: { bindingToken, ...wire } });
    async function turn(content: string, args: object) {
      messages.push({ role: "user", content });
      toolArguments = args;
      const response = await send({ messages, consultation: { selection, token } });
      assert.equal(response.statusCode, 200, response.body);
      const body = response.json();
      assert.equal(body.stateChanged, false);
      assert.match(body.consultation.token, /^\d{39}$/);
      token = body.consultation.token;
      messages.push(body.message);
      return body;
    }

    // 첫 실측에서 Luna가 기본 시작일과 이전 턴 조건을 반복해서 전달한 원시 인자를 그대로 사용한다.
    const first = await turn("하루 20분씩 들으면 며칠 걸려?", {
      action: "estimate", changes: { availableSecondsPerDay: 1200, startDate: "2026-12-08" }, assumptions: ["startDate"],
    });
    assert.equal(first.consultation.estimate.completionDate, "2026-12-09");
    assert.equal(first.consultation.estimate.studyDayCount, 2);
    assert.equal(first.consultation.estimate.conditions.availableSecondsPerDay, 1200);
    assert.deepEqual(first.consultation.adopted, {});
    const second = await turn("주말은 쉬고 하루 최대 한 강의만", {
      action: "record-conditions", changes: { availableSecondsPerDay: 1200, restWeekdays: [6, 7], maxItemsPerDay: 1 },
      assumptions: ["availableSecondsPerDay", "startDate"],
    });
    assert.deepEqual(second.consultation.adopted, { restWeekdays: [6, 7], maxItemsPerDay: 1 });
    const third = await turn("그 기준이면 며칠?", { action: "estimate",
      changes: { startDate: "2026-12-08", availableSecondsPerDay: 1200, restWeekdays: [6, 7], maxItemsPerDay: 1 },
      assumptions: ["startDate", "availableSecondsPerDay"],
    });
    assert.deepEqual(third.consultation.estimate.conditions.restWeekdays, [6, 7]);
    assert.equal(third.consultation.estimate.conditions.maxItemsPerDay, 1);
    const fourth = await turn("15일 뒤인 23일까지", {
      action: "estimate", changes: { availableSecondsPerDay: 1200, startDate: "2026-12-08", deadline: { mode: "after", days: 15 },
        restWeekdays: [6, 7], maxItemsPerDay: 1 },
    });
    assert.deepEqual(fourth.consultation.dateBasis, { mode: "after", days: 15, baseDate: "2026-12-08", deadlineDate: "2026-12-23" });
    assert.equal(reads.length, 3);
    assert.equal(saved.length, 0);
    const proposal = await turn("그렇게 계획을 짜줘", { action: "propose",
      changes: { availableSecondsPerDay: 1200, startDate: "2026-12-08", deadline: { mode: "after", days: 15 },
        restWeekdays: [6, 7], maxItemsPerDay: 1 },
    });
    assert.equal(proposal.proposalCards.length, 1);
    assert.equal(proposal.consultation.adopted.availableSecondsPerDay, 1200);
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0].candidate.conditions, { startDate: "2026-12-08", deadlineDate: "2026-12-23",
      availableSecondsPerDay: 1200, dateOverrides: [], restWeekdays: [6, 7], maxItemsPerDay: 1 });

    const beforeDenials = providerRequests;
    const continued = [...messages, { role: "user", content: "그대로" }];
    for (const wire of [
      { messages: continued, bindingToken: await bind("other-student"), consultation: { selection, token } },
      { messages: continued, consultation: { selection: { ...selection, versionId: randomUUID() }, token } },
      { messages: [{ role: "user", content: "그대로" }], consultation: { selection, token } },
    ]) {
      const response = await send(wire);
      assert.equal(response.statusCode, 409);
      assert.equal(response.json().code, "CONSULTATION_EXPIRED");
    }
    assert.equal(providerRequests, beforeDenials);

    const conflict = await turn("15일 뒤인 24일까지", {
      action: "record-conditions", changes: { deadline: { mode: "after", days: 15 } },
    });
    assert.match(conflict.consultation.question, /기간과 날짜/);
    assert.equal(conflict.consultation.adopted.deadlineDate, "2026-12-23");
    const inclusive = await turn("오늘 포함 15일 동안", {
      action: "record-conditions", changes: { deadline: { mode: "inclusive", days: 15 } },
    });
    assert.equal(inclusive.consultation.dateBasis.deadlineDate, "2026-12-22");
    const within = await turn("15일 안에", {
      action: "record-conditions", changes: { deadline: { mode: "within", days: 15 } },
    });
    assert.equal(within.consultation.dateBasis.baseDate, "2026-12-08");
    const exception = await turn("주말은 쉬되 이번 토요일만 15분", {
      action: "record-conditions", changes: { dateOverrides: [{ date: "2026-12-12", totalSeconds: 900 }] },
    });
    assert.deepEqual(exception.consultation.adopted.dateOverrides, [{ date: "2026-12-12", totalSeconds: 900 }]);
    const oneChange = await turn("주말만 다시 포함해줘", {
      action: "record-conditions", changes: { restWeekdays: [] },
    });
    assert.deepEqual(oneChange.consultation.adopted, { availableSecondsPerDay: 1200, deadlineDate: "2026-12-23",
      restWeekdays: [], maxItemsPerDay: 1, dateOverrides: [{ date: "2026-12-12", totalSeconds: 900 }] });
    const unsupported = await turn("30분 뒤에 알려줘.", {
      action: "propose", changes: { availableSecondsPerDay: 1800 },
    });
    assert.match(unsupported.consultation.question, /몇 분/);
    assert.equal(saved.length, 1);
    toolArguments = { action: "propose" };
    const restarted = await send({ messages: [{ role: "user", content: "그렇게 계획을 짜줘" }], consultation: { selection } });
    assert.equal(restarted.statusCode, 200);
    assert.match(restarted.json().consultation.question, /몇 분/);
    assert.equal(saved.length, 1);
  } finally {
    globalThis.Date = originalDate;
    await app.close();
  }
});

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
      if (++attempts === 1) return call(tool, { requestKind: "one-time-local", ...scenario.args });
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
        if (scenario.corrected !== undefined) return call(tool, { requestKind: "one-time-local", delayMinutes: scenario.corrected });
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

test("알림 도구는 지원되지 않는 의도에 분 값이 있어도 카드를 내지 않고 같은 턴의 재해석도 차단한다", async () => {
  const f = fixture();
  const tool = "suggest_local_reminder";
  const session = () => createSourcePlanToolSession(f.source.ownerStudentId, {} as PlanService, f.candidates, undefined, true);
  for (const [content, requestKind] of [
    ["매일 1분 뒤에 알림을 반복해 줘.", "unsupported"],
    ["1분 뒤에 서버 알림을 보내 줘.", "unsupported"],
    ["다른 학생의 기기에 1분 뒤에 알려줘.", "unsupported"],
    ["이 기기의 한 번 알림이 뭔데?", "alternative-only"],
    ["1분 뒤에는 알려주지 마. 앞서 부탁한 것도 취소해 줘.", "declined-or-cancelled"],
    ["응, 좋아.", "unclear"],
  ] as const) {
    let attempts = 0;
    const chat = createChatService({ config, fetch: async (_url, request) => {
      const body = JSON.parse(request!.body as string);
      if (++attempts === 1) {
        assert.match(body.messages[0].content, /반복·서버 발송·다른 사람 또는 다른 기기/);
        assert.match(body.messages[0].content, /부정·거부·취소/);
        const definition = body.tools.find((entry: { function: { name: string } }) => entry.function.name === tool).function;
        assert.deepEqual(definition.parameters.properties.requestKind.enum, ["one-time-local", "accepted-local-alternative"]);
        assert.deepEqual(definition.parameters.required, ["requestKind", "delayMinutes"]);
        assert.doesNotMatch(definition.description, /alternative-only|declined-or-cancelled|unsupported|unclear/);
        return call(tool, { requestKind, delayMinutes: 1 });
      }
      const rejected = JSON.parse(body.messages.at(-1).content);
      assert.equal(rejected.kind, "not-applicable"); assert.equal(rejected.scheduled, false);
      return attempts === 2 ? call(tool, { requestKind: "one-time-local", delayMinutes: 1 }) : stopped();
    } });
    const result = await chat.complete([{ role: "user", content }], session());
    assert.equal(attempts, 3); assert.deepEqual(result.proposalCards, []); assert.equal(result.stateChanged, false);
    assert.deepEqual(result.toolResults, Array.from({ length: 2 }, () => ({ tool, kind: "not-applicable", stateChanged: false })));
  }
  const direct = { requestKind: "one-time-local", delayMinutes: 30 };
  const accepted = { requestKind: "accepted-local-alternative", delayMinutes: 30 };
  for (const args of [direct, accepted]) {
    const next = session();
    const result = await next.execute(tool, args);
    assert.deepEqual(result.result, { tool, kind: "local-reminder", delayMinutes: 30 });
    assert.equal((await next.execute(tool, args)).result.kind, "not-applicable");
  }
  await assert.rejects(session().execute(tool, { delayMinutes: 1 }), { code: "INVALID_TOOL_ARGUMENTS" });
  await assert.rejects(session().execute(tool, { requestKind: "accepted-local-alternative" }), { code: "INVALID_TOOL_ARGUMENTS" });
  const alternative = createChatService({ config, fetch: async (_url, request) => {
    const body = JSON.parse(request!.body as string);
    return body.messages.at(-1).role === "user" ? call(tool, accepted) : stopped();
  } });
  const newTurn = await alternative.complete([
    { role: "user", content: "매일 서버에서 알림을 보내줘." },
    { role: "assistant", content: "서버 반복 알림은 지원하지 않아요. 이 기기에서 한 번 알리는 것은 가능해요." },
    { role: "user", content: "그럼 이 기기에서 30분 뒤에 한 번만 알려줘." },
  ], session());
  assert.deepEqual(newTurn.toolResults, [{ tool, kind: "local-reminder", delayMinutes: 30 }]);
});

test("명확한 일회 알림은 모호한 계획 조회 시도와 분리해 카드만 제안한다", async () => {
  const f = fixture();
  const service = { async read() { assert.fail("근거가 없는 조회는 실행하면 안 됩니다."); },
    async rebalance() { assert.fail("모호한 계획은 제안하면 안 됩니다."); } } as unknown as PlanService;
  const session = createSourcePlanToolSession(f.source.ownerStudentId, service, f.candidates, undefined, true);
  const reminder = { requestKind: "one-time-local", delayMinutes: 30 };
  const invocation = (name: string, args: object) => ({ id: name, type: "function", function: { name, arguments: JSON.stringify(args) } });
  let attempts = 0;
  const chat = createChatService({ config, fetch: async (_url, request) => {
    const body = JSON.parse(request!.body as string);
    if (++attempts === 1) {
      assert.match(body.messages[0].content, /명확한 일회 알림과 모호한 계획 변경.*알림만 제안/);
      return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [
        invocation("read_current_plan", {}), invocation("suggest_local_reminder", reminder),
      ] } }] });
    }
    if (attempts === 2) {
      assert.equal(JSON.parse(body.messages.at(-2).content).kind, "not-applicable");
      assert.equal(JSON.parse(body.messages.at(-1).content).kind, "local-confirmation-required");
      return call("read_current_plan", { reason: { kind: "explicit-plan-read", view: "plan" } });
    }
    assert.equal(JSON.parse(body.messages.at(-1).content).kind, "not-applicable");
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "30분 뒤 알림은 버튼으로 확인해 주세요. 공부 시간은 언제, 몇 분으로 바꿀까요?" } }] });
  } });
  const result = await chat.complete([{ role: "user", content: "30분 뒤 알려주고 공부 시간도 좀 바꿔줘." }], session);
  assert.equal(attempts, 3);
  const rejectedRead = { tool: "read_current_plan", kind: "not-applicable", stateChanged: false };
  assert.deepEqual(result.toolResults, [rejectedRead, { tool: "suggest_local_reminder", kind: "local-reminder", delayMinutes: 30 }, rejectedRead]);
  assert.deepEqual(result.proposalCards, []); assert.equal(result.stateChanged, false);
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
        return call("recommend_learning_sources", { query: " 수동 제공처 ", access: { kind: "explicit-source-read", userRequest: "후보를 보여줘" } });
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

test("신규 조건 근거는 확인된 상대 기한과 수락한 하루 시간만 정규화 값과 대조한다", () => {
  for (const [today, deadlineEvidence, deadlineDate] of [
    ["2027-01-04", "2주 안에", "2027-01-18"],
    ["2028-02-01", "이번 달 말까지", "2028-02-29"],
  ]) {
    const messages = [{ role: "user" as const, content: `${deadlineEvidence} 끝내고 싶어. 하루 10분 말고 하루 30분씩 공부할게.` }];
    const input = { deadlineDate, deadlineEvidence, availableSecondsPerDay: 1800, dailyTimeEvidence: "하루 30분씩" };
    assert.deepEqual(missingCreatePlanEvidence(input, messages, today), []);
    assert.deepEqual(missingCreatePlanEvidence({ ...input, deadlineDate: today }, messages, today), ["deadlineDate"]);
    assert.deepEqual(missingCreatePlanEvidence({ ...input, availableSecondsPerDay: 600, dailyTimeEvidence: "하루 10분" }, messages, today), ["availableSecondsPerDay"]);
  }
});

test("공통 대화는 최초 계획의 마감일과 하루 시간을 학생이 정하기 전 원본 조회와 제안 저장을 차단한다", async (t) => {
  const initialPlan = { startDate: "2027-01-04", deadlineDate: "2027-01-04", availableSecondsPerDay: 1800 };
  const cases = [
    {
      name: "시작일 인용으로 마감일 추측", field: "deadlineDate", question: "언제까지 마치고 싶으세요?",
      messages: [{ role: "user", content: "이 목록은 2027년 1월 4일부터 시작할게." }, { role: "assistant", content: "하루에 얼마씩 진행할까요?" },
        { role: "user", content: "하루 30분 잡고 계획을 만들어줘. 주말에는 쉴게." }],
      tool: (selection: unknown) => call("propose_create_plan", { ...initialPlan, sourceSelections: [selection],
        deadlineEvidence: "2027년 1월 4일", dailyTimeEvidence: "하루 30분" }),
    },
    {
      name: "하루 시간이 정해지기 전 원본 우회 조회", field: "availableSecondsPerDay", question: "하루에 몇 분 공부할 수 있나요?",
      messages: [{ role: "user", content: "2027년 1월 12일까지 끝내는 계획을 만들어줘. 하루 공부시간은 아직 못 정했어." }],
      tool: (selection: unknown) => call("get_learning_source", { selection, access: { kind: "create-plan", availableSecondsPerDay: 1800,
        deadlineDate: "2027-01-12", deadlineEvidence: "2027년 1월 12일까지", dailyTimeEvidence: "하루 공부시간은 아직 못 정했어" } }),
    },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const f = fixture();
    const selection = { kind: "user", sourceId: f.source.sourceId, versionId: f.source.versionId };
    let attempts = 0;
    const forbidden = () => assert.fail("조건 확인 전 원본 조회·계획 조회·제안 저장이 실행되면 안 됩니다.");
    const chat = createChatService({ config, fetch: async (_url, request) => {
      if (++attempts === 1) return scenario.tool(selection);
      assert.equal(attempts, 2);
      const result = JSON.parse(JSON.parse(request!.body as string).messages.at(-1).content);
      assert.equal(result.kind, "needs-clarification");
      assert.equal(result.code, "CREATE_CONDITIONS_UNCONFIRMED");
      assert.deepEqual(result.missingFields, [scenario.field]);
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: scenario.question } }] });
    } });
    const app = buildApp({ chatService: chat, courseCatalogRepository: f.catalog,
      learningSourceRepository: { ...f.sources, async listOwned() { return forbidden(); }, async getOwnedVersion() { return forbidden(); } },
      learningPlanRepository: { readPlan: forbidden, readBasis: forbidden, saveProposal: forbidden } as unknown as LearningPlanRepository,
      learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
    try {
      const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: f.source.ownerStudentId } })).json().bindingToken;
      const response = await app.inject({ method: "POST", url: "/api/source-learning-plans/messages", payload: { bindingToken, messages: scenario.messages } });
      assert.equal(response.statusCode, 200);
      assert.equal(attempts, 2);
      const body = response.json();
      assert.equal(body.message.content, scenario.question);
      assert.deepEqual(body.proposalCards, []);
      assert.equal(body.stateChanged, false);
      assert.equal(body.toolResults[0].kind, "needs-clarification");
    } finally { await app.close(); }
  });
});

test("공통 대화는 명시한 마감일과 하루 시간으로 최초 계획 제안 한 건을 만든다", async () => {
  const f = fixture();
  const selection = { kind: "user", sourceId: f.source.sourceId, versionId: f.source.versionId };
  const conditions = { startDate: "2027-01-04", deadlineDate: "2027-01-05", availableSecondsPerDay: 1800 };
  const messages = [{ role: "user", content: "이 목록을 2027년 1월 4일부터 2027년 1월 5일까지 하루 30분씩 공부하는 계획을 만들어줘." }];
  let saved = 0, attempts = 0;
  const repository: Partial<LearningPlanRepository> = {
    async readBasis(input) {
      assert.equal(input.studentId, f.source.ownerStudentId);
      assert.deepEqual(input.sourceSelections, [selection]);
      return { plan: null, version: null, sourceSnapshots: [f.source], catalogSnapshot: [],
        basis: { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, catalogHash: learningPlanSourceHash([f.source], []) },
        progress: [], dailyUsage: [], historicalItems: [], completions: [] };
    },
    async saveProposal(input) {
      saved++;
      assert.equal(input.kind, "create");
      assert.deepEqual(input.candidate.conditions, { ...conditions, dateOverrides: [] });
      return { proposalId: "proposal", targetPlanId: "plan", studentId: input.studentId, expectedBasis: input.expectedBasis,
        createdAt: "2027-01-04T00:00:00.000Z", expiresAt: "2027-01-04T00:30:00.000Z" };
    },
    async confirmProposal() { assert.fail("모델 도구에서 제안을 확정하면 안 됩니다."); },
  };
  const chat = createChatService({ config, fetch: async () => ++attempts === 1
    ? call("propose_create_plan", { ...conditions, sourceSelections: [selection], deadlineEvidence: "2027년 1월 5일까지", dailyTimeEvidence: "하루 30분씩" })
    : stopped() });
  const app = buildApp({ chatService: chat, courseCatalogRepository: f.catalog, learningSourceRepository: f.sources, learningPlanRepository: repository as LearningPlanRepository,
    learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists() {} } });
  try {
    const bindingToken = (await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: f.source.ownerStudentId } })).json().bindingToken;
    const response = await app.inject({ method: "POST", url: "/api/source-learning-plans/messages", payload: { bindingToken, messages } });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(saved, 1);
    assert.equal(attempts, 2);
    assert.equal(body.proposalCards.length, 1);
    assert.equal(body.stateChanged, false);
    assert.deepEqual(body.toolResults, [{ tool: "propose_create_plan", kind: "proposed" }]);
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
    if (++count === 1) return call("propose_create_plan", { ...args, deadlineEvidence: "마감일은 2026년 11월 9일", dailyTimeEvidence: "하루 10분" });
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
    const response = await app.inject({ method: "POST", url: "/api/source-learning-plans/messages", payload: { bindingToken,
      messages: [{ role: "user", content: "시작일과 마감일은 2026년 11월 9일, 하루 10분으로 등록 목록의 계획을 만들어주세요." }] } });
    assert.equal(response.statusCode, 200); assert.equal(count, 2);
    const body = response.json(); assert.equal(body.stateChanged, false); assert.deepEqual(body.proposalCards, []);
    assert.deepEqual(body.toolResults, [{ tool: "propose_create_plan", kind: outcome.kind, code: outcome.code, message: outcome.message, alternatives: outcome.alternatives }]);
  } finally { await app.close(); }
});

test("상담 HTTP는 동시·오래된 요청을 모델 전에 차단하고 실패한 견적을 이전 표시안 위에 쓰지 않는다", { timeout: 15000 }, async () => {
  const student = "consultation-route-student";
  const selection = { kind: "user", sourceId: randomUUID(), versionId: randomUUID() } as const;
  const other = { ...selection, versionId: randomUUID() };
  const source = createMetadataSourceFixture({ ownerStudentId: student, ...selection, title: "합성 학습 목록", subjectCode: "수학",
    source: { providerId: null, providerName: null, externalId: null },
    items: [{ itemId: randomUUID(), sequence: 1, title: "합성 강의", durationSeconds: 2400,
      source: { providerId: null, providerName: null, externalId: null } }] });
  const sources: LearningSourceRepository = {
    async getOwnedVersion(query) {
      if (query.studentId !== student || query.sourceId !== selection.sourceId) return;
      if (query.versionId === selection.versionId) return source;
      if (query.versionId === other.versionId) return { ...source, versionId: other.versionId };
    },
    async listOwned() { return [source]; },
    async register() { assert.fail("이 검사에서 목록을 쓰지 않습니다."); },
  };
  let reads = 0;
  const repository = {
    async readBasis() {
      reads++;
      return { plan: null, version: null, catalogSnapshot: [], sourceSnapshots: [source], progress: [], completions: [],
        historicalItems: [], dailyUsage: [], basis: { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0,
          catalogHash: learningPlanSourceHash([source], []) } };
    },
    async saveProposal() { assert.fail("견적 중 제안을 저장하지 않습니다."); },
    async confirmProposal() { assert.fail("상담으로 계획을 확정하지 않습니다."); },
  } as unknown as LearningPlanRepository;
  let pauseProvider: (() => void) | undefined;
  let enteredProvider!: () => void;
  const entered = new Promise<void>(resolve => { enteredProvider = resolve; });
  let calls = 0;
  let providerFailure = false;
  const chatService = createChatService({
    config: () => ({ apiKey: "fixture", model: "fixture", baseUrl: "https://example.invalid" }),
    fetch: async (_url, init) => {
      calls++;
      const sent = JSON.parse(String(init?.body));
      assert.ok(!String(init?.body).includes(selection.versionId));
      if (sent.messages.at(-1).role === "tool") {
        return providerFailure ? new Response(null, { status: 503 }) :
          Response.json({ choices: [{ finish_reason: "stop", message: { content: "기간을 계산했어요." } }] });
      }
      if (calls === 1) await new Promise<void>(resolve => { pauseProvider = resolve; enteredProvider(); });
      return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{
        type: "function", id: "fixture", function: { name: "consult_learning_plan", arguments: JSON.stringify({
          action: "estimate", changes: { availableSecondsPerDay: providerFailure ? 1800 : 1200 },
        }) },
      }] } }] });
    },
  });
  const app = buildApp({ learningPlanRepository: repository, learningSourceRepository: sources, chatService,
    learningPlanStudentDirectory: { async assertStudentExists() {}, async listStudentTargets() { return []; } } });
  const id = randomUUID();
  try {
    async function bind(studentId: string) {
      const response = await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId } });
      assert.equal(response.statusCode, 200);
      return response.json().bindingToken;
    }
    const bindingToken = await bind(student);
    const otherToken = await bind("memo-route-other");
    async function send(path: string, payload: object, expected: number) {
      const response = await app.inject({ method: "POST", url: "/api/source-learning-plans/" + path, payload: { bindingToken, ...payload } });
      assert.equal(response.statusCode, expected, response.body);
      assert.equal(response.headers["cache-control"], "no-store");
      return response.json();
    }
    const turn = (revision: number, content: string) => ({ consultation: { selection, id, revision }, messages: [{ role: "user", content }] });
    const resume = { selection, id };
    const pending = send("messages", turn(0, "하루 20분씩 들으면 며칠 걸려요?"), 200);
    await entered;
    try {
      const busy = await send("messages", turn(0, "하루 30분씩 들으면 며칠 걸려요?"), 409);
      assert.equal(busy.code, "CONSULTATION_BUSY");
      assert.equal(calls, 1);
    } finally { pauseProvider?.(); }
    const first = await pending;
    assert.equal(first.consultation.revision, 1);
    assert.equal(first.consultation.displayed.length, 1);
    assert.equal(first.consultation.displayed[0].estimate.conditions.availableSecondsPerDay, 1200);
    assert.equal(reads, 1);
    assert.equal(calls, 2);

    const stale = await send("messages", turn(0, "하루 30분으로 바꿔줘요."), 409);
    assert.equal(stale.code, "CONSULTATION_STALE");
    await send("consultations/resume", { ...resume, selection: other }, 409);
    await send("consultations/resume", { ...resume, bindingToken: otherToken }, 404);
    await send("consultations/resume", { ...resume, id: randomUUID() }, 404);
    assert.equal(calls, 2);

    providerFailure = true;
    await send("messages", turn(1, "하루 30분씩 들으면 며칠 걸려요?"), 502);
    const recovered = await send("consultations/resume", resume, 200);
    assert.equal(recovered.consultation.revision, 1);
    assert.deepEqual(recovered.consultation.displayed, first.consultation.displayed);
    assert.deepEqual(recovered.consultation.conditions, first.consultation.conditions);
    assert.equal(reads, 2);
    assert.equal(calls, 4);
  } finally { pauseProvider?.(); await app.close(); }
});
