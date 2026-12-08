import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { consultationMemo, createPlanConsultations, emptyConsultationState, validatedConsultationState,
  type ConsultationState } from "../src/llm-chat/plan-consultation.js";
import type { PlanService } from "../src/llm-chat/learning-plan-tools.js";
import { createProposalGate } from "../src/llm-chat/tool-input-error.js";

const consult = "consult_learning_plan";
function fixture() {
  const selection = { kind: "user" as const, sourceId: randomUUID(), versionId: randomUUID() };
  const writes: number[] = [];
  const alternateWrites: string[] = [];
  const service = {
    async create(input: { availableSecondsPerDay: number }) {
      writes.push(input.availableSecondsPerDay);
      return { kind: "proposed", candidate: { conditions: input }, warnings: [] };
    },
    async estimate(input: { availableSecondsPerDay: number }) {
      return { kind: "estimated", conditions: { startDate: "2026-12-09", availableSecondsPerDay: input.availableSecondsPerDay, dateOverrides: [] }, completionDate: "2026-12-15",
        studyDayCount: 3, calendarDayCount: 7, totalDurationSeconds: 3600, assignments: [], warnings: [] };
    },
  } as unknown as PlanService;
  const legacy = { async execute(name: string) {
    alternateWrites.push(name); return { result: { tool: name, kind: "proposed" }, modelResult: { kind: "proposed" } };
  } };
  const initial = emptyConsultationState();
  initial.conditions = { availableSecondsPerDay: { value: 1200, turn: 1, status: "adopted" },
    deadlineDate: { value: "2027-01-31", turn: 1, status: "adopted" } };
  return { initial, writes, alternateWrites, selection, service, legacy, openTurn(text: string, state?: ConsultationState, revision = 1) {
    // 매 턴 새 인스턴스: 연결 복구는 직전 프로세스 상태를 재사용하지 않는다.
    return createPlanConsultations()("student", { selection }, [{ role: "user", content: text }], service, legacy, createProposalGate(), state, revision);
  } };
}

test("기존 도구 원장의 기간 인수를 받더라도 명시한 시작일과 마감일 역전을 확인한다", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-09T03:00:00Z") });
  const f = fixture();
  const turn = f.openTurn("다음 월요일부터 시작해서 이번 금요일까지 끝낼래", f.initial);
  const input = { action: "estimate", changes: { deadline: { mode: "within", days: 5 } } };
  turn.session.validate?.(consult, input);
  const result = await turn.session.execute(consult, input);
  assert.equal(result.result.kind, "needs-clarification");
  assert.match(turn.finish().question ?? "", /2026-12-14.*2026-12-11/u);
  assert.deepEqual(turn.finish().state.conditions, f.initial.conditions);
  assert.equal(turn.finish().estimate, undefined);
  assert.deepEqual(f.writes, []);
});

test("반 시간과 한 시간의 비교 순서를 보존하고 지시어로 안을 추정하지 않는다", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-09T03:00:00Z") });
  const f = fixture();
  const original = f.openTurn("매일 반 시간씩 할 때와 한 시간씩 할 때를 나란히 보여줄래?", f.initial);
  const compare = "compare_learning_plan_options";
  const options = { alternatives: [
    { changes: { availableSecondsPerDay: 1800 } }, { changes: { availableSecondsPerDay: 3600 } },
  ] };
  original.session.validate?.(compare, options);
  assert.throws(() => original.session.validate?.(compare, { alternatives: [{ studyTimes: [] }, options.alternatives[1]] }));
  assert.throws(() => original.session.validate?.(consult, { action: "record-conditions", withdrawUnresolved: {} }));
  assert.equal((await original.session.execute(compare, options)).result.kind, "compared");
  const memo = validatedConsultationState(JSON.parse(JSON.stringify(original.finish().state)));
  assert.deepEqual(memo.displayed.map(item => item.estimate.conditions.availableSecondsPerDay), [1800, 3600]);
  assert.deepEqual(memo.conditions, f.initial.conditions);
  const deictic = "그쪽이 낫겠다. 그걸로.";
  const result = await f.openTurn(deictic, memo, 2).session.execute(consult, { action: "propose", basis: "displayed-second" });
  assert.equal(result.result.field, "displayedChoice");
  const repeated = await f.openTurn(deictic, memo, 2).session.execute(compare, options);
  assert.equal(repeated.result.field, "displayedChoice");
  const resumed = f.openTurn(deictic, memo, 2);
  assert.equal((await resumed.answerLatest())?.result.field, "displayedChoice");
  assert.equal(resumed.finish().state.comparison?.selectedOptionId, undefined);
  assert.deepEqual(f.writes, []);

  const explicit = f.openTurn("두 번째 안으로 짜줘", memo, 2);
  assert.equal((await explicit.session.execute(consult, { action: "propose", basis: "displayed-second" })).result.kind, "proposed");
  assert.deepEqual(f.writes, [3600]);
});

test("실험 저장물은 폐기한 키만 읽을 때 무시하고 기존 메모 계약은 엄격히 검증한다", () => {
  const { initial } = fixture();
  const recentRequest = { id: randomUUID(), baseRevision: 4, fingerprint: "f".repeat(64) };
  const memo = { ...initial, lastRequest: recentRequest };
  const stored = { ...memo, unresolved: [{ scope: "discussion", field: "availableSecondsPerDay", turn: 3 }] };
  const read = validatedConsultationState(stored);
  assert.deepEqual(read, memo);
  assert.equal(stored.unresolved.length, 1);
  assert.equal("unresolved" in consultationMemo(read), false);
  assert.throws(() => validatedConsultationState({ ...stored, extra: true }));
  assert.throws(() => validatedConsultationState({ ...stored, conditions: { extra: true } }));
});

test("견적 시간 부족만 표시 수치를 추가하고 생성 실패는 기존 도구 계약을 유지한다", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-09T03:00:00Z") });
  const f = fixture();
  const outcome = { kind: "not-plannable", code: "INSUFFICIENT_CAPACITY", message: "시간 부족",
    unassigned: [{ remainingSeconds: 1800 }, { remainingSeconds: 1800 }], shortageSeconds: 2400,
    alternatives: [{ kind: "extend-deadline", deadlineDate: "2027-02-01" }] };
  Object.assign(f.service, { estimate: async () => outcome, create: async () => outcome });
  for (const action of ["estimate", "propose"] as const) {
    const turn = f.openTurn(action === "estimate" ? "오늘 안에 전부 끝내고 나면 좋겠어. 어디까지 가능할까?" : "그렇게 계획을 짜줘", f.initial);
    const input = action === "estimate" ? { action, changes: { deadline: { mode: "within", days: 1 } } } : { action };
    turn.session.validate?.(consult, input);
    const execution = await turn.session.execute(consult, input);
    assert.deepEqual(execution.modelResult, outcome);
    assert.equal("studyFacts" in execution.result, false);
    assert.deepEqual(execution.studyFacts, action === "estimate" ? { kind: "capacity", reason: outcome.code,
      remainingSeconds: 3600, availableSeconds: 1200, minimumAdditionalSeconds: 2400, deadlineAlternative: "2027-02-01" } : undefined);
    assert.equal(execution.card, undefined);
  }
});
