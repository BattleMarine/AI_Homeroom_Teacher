import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { createChatService, ChatError } from "../src/llm-chat/llm-chat.js";
import { createSourcePlanToolSession } from "../src/llm-chat/source-plan-tools.js";
import { createPlanToolSession, matches, type PlanService, type Schema } from "../src/llm-chat/learning-plan-tools.js";
import { createProposalGate, toolSchemaIssues } from "../src/llm-chat/tool-input-error.js";
import { createPlanConsultations } from "../src/llm-chat/plan-consultation.js";
import { LearningPlanInputError, seoulToday } from "../src/learning-plan/learning-plan.calendar.js";
import { registerSourceAssistantRoutes } from "../src/llm-chat/source-assistant.routes.js";
import { createStudentBinding } from "../src/llm-chat/student-binding.js";
import { presentTodayTime, readIndependentTodayAnswer } from "../src/llm-chat/today-time-presentation.js";
import { LearningPlanRepositoryError, type LearningPlanRepository, type LearningPlanSaveProposalInput, type LearningPlanSourceSelection } from "../src/learning-plan/learning-plan.repository.js";
import { createLearningPlanService } from "../src/learning-plan/learning-plan.service.js";
import { learningPlanCatalogHash } from "../src/learning-plan/learning-plan.catalog-basis.js";
import type { CourseCatalog, CourseCatalogRepository } from "../src/course-catalog/course-catalog.types.js";
import type { LearningSourceCandidates } from "../src/learning-source/learning-source.candidates.js";
import { markProposalSaveEntry } from "../src/learning-plan/learning-plan.proposal-boundary.js";

const configuration = () => ({ apiKey: "test-only", model: "test-only", baseUrl: "https://example.invalid" });
const stop = () => Response.json({ choices: [{ finish_reason: "stop", message: { content: "조건을 확인해주세요." } }] });
const tool = (args: unknown, name = "propose_rebalance_plan", id = "call") => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const calls = (...toolCalls: unknown[]) => Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: toolCalls } }] });
const old = [{ kind: "catalog" as const, courseId: "math-course", subjectCode: "math" }];
function sourceFixture(onRebalance?: (input: any) => Promise<any>) {
  let reads = 0; const received: any[] = [];
  const service = { async read() { reads++; return { plan: { planId: "plan" }, basis: { planRevision: 1 }, version: { candidate: {
    catalogSnapshot: old.map(({ courseId, subjectCode }) => ({ subjectCode, catalog: { course: { id: courseId } } })), sourceSnapshots: [],
    conditions: { availableSecondsPerDay: 1200 },
  } } }; }, async rebalance(input: any) { received.push(input); return onRebalance ? onRebalance(input) : { kind: "not-plannable" }; } } as unknown as PlanService;
  return { service, received, get reads() { return reads; }, session: createSourcePlanToolSession("student", service, {} as LearningSourceCandidates),
    legacySession: createPlanToolSession("student", service, {} as CourseCatalogRepository) };
}

test("재편성은 자연어로 도구의 평소 인자를 덮지 않고 실제 당일 인자로 설명한다", async () => {
  const date = seoulToday();
  const f = sourceFixture(async () => ({ kind: "proposed", diff: {}, warnings: [], candidate: {
    normalizedDays: [{ date, capacitySeconds: 1500 }], assignments: [], conditions: { availableSecondsPerDay: 1200 },
    progressSnapshot: { dailyUsage: [{ studyDate: date, spentSeconds: 600 }] },
  } }));
  const sessionFor = (content: string) => createSourcePlanToolSession("student", f.service, {} as LearningSourceCandidates,
    undefined, false, [{ role: "user", content }]);
  const usual = await sessionFor("오늘 쓰는 시간은 그대로 두고 앞으로 평소 하루 한도를 24분으로 바꿔줘.")
    .execute("propose_rebalance_plan", { selectionMode: "keep", availableSecondsPerDay: 1440, preserveToday: true });
  assert.deepEqual(f.received[0], { availableSecondsPerDay: 1440, preserveToday: true, studentId: "student", planId: "plan",
    expectedBasis: { planRevision: 1 }, sourceSelections: old });
  assert.equal(usual.todayTimeDisplay, undefined);
  assert.equal(Object.hasOwn(usual.modelResult as object, "todayBudget"), false);

  const todayChange = await sessionFor("오늘 총 24분으로 맞춰줘.")
    .execute("propose_rebalance_plan", { selectionMode: "keep", todayTime: { mode: "additional", seconds: 900 } });
  assert.deepEqual(f.received[1].todayTime, { mode: "additional", seconds: 900 });
  assert.deepEqual((todayChange.modelResult as { todayBudget: unknown }).todayBudget,
    { mode: "additional", seconds: 900, totalSeconds: 1500, spentSeconds: 600, remainingSeconds: 900 });
});

test("첨부 상담은 도구의 명시 조건을 가진 호출을 당일 재편성으로 우회하지 않는다", async () => {
  const f = sourceFixture();
  const selection = { kind: "user" as const, sourceId: "source", versionId: "version" };
  const messages = [{ role: "user" as const, content: "오늘은 총 15분으로 바꿔줘." }];
  const start = () => createPlanConsultations()("student", { selection }, messages, f.service, f.session, createProposalGate());
  const explicit = await start().session.execute("consult_learning_plan", { action: "record-conditions", changes: { availableSecondsPerDay: 900 } });
  assert.equal(explicit.result.tool, "consult_learning_plan");
  assert.equal(f.received.length, 0);
  const fallback = await start().session.execute("consult_learning_plan", { action: "propose" });
  assert.equal(fallback.result.tool, "propose_rebalance_plan");
  assert.deepEqual(f.received[0].todayTime, { mode: "total", seconds: 900 });
});

