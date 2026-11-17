import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openLearningPlanTestPool, startLearningPlanHttpServer, type LearningPlanHttpServer } from "../test/helpers/learning-plan-http-harness.js";
import { createSourcePlanStudent, cleanupSourcePlanStudents, readOriginalRows } from "../test/helpers/source-plan-fixture.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";
import { checkMixedPlan } from "../test/helpers/mixed-plan-check.js";
import type { LearningPlanCandidate, LearningPlanBasis } from "../src/learning-plan/learning-plan.repository.js";
import type { UserLearningSource } from "../src/learning-source/learning-source.types.js";

type Basis = Omit<LearningPlanBasis, "catalogHash"> & { sourceHash: string };
type Card = { kind: string; candidate: LearningPlanCandidate; proposal: { proposalId: string; expectedBasis: Basis } };
type Plan = { plan: { planId: string; currentVersionId: string }; basis: Basis; version: { candidate: LearningPlanCandidate };
  assignments: LearningPlanCandidate["assignments"]; progress: Array<{ itemKey: string; positionSeconds: number; carryoverSinceDate: string | null }>;
  dailyUsage: unknown[]; completions: unknown[] };
const pool = await openLearningPlanTestPool(), original = await readOriginalRows(pool), students: string[] = [], checks: string[] = [], startupMs:number[]=[];
let api: LearningPlanHttpServer | undefined, stage = "준비", cleaned = false, restarted = false, token = "";
try {
  const owner = await student(), other = await student(); api = await startLearningPlanHttpServer();
  startupMs.push(api.startupMs);
  token = await bind(owner); const foreign = await bind(other);
  const provider = await register(token, "가상 제공처"), direct = await register(token, null), hidden = await register(foreign, "타인 전용");
  const ownChoices = [provider, direct].map(s => ({ kind: "user", sourceId: s.sourceId, versionId: s.versionId }));
  const catalog = (await pool.query('SELECT id AS "courseId",primary_subject AS "subjectCode" FROM courses ORDER BY id')).rows;
  assert.equal(catalog.length, 3); const choices = [...catalog.map(row => ({ kind: "catalog", ...row })), ...ownChoices];
  const today = seoulDate(), deadline = addDays(today, 240);
  stage = "공통 후보와 초안의 읽기 경계";
  const beforeCandidates = await readOriginalRows(pool);
  const candidates = await api.request<{ candidates: Array<{ title: string; selection: { sourceId?: string }; visibility: string; reason: string }> }>("/api/learning-sources/candidates/query", { bindingToken: token });
  assert.equal(candidates.candidates.length, 5); assert.equal(candidates.candidates.filter(x => x.title === "같은 이름").length, 2);
  assert.ok(!JSON.stringify(candidates).includes(hidden.sourceId));
  const recommended = await api.request<{ candidates: unknown[]; placementComputed: boolean }>("/api/learning-sources/candidates/recommend", { bindingToken: token, query: "같은 이름" });
  assert.equal(recommended.candidates.length, 2); assert.equal(recommended.placementComputed, false);
  await api.request("/api/learning-sources/candidates/get", { bindingToken: foreign, selection: ownChoices[0] }, 404);
  const draft = await api.request<{ draft: { orderConfirmed: boolean; items: Array<{ durationSeconds?: number }> }; issues: unknown[] }>("/api/learning-source-drafts", {
    bindingToken: token, draft: { title: "정보 누락", subjectCode: "국어", orderConfirmed: true, items: [{ title: "시간과 순서 없음" }] } });
  assert.equal(draft.draft.orderConfirmed, false); assert.equal(draft.draft.items[0].durationSeconds, undefined); assert.ok(draft.issues.length);
  assert.deepEqual(await readOriginalRows(pool), beforeCandidates);
  checks.push("공개3+개인2후보·동명/동일외부ID분리·타인비노출·추천미계산·누락초안/순서확인강제·저장불변");

  stage = "기존 EBSi 전체 계획과 실제 기록 준비";
  const old = await api.request<{ kind: string; candidate: LearningPlanCandidate; proposal: { proposalId: string; expectedBasis: LearningPlanBasis } }>("/api/learning-plans/proposals/create", {
    studentId: owner, selections: catalog, startDate: addDays(today, -2), deadlineDate: deadline, availableSecondsPerDay: 6000 });
  assert.equal(old.kind, "proposed"); assert.equal(old.candidate.items.length, 126);
  assert.equal(old.candidate.items.reduce((sum, item) => sum + item.durationSeconds, 0), 419939);
  await api.request(`/api/learning-plans/proposals/${old.proposal.proposalId}/confirm`, { studentId: owner, expectedBasis: old.proposal.expectedBasis });
  let plan = await current(); const oldVersion = plan.plan.currentVersionId;
  const oldJson = (await pool.query("SELECT candidate_json::text raw FROM learning_plan_versions WHERE id=$1", [oldVersion])).rows[0].raw;
  const finished = plan.version.candidate.items[0], partial = plan.version.candidate.items[1];
  const actual = { bindingToken: token, itemKey: partial.itemKey, idempotencyKey: randomUUID(), positionSeconds: 120, spentSeconds: 120 };
  await request("/progress", actual); assert.equal((await request<{ replayed: boolean }>("/progress", actual)).replayed, true);
  await request("/progress", { bindingToken: token, itemKey: finished.itemKey, idempotencyKey: randomUUID(), positionSeconds: finished.durationSeconds, spentSeconds: 300 });
  await request("/feedback", { bindingToken: token, itemKey: finished.itemKey, idempotencyKey: randomUUID(), feedback: { understandingLevel: 4, focusLevel: 4 } });
  plan = await current(); const records = structuredClone({ completions: plan.completions, dailyUsage: plan.dailyUsage });
  checks.push("실제EBSi126강419939초·기존계획공통조회·부분진도재시도·완료/피드백");

  stage = "명시 혼합 전환과 원자적 동시 확정";
  const before = await readLearningPlanStateAudit(pool, owner);
  const mixed = await request<Card>("/proposals/rebalance", { bindingToken: token, expectedBasis: plan.basis, sourceSelections: choices });
  assert.equal(mixed.kind, "proposed"); assert.equal(mixed.candidate.items.length, 130);
  assert.equal(mixed.candidate.catalogSnapshot.length, 3); assert.equal(mixed.candidate.sourceSnapshots?.length, 2);
  assert.equal(mixed.candidate.items.find(x => x.lessonId === finished.lessonId)?.itemKey, finished.itemKey);
  assert.deepEqual(await readLearningPlanStateAudit(pool, owner), before);
  await confirm(foreign, mixed, 404);
  const concurrent = await Promise.all([confirm(token, mixed), confirm(token, mixed), confirm(token, mixed)]);
  assert.equal(concurrent.filter(x => !x.replayed).length, 1);
  plan = await current(); await checkMixedPlan(pool, owner, plan);
  assert.deepEqual(plan.completions, records.completions); assert.deepEqual(plan.dailyUsage, records.dailyUsage);
  assert.equal(plan.progress.find(x => x.itemKey === partial.itemKey)?.positionSeconds, 120);
  assert.ok(!plan.assignments.some(x => x.itemKey === finished.itemKey));
  assert.equal((await pool.query("SELECT candidate_json::text raw FROM learning_plan_versions WHERE id=$1", [oldVersion])).rows[0].raw, oldJson);
  const historical = await request<Plan>("/current", { bindingToken: token, versionId: oldVersion });
  assert.equal(historical.version.candidate.items.length, 126);
  checks.push("명시혼합전환130항목·확인전불변·동시확정1회·실제FK/구간/시간/순서SQL대조·기록/과거JSON보존");

  stage = "양쪽 실제 원본 재검사와 stale 차단";
  const stale = await request<Card>("/proposals/rebalance", { bindingToken: token, expectedBasis: plan.basis, deadlineDate: addDays(deadline, 1) });
  const lesson = (await pool.query("SELECT id,title FROM lessons WHERE course_id=$1 ORDER BY sequence LIMIT 1", [catalog[0].courseId])).rows[0];
  try { await pool.query("UPDATE lessons SET title=$2 WHERE id=$1", [lesson.id, lesson.title + " 검증"]); await confirm(token, stale, 409); }
  finally { await pool.query("UPDATE lessons SET title=$2 WHERE id=$1", [lesson.id, lesson.title]); }
  try { await pool.query("UPDATE learning_source_items SET duration_seconds=duration_seconds+1 WHERE id=$1", [provider.items[0].itemId]); await confirm(token, stale, 409); }
  finally { await pool.query("UPDATE learning_source_items SET duration_seconds=$2 WHERE id=$1", [provider.items[0].itemId, provider.items[0].durationSeconds]); }
  assert.deepEqual(await current(), plan);
  await confirm(token, stale); await confirm(token, stale);
  await request("/proposals/rebalance", { bindingToken: token, expectedBasis: plan.basis, deadlineDate: addDays(deadline, 2) }, 409);
  plan = await current(); await checkMixedPlan(pool, owner, plan);
  checks.push("공개/개인실제내용변경409·복구후재시도·revision충돌·동일제안재확정");

  stage = "다른 PID 서버 재시작과 격리 복구";
  const state = await readLearningPlanStateAudit(pool, owner), pid = api.pid;
  await api.stop(); api = await startLearningPlanHttpServer(); assert.notEqual(api.pid, pid); restarted = true;
  startupMs.push(api.startupMs);
  await request("/current", { bindingToken: token }, 401); token = await bind(owner);
  assert.deepEqual(await current(), plan); assert.deepEqual(await readLearningPlanStateAudit(pool, owner), state);
  await checkMixedPlan(pool, owner, plan);
  assert.equal((await api.request<{ candidates: unknown[] }>("/api/learning-sources/candidates/query", { bindingToken: await bind(other) })).candidates.length, 4);
  checks.push("다른PID재시작·결속갱신·혼합계획/기록SQL복구·타인격리");

  stage = "개인 단독 계획에 공개 강좌 추가";
  const sole = await student(); token = await bind(sole);
  const soleSource = await register(token, null, [4200,1800,1200]), extraSource = await register(token, "가상 제공처");
  const personalChoices = [soleSource,extraSource].map(s => ({kind:"user",sourceId:s.sourceId,versionId:s.versionId}));
  const initialPersonal = await request<Card>("/proposals/create", {bindingToken:token,sourceSelections:[personalChoices[0]],startDate:today,deadlineDate:addDays(today,5),availableSecondsPerDay:3000});
  assert.equal(initialPersonal.kind,"proposed"); await confirm(token,initialPersonal); let personal = await current();
  const long = personal.version.candidate.items.find(item=>item.durationSeconds===4200)!, short = personal.version.candidate.items.find(item=>item.durationSeconds===1800)!;
  await request("/progress",{bindingToken:token,itemKey:long.itemKey,idempotencyKey:randomUUID(),positionSeconds:2100,spentSeconds:2100});
  await request("/progress",{bindingToken:token,itemKey:short.itemKey,idempotencyKey:randomUUID(),positionSeconds:1800,spentSeconds:1800});
  await request("/feedback",{bindingToken:token,itemKey:short.itemKey,idempotencyKey:randomUUID(),feedback:{understandingLevel:4,focusLevel:3}});
  personal=await current(); const additional=await request<Card>("/proposals/rebalance",{bindingToken:token,expectedBasis:personal.basis,todayTime:{mode:"additional",seconds:1800}});
  assert.equal(additional.kind,"proposed");await confirm(token,additional);personal=await current();
  const added=await request<Card>("/proposals/rebalance",{bindingToken:token,expectedBasis:personal.basis,sourceSelections:[...catalog.map(row=>({kind:"catalog",...row})),...personalChoices],deadlineDate:deadline,availableSecondsPerDay:6000});
  assert.equal(added.kind,"proposed","개인 단독에서 공개 원본 추가의 실제 편성 결과가 제안이 아닙니다.");
  await confirm(token,added);const mixedPersonal=await current();await checkMixedPlan(pool,sole,mixedPersonal);
  assert.equal(mixedPersonal.version.candidate.items.length,131);assert.deepEqual(mixedPersonal.completions,personal.completions);assert.deepEqual(mixedPersonal.dailyUsage,personal.dailyUsage);
  checks.push("개인단독→공개3강좌추가131항목·실제부분/완료/피드백보존");
} catch (error) { const line = error instanceof Error ? error.stack?.match(/verify-mixed-learning-plan-http\.ts:\d+:\d+/)?.[0] : undefined;
  console.error(`혼합 HTTP 검증 실패 단계: ${stage}. ${error instanceof assert.AssertionError ? "독립 검증 불일치" : "요청 실패"}. ${line ?? ""} 원문과 비밀값은 출력하지 않습니다.`); process.exitCode = 1; }
