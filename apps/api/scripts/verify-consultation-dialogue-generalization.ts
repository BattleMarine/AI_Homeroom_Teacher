import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { createPostgresConsultationRepository } from "../src/db/consultation-repository.js";
import { createPostgresLearningPlanStudentDirectory } from "../src/db/learning-plan-student-directory.js";
import { seoulToday } from "../src/learning-plan/learning-plan.calendar.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createChatService, type ChatMessage } from "../src/llm-chat/llm-chat.js";
import type { ConsultationState } from "../src/llm-chat/plan-consultation.js";
import { dialogueToday, prepareDialogueFixture, snapshotDialogue, type DialogueFixture, type DialogueSnapshot } from "./consultation-dialogue-fixtures.js";

type FixedTool = { name: string; args: object };
type Json = Record<string, any>;
type State = DialogueSnapshot["students"][string];
const date = new URL(process.env.TEST_DATABASE_URL!);
assert.equal(date.hostname, "127.0.0.1");
assert.match(date.pathname, /^\/test_learning_plan_[a-f0-9]{32}$/);
assert.equal(date.href, process.env.DATABASE_URL);
const runId = process.env.CONSULTATION_DIALOGUE_RUN_ID ?? "";
assert.match(runId, /^[a-z0-9-]{6,60}$/);
const output = join("test-results", "consultation-dialogue-generalization");
mkdirSync(output, { recursive: true });
const ledger = join(output, `${runId}.jsonl`);
writeFileSync(ledger, "", { flag: "wx" });
const record = (row: Json) => appendFileSync(ledger, JSON.stringify(row) + "\n", { flush: true });

const realDate = Date;
const start = realDate.now();
const fixed = realDate.parse(`${dialogueToday}T12:00:00+09:00`);
const requireAlignedClock = process.env.CONSULTATION_DIALOGUE_REQUIRE_ALIGNED_CLOCK === "1";
const alignedOffsetSeconds = Number(process.env.CONSULTATION_DIALOGUE_CLOCK_OFFSET_SECONDS);
if (requireAlignedClock) assert.ok(Number.isSafeInteger(alignedOffsetSeconds));
const offsetMs = requireAlignedClock ? alignedOffsetSeconds * 1000 : fixed - start;
const now = () => realDate.now() + offsetMs;
globalThis.Date = new Proxy(realDate, {
  construct(target, args, newTarget) { return Reflect.construct(target, args.length ? args : [now()], newTarget); },
  get(target, name, receiver) { return name === "now" ? now : Reflect.get(target, name, receiver); },
});