test("오늘 조정 후 기존 도구 결과를 유지하고 서버 요약과 별도 개념 답변을 분리한다", async t => {
  const date = seoulToday();
  const advice = "BFS는 가까운 정점부터 탐색해요. 다음 층으로 넘어가기 전에 현재 층을 탐색합니다.";
  const request = "BFS를 설명", timeRequest = "오늘 공부는 총 오 분으로 맞춰줘.";
  const raw = JSON.stringify({ independentAnswer: { timeRequest, request, content: advice } });
  let final = raw;
  const f = sourceFixture(async () => ({ kind: "proposed", proposalId: "proposal", diff: {}, warnings: [], candidate: {
    normalizedDays: [{ date, capacitySeconds: 300 }], assignments: [], conditions: { availableSecondsPerDay: 1200 },
    progressSnapshot: { dailyUsage: [{ studyDate: date, spentSeconds: 600 }] },
  } }));
  const inputs: any[] = [];
  const chat = createChatService({ config: configuration, fetch: async (_url, request) => {
    inputs.push(JSON.parse(String(request?.body)));
    return inputs.length === 1 || inputs.length === 4 ? calls(tool({ selectionMode: "keep", todayTime: { mode: "total", seconds: 300 } }))
      : Response.json({ choices: [{ finish_reason: "stop", message: { content: final } }] });
  } });
  const binding = createStudentBinding();
  const app = Fastify();
  t.after(() => app.close());
  registerSourceAssistantRoutes(app, { binding, directory: { async assertStudentExists() {}, async listStudentTargets() { return []; } },
    service: f.service, candidates: {} as LearningSourceCandidates, chat });
  const { bindingToken } = binding.issue("student");
  const messages = [{ role: "user", content: `${request}하고 ${timeRequest}` }];
  const response = await app.inject({ method: "POST", url: "/api/source-learning-plans/messages", payload: { bindingToken, messages } });
  assert.equal(response.statusCode, 200, response.body);
  const body = response.json();
  const summary = "오늘 이미 기록된 수강 시간은 10분입니다. 요청한 오늘 총한도는 5분입니다. 이미 요청한 총한도를 넘었으며, 실제 수강 기록은 그대로 유지됩니다. 앞으로 남은 가용 시간은 0분이고, 이 제안에서 오늘 새로 배정한 시간은 0분입니다. 평소 공부 시간 한도는 유지됩니다. 아직 확정되지 않은 제안입니다.";
  assert.deepEqual(body.message, { role: "assistant", content: `${summary}\n\n${advice}` });
  assert.deepEqual(body.todayTimePresentation, { date, mode: "total", requestedSeconds: 300, spentSeconds: 600,
    totalLimitSeconds: 300, availableSeconds: 0, assignedSeconds: 0, usualLimitPreserved: true,
    content: summary, independentAnswer: advice });
  assert.equal(body.proposalCards.length, 1);
  assert.equal(body.stateChanged, false);
  assert.deepEqual(f.received, [{ expectedBasis: { planRevision: 1 }, planId: "plan", studentId: "student", sourceSelections: old,
    todayTime: { mode: "total", seconds: 300 } }]);
  assert.equal(inputs.length, 2);
  assert.doesNotMatch(inputs[0].messages[0].content, /independentAnswer/);
  assert.match(inputs[1].messages[0].content, /independentAnswer/);
  assert.deepEqual(inputs[1].tools, inputs[0].tools);
  assert.equal(inputs[1].messages.at(-1).role, "tool");
  assert.equal(JSON.parse(inputs[1].messages.at(-1).content).kind, "proposed");
  final = "DFS는 깊이 우선 탐색이에요.";
  const next = await app.inject({ method: "POST", url: "/api/source-learning-plans/messages", payload: {
    bindingToken, messages: [...messages, body.message, { role: "user", content: "DFS도 설명해줘." }],
  } });
  assert.equal(next.statusCode, 200, next.body);
  assert.equal(Object.hasOwn(next.json(), "todayTimePresentation"), false);
  assert.deepEqual(inputs[2].messages.at(-2), body.message);
  assert.doesNotMatch(inputs[2].messages[0].content, /independentAnswer/);

  final = "실제 기록까지 모두 5분으로 줄어들어요.";
  const pure = await app.inject({ method: "POST", url: "/api/source-learning-plans/messages", payload: {
    bindingToken, messages: [{ role: "user", content: timeRequest }],
  } });
  assert.equal(pure.statusCode, 200, pure.body);
  assert.deepEqual(pure.json().message, { role: "assistant", content: summary });
  assert.equal(Object.hasOwn(pure.json().todayTimePresentation, "independentAnswer"), false);
  assert.equal(pure.json().proposalCards.length, 1);
  assert.equal(f.received.length, 2);
});