finally { try { await api?.stop(); await cleanupSourcePlanStudents(pool, students); assert.deepEqual(await readOriginalRows(pool), original); cleaned = true; }
  catch { console.error("혼합 HTTP 사후 정리/원본 대조 실패."); process.exitCode = 1; } await pool.end(); }
console.log(JSON.stringify({ checks, actualProcessRestart: restarted, startupMs, fixtureCleaned: cleaned, providerCalls: 0 }));
async function student() { const id = await createSourcePlanStudent(pool); students.push(id); return id; }
async function bind(studentId: string) { return (await api!.request<{ bindingToken: string }>("/api/llm-chat/bind", { studentId })).bindingToken; }
async function request<T = Record<string, unknown>>(path: string, body: unknown, status = 200) { return api!.request<T>("/api/source-learning-plans" + path, body, status); }
async function current() { return request<Plan>("/current", { bindingToken: token }); }
async function confirm(bindingToken: string, card: Card, status = 200) { return request<{ replayed: boolean }>(`/proposals/${card.proposal.proposalId}/confirm`, { bindingToken, expectedBasis: card.proposal.expectedBasis }, status); }
async function register(bindingToken: string, providerName: string | null, durations = [600,900]) {
  const draft = { title: "같은 이름", subjectCode: "국어", orderConfirmed: true, source: { providerName, externalId: "same-id" },
    items: durations.map((durationSeconds, i) => ({ title: `가상 항목${i+1}`, sequence: (i+1)*10, durationSeconds, source: { externalId: "same-id" } })) };
  const review = await api!.request<{ reviewToken: string }>("/api/learning-source-reviews", { bindingToken, metadataOnly: true, draft });
  return (await api!.request<{ source: UserLearningSource }>("/api/learning-sources", { bindingToken, metadataOnly: true, draft, reviewToken: review.reviewToken, idempotencyKey: randomUUID() }, 201)).source;
}
function seoulDate() { return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
function addDays(date: string, days: number) { const d = new Date(date + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); }