const pool = new Pool({ connectionString: date.href });
let responseTool: FixedTool | undefined, answer = "고정 대역 응답입니다.", fixedCalls = 0;
const app = buildApp({
  chatService: createChatService({ config: () => ({ apiKey: "fixture-only", model: "fixture-only", baseUrl: "https://example.invalid" }),
    fetch: async (target, init) => {
      assert.equal(new URL(String(target)).hostname, "example.invalid");
      const input = JSON.parse(String(init?.body));
      assert.match(input.messages[0].content, new RegExp(`서울 오늘 날짜: ${dialogueToday}\\.`));
      fixedCalls++;
      if (responseTool) {
        const { name, args } = responseTool;
        responseTool = undefined;
        assert.ok(input.tools.some((tool: Json) => tool.function?.name === name));
        return Response.json({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null,
          tool_calls: [{ id: "fixed-call", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] });
      }
      return Response.json({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: answer } }] });
    } }),
  learningPlanRepository: createPostgresLearningPlanRepository(pool),
  learningPlanStudentDirectory: createPostgresLearningPlanStudentDirectory(pool),
  learningSourceRepository: createPostgresLearningSourceRepository(pool),
  consultationRepository: createPostgresConsultationRepository<ConsultationState>(pool),
});
const base = "/api/source-learning-plans";
let origin = "";
async function request(path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(origin + path, { method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(25_000) });
  return { status: response.status, body: await response.json() };
}
function scope(fixture: DialogueFixture) {
  const { id, revision, selection } = { id: fixture.consultationId, revision: fixture.revision, selection: fixture.selection };
  return { bindingToken: fixture.bindingToken, id, revision, selection };
}
async function utter(fixture: DialogueFixture, history: ChatMessage[], user: string, tool?: FixedTool, content?: string) {
  responseTool = tool;
  answer = content ?? "고정 대역 응답입니다.";
  const { bindingToken, ...consultation } = scope(fixture);
  const callsBefore = fixedCalls;
  const response = await request(base + "/messages", { bindingToken, messages: [...history, { role: "user", content: user }], consultation });
  responseTool = undefined;
  record({ caseId: fixture.studentId.split("-").slice(1, 3).join("-"), user, status: response.status, body: response.body, fixedProviderCalls: fixedCalls - callsBefore });
  assert.equal(response.status, 200, response.body.code);
  assert.equal(response.body.stateChanged, false);
  assert.equal(typeof response.body.consultation?.revision, "number");
  fixture.revision = response.body.consultation.revision;
  history.push({ role: "user", content: user }, response.body.message);
  return response.body;
}
async function snapshot(fixture: DialogueFixture) { return (await snapshotDialogue(pool, fixture.studentIds)).students[fixture.studentId]; }
const learningSections = ["plans", "versions", "items", "assignments", "progress", "completions", "completionKeys", "feedback"] as const;
function unchanged(before: State, after: State) {
  for (const section of learningSections) assert.equal(after[section].hash, before[section].hash, `학습 상태 변경 ${section}`);
}

function recordedTurn(version: "before" | "supplement" | "experiment", caseId: string, step: number) {
  const runs = { before: "luna-aligned-full-20261209", supplement: "luna-aligned-unreached-20261209",
    experiment: "luna-study-time-regression-20261209" };
  const location = join("test-results", "consultation-dialogue", runs[version]);
  const expectedHash = version === "experiment" ? "5139066b65bd32c06dfa99570953b6210a618ed1c92bbb732df2037867b2d403"
    : "b984b99431b681c63169bbbb099d57c46b626591a8ecd4ead4b9c4fcc6519499";
  const run = JSON.parse(readFileSync(join(location, "run-end.json"), "utf8"));
  assert.equal(run.finalSourceHash, expectedHash);
  assert.equal(run.sourceChangedDuringRun, false);
  const row = readFileSync(join(location, "turns.jsonl"), "utf8").trim().split(/\r?\n/u)
    .map(line => JSON.parse(line)).find(entry => entry.phase === "case" && entry.caseId === caseId && entry.step === step);
  assert.ok(row && typeof row.user === "string" && row.httpStatus === 200, `${caseId}/${step} 실행 원장이 필요합니다.`);
  const calls = (row.raw as Json[]).flatMap(entry => entry.toolCalls ?? []);
  assert.ok(calls.length <= 1, "이 대역 검증의 대상은 한 개 이하의 도구를 호출한 턴입니다.");
  const [call] = calls;
  return { text: row.user as string, content: row.body.message.content as string,
    tool: call ? { name: call.function.name as string, args: JSON.parse(call.function.arguments) } : undefined };
}