test("추가 요청 표시에서 가용 시간과 실제 배정을 구분한다", () => {
  const { content } = presentTodayTime({
    date: "2026-12-08", mode: "additional", requestedSeconds: 1200, spentSeconds: 600,
    totalLimitSeconds: 1800, availableSeconds: 1200, assignedSeconds: 0, usualLimitPreserved: false,
  });
  assert.doesNotMatch(content, /평소 공부 시간 한도는 유지/);
  assert.match(content, /기록된 수강 시간은 10분.*요청한 추가 시간은 20분, 제안의 오늘 총한도는 30분/);
  assert.match(content, /남은 가용 시간은 20분.*새로 배정한 시간은 0분.*아직 확정되지 않은/);
});

test("오늘 조정 원문을 절 단위로 고치지 않고 분리된 개념 답변만 읽는다", () => {
  const request = "그래프에서 거리란 뭔지도 알려줘", timeRequest = "수강 시간은 이번 하루만 줄여줘";
  const latest = `${timeRequest}, ${request}.`;
  const advice = "거리의 가중치는 1분이나 2분도 될 수 있어요. 요점은 선택한 경로의 비용 합입니다.";
  const independentAnswer = { request, timeRequest, content: advice };
  assert.equal(readIndependentTodayAnswer(JSON.stringify({ independentAnswer }), latest), advice);
  assert.equal(readIndependentTodayAnswer(JSON.stringify({ independentAnswer }), `${timeRequest}\n\n첨부한 내 등록 목록:${request}`), undefined);
  for (const reply of ["실제 기록까지 모두 5분으로 줄어들어요.",
    "오늘 학습 시간은 5분으로 줄였고 BFS는 가까운 정점부터 탐색해요.", "오늘부터 하루 20분씩 하는 것으로 반영했어요.",
    JSON.stringify({ independentAnswer: null }), JSON.stringify({ independentAnswer: { ...independentAnswer, request: "다른 질문" } }),
    JSON.stringify({ independentAnswer: { ...independentAnswer, request: timeRequest } }),
    JSON.stringify({ independentAnswer, status: "확정" })]) {
    assert.equal(readIndependentTodayAnswer(reply, latest), undefined);
  }
});

test("날짜 일부 갱신은 삭제가 포함된 diff와 후보의 실제 배정 초를 구분해 설명에 전달한다", async () => {
  const date = "2027-01-10";
  const f = sourceFixture(async () => ({ kind: "proposed", diff: { affectedDates: [date, "2027-01-11"] }, warnings: [], candidate: {
    normalizedDays: [{ date, capacitySeconds: 0 }, { date: "2027-01-11", capacitySeconds: 3600 }],
    assignments: [{ date: "2027-01-11", durationSeconds: 1200 }],
  } }));
  let turns = 0;
  const chat = createChatService({ config: configuration, fetch: async (_url, request) => {
    const body = JSON.parse(String(request!.body));
    if (++turns === 1) {
      assert.match(body.messages[0].content, /affectedDates는 기존 구간이 제거된 날짜도 포함/);
      return calls(tool({ selectionMode: "keep", dateOverrideUpdates: [{ date, totalSeconds: 0 }] }));
    }
    const result = JSON.parse(body.messages.at(-1).content);
    assert.deepEqual(result.diff.affectedDates, [date, "2027-01-11"]);
    assert.deepEqual(result.updatedDaySchedules, [{ date, totalSeconds: 0, scheduledSeconds: 0 }]);
    return stop();
  } });
  const answer = await chat.complete([{ role: "user", content: "1월 10일만 쉬도록 바꿔줘." }], f.session);
  assert.equal(answer.proposalCards.length, 1);
  assert.equal(answer.stateChanged, false);
});

test("공통 대화 가이드는 조건 확인을 먼저 하고 설명과 오늘 총량을 별개로 처리한다", async () => {
  const ambiguous = sourceFixture();
  const question = createChatService({ config: configuration, fetch: async (_url, request) => {
    const body = JSON.parse(request!.body as string);
    assert.match(body.messages[0].content, /무엇·언제.*얼마나.*먼저 질문/);
    assert.match(body.messages[0].content, /계획 조회나 제안을 하지/);
    assert.match(body.tools.find((entry: { function: { name: string } }) => entry.function.name === "read_current_plan").function.description, /모호하면 조회보다 확인 질문/);
    return stop();
  } });
  const answer = await question.complete([{ role: "user", content: "공부 계획을 좀 바꿔줘." }], ambiguous.session);
  assert.deepEqual(answer.toolResults, []); assert.equal(ambiguous.reads, 0); assert.deepEqual(ambiguous.received, []);

  const compound = sourceFixture();
  let attempts = 0;
  const chat = createChatService({ config: configuration, fetch: async (_url, request) => {
    const body = JSON.parse(request!.body as string);
    if (++attempts === 1) {
      assert.match(body.messages[0].content, /복합 요청은 개념 설명과 일정\/알림.*각각 처리/);
      assert.match(body.tools.find((entry: { function: { name: string } }) => entry.function.name === "propose_rebalance_plan").function.description, /오늘만 총 N분은 todayTime/);
      return calls(tool({ selectionMode: "keep", todayTime: { mode: "total", seconds: 1800 } }));
    }
    assert.equal(JSON.parse(body.messages.at(-1).content).kind, "not-plannable");
    assert.doesNotMatch(body.messages[0].content, /independentAnswer/);
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "BFS는 가까운 정점부터 탐색해요. 오늘 총 30분 일정은 편성하지 못했어요." } }] });
  } });
  const result = await chat.complete([{ role: "user", content: "BFS를 설명하고 오늘 공부를 총 30분으로 줄여줘." }], compound.session);
  assert.equal(result.todayTimeDisplay, undefined);
  assert.equal(result.proposalCards.length, 0);
  assert.deepEqual(result.toolResults.map(({ tool }) => tool), ["propose_rebalance_plan"]);
  assert.equal(compound.reads, 1);
  assert.deepEqual(compound.received, [{ todayTime: { mode: "total", seconds: 1800 }, studentId: "student", planId: "plan",
    expectedBasis: { planRevision: 1 }, sourceSelections: old }]);
});

