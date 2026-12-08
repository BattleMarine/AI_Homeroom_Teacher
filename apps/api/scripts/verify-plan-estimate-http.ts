import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openLearningPlanTestPool, startLearningPlanHttpServer, type LearningPlanHttpServer } from "../test/helpers/learning-plan-http-harness.js";
import { checkSourcePlan, cleanupSourcePlanStudents, createSourcePlanStudent, readOriginalRows } from "../test/helpers/source-plan-fixture.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import type { LearningPlanBasis, LearningPlanCandidate, LearningPlanSaveProposalInput } from "../src/learning-plan/learning-plan.repository.js";
import type { UserLearningSource } from "../src/learning-source/learning-source.types.js";

type Basis = Omit<LearningPlanBasis, "catalogHash"> & { sourceHash: string };
type Card = { kind: "proposed"; candidate: LearningPlanCandidate; proposal: { proposalId: string; expectedBasis: Basis } };
type Estimate = { kind: "estimated"; completionDate: string; studyDayCount: number; calendarDayCount: number;
  conditions: LearningPlanCandidate["conditions"]; assignments: LearningPlanCandidate["assignments"]; totalDurationSeconds: number };
type Plan = Parameters<typeof checkSourcePlan>[2] & { basis: Basis };

const pool = await openLearningPlanTestPool();
const original = await readOriginalRows(pool);
const students: string[] = [];
const checks: string[] = [];
let api: LearningPlanHttpServer | undefined, stage = "준비", fixtureCleaned = false, verifiedRestarts = 0;
try {
  api = await startLearningPlanHttpServer();
  const studentId = await createSourcePlanStudent(pool);
  students.push(studentId);
  let token = await bind(studentId);
  const source = await register(token);
  // API 실제 시계에 의존해 과거가 되지 않는 금요일을 사용한다.
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const datePart = (type: Intl.DateTimeFormatPartTypes) => today.find(part => part.type === type)!.value;
  const start = new Date(Date.UTC(Number(datePart("year")), Number(datePart("month")) - 1, Number(datePart("day"))));
  const friday = addDays(start.toISOString().slice(0, 10), (5 - start.getUTCDay() + 7) % 7 || 7);
  const saturday = addDays(friday, 1), sunday = addDays(friday, 2), monday = addDays(friday, 3), tuesday = addDays(friday, 4);
  const selection = { kind: "user", sourceId: source.sourceId, versionId: source.versionId };
  const conditions = { startDate: friday, deadlineDate: tuesday, availableSecondsPerDay: 1200, restWeekdays: [6, 7],
    maxItemsPerDay: 1, dateOverrides: [{ date: tuesday, totalSeconds: 900 }] };
  const { deadlineDate: _, ...estimateConditions } = conditions;
  const request = { bindingToken: token, sourceSelections: [selection], ...conditions };
  const initial = await audit(studentId);

  stage = "읽기 전용 견적과 명시 토요일 예외";
  const estimate = await send<Estimate>("/estimate", { bindingToken: token, sourceSelections: [selection], ...estimateConditions });
  assert.equal(estimate.kind, "estimated");
  assert.equal(estimate.completionDate, tuesday);
  assert.equal(estimate.studyDayCount, 3);
  assert.equal(estimate.calendarDayCount, 5);
  assert.deepEqual(estimate.conditions, estimateConditions);
  const saturdayEstimate = await send<Estimate>("/estimate", { bindingToken: token, sourceSelections: [selection],
    ...estimateConditions, dateOverrides: [{ date: saturday, totalSeconds: 900 }] });
  assert.equal(saturdayEstimate.kind, "estimated");
  assert.equal(saturdayEstimate.completionDate, monday);
  assert.deepEqual(saturdayEstimate.assignments.map(({ date, durationSeconds }) => [date, durationSeconds]),
    [[friday, 1200], [saturday, 600], [monday, 600]]);
  const restOnly = await send<{ kind: string; proposal: null }>("/estimate", { ...request, startDate: sunday, deadlineDate: sunday });
  assert.equal(restOnly.kind, "not-plannable");
  assert.equal(restOnly.proposal, null);
  assert.deepEqual(await audit(studentId), initial);
  assert.equal(await proposalCount(studentId), 0);
  checks.push("견적은쓰기0·금→월→화·토요일만900초예외·휴일만남으면불가");

  stage = "월요일 마감과 하루 상한 양성 대조";
  const impossible = await send<{ kind: string; code: string; shortageItems: number; proposal: null }>("/proposals/create",
    { ...request, deadlineDate: monday });
  assert.equal(impossible.kind, "not-plannable");
  assert.equal(impossible.code, "INSUFFICIENT_DAILY_ITEM_CAPACITY");
  assert.equal(impossible.shortageItems, 1);
  assert.equal(impossible.proposal, null);
  assert.equal(await proposalCount(studentId), 0);
  const { maxItemsPerDay: __, ...withoutCap } = request;
  const unlimited = await send<Card>("/proposals/create", { ...withoutCap, deadlineDate: monday });
  assert.equal(unlimited.kind, "proposed");
  assert.deepEqual(segmentsOf(unlimited), [[friday, 1, 0, 1200], [monday, 1, 1200, 1800], [monday, 2, 0, 600]]);
  checks.push("월요일마감·상한유지시불가·상한해제시월요일서로다른두강의");

  stage = "제안 후보·저장 검증·명시 확정";
  const card = await send<Card>("/proposals/create", request);
  assert.equal(card.kind, "proposed");
  assert.deepEqual(segmentsOf(card), [[friday, 1, 0, 1200], [monday, 1, 1200, 1800], [tuesday, 2, 0, 600]]);
  assert.deepEqual(card.candidate.conditions, conditions);
  assert.deepEqual(card.candidate.normalizedDays.map(day => [day.date, day.capacitySeconds, day.maxItemsPerDay]),
    [[friday, 1200, 1], [saturday, 0, 1], [sunday, 0, 1], [monday, 1200, 1], [tuesday, 900, 1]]);
  const stored = (await pool.query<{ expected_basis_json: LearningPlanBasis; input_json: Omit<LearningPlanSaveProposalInput, "studentId" | "expectedBasis"> }>(
    "SELECT expected_basis_json,input_json FROM learning_plan_proposals WHERE student_id=$1 AND id=$2",
    [studentId, card.proposal.proposalId])).rows[0];
  assert.deepEqual(stored.input_json.candidate, card.candidate);
  const wrongDays = structuredClone(stored.input_json.candidate);
  delete wrongDays.normalizedDays[0].maxItemsPerDay;
  await assert.rejects(createPostgresLearningPlanRepository(pool).saveProposal({
    ...stored.input_json, studentId, expectedBasis: stored.expected_basis_json, candidate: wrongDays,
  }), { code: "INVALID_CANDIDATE" });
  assert.equal(await proposalCount(studentId), 2);
  assert.deepEqual(await audit(studentId), initial);
  await confirm(token, card);
  let plan = await current(token);
  const originalVersionId = plan.plan.currentVersionId;
  assert.deepEqual(plan.version.candidate, card.candidate);
  await checkSourcePlan(pool, studentId, plan);
  checks.push("제안후학습상태불변·정규화누락저장거부·확정후JSON/배정독립SQL일치");

  stage = "부분 수강 후 실제 프로세스 재시작";
  const firstItem = plan.version.candidate.items.find(item => item.sequence === 1)!;
  await send("/progress", { bindingToken: token, itemKey: firstItem.itemKey, idempotencyKey: randomUUID(), positionSeconds: 300, spentSeconds: 300 });
  plan = await current(token);
  assert.equal(plan.progress?.find(item => item.itemKey === firstItem.itemKey)?.positionSeconds, 300);
  assert.equal(plan.dailyUsage?.reduce((total, day) => total + day.spentSeconds, 0), 300);
  await checkSourcePlan(pool, studentId, plan);
  token = await reopen(studentId, plan);
  const beforeEstimate = await audit(studentId);
  const proposalsBeforeEstimate = await proposalCount(studentId);
  const afterProgress = await send<Estimate>("/estimate", { bindingToken: token, sourceSelections: [selection], ...estimateConditions });
  assert.equal(afterProgress.kind, "estimated");
  assert.equal(afterProgress.totalDurationSeconds, 2100);
  assert.equal(afterProgress.assignments[0]?.itemKey, firstItem.itemKey);
  assert.equal(afterProgress.assignments[0]?.startOffsetSeconds, 300);
  assert.equal(await proposalCount(studentId), proposalsBeforeEstimate);
  assert.deepEqual(await audit(studentId), beforeEstimate);
  checks.push("재시작후이미확정된같은목록견적·실제300초제외하여2100초·추가제안/학습쓰기없음");

  stage = "전체 재편성과 버전·진도 보존";
  const beforeRebalance = await audit(studentId);
  const revisedDeadline = addDays(tuesday, 1);
  const rebalanced = await send<Card>("/proposals/rebalance", { bindingToken: token, expectedBasis: plan.basis,
    fromDate: friday, deadlineDate: revisedDeadline, availableSecondsPerDay: 1500 });
  assert.equal(rebalanced.kind, "proposed");
  assert.deepEqual(rebalanced.candidate.conditions, { ...conditions, deadlineDate: revisedDeadline, availableSecondsPerDay: 1500 });
  const revisedSegments = rebalanced.candidate.assignments;
  assert.deepEqual(revisedSegments.map(({ itemKey, startOffsetSeconds, endOffsetSeconds }) => [itemKey, startOffsetSeconds, endOffsetSeconds]),
    [[firstItem.itemKey, 300, 1800], [plan.version.candidate.items.find(item => item.sequence === 2)!.itemKey, 0, 600]]);
  assert.equal(new Set(revisedSegments.map(({ date }) => date)).size, 2);
  assert.ok(revisedSegments.every(({ date }) => date >= friday && date <= revisedDeadline && date !== saturday && date !== sunday));
  assert.deepEqual(await audit(studentId), beforeRebalance);
  await confirm(token, rebalanced);
  const updated = await current(token);
  assert.notEqual(updated.plan.currentVersionId, originalVersionId);
  assert.deepEqual(updated.version.candidate, rebalanced.candidate);
  assert.deepEqual(updated.progress, plan.progress);
  assert.deepEqual(updated.dailyUsage, plan.dailyUsage);
  await checkSourcePlan(pool, studentId, updated);
  const history = await pool.query("SELECT candidate_json FROM learning_plan_versions WHERE id=$1 AND plan_id=$2",
    [originalVersionId, plan.plan.planId]);
  assert.deepEqual(history.rows[0]?.candidate_json, card.candidate);
  await reopen(studentId, updated);
  checks.push("부분수강300초·조건/예외보존·재편성전불변·확정후300초부터·이전버전보존·실제PID두차례변경");
} catch (error) {
  const detail = error instanceof assert.AssertionError ? error.message.split("\n")[0] : undefined;
  console.error(`일정 견적 검증 실패 단계: ${stage}.${detail ? ` ${detail}` : ""}`);
  process.exitCode = 1;
} finally {
  try {
    await api?.stop();
    await cleanupSourcePlanStudents(pool, students);
    assert.deepEqual(await readOriginalRows(pool), original);
    fixtureCleaned = true;
  } catch {
    console.error("일정 견적 검증의 테스트 데이터 정리에 실패했습니다.");
    process.exitCode = 1;
  } finally { await pool.end(); }
}
if (!process.exitCode) console.log(JSON.stringify({ checks, verifiedRestarts, fixtureCleaned, providerCalls: 0 }));