async function replaySelectiveRestore() {
  assert.ok(requireAlignedClock, "복원 비교는 실제 수강일이 고정된 전용 DB가 필요합니다.");
  for (const version of ["before", "experiment"] as const) {
    const fixture = await prepareDialogueFixture({ pool, request }, "D05-replay-" + version, "D05");
    const before = await snapshot(fixture);
    const turn = recordedTurn(version, "D05", 1);
    const result = await utter(fixture, [], turn.text, turn.tool);
    const question = result.consultation.question ?? result.toolResults[0]?.message;
    assert.match(question, /(?:2026-12-14|12월\s*14일).*(?:2026-12-11|12월\s*11일).*앞서/u);
    assert.match(question, /시작일(?:과|이나) 마감일 중 어느/u);
    assert.equal(result.consultation.displayed.length, 0);
    assert.deepEqual(result.proposalCards, []);
    const after = await snapshot(fixture);
    unchanged(before, after);
    assert.equal(before.proposals.hash, after.proposals.hash);
    record({ caseId: "D05-replay", originalVersion: version, tool: turn.tool, question });
  }

  const compare = await prepareDialogueFixture({ pool, request }, "H02-replay", "M02");
  const compareBefore = await snapshot(compare);
  const compareHistory: ChatMessage[] = [];
  const first = recordedTurn("supplement", "H02", 1);
  const displayed = await utter(compare, compareHistory, first.text, first.tool);
  const optionId = (option: Json) => option.optionId;
  const seconds = (option: Json) => option.estimate.conditions.availableSecondsPerDay;
  assert.deepEqual(displayed.consultation.displayed.map(seconds), [1800, 3600]);
  assert.equal(new Set(displayed.consultation.displayed.map(optionId)).size, 2);
  const second = recordedTurn("experiment", "H02", 2);
  const asked = await utter(compare, compareHistory, second.text, second.tool);
  assert.match(asked.consultation.question, /두 안 중 어느/u);
  assert.equal(asked.consultation.comparison.selectedOptionId, undefined);
  assert.deepEqual(asked.proposalCards, []);
  assert.deepEqual(asked.consultation.displayed.map(optionId), displayed.consultation.displayed.map(optionId));
  const compareAfter = await snapshot(compare);
  unchanged(compareBefore, compareAfter);
  assert.equal(compareBefore.proposals.hash, compareAfter.proposals.hash);
  record({ caseId: "H02-replay", tools: [first.tool, second.tool], seconds: [1800, 3600], question: asked.consultation.question });

  const capacity = await prepareDialogueFixture({ pool, request }, "H11-replay", "D04");
  const capacityBefore = await snapshot(capacity);
  const shortage = recordedTurn("supplement", "H11", 1);
  const computed = await utter(capacity, [], shortage.text, shortage.tool, shortage.content);
  assert.equal(computed.toolResults[0].code, "INSUFFICIENT_CAPACITY");
  assert.deepEqual(computed.studyFacts, { kind: "capacity", reason: "INSUFFICIENT_CAPACITY",
    remainingSeconds: 5400, availableSeconds: 1200, minimumAdditionalSeconds: 4200, deadlineAlternative: "2026-12-12" });
  assert.match(computed.message.content, /1시간 30분.*20분.*1시간 10분/u);
  assert.doesNotMatch(computed.message.content, /50분/u);
  assert.deepEqual(computed.proposalCards, []);
  const capacityAfter = await snapshot(capacity);
  unchanged(capacityBefore, capacityAfter);
  assert.equal(capacityBefore.proposals.hash, capacityAfter.proposals.hash);
  record({ caseId: "H11-replay", tool: shortage.tool, body: computed });

  for (const [id, version, kind, cap] of [
    ["T02", "before", "T02", 1800], ["T03", "before", "T03", 300],
    ["H07", "supplement", "T02", 1800], ["H08", "supplement", "T02", 900],
  ] as const) {
    const fixture = await prepareDialogueFixture({ pool, request }, id + "-replay", kind, false, "native");
    const before = await snapshot(fixture);
    assert.deepEqual(fixture.studyDate?.dailyUsageAfter, [{ date: dialogueToday, spentSeconds: 600 }]);
    const turn = recordedTurn(version, id, 2);
    const reply = await utter(fixture, [], turn.text, turn.tool, turn.content);
    assert.equal(reply.proposalCards.length, 1);
    assert.equal(reply.message.content, turn.content);
    assert.equal(reply.studyFacts, undefined);
    const [card] = reply.proposalCards;
    const candidate = card.candidate;
    assert.equal(candidate.conditions.availableSecondsPerDay, 1200);
    assert.deepEqual(candidate.conditions.dateOverrides.find((row: Json) => row.date === dialogueToday),
      { date: dialogueToday, totalSeconds: cap });
    assert.deepEqual(candidate.progressSnapshot.dailyUsage, [{ studyDate: dialogueToday, spentSeconds: 600 }]);
    assert.equal(candidate.assignments.filter((row: Json) => row.date === dialogueToday)
      .reduce((sum: number, row: Json) => sum + row.durationSeconds, 0), Math.max(0, cap - 600));
    const after = await snapshot(fixture);
    unchanged(before, after);
    assert.equal(after.proposals.count, before.proposals.count + 1);
    assert.ok(after.proposals.rows.some(row => row.id === card.proposal.proposalId));
    record({ caseId: id + "-replay", tool: turn.tool, todayTotalSeconds: cap, dailyUsage: candidate.progressSnapshot.dailyUsage });
  }

  for (const [id, version, deadline] of [["D02", "before", "2026-12-17"], ["H04", "supplement", "2026-12-18"]] as const) {
    const fixture = await prepareDialogueFixture({ pool, request }, id + "-replay", "D02");
    const before = await snapshot(fixture);
    const history: ChatMessage[] = [];
    const first = recordedTurn(version, id, 1);
    const past = await utter(fixture, history, first.text, first.tool, first.content);
    assert.deepEqual(past.proposalCards, []);
    const second = recordedTurn(version, id, 2);
    const originalCalls = fixedCalls;
    const corrected = await utter(fixture, history, second.text, second.tool, second.content);
    assert.equal(fixedCalls, originalCalls);
    assert.equal(corrected.proposalCards.length, 1);
    assert.equal(corrected.proposalCards[0].candidate.conditions.deadlineDate, deadline);
    const after = await snapshot(fixture);
    unchanged(before, after);
    assert.equal(after.proposals.count, before.proposals.count + 1);
    record({ caseId: id + "-replay", tool: first.tool, correctedDeadline: deadline });
  }
}