test("R-U3-01 add/remove는 병합 전에 과목 불일치를 거절하고 정정 시 정상 선택 보존", async () => {
  for (const selectionMode of ["add", "remove"] as const) {
    const f = sourceFixture();
    const rejected = await f.session.execute("propose_rebalance_plan", { selectionMode, sourceSelections: [{ ...old[0], subjectCode: "wrong-subject" }] });
    assert.equal(rejected.result.code, "SUBJECT_COURSE_MISMATCH"); assert.equal(rejected.result.retryable, true); assert.equal(f.received.length, 0);
    assert.equal(JSON.stringify(rejected.modelResult).includes("math"), false);
    await f.session.execute("propose_rebalance_plan", { selectionMode, sourceSelections: old });
    assert.deepEqual(f.received[0].sourceSelections, selectionMode === "add" ? old : []); assert.equal(f.reads, 1);
  }
  const added: LearningPlanSourceSelection = { kind: "catalog", courseId: "english-course", subjectCode: "english" };
  const f = sourceFixture(); await f.session.execute("propose_rebalance_plan", { selectionMode: "add", sourceSelections: [added] });
  assert.deepEqual(f.received[0].sourceSelections, [...old, added]);
});
test("허용 도구의 필수·타입 오류는 안전 tool 응답 뒤 정정 성공", async () => {
  for (const bad of [{}, { selectionMode: "keep", availableSecondsPerDay: "3600" }]) {
    const f = sourceFixture(); let attempts = 0;
    const chat = createChatService({ config: configuration, fetch: async (_url, request) => {
      attempts++; if (attempts === 1) return calls(tool(bad));
      if (attempts === 2) { const response = JSON.parse(JSON.parse(request!.body as string).messages.at(-1).content);
        assert.equal(response.code, "INVALID_TOOL_ARGUMENTS"); assert.equal(response.retryable, true); assert.equal(response.stateChanged, false);
        assert.ok(response.issues.length); assert.ok(response.nextAction); assert.equal(f.received.length, 0); return calls(tool({ selectionMode: "keep" })); }
      return stop();
    } });
    await chat.complete([{ role: "user", content: "정리해주세요" }], f.session); assert.equal(f.received.length, 1); assert.equal(attempts, 3);
  }
});
test("legacy도 공통 과목 관계 검사 후 서비스 진입 없이 거절하고 정정 선택을 보존", async () => {
  const selections = old.map(({ courseId, subjectCode }) => ({ courseId, subjectCode }));
  for (const selectionMode of ["add", "remove"] as const) {
    const f = sourceFixture();
    const rejected = await f.legacySession.execute("propose_rebalance_plan", { selectionMode, selections: [{ ...selections[0], subjectCode: "wrong-subject" }] });
    assert.equal(rejected.result.code, "SUBJECT_COURSE_MISMATCH"); assert.equal(rejected.result.field, "selections");
    assert.equal(rejected.result.retryable, true); assert.equal(f.received.length, 0);
    await f.legacySession.execute("propose_rebalance_plan", { selectionMode, selections });
    assert.deepEqual(f.received[0].selections, selectionMode === "add" ? selections : []); assert.equal(f.reads, 1);
  }
});
test("관계·선택 범위 오류 뒤 같은 읽기 cache로 정정하고 서비스는 한 번만 호출", async () => {
  for (const bad of [{ selectionMode: "keep", sourceSelections: [] }, { selectionMode: "remove", sourceSelections: [{ ...old[0], subjectCode: "wrong" }] }]) {
    const f = sourceFixture(); let attempts = 0;
    const chat = createChatService({ config: configuration, fetch: async () => ++attempts === 1 ? calls(tool(bad)) : attempts === 2 ? calls(tool({ selectionMode: "keep" })) : stop() });
    const result = await chat.complete([{ role: "user", content: "정리" }], f.session);
    assert.equal(result.toolResults[0].retryable, true); assert.equal(f.received.length, 1); assert.equal(f.reads, 1);
  }
});
test("정정 최대2회는 허용하고 세번째 또는 같은 오류 반복은 종료", async () => {
  for (const repeated of [true, false]) {
    const f = sourceFixture(); let attempts = 0;
    const inputs = repeated ? [{}, {}] : [{}, { selectionMode: "keep", sourceSelections: [] }, { selectionMode: "keep", availableSecondsPerDay: "x" }];
    const chat = createChatService({ config: configuration, fetch: async () => calls(tool(inputs[attempts++])) });
    await assert.rejects(chat.complete([{ role: "user", content: "조건" }], f.session), (e: ChatError) => {
      assert.equal(e.code, "LLM_TOOL_CORRECTION_LIMIT");
      assert.equal(e.details!.toolResults.at(-1)!.retryable, false); assert.equal(e.details!.toolResults.at(-1)!.nextAction, "ask-user-or-new-request");
      assert.equal(e.details!.toolResults[0].retryable, true); assert.equal(e.details!.stateChanged, false); return true;
    });
    assert.equal(attempts, repeated ? 2 : 3); assert.equal(f.received.length, 0);
  }
  const f = sourceFixture(); let attempts = 0;
  const chat = createChatService({ config: configuration, fetch: async () => ++attempts === 1 ? calls(tool({})) : attempts === 2 ? calls(tool({ selectionMode: "keep", sourceSelections: [] })) : attempts === 3 ? calls(tool({ selectionMode: "keep" })) : stop() });
  await chat.complete([{ role: "user", content: "조건" }], f.session); assert.equal(f.received.length, 1); assert.equal(attempts, 4);
});
test("source·legacy 모두 인수 키 순서가 바뀐 동일 필드 오류는 두번째에 즉시 종료", async () => {
  for (const adapter of ["source", "legacy"] as const) {
    const f = sourceFixture(); let attempts = 0;
    const first = { selectionMode: "keep", availableSecondsPerDay: "wrong", deadlineDate: 123 };
    const second = { deadlineDate: 123, availableSecondsPerDay: "wrong", selectionMode: "keep" };
    const chat = createChatService({ config: configuration, fetch: async () => calls(tool(++attempts === 1 ? first : second)) });
    await assert.rejects(chat.complete([{ role: "user", content: "조건" }], adapter === "source" ? f.session : f.legacySession), (e: ChatError) => {
      assert.equal(e.code, "LLM_TOOL_CORRECTION_LIMIT"); assert.equal(e.details!.toolResults.at(-1)!.retryable, false); return true;
    });
    assert.equal(attempts, 2); assert.equal(f.received.length, 0);
  }
});
test("동일 묶음의 스키마 오류가 있으면 정상 호출도 저장 전에 보류", async () => {
  const f = sourceFixture(); let attempts = 0;
  const chat = createChatService({ config: configuration, fetch: async () => {
    attempts++; if (attempts === 1) return calls(tool({ selectionMode: "keep" }, undefined, "valid"), tool({}, undefined, "invalid"));
    if (attempts === 2) { assert.equal(f.received.length, 0); return calls(tool({ selectionMode: "keep" })); }
    return stop();
  } });
  await chat.complete([{ role: "user", content: "조건" }], f.session); assert.equal(f.received.length, 1);
});
test("금지된 대상·도구·잘못된 호출 대응은 정정 없이 중단", async () => {
  for (const bad of [tool({ selectionMode: "keep", studentId: "secret-other" }), tool({ bindingToken: "secret-token" }), tool({ sql: "secret-sql" }),
    tool({ expectedBasis: { token: "secret-basis" } }), tool({ todayTime: { token: "secret-nested" } }),
    tool({}, "register_learning_source"), { ...tool({}), id: "" }]) {
    const f = sourceFixture(); let attempts = 0;
    const chat = createChatService({ config: configuration, fetch: async () => { attempts++; return calls(bad); } });
    await assert.rejects(chat.complete([{ role: "user", content: "조건" }], f.session), (e: ChatError) => {
      assert.ok(["LLM_INVALID_TOOL_ARGUMENTS", "LLM_INVALID_RESPONSE"].includes(e.code)); assert.equal(JSON.stringify(e).includes("secret-"), false); return true;
    }); assert.equal(attempts, 1); assert.equal(f.received.length, 0);
  }
});
test("중복 호출 ID·malformed JSON은 양쪽 어댑터에서 묶음 실행 전 terminal", async () => {
  for (const adapter of ["source", "legacy"] as const) for (const malformed of [true, false]) {
    const f = sourceFixture(); let attempts = 0;
    const valid = tool({ selectionMode: "keep" });
    const chat = createChatService({ config: configuration, fetch: async () => {
      attempts++;
      return malformed ? calls({ ...valid, function: { ...valid.function, arguments: "{" } }) : calls(valid, valid);
    } });
    await assert.rejects(chat.complete([{ role: "user", content: "조건" }], adapter === "source" ? f.session : f.legacySession), (e: ChatError) =>
      e.code === (malformed ? "LLM_INVALID_TOOL_ARGUMENTS" : "LLM_INVALID_RESPONSE"));
    assert.equal(attempts, 1); assert.equal(f.received.length, 0); assert.equal(f.reads, 0);
  }
});
test("stale·권한·DB 실패는 정정 루프에 넣지 않는다", async () => {
  for (const error of [new LearningPlanRepositoryError("BASIS_CONFLICT", "비밀"), new LearningPlanRepositoryError("NOT_FOUND", "비밀"), new Error("비밀 DB")]) {
    const f = sourceFixture(async () => { throw error; }); let attempts = 0;
    const chat = createChatService({ config: configuration, fetch: async () => { attempts++; return calls(tool({ selectionMode: "keep" })); } });
    await assert.rejects(chat.complete([{ role: "user", content: "조건" }], f.session), (e: ChatError) => {
      assert.ok(["LLM_TOOL_TERMINAL", "LEARNING_PLAN_TOOL_FAILED"].includes(e.code)); assert.equal(JSON.stringify(e).includes("비밀"), false); return true;
    }); assert.equal(attempts, 1); assert.equal(f.received.length, 1);
  }
});
test("저장 진입 표식은 입력 오류 타입보다 우선하며 추가 제안을 차단", async () => {
  const f = sourceFixture(async () => { markProposalSaveEntry(); throw new LearningPlanInputError("INVALID_DATE_RANGE", "저장 후 비밀 오류"); });
  const first = await f.session.execute("propose_rebalance_plan", { selectionMode: "keep" });
  assert.equal(first.result.retryable, false); assert.equal(first.result.code, "INVALID_DATE_RANGE");
  const second = await f.session.execute("propose_rebalance_plan", { selectionMode: "keep" });
  assert.equal(second.result.code, "PROPOSAL_LIMIT"); assert.equal(f.received.length, 1);
});

