import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openLearningPlanTestPool, startLearningPlanHttpServer, type LearningPlanHttpServer } from "../test/helpers/learning-plan-http-harness.js";
import { createSourcePlanStudent, cleanupSourcePlanStudents, readOriginalRows, checkSourcePlan } from "../test/helpers/source-plan-fixture.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";
import { checkLearningPlanIndependently } from "../test/helpers/learning-plan-independent-check.js";
import type { LearningPlanCandidate } from "../src/learning-plan/learning-plan.repository.js";
import type { UserLearningSource } from "../src/learning-source/learning-source.types.js";

type Basis = { planId: string | null; currentVersionId: string | null; planRevision: number; completionRevision: number; sourceHash: string };
type Card = { kind: "proposed"; candidate: LearningPlanCandidate; proposal: { proposalId: string; expectedBasis: Basis } };
type Plan = { plan: { planId: string; currentVersionId: string }; basis: Basis; version: { candidate: LearningPlanCandidate; sourceHash: string };
  assignments: LearningPlanCandidate["assignments"]; progress: Array<{ itemKey: string; positionSeconds: number; carryoverSinceDate: string | null }>;
  dailyUsage: Array<{ studyDate: string; spentSeconds: number }>; completions: unknown[] };
const pool = await openLearningPlanTestPool();
const original = await readOriginalRows(pool), students: string[] = [], checks: string[] = [];
let api: LearningPlanHttpServer | undefined, stage = "준비", cleaned = false, restarted = false;
try {
  const owner = await student(), other = await student();
  api = await startLearningPlanHttpServer();
  let token = await bind(owner); const otherToken = await bind(other);
  const sourceA = await register(token, "수학", [4200, 1800, 2400]);
  const sourceB = await register(token, "국어", [1200, 900, 1500]);
  const sourceForeign = await register(otherToken, "수학", [4200, 1800]);
  const selections = [sourceA, sourceB].map(source => ({ kind: "user", sourceId: source.sourceId, versionId: source.versionId }));
  const today = seoulDate();
  const create = { bindingToken: token, sourceSelections: selections, startDate: addDays(today, -2), deadlineDate: addDays(today, 9), availableSecondsPerDay: 3000 };
  stage = "원본 소유권과 제안 불변";
  const initial = await readLearningPlanStateAudit(pool, owner);
  await request("/proposals/create", { ...create, sourceSelections: [{ kind: "user", sourceId: sourceForeign.sourceId, versionId: sourceForeign.versionId }] }, 404);
  await request("/proposals/create", { ...create, sourceSelections: [{ kind: "user", sourceId: sourceA.sourceId, versionId: sourceForeign.versionId }] }, 404);
  const card = await request<Card>("/proposals/create", create);
  assert.equal(card.kind, "proposed"); assert.equal(card.candidate.items.length, 6);
  assert.ok(!JSON.stringify(card).includes('"catalogHash":'));
  assert.deepEqual(await readLearningPlanStateAudit(pool, owner), initial);
  await confirm(otherToken, card, 404);
  await confirm(token, card); assert.equal((await confirm(token, card)).replayed, true);
  let plan = await current(token); await check(plan, owner);
  await request("/proposals/create", create, 409);
  checks.push("개인목록단독6항목·링크/제공처/LLM불필요·원본소유·제안불변·확정/재확정·내부hash비노출");

  stage = "명시 부분 이동과 밖의 범위 보존";
  const move = validMove(plan);
  assert.ok(move, "이동 검증용 여유 있는 입력에서 유효한 이동을 찾지 못했습니다.");
  const outside = plan.assignments.filter(row => row.segmentKey !== move.segmentKey);
  const adjusted = await request<Card>("/proposals/adjust", { bindingToken: token, expectedBasis: plan.basis, moves: [move] });
  assert.equal(adjusted.kind, "proposed"); assert.deepEqual(adjusted.candidate.assignments.filter(row => row.segmentKey !== move.segmentKey), outside);
  const beforeAdjust = await readLearningPlanStateAudit(pool, owner);
  await confirm(token, adjusted); plan = await current(token); await check(plan, owner);
  assert.deepEqual(plan.assignments, adjusted.candidate.assignments);
  assert.notDeepEqual(await readLearningPlanStateAudit(pool, owner), beforeAdjust);
  checks.push("부분이동은명시구간만변경·독립구간/선수순서/시간/SQL검사");

  stage = "부분 진도·완료·첫 피드백의 재시도";
  const onlyToday = await request<Card>("/proposals/rebalance", { bindingToken:token, expectedBasis:plan.basis, todayTime:{mode:"total",seconds:1800} });
  assert.equal(onlyToday.candidate.conditions.availableSecondsPerDay,create.availableSecondsPerDay);
  assert.equal(onlyToday.candidate.normalizedDays.find(d=>d.date===today)?.capacitySeconds,1800);
  await confirm(token,onlyToday); plan=await current(token); await check(plan,owner);
  assert.deepEqual(plan.assignments,onlyToday.candidate.assignments);
  assert.equal(plan.version.candidate.conditions.availableSecondsPerDay,3000);
  const beforeRecordCard=await request<Card>("/proposals/rebalance",{bindingToken:token,expectedBasis:plan.basis,availableSecondsPerDay:3600});
  const partial = plan.version.candidate.items.find(item => item.durationSeconds === 4200)!;
  const finished = plan.version.candidate.items.find(item => item.durationSeconds === 1200)!;
  const partialEvent = { bindingToken: token, itemKey: partial.itemKey, idempotencyKey: randomUUID(), positionSeconds: 2100, spentSeconds: 2100 };
  await request("/progress", partialEvent); assert.equal((await request<{ replayed: boolean }>("/progress", partialEvent)).replayed, true);
  const recordedState=await readLearningPlanStateAudit(pool,owner);
  await confirm(token,beforeRecordCard,409);
  assert.deepEqual(await readLearningPlanStateAudit(pool,owner),recordedState);
  checks.push("제안배정과확정후DB일치·오늘30분/평소50분·부분수강후옛제안409/상태보존");
  await request("/progress", { ...partialEvent, spentSeconds: 2101 }, 409);
  const completion = { bindingToken: token, itemKey: finished.itemKey, idempotencyKey: randomUUID(), positionSeconds: 1200, spentSeconds: 1200 };
  await request("/progress", completion); assert.equal((await request<{ replayed: boolean }>("/progress", completion)).replayed, true);
  const feedback = { bindingToken: token, itemKey: finished.itemKey, idempotencyKey: randomUUID(), feedback: { understandingLevel: 4, focusLevel: 3 } };
  await request("/feedback", feedback); assert.equal((await request<{ replayed: boolean }>("/feedback", feedback)).replayed, true);
  await request("/progress", { ...partialEvent, bindingToken: otherToken, idempotencyKey: randomUUID() }, 404);
  plan = await current(token);
  assert.equal(plan.dailyUsage.find(day => day.studyDate === today)?.spentSeconds, 3300);
  const actualRecord = structuredClone({ progress: plan.progress, completions: plan.completions, dailyUsage: plan.dailyUsage });
  const usage = (await pool.query('SELECT sum(spent_seconds)::int AS seconds FROM learning_plan_progress_events WHERE plan_id=$1', [plan.plan.planId])).rows[0].seconds;
  assert.equal(usage, 3300);
  checks.push("2100초부분+1200초완료·위치/시간중복가산차단·첫피드백재시도·다른학생기록차단·독립SQL");

  stage = "실제 잔여와 오늘 추가시간의 전체 재편성";
  const beforeRebalance = await readLearningPlanStateAudit(pool, owner);
  const rebalanced = await request<Card>("/proposals/rebalance", { bindingToken: token, expectedBasis: plan.basis, todayTime: { mode: "additional", seconds: 1800 } });
  assert.equal(rebalanced.kind, "proposed");
  assert.equal(rebalanced.candidate.normalizedDays.find(day => day.date === today)?.capacitySeconds, 5100);
  assert.deepEqual(await readLearningPlanStateAudit(pool, owner), beforeRebalance);
  await confirm(token, rebalanced); plan = await current(token); await check(plan, owner);
  assert.equal(plan.assignments.find(row => row.itemKey === partial.itemKey)?.startOffsetSeconds, 2100);
  assert.ok(plan.assignments.every(row => row.itemKey !== finished.itemKey));
  assert.deepEqual(plan.completions, actualRecord.completions); assert.deepEqual(plan.dailyUsage, actualRecord.dailyUsage);
  const carry = new Map(plan.progress.filter(item => item.carryoverSinceDate).map(item => [item.itemKey, item.carryoverSinceDate]));
  assert.ok(carry.size, "과거 예정이 있는 입력에서 이월이 사라졌습니다.");
  checks.push("남은분량만재편성·완료/피드백/실사용보존·today추가1800→총5100·이월기준일생성");

  stage = "전체 시간 변경·revision 충돌·이월일 유지";
  const first = await request<Card>("/proposals/rebalance", { bindingToken: token, expectedBasis: plan.basis, availableSecondsPerDay: 3600 });
  const second = await request<Card>("/proposals/rebalance", { bindingToken: token, expectedBasis: plan.basis, availableSecondsPerDay: 4200 });
  await confirm(token, first); await confirm(token, second, 409);
  plan = await current(token); await check(plan, owner);
  for (const [key, date] of carry) assert.equal(plan.progress.find(item => item.itemKey === key)?.carryoverSinceDate, date);
  const failedState = await readLearningPlanStateAudit(pool, owner);
  const shortage = await request<{ kind: string; alternatives: unknown[] }>("/proposals/rebalance", { bindingToken: token, expectedBasis: plan.basis, deadlineDate: today, availableSecondsPerDay: 0, dateOverrides: [] });
  assert.equal(shortage.kind, "not-plannable"); assert.ok(shortage.alternatives.length);
  assert.deepEqual(await readLearningPlanStateAudit(pool, owner), failedState);
  checks.push("경합제안stale409·이월최초일유지·용량부족/대안/실패불변");

  stage = "원본 변경 재검사";
  const stale = await request<Card>("/proposals/rebalance", { bindingToken: token, expectedBasis: plan.basis, deadlineDate: addDays(today, 10) });
  try {
    await pool.query("UPDATE learning_source_items SET duration_seconds=duration_seconds+1 WHERE id=$1", [sourceA.items[0].itemId]);
    await confirm(token, stale, 409);
  } finally { await pool.query("UPDATE learning_source_items SET duration_seconds=$2 WHERE id=$1", [sourceA.items[0].itemId, sourceA.items[0].durationSeconds]); }
  assert.deepEqual(await readLearningPlanStateAudit(pool, owner), failedState);
  checks.push("저장해시열이같아도실제원본변조는확정거절·원본복구·계획불변");

  stage = "확정 원자 롤백과 재시도";
  const atomic = await request<Card>("/proposals/rebalance", { bindingToken: token, expectedBasis: plan.basis, deadlineDate: addDays(today, 11) });
  const failureName = `test_source_plan_${randomUUID().replaceAll("-", "")}`;
  const beforeAtomic = await readLearningPlanStateAudit(pool, owner);
  try {
    await pool.query(`CREATE FUNCTION ${failureName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '검증 확정 실패'; END $$`);
    await pool.query(`CREATE TRIGGER ${failureName} BEFORE INSERT ON learning_plan_assignments FOR EACH ROW EXECUTE FUNCTION ${failureName}()`);
    await confirm(token, atomic, 500); assert.deepEqual(await readLearningPlanStateAudit(pool, owner), beforeAtomic);
  } finally { await pool.query(`DROP TRIGGER IF EXISTS ${failureName} ON learning_plan_assignments`); await pool.query(`DROP FUNCTION IF EXISTS ${failureName}()`); }
  await confirm(token, atomic); assert.equal((await confirm(token, atomic)).replayed, true);
  plan = await current(token); await check(plan, owner);
  checks.push("실제확정저장실패전체rollback·같은제안재시도·재확정단일적용");

  stage = "실제 프로세스 재시작";
  const pid = api.pid, storedState = await readLearningPlanStateAudit(pool, owner);
  await api.stop(); api = await startLearningPlanHttpServer(); assert.notEqual(api.pid, pid); restarted = true;
  await request("/current", { bindingToken: token }, 401); token = await bind(owner);
  assert.deepEqual(await current(token), plan); assert.deepEqual(await readLearningPlanStateAudit(pool, owner), storedState); await check(plan, owner);
  checks.push("다른PID재시작·결속갱신·개인원본계획/실제기록SQL복구");
} catch {
  console.error(`개인 목록 계획 HTTP 검증 실패 단계: ${stage}. 비밀값·원문 데이터는 출력하지 않습니다.`); process.exitCode = 1;
} finally {
  try { await api?.stop(); await cleanupSourcePlanStudents(pool, students); assert.deepEqual(await readOriginalRows(pool), original); cleaned = true; }
  catch { console.error("개인 목록 계획 검증 정리/사전 원본 대조 실패."); process.exitCode = 1; }
  await pool.end();
}
if (!process.exitCode) console.log(JSON.stringify({ checks, actualProcessRestart: restarted, fixtureCleaned: cleaned, providerCalls: 0 }));
async function student() { const id = await createSourcePlanStudent(pool); students.push(id); return id; }
async function bind(studentId: string) { return (await api!.request<{ bindingToken: string }>("/api/llm-chat/bind", { studentId })).bindingToken; }
async function register(bindingToken: string, subjectCode: string, durations: number[]) {
  const draft = { title: `${subjectCode} 직접 목록`, subjectCode, orderConfirmed: true, items: durations.map((durationSeconds, i) => ({ title: `${subjectCode} 항목${i + 1}`, sequence: (i + 1) * 10, durationSeconds })) };
  const review = await api!.request<{ reviewToken: string }>("/api/learning-source-reviews", { bindingToken, metadataOnly: true, draft });
  return (await api!.request<{ source: UserLearningSource }>("/api/learning-sources", { bindingToken, metadataOnly: true, draft, reviewToken: review.reviewToken, idempotencyKey: randomUUID() }, 201)).source;
}
async function request<T = Record<string, unknown>>(path: string, body: unknown, status = 200) { return api!.request<T>("/api/source-learning-plans" + path, body, status); }
async function confirm(bindingToken: string, card: Card, status = 200) { return request<{ replayed: boolean }>(`/proposals/${card.proposal.proposalId}/confirm`, { bindingToken, expectedBasis: card.proposal.expectedBasis }, status); }
async function current(bindingToken: string) { return request<Plan>("/current", { bindingToken }); }
async function check(plan: Plan, studentId: string) { assert.ok(!JSON.stringify(plan).includes('"catalogHash":')); return checkSourcePlan(pool, studentId, plan); }
function validMove(plan: Plan) {
  const candidate = plan.version.candidate, snapshot = candidate.progressSnapshot!;
  const catalog = candidate.items.map(item => ({ ...item }));
  for (const segment of plan.assignments) for (const day of candidate.normalizedDays) {
    if (day.date === segment.date || day.date < seoulDate()) continue;
    const move = { segmentKey: segment.segmentKey, date: day.date, order: 1000 };
    const changed = plan.assignments.map(row => row.segmentKey === move.segmentKey ? { ...row, date: move.date, order: move.order } : row);
    try { checkLearningPlanIndependently({ catalog, items: candidate.items.map(item => ({ ...item, positionSeconds: snapshot.progress.find(p => p.itemKey === item.itemKey)?.positionSeconds ?? 0 })),
      segments: changed, capacities: candidate.normalizedDays, dailyUsage: snapshot.dailyUsage }); return move; } catch { /* 다른 명시 이동 후보 확인 */ }
  }
}
function seoulDate() { return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
function addDays(date: string, days: number) { const value = new Date(date + "T00:00:00Z"); value.setUTCDate(value.getUTCDate() + days); return value.toISOString().slice(0, 10); }