try {
  const clock = (await pool.query<{ name: string; seoul_date: string }>(`SELECT current_database() AS name,
    to_char(clock_timestamp() AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD') AS seoul_date`)).rows[0];
  assert.equal(clock.name, date.pathname.slice(1));
  assert.equal(seoulToday(), dialogueToday);
  if (requireAlignedClock) assert.equal(clock.seoul_date, dialogueToday);
  record({ applicationSeoulDate: seoulToday(), databaseSeoulDate: clock.seoul_date, providerCalls: 0 });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  origin = `http://127.0.0.1:${address.port}`;

  const compare = await prepareDialogueFixture({ pool, request }, "G01");
  const history: ChatMessage[] = [];
  const startState = await snapshot(compare);
  const reversed = await utter(compare, history, "하루 45분씩과 하루 15분씩 들을 경우 끝나는 때를 비교해 줘.", {
    name: "compare_learning_plan_options", args: { alternatives: [2700, 900].map(availableSecondsPerDay => ({ changes: { availableSecondsPerDay } })) },
  });
  const options: Json[] = reversed.consultation.displayed;
  assert.deepEqual(options.map(item => item.estimate.conditions.availableSecondsPerDay), [2700, 900]);
  assert.equal(reversed.consultation.conditions.availableSecondsPerDay, 1200);
  assert.ok(options[0].optionId && options[1].optionId && options[0].optionId !== options[1].optionId);
  const comparisonId = reversed.consultation.comparison.id;
  const select = { ...scope(compare), comparisonId, optionId: options[1].optionId };
  const selected = await request(base + "/consultations/select-option", select);
  assert.equal(selected.status, 200, selected.body.code);
  assert.equal(selected.body.stateChanged, false);
  assert.equal(selected.body.consultation.comparison.selectedOptionId, options[1].optionId);
  compare.revision = selected.body.consultation.revision;
  const old = await request(base + "/consultations/select-option", { ...select, optionId: options[0].optionId });
  assert.equal(old.status, 409);
  const repeated = await request(base + "/consultations/select-option", { ...select, revision: compare.revision });
  assert.equal(repeated.status, 200, repeated.body.code);
  assert.equal(repeated.body.consultation.revision, compare.revision);
  const picked = await snapshot(compare);
  assert.equal((picked.consultations.rows[0].state_json as Json).comparison.selectedOptionId, options[1].optionId);
  assert.equal(picked.proposals.count, startState.proposals.count);
  unchanged(startState, picked);
  record({ caseId: "G01-choice", before: startState, after: picked, comparisonOrder: [2700, 900], selectedSeconds: 900, oldCasStatus: old.status, repeatRevision: compare.revision });

  const explained = await utter(compare, history, "그래프를 너비 우선으로 탐색할 때 큐는 무슨 역할이야?", undefined, "큐는 발견한 정점을 먼저 들어온 순서대로 처리하게 해요.");
  assert.deepEqual(explained.toolResults, []);
  assert.equal(explained.consultation.comparison.selectedOptionId, options[1].optionId);
  const explainedRows = await snapshot(compare);
  unchanged(picked, explainedRows);
  assert.equal(explainedRows.proposals.hash, picked.proposals.hash);
  assert.deepEqual(explainedRows.consultations.rows[0].state_json, picked.consultations.rows[0].state_json);
  record({ caseId: "G01-explain", before: picked, after: explainedRows });

  const estimate = await utter(compare, history, "매일 25분씩 볼 때 완료 예상만 보여 줘.",
    { name: "consult_learning_plan", args: { action: "estimate", changes: { availableSecondsPerDay: 1500 } } });
  assert.deepEqual(estimate.consultation.displayed.map((item: Json) => item.estimate.conditions.availableSecondsPerDay), [1500]);
  assert.equal(estimate.consultation.comparison, undefined);
  const outdated = await request(base + "/consultations/select-option", { ...select, revision: compare.revision });
  assert.equal(outdated.status, 409);
  const single = await snapshot(compare);
  unchanged(explainedRows, single);
  assert.equal(single.proposals.hash, explainedRows.proposals.hash);
  record({ caseId: "G01-single", before: explainedRows, after: single, oldComparisonStatus: outdated.status });

  const month = await prepareDialogueFixture({ pool, request }, "G02");
  const beforeMonth = await snapshot(month);
  const clarification = await utter(month, [], "다른 달 17일까지 마쳐야 해. 계획을 만들어 줘.",
    { name: "consult_learning_plan", args: { action: "propose", changes: { deadline: "2026-12-17" } } });
  assert.match(clarification.consultation.question, /마감|월|날짜/u);
  assert.equal(clarification.consultation.conditions.deadlineDate, undefined);
  assert.deepEqual(clarification.proposalCards, []);
  const afterMonth = await snapshot(month);
  unchanged(beforeMonth, afterMonth);
  assert.equal(afterMonth.proposals.hash, beforeMonth.proposals.hash);
  record({ caseId: "G02-month", before: beforeMonth, after: afterMonth });

  const time = await prepareDialogueFixture({ pool, request }, "G03", "P01", false, requireAlignedClock ? "native" : "fixed");
  if (requireAlignedClock) {
    assert.ok(time.studyDate);
    assert.equal(time.studyDate.corrected, false);
    assert.deepEqual(time.studyDate.dailyUsageAfter, [{ date: dialogueToday, spentSeconds: 600 }]);
    assert.ok(time.studyDate.sqlAfter.every(row => row.date === dialogueToday && row.createdAtSeoulDate === dialogueToday));
  }
  const beforeTime = await snapshot(time);
  assert.equal(beforeTime.completions.count, 1);
  assert.equal(beforeTime.feedback.count, 1);
  assert.equal(beforeTime.progress.count, 2);
  const completedItem = beforeTime.completions.rows[0].item_key;
  const times: Array<{ mode: "total" | "additional"; seconds: number; user: string; cap: number }> = [
    { mode: "additional", seconds: 1200, user: "이미 공부한 분량과 별개로 오늘 20분을 더 듣도록 다시 배치해 줘.", cap: 1800 },
    { mode: "total", seconds: 900, user: "오늘 수강은 들어 둔 시간까지 합쳐 총 15분까지만 하게 다시 배치해 줘.", cap: 900 },
    { mode: "total", seconds: 300, user: "이미 들은 시간까지 합쳐서 오늘은 총 5분만으로 다시 배치해 줘.", cap: 300 },
  ];
  let toApply: Json | undefined;
  for (const input of times) {
    const before = await snapshot(time);
    const result = await utter(time, [], input.user, { name: "propose_rebalance_plan",
      args: { selectionMode: "keep", todayTime: { mode: input.mode, seconds: input.seconds } } });
    const card = result.proposalCards[0];
    assert.equal(result.proposalCards.length, 1);
    const candidate = card.candidate;
    assert.equal(candidate.conditions.availableSecondsPerDay, 1200);
    assert.deepEqual(candidate.conditions.dateOverrides.find((entry: Json) => entry.date === dialogueToday),
      { date: dialogueToday, totalSeconds: input.cap });
    assert.deepEqual(candidate.progressSnapshot.dailyUsage, [{ studyDate: dialogueToday, spentSeconds: 600 }]);
    assert.ok(candidate.assignments.filter((item: Json) => item.date === dialogueToday)
      .reduce((sum: number, entry: Json) => sum + entry.durationSeconds, 0) <= Math.max(0, input.cap - 600));
    assert.ok(candidate.assignments.every((item: Json) => item.itemKey !== completedItem));
    const after = await snapshot(time);
    unchanged(before, after);
    assert.equal(after.proposals.count, before.proposals.count + 1);
    assert.ok(after.proposals.rows.some(row => row.id === card.proposal.proposalId));
    if (input.mode === "additional") toApply = card.proposal;
    record({ caseId: "G03-time", mode: input.mode, seconds: input.seconds, cap: input.cap, studyDate: time.studyDate, before, after });
  }
  assert.ok(toApply);
  const beforeApply = await snapshot(time);
  const applied = await request(base + `/proposals/${toApply.proposalId}/confirm`, { bindingToken: time.bindingToken, expectedBasis: toApply.expectedBasis });
  assert.equal(applied.status, 200, applied.body.code);
  const afterApply = await snapshot(time);
  assert.equal(afterApply.versions.count, beforeApply.versions.count + 1);
  for (const section of ["progress", "completions", "completionKeys", "feedback"] as const)
    assert.equal(afterApply[section].hash, beforeApply[section].hash, `명시 적용 후 실제 기록 변경 ${section}`);
  record({ caseId: "G03-confirm", before: beforeApply, after: afterApply });
  if (process.env.CONSULTATION_DIALOGUE_SELECTIVE_REPLAY === "1") await replaySelectiveRestore();
  record({ passed: true, fixedProviderCalls: fixedCalls, providerCalls: 0 });
  console.log("상담 PostgreSQL 대조 통과 · 비교 역순·선택/stale·단일안·설명·모호한 월·총량/추가·계획/학습 기록 보호 · 실제 모델 0회");
} catch (error) {
  record({ passed: false, fixedProviderCalls: fixedCalls, providerCalls: 0, error: error instanceof Error ? error.message : String(error) });
  throw error;
} finally { await app.close(); await pool.end(); globalThis.Date = realDate; }