function legacyFixture(saveError?: Error, format: "legacy" | "sources-v1" = "legacy") {
  const catalog: CourseCatalog = { course: { id: "course", primarySubject: "math", title: "강좌", provider: { id: "p", name: "제공처" }, instructor: { id: "i", name: "강사" }, includedSubjects: ["math"], curriculumYear: 2026,
    lessonCount: 1, orientationCount: 0, contentLessonCount: 1, totalDurationSeconds: 600, status: "metadata_only" },
    lessons: [{ id: "lesson", courseId: "course", title: "강의", sequence: 0, lectureNumber: 1, lessonType: "lecture", subjectAreas: [], unitNames: [], duration: { display: "10분", seconds: 600 } }] };
  const snapshot = [{ subjectCode: "math", catalog }]; const saved: LearningPlanSaveProposalInput[] = [];
  const repository: LearningPlanRepository = { async readBasis() { return { plan: null, version: null, catalogSnapshot: snapshot, sourceSnapshots: [], progress: [], dailyUsage: [], historicalItems: [], completions: [],
    basis: { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, catalogHash: learningPlanCatalogHash(snapshot) } }; },
    async saveProposal(input: LearningPlanSaveProposalInput) { saved.push(input); if (saveError) throw saveError;
      return { proposalId: "proposal", studentId: "student", targetPlanId: "plan", expectedBasis: input.expectedBasis, createdAt: "2026-10-30T00:00:00Z", expiresAt: "2026-10-30T00:30:00Z" }; },
    async confirmProposal() { assert.fail("제안 검사에서 확정하면 안 됩니다."); },
    async recordProgress() { assert.fail("제안 검사에서 진도를 기록하면 안 됩니다."); },
    async recordCompletion() { assert.fail("제안 검사에서 완료를 기록하면 안 됩니다."); },
    async readPlan() { assert.fail("제안 검사에서 별도 계획 조회를 호출하면 안 됩니다."); } };
  const catalogs: CourseCatalogRepository = { async listCourses() { return [catalog.course]; }, async getCourseCatalog() { return catalog; }, async getDefaultCourseCatalog() { return catalog; } };
  const service = createLearningPlanService(repository, undefined, format);
  const args = { selections: [{ subjectCode: "math", courseId: "course" }], startDate: "2026-10-30", deadlineDate: "2026-11-02", availableSecondsPerDay: 600 };
  return { saved, service, args, session: createPlanToolSession("student", service, catalogs) };
}
test("legacy 필수 오류 정정 후 성공 제안 하나와 카드를 보존", async () => {
  const f = legacyFixture(); let attempts = 0;
  const chat = createChatService({ config: configuration, fetch: async () => ++attempts === 1 ? calls(tool({}, "propose_create_plan")) : attempts === 2 ? calls(tool(f.args, "propose_create_plan")) : calls(tool(f.args, "propose_create_plan")) });
  await assert.rejects(chat.complete([{ role: "user", content: "조건" }], f.session), (e: ChatError) => {
    assert.equal(e.code, "LLM_TOOL_TERMINAL"); assert.equal(e.details!.proposalCards.length, 1); assert.equal(e.details!.toolResults.at(-1)!.code, "PROPOSAL_LIMIT"); return true;
  }); assert.equal(f.saved.length, 1); assert.equal(attempts, 3);
});
test("실제 공통 서비스 save 이후 입력형 예외도 재실행 금지·직접 호출의 원래 오류 보존", async () => {
  const f = legacyFixture(new LearningPlanInputError("INVALID_TIME", "저장 뒤 오류")); let attempts = 0;
  const chat = createChatService({ config: configuration, fetch: async () => { attempts++; return calls(tool(f.args, "propose_create_plan")); } });
  await assert.rejects(chat.complete([{ role: "user", content: "조건" }], f.session), (e: ChatError) => e.code === "LLM_TOOL_TERMINAL");
  assert.equal(f.saved.length, 1); assert.equal(attempts, 1);
  await assert.rejects(f.service.create({ ...f.args, studentId: "student" }), (e: LearningPlanInputError) => e.code === "INVALID_TIME");
  assert.equal(f.saved.length, 2);
});
test("실제 서비스 저장 전 날짜 오류는 정정할 수 있고 제안 기록만 한 번 저장", async () => {
  const f = legacyFixture();
  const rejected = await f.session.execute("propose_create_plan", { ...f.args, startDate: "2026-11-03" });
  assert.equal(rejected.result.kind, "error"); assert.equal(rejected.result.code, "INVALID_DATE_RANGE");
  assert.equal(rejected.result.retryable, true); assert.equal(f.saved.length, 0);
  const corrected = await f.session.execute("propose_create_plan", f.args);
  assert.equal(corrected.result.kind, "proposed"); assert.ok(corrected.card); assert.equal(f.saved.length, 1);
});

