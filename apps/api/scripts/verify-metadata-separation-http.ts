import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openLearningPlanTestPool, startLearningPlanHttpServer, type LearningPlanHttpServer } from "../test/helpers/learning-plan-http-harness.js";
import { cleanupSourcePlanStudents, createSourcePlanStudent } from "../test/helpers/source-plan-fixture.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";
import { checkMixedPlan } from "../test/helpers/mixed-plan-check.js";

const pool = await openLearningPlanTestPool();
const students: string[] = [], checks: string[] = [];
const catalogCounts = { courses: 0, items: 0, plannedItems: 0 };
let server: LearningPlanHttpServer | undefined, phase = "준비", preserved = false;
const shiftDate = (date: string, days: number) => new Date(Date.parse(date + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
async function allRows() {
  const names = (await pool.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
  const result: Record<string, unknown> = {};
  for (const { tablename } of names) {
    assert.match(tablename, /^[a-z_][a-z0-9_]*$/);
    result[tablename] = (await pool.query(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM "${tablename}" t`)).rows[0].rows;
  }
  return result;
}
function metadataOnly(value: unknown) {
  if (Array.isArray(value)) return value.forEach(metadataOnly);
  if (!value || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value)) {
    assert.ok(!["url", "sourceUrl", "playbackTargetId", "contentHash", "createdAt", "access"].includes(key), "신규 편성 스냅샷에 접근·원형 필드가 있습니다.");
    metadataOnly(entry);
  }
}
const original = await allRows();
try {
  process.env.MINDLOGIC_API_KEY = ""; process.env.LLM_MODEL = "";
  for (let index = 0; index < 2; index++) students.push(await createSourcePlanStudent(pool));
  server = await startLearningPlanHttpServer();
  let bindingToken = (await server.request<any>("/api/llm-chat/bind", { studentId: students[0] })).bindingToken;
  const otherBinding = (await server.request<any>("/api/llm-chat/bind", { studentId: students[1] })).bindingToken;
  const request = (path: string, body: Record<string, unknown> = {}, status = 200) => server!.request<any>(path, { bindingToken, ...body }, status);
  const current = () => request("/api/source-learning-plans/current");
  const audit = () => readLearningPlanStateAudit(pool, students[0]);
  const draft = { title: "주소 없는 통합 목록", subjectCode: "사용자 과목", orderConfirmed: true,
    source: { providerId: "fixture-metadata", providerName: "가상 제공처", externalId: "course" },
    items: [600, 900, 1200].map((durationSeconds, index) => ({ title: `학습 ${index + 1}`, sequence: (index + 1) * 10,
      durationSeconds, source: { externalId: `lesson-${index + 1}` } })) };

  phase = "링크 없는 등록·혼합 생성";
  const reviewed = await request("/api/learning-source-reviews", { draft, metadataOnly: true });
  const reviewedWithAccess = await request("/api/learning-source-reviews", { draft, metadataOnly: true,
    access: { sourceUrl: "https://www.ebsi.co.kr/", items: [{ sequence: 10, url: "https://www.ebsi.co.kr/" }] } });
  assert.equal(reviewed.metadataHash, reviewedWithAccess.metadataHash);
  assert.deepEqual(reviewed.draft, reviewedWithAccess.draft);
  const registration = { draft, metadataOnly: true, reviewToken: reviewed.reviewToken, idempotencyKey: randomUUID() };
  const source = (await request("/api/learning-sources", registration, 201)).source;
  assert.equal((await request("/api/learning-sources", registration)).source.sourceId, source.sourceId);
  const originals = (await pool.query("SELECT id,source_json,content_hash FROM learning_source_versions WHERE id=$1", [source.versionId])).rows;
  metadataOnly(originals[0].source_json);
  const courses = (await pool.query('SELECT id AS "courseId",primary_subject AS "subjectCode" FROM courses ORDER BY id')).rows;
  assert.ok(courses.length >= 2, "실제 다과목 카탈로그가 필요합니다.");
  catalogCounts.courses = courses.length;
  catalogCounts.items = (await pool.query("SELECT count(*)::int AS n FROM lessons WHERE course_id=ANY($1::varchar[])", [courses.map(row => row.courseId)])).rows[0].n;
  const selections = [...courses.map(course => ({ kind: "catalog", ...course })), { kind: "user", sourceId: source.sourceId, versionId: source.versionId }];
  const before = await audit();
  const proposed = await request("/api/source-learning-plans/proposals/create", { sourceSelections: selections,
    startDate: shiftDate(today, -1), deadlineDate: shiftDate(today, 90), availableSecondsPerDay: 14400 });
  assert.equal(proposed.kind, "proposed"); assert.deepEqual(await audit(), before);
  const confirmPath = `/api/source-learning-plans/proposals/${proposed.proposal.proposalId}/confirm`;
  await server.request(confirmPath, { bindingToken: otherBinding, expectedBasis: proposed.proposal.expectedBasis }, 404);
  const sourcePath = `/api/learning-sources/${source.sourceId}/versions/${source.versionId}`;
  const initialAccess = (await request(sourcePath + "/access/query")).access;
  assert.equal(initialAccess.revision, 0); assert.equal(initialAccess.sourceUrl, null);
  await server.request(sourcePath + "/access/query", { bindingToken: otherBinding }, 404);
  const accessChanged = (await request(sourcePath + "/access/replace", { expectedRevision: initialAccess.revision,
    access: { sourceUrl: "https://www.ebsi.co.kr/", items: [{ itemId: source.items[0].itemId, url: "https://www.ebsi.co.kr/" }] } })).access;
  assert.equal(accessChanged.revision, 1);
  const accessRaces = await Promise.all(["https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S20260000004", null].map(async sourceUrl => {
    const response = await fetch(server!.origin + sourcePath + "/access/replace", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ bindingToken, expectedRevision: 1, access: { sourceUrl, items: [] } }) });
    return response.status;
  }));
  assert.deepEqual(accessRaces.sort(), [200, 409]);
  const afterAccess = await request(sourcePath + "/query");
  assert.equal(afterAccess.source.metadataHash, source.metadataHash);
  assert.deepEqual(await audit(), before);
  checks.push("별도 주소 CAS 동시 갱신 단일 적용·원본 메타데이터/편성 상태 불변·제안 후 주소 변경");
  const confirmations = await Promise.all([request(confirmPath, { expectedBasis: proposed.proposal.expectedBasis }), request(confirmPath, { expectedBasis: proposed.proposal.expectedBasis })]);
  assert.equal(confirmations.filter(row => row.replayed).length, 1);
  assert.equal(confirmations[0].version.versionId, confirmations[1].version.versionId);
  let plan = await current();
  catalogCounts.plannedItems = plan.version.candidate.items.length;
  assert.equal(plan.version.candidate.snapshotSchema, "metadata-v1"); metadataOnly(plan.version.candidate);
  await checkMixedPlan(pool, students[0], plan);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM learning_plan_versions WHERE plan_id=$1", [plan.plan.planId])).rows[0].n, 1);
  checks.push("주소 없는 원본·실제 다과목 전체 혼합 일정·확인 전 불변·타 학생 거절·동시 확정 단일 적용");

  phase = "실제 진도·오늘 축소 재편성";
  const oldBasis = plan.basis, planId = plan.plan.planId;
  const personal = plan.version.candidate.items.filter((row: any) => row.reference?.kind === "user");
  const progress = { itemKey: personal[0].itemKey, positionSeconds: 180, spentSeconds: 150, idempotencyKey: randomUUID() };
  await request("/api/source-learning-plans/progress", progress);
  await request("/api/source-learning-plans/progress", { itemKey: personal[1].itemKey, positionSeconds: personal[1].durationSeconds,
    spentSeconds: personal[1].durationSeconds, idempotencyKey: randomUUID() });
  await request("/api/source-learning-plans/feedback", { itemKey: personal[1].itemKey, idempotencyKey: randomUUID(), feedback: { understandingLevel: 4, focusLevel: 3 } });
  const records = await audit();
  await request("/api/source-learning-plans/proposals/rebalance", { expectedBasis: oldBasis, todayTime: { mode: "total", seconds: 7200 } }, 409);
  plan = await current();
  const rebalance = await request("/api/source-learning-plans/proposals/rebalance", { expectedBasis: plan.basis, todayTime: { mode: "total", seconds: 7200 } });
  assert.equal(rebalance.kind, "proposed"); assert.deepEqual(await audit(), records);
  await request(`/api/source-learning-plans/proposals/${rebalance.proposal.proposalId}/confirm`, { expectedBasis: rebalance.proposal.expectedBasis });
  plan = await current();
  assert.equal(plan.plan.planId, planId); assert.equal(plan.version.candidate.conditions.availableSecondsPerDay, 14400);
  assert.deepEqual(plan.version.candidate.conditions.dateOverrides, [{ date: today, totalSeconds: 7200 }]);
  assert.equal(plan.version.candidate.catalogSnapshot.length, courses.length);
  assert.equal(plan.version.candidate.sourceSnapshots.length, 1);
  metadataOnly(plan.version.candidate); await checkMixedPlan(pool, students[0], plan);
  const afterRebalance = await audit();
  for (const table of ["learning_plan_progress_events", "learning_plan_completions", "learning_plan_completion_keys", "learning_plan_feedbacks"] as const)
    assert.deepEqual(afterRebalance[table], records[table]);
  assert.ok(plan.progress.some((row: any) => row.carryoverSinceDate), "과거 미완료의 최초 이월일이 필요합니다.");
  const progressRows = (await pool.query("SELECT item_key,position_seconds,carryover_since_date FROM learning_plan_items WHERE plan_id=$1 ORDER BY item_key", [planId])).rows;
  checks.push("부분 위치·완료·첫 피드백·실사용 보존·오늘만 총한도 축소·오래된 기준 거절·최초 이월일");

  phase = "명시 부분 조정·재시작·정확 재시도";
  const last = plan.assignments.at(-1);
  const adjusted = await request("/api/source-learning-plans/proposals/adjust", { expectedBasis: plan.basis,
    moves: [{ segmentKey: last.segmentKey, date: last.date, order: last.order + 1000 }] });
  assert.equal(adjusted.kind, "proposed");
  await request(`/api/source-learning-plans/proposals/${adjusted.proposal.proposalId}/confirm`, { expectedBasis: adjusted.proposal.expectedBasis });
  plan = await current(); metadataOnly(plan.version.candidate); await checkMixedPlan(pool, students[0], plan);
  assert.deepEqual((await pool.query("SELECT item_key,position_seconds,carryover_since_date FROM learning_plan_items WHERE plan_id=$1 ORDER BY item_key", [planId])).rows, progressRows);
  const beforeRestart = await audit(), pid = server.pid, port = Number(new URL(server.origin).port), versionId = plan.plan.currentVersionId;
  await server.stop(); server = await startLearningPlanHttpServer({ port }); assert.notEqual(server.pid, pid);
  await request("/api/source-learning-plans/current", {}, 401);
  bindingToken = (await server.request<any>("/api/llm-chat/bind", { studentId: students[0] })).bindingToken;
  plan = await current(); assert.equal(plan.plan.currentVersionId, versionId);
  assert.equal((await request("/api/source-learning-plans/progress", progress)).replayed, true);
  assert.equal((await request(confirmPath, { expectedBasis: proposed.proposal.expectedBasis })).replayed, true);
  assert.deepEqual(await audit(), beforeRestart);
  assert.deepEqual((await pool.query("SELECT id,source_json,content_hash FROM learning_source_versions WHERE id=$1", [source.versionId])).rows, originals);
  const stats = await server.request<any>("/api/llm-chat/runtime-stats"); assert.equal(stats.attempts, 0);
  checks.push("주소 없는 부분 조정·다른 PID 복구·옛 결속 거절·진도/확정 정확 재시도 쓰기 없음");

  // 구형 원본·확정 요청의 일회성 변환은 verify-metadata-transition-http.ts에서 별도 검증한다.
} catch (error) {
  console.error(JSON.stringify({ phase, name: error instanceof Error ? error.name : "Error",
    location: error instanceof Error ? error.stack?.match(/verify-metadata-separation-http\.ts:\d+:\d+/)?.[0] : undefined,
    detail: error instanceof assert.AssertionError ? error.message.split("\n")[0] : "검증 실행 실패" }));
  process.exitCode = 1;
} finally {
  try { await server?.stop(); await cleanupSourcePlanStudents(pool, students); assert.deepEqual(await allRows(), original); preserved = true; }
  catch { process.exitCode = 1; }
  await pool.end();
  console.log(JSON.stringify({ checks, catalogCounts, auditedTableCount: Object.keys(original).length, originalPreserved: preserved, providerCalls: 0, developmentDbAccesses: 0 }));
}