function bind(studentId: string) {
  return api!.request<{ bindingToken: string }>("/api/llm-chat/bind", { studentId }).then(result => result.bindingToken);
}
async function register(bindingToken: string) {
  const draft = { title: "일정 견적 합성 목록", subjectCode: "수학", orderConfirmed: true,
    items: [1800, 600].map((durationSeconds, index) => ({ title: `합성 강의 ${index + 1}`, sequence: index + 1, durationSeconds })) };
  const body = { bindingToken, metadataOnly: true, draft };
  const { reviewToken } = await api!.request<{ reviewToken: string }>("/api/learning-source-reviews", body);
  const { source } = await api!.request<{ source: UserLearningSource }>("/api/learning-sources",
    { ...body, reviewToken, idempotencyKey: randomUUID() }, 201);
  return source;
}
function send<T>(path: string, body: unknown) {
  return api!.request<T>(`/api/source-learning-plans${path}`, body);
}
function confirm(bindingToken: string, card: Card) {
  return send(`/proposals/${card.proposal.proposalId}/confirm`, { bindingToken, expectedBasis: card.proposal.expectedBasis });
}
function current(bindingToken: string) { return send<Plan>("/current", { bindingToken }); }
function audit(studentId: string) { return readLearningPlanStateAudit(pool, studentId); }
async function proposalCount(studentId: string) {
  const result = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM learning_plan_proposals WHERE student_id=$1", [studentId]);
  return result.rows[0].count;
}
async function reopen(studentId: string, plan: Plan) {
  const state = await audit(studentId);
  const pid = api!.pid;
  await api!.stop();
  api = await startLearningPlanHttpServer();
  assert.notEqual(api.pid, pid);
  const token = await bind(studentId);
  assert.deepEqual(await current(token), plan);
  assert.deepEqual(await audit(studentId), state);
  await checkSourcePlan(pool, studentId, plan);
  verifiedRestarts++;
  return token;
}
function segmentsOf(card: Card) {
  return card.candidate.assignments.map(segment =>
    [segment.date, card.candidate.items.find(item => item.itemKey === segment.itemKey)!.sequence,
      segment.startOffsetSeconds, segment.endOffsetSeconds]);
}
function addDays(date: string, days: number) {
  return new Date(Date.parse(date + "T00:00:00Z") + days * 86400_000).toISOString().slice(0, 10);
}