test("R-U3-02 배열 뒤쪽·객체 안 중첩 배열의 오류에도 안전한 필드 근거를 반환", () => {
  const integers: Schema = { type: "array", items: { type: "integer", minimum: 1 }, maxItems: 100 };
  for (const index of [12, 24, 99]) {
    const values = Array.from({ length: 100 }, (_, i) => i === index ? -1 : 1);
    assert.equal(matches(integers, values), false);
    assert.deepEqual(toolSchemaIssues(integers, values).map(({ field, code }) => ({ field, code })), [{ field: `arguments[${index}]`, code: "INVALID_VALUE" }]);
  }
  const schema: Schema = { type: "object", properties: { rows: { type: "array", items: { type: "object", properties: { seconds: integers }, required: ["seconds"] } } } };
  const rows = Array.from({ length: 30 }, () => ({ seconds: [1] })); rows[29].seconds = Array.from({ length: 20 }, (_, i) => i === 19 ? -1 : 1);
  assert.equal(matches(schema, { rows }), false);
  assert.equal(toolSchemaIssues(schema, { rows })[0].field, "rows[29].seconds[19]");
});

test("배열과 객체는 진단만 최대12개로 제한하고 뒤쪽 검사도 유지", () => {
  const schema: Schema = { type: "array", items: { type: "integer", minimum: 1 } };
  const values = Array.from({ length: 50 }, (_, i) => i < 13 ? 1 : -1);
  let tailReads = 0;
  Object.defineProperty(values, 49, { get() { tailReads++; return -1; } });
  const issues = toolSchemaIssues(schema, values);
  assert.equal(issues.length, 12); assert.equal(issues[0].field, "arguments[13]"); assert.equal(issues[11].field, "arguments[24]"); assert.ok(tailReads > 0);
  const properties = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`field${i}`, { type: "integer" }]));
  const objectSchema: Schema = { type: "object", properties, required: Object.keys(properties) };
  assert.equal(toolSchemaIssues(objectSchema, {}).length, 12);
  assert.equal(toolSchemaIssues(objectSchema, Object.fromEntries(Object.keys(properties).map((key) => [key, "잘못된 값"])) ).length, 12);
});

test("anyOf·빈 컨테이너·상위 enum 불일치도 거절하면 진단이 비지 않고 값·알 수 없는 키를 숨김", () => {
  const objectSchema: Schema = { type: "object", properties: { seconds: { type: "integer" } }, required: ["seconds"] };
  const cases: Array<[Schema, unknown]> = [
    [{ anyOf: [{ type: "null" }, objectSchema] }, { seconds: "secret-value" }],
    [{ anyOf: [] }, "secret-value"],
    [objectSchema, {}],
    [{ type: "array", items: { type: "integer" }, minItems: 1 }, []],
    [{ ...objectSchema, enum: [] }, { seconds: 1 }],
    [{ type: "array", items: { type: "integer" }, enum: [] }, []],
    [objectSchema, { seconds: 1, "secret-unknown-key": "secret-value" }],
    [objectSchema, JSON.parse('{"seconds":1,"constructor":"secret-value","__proto__":"secret-value"}')],
  ];
  for (const [schema, value] of cases) {
    assert.equal(matches(schema, value), false);
    const issues = toolSchemaIssues(schema, value);
    assert.ok(issues.length > 0); assert.ok(issues.length <= 12);
    assert.equal(JSON.stringify(issues).includes("secret-"), false);
    assert.equal(JSON.stringify(issues).includes("constructor"), false); assert.equal(JSON.stringify(issues).includes("__proto__"), false);
  }
  assert.deepEqual(toolSchemaIssues(objectSchema, { seconds: 1 }), []);
  assert.deepEqual(toolSchemaIssues({ type: "array", items: { type: "integer" } }, []), []);
  assert.deepEqual(toolSchemaIssues({ anyOf: [{ type: "null" }, objectSchema] }, null), []);
});

test("긴 dateOverrides·moves의 뒤쪽 오류는 source/legacy 실제 도구 피드백 후 정정 실행", async () => {
  for (const adapter of ["source", "legacy"] as const) for (const kind of ["dateOverrides", "moves"] as const) {
    const f = sourceFixture(); const adjusted: unknown[] = [];
    const service = { async read() { return { plan: { planId: "plan" }, basis: {}, version: { candidate: { catalogSnapshot: [], sourceSnapshots: [] } } }; },
      async adjust(input: unknown) { adjusted.push(input); return { kind: "not-plannable" }; } } as unknown as PlanService;
    const session = kind === "dateOverrides" ? adapter === "source" ? f.session : f.legacySession
      : adapter === "source" ? createSourcePlanToolSession("student", service, {} as LearningSourceCandidates) : createPlanToolSession("student", service, {} as CourseCatalogRepository);
    const entries = Array.from({ length: 30 }, (_, index) => kind === "dateOverrides"
      ? { date: `2026-11-${String(index + 1).padStart(2, "0")}`, totalSeconds: 600 }
      : { segmentKey: `segment-${index}`, date: "2026-11-02", order: index });
    const good = kind === "dateOverrides" ? { selectionMode: "keep", dateOverrides: entries } : { moves: entries };
    const bad = structuredClone(good); const rows = kind === "dateOverrides" ? bad.dateOverrides! : bad.moves!;
    (rows[29] as Record<string, unknown>)[kind === "dateOverrides" ? "totalSeconds" : "order"] = "secret-invalid-value";
    const name = kind === "dateOverrides" ? "propose_rebalance_plan" : "propose_adjust_plan";
    const field = `${kind}[29].${kind === "dateOverrides" ? "totalSeconds" : "order"}`;
    let attempts = 0;
    const chat = createChatService({ config: configuration, fetch: async (_url, request) => {
      attempts++; if (attempts === 1) return calls(tool(bad, name));
      if (attempts === 2) {
        const response = JSON.parse(JSON.parse(request!.body as string).messages.at(-1).content);
        assert.equal(response.code, "INVALID_TOOL_ARGUMENTS"); assert.equal(response.retryable, true); assert.equal(response.stateChanged, false);
        assert.ok(response.issues.some((issue: { field: string }) => issue.field === field)); assert.ok(response.issues.length <= 12);
        assert.equal(JSON.stringify(response).includes("secret-"), false); assert.equal(f.received.length + adjusted.length, 0);
        return calls(tool(good, name));
      }
      return stop();
    } });
    const result = await chat.complete([{ role: "user", content: "확인한 조건을 정정해주세요." }], session);
    assert.equal(attempts, 3); assert.equal(f.received.length + adjusted.length, 1);
    assert.equal(result.toolResults[0].retryable, true); assert.equal(result.toolResults[1].kind, "not-plannable");
    assert.deepEqual((kind === "dateOverrides" ? f.received[0] : adjusted[0]) as Record<string, unknown>, kind === "dateOverrides"
      ? { dateOverrides: entries, studentId: "student", planId: "plan", expectedBasis: { planRevision: 1 }, ...(adapter === "source" ? { sourceSelections: old } : { selections: old.map(({ subjectCode, courseId }) => ({ subjectCode, courseId })) }) }
      : { moves: entries, studentId: "student", planId: "plan", expectedBasis: {} });
  }
});

test("긴 배열 뒤쪽의 같은 오류 반복은 두번째에 종료하고 서비스 실행은0", async () => {
  for (const adapter of ["source", "legacy"] as const) {
    const f = sourceFixture(); let attempts = 0;
    const entries = Array.from({ length: 30 }, (_, i) => ({ date: "2026-11-02", totalSeconds: i === 29 ? "secret-value" : 600 }));
    const chat = createChatService({ config: configuration, fetch: async () => {
      attempts++;
      return calls(tool(attempts === 1 ? { selectionMode: "keep", dateOverrides: entries } : { dateOverrides: entries, selectionMode: "keep" }));
    } });
    await assert.rejects(chat.complete([{ role: "user", content: "조건을 확인해주세요." }], adapter === "source" ? f.session : f.legacySession), (error: ChatError) => {
      assert.equal(error.code, "LLM_TOOL_CORRECTION_LIMIT");
      const last = error.details!.toolResults.at(-1)!;
      assert.equal(last.retryable, false); assert.equal(last.nextAction, "ask-user-or-new-request");
      assert.ok((last.issues as Array<{ field: string }>).some((issue) => issue.field === "dateOverrides[29].totalSeconds"));
      assert.equal(JSON.stringify(error).includes("secret-"), false); return true;
    });
    assert.equal(attempts, 2); assert.equal(f.received.length, 0); assert.equal(f.reads, 0);
  }
});

test("긴 날짜 예외 오류 정정 후 source/legacy 공통 편성 서비스가 실제 제안을 한 번 생성", async () => {
  for (const adapter of ["source", "legacy"] as const) {
    const f = legacyFixture(undefined, adapter === "source" ? "sources-v1" : "legacy");
    const session = adapter === "source" ? createSourcePlanToolSession("student", f.service, {} as LearningSourceCandidates) : f.session;
    const dateOverrides = Array.from({ length: 30 }, (_, i) => ({ date: `2026-11-${String(i + 1).padStart(2, "0")}`, totalSeconds: 600 }));
    const { selections, ...conditions } = f.args;
    const good = { ...conditions, startDate: "2026-11-01", deadlineDate: "2026-11-30", dateOverrides,
      ...(adapter === "source" ? { sourceSelections: selections.map((selection) => ({ kind: "catalog", ...selection })) } : { selections }) };
    const bad = structuredClone(good); bad.dateOverrides[29].totalSeconds = -1;
    let attempts = 0;
    const chat = createChatService({ config: configuration, fetch: async (_url, request) => {
      attempts++; if (attempts === 1) return calls(tool(bad, "propose_create_plan"));
      if (attempts === 2) {
        const response = JSON.parse(JSON.parse(request!.body as string).messages.at(-1).content);
        assert.equal(response.code, "INVALID_TOOL_ARGUMENTS"); assert.equal(response.retryable, true);
        assert.equal(response.issues[0].field, "dateOverrides[29].totalSeconds"); assert.equal(f.saved.length, 0);
        return calls(tool(good, "propose_create_plan"));
      }
      return stop();
    } });
    const result = await chat.complete([{ role: "user", content: "확인한 날짜별 시간을 사용해주세요." }], session);
    assert.equal(attempts, 3); assert.equal(f.saved.length, 1); assert.equal(result.proposalCards.length, 1); assert.equal(result.toolResults[1].kind, "proposed");
    assert.equal(result.stateChanged, false); assert.equal(f.saved[0].candidate.assignments.reduce((sum, entry) => sum + entry.durationSeconds, 0), 600);
    assert.deepEqual(f.saved[0].candidate.conditions.dateOverrides, dateOverrides);
  }
});
