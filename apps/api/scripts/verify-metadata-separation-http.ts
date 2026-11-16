import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { openLearningPlanTestPool, startLearningPlanHttpServer, type LearningPlanHttpServer } from "../test/helpers/learning-plan-http-harness.js";
import { cleanupSourcePlanStudents, createSourcePlanStudent } from "../test/helpers/source-plan-fixture.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";
import { checkMixedPlan } from "../test/helpers/mixed-plan-check.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { learningPlanSourceHash } from "../src/learning-plan/learning-plan.sources.js";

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

  phase = "구형 원본과 미확정 제안 HTTP 호환";
  for (const url of ["https://unverified.example.invalid/course", "https://private.example.invalid/play?session=fixture-only&signature=synthetic"]) {
    const studentId = await createSourcePlanStudent(pool); students.push(studentId);
    const token = (await server.request<any>("/api/llm-chat/bind", { studentId })).bindingToken;
    const legacyRequest = (path: string, body: Record<string, unknown> = {}, status = 200) => server!.request<any>(path, { bindingToken: token, ...body }, status);
    const normalized = normalizeLearningSourceDraft({ ...draft, source: { ...draft.source, url } });
    assert.equal(normalized.kind, "valid"); if (normalized.kind !== "valid") throw new Error("합성 원본 준비 실패");
    const sourceId = randomUUID(), versionId = randomUUID(), now = new Date();
    const raw = { kind: "user" as const, sourceId, versionId, versionNumber: 1 as const, ownerStudentId: studentId,
      visibility: "private" as const, title: normalized.draft.title, subjectCode: normalized.draft.subjectCode,
      source: normalized.draft.source, items: normalized.draft.items.map(item => ({ ...item, itemId: randomUUID() })),
      contentHash: normalized.contentHash, createdAt: now.toISOString() };
    await pool.query("INSERT INTO learning_sources(id,owner_student_id,created_at) VALUES($1,$2,$3)", [sourceId,studentId,now]);
    await pool.query("INSERT INTO learning_source_versions(id,source_id,version_number,title,subject_code,source_json,content_hash,created_at) VALUES($1,$2,1,$3,$4,$5,$6,$7)",
      [versionId,sourceId,raw.title,raw.subjectCode,raw.source,raw.contentHash,now]);
    for (const item of raw.items) await pool.query("INSERT INTO learning_source_items(id,version_id,title,sequence,duration_seconds,source_json) VALUES($1,$2,$3,$4,$5,$6)",
      [item.itemId,versionId,item.title,item.sequence,item.durationSeconds,item.source]);
    await pool.query("INSERT INTO learning_source_registration_keys(owner_student_id,idempotency_key,content_hash,source_id,version_id) VALUES($1,$2,$3,$4,$5)",
      [studentId,randomUUID(),raw.contentHash,sourceId,versionId]);
    const rawBefore = (await pool.query("SELECT source_json,content_hash FROM learning_source_versions WHERE id=$1", [versionId])).rows;
    const viewed = await legacyRequest(`/api/learning-sources/${sourceId}/versions/${versionId}/query`);
    metadataOnly(viewed.source); assert.ok(!JSON.stringify(viewed).includes("fixture-only"));
    const created = await legacyRequest("/api/source-learning-plans/proposals/create", { sourceSelections: [{ kind: "user",sourceId,versionId }],
      startDate: today,deadlineDate: shiftDate(today,7),availableSecondsPerDay: 1200 });
    assert.equal(created.kind,"proposed"); metadataOnly(created.candidate);
    const oldCandidate = { ...created.candidate,sourceSnapshots:[raw] }; delete oldCandidate.snapshotSchema;
    const oldBasis = { ...created.proposal.expectedBasis,sourceHash:learningPlanSourceHash([raw]) };
    const { sourceHash,...basisRest } = oldBasis;
    const internalBasis = { ...basisRest,catalogHash:sourceHash };
    const proposalRow = (await pool.query("SELECT input_json FROM learning_plan_proposals WHERE id=$1", [created.proposal.proposalId])).rows[0];
    const oldInput = { ...proposalRow.input_json,expectedBasis:internalBasis,candidate:oldCandidate };
    await pool.query("UPDATE learning_plan_proposals SET expected_basis_json=$2,input_json=$3 WHERE id=$1", [created.proposal.proposalId,internalBasis,oldInput]);
    const immutableProposal = (await pool.query("SELECT input_json,expected_basis_json FROM learning_plan_proposals WHERE id=$1", [created.proposal.proposalId])).rows;
    const path = `/api/source-learning-plans/proposals/${created.proposal.proposalId}/confirm`;
    const confirmed = await legacyRequest(path,{expectedBasis:oldBasis}); metadataOnly(confirmed.version.candidate);
    assert.equal(confirmed.version.candidate.snapshotSchema,"metadata-v1");
    let legacyPlan = await legacyRequest("/api/source-learning-plans/current");
    const event = { itemKey:legacyPlan.version.candidate.items[0].itemKey,positionSeconds:60,spentSeconds:50,idempotencyKey:randomUUID() };
    await legacyRequest("/api/source-learning-plans/progress",event);
    legacyPlan = await legacyRequest("/api/source-learning-plans/current");
    const rebalanced = await legacyRequest("/api/source-learning-plans/proposals/rebalance",{expectedBasis:legacyPlan.basis,todayTime:{mode:"total",seconds:900}});
    assert.equal(rebalanced.kind,"proposed");
    await legacyRequest(`/api/source-learning-plans/proposals/${rebalanced.proposal.proposalId}/confirm`,{expectedBasis:rebalanced.proposal.expectedBasis});
    legacyPlan = await legacyRequest("/api/source-learning-plans/current");
    const segment = legacyPlan.assignments.at(-1);
    const partial = await legacyRequest("/api/source-learning-plans/proposals/adjust",{expectedBasis:legacyPlan.basis,moves:[{segmentKey:segment.segmentKey,date:segment.date,order:segment.order+1000}]});
    assert.equal(partial.kind,"proposed");
    await legacyRequest(`/api/source-learning-plans/proposals/${partial.proposal.proposalId}/confirm`,{expectedBasis:partial.proposal.expectedBasis});
    const auditBeforeReplay = await readLearningPlanStateAudit(pool,studentId);
    assert.equal((await legacyRequest(path,{expectedBasis:oldBasis})).replayed,true);
    assert.equal((await legacyRequest("/api/source-learning-plans/progress",event)).replayed,true);
    assert.deepEqual(await readLearningPlanStateAudit(pool,studentId),auditBeforeReplay);
    assert.deepEqual((await pool.query("SELECT source_json,content_hash FROM learning_source_versions WHERE id=$1",[versionId])).rows,rawBefore);
    assert.deepEqual((await pool.query("SELECT input_json,expected_basis_json FROM learning_plan_proposals WHERE id=$1",[created.proposal.proposalId])).rows,immutableProposal);
    for(const row of (await pool.query("SELECT candidate_json FROM learning_plan_versions WHERE plan_id=$1",[confirmed.planId])).rows) metadataOnly(row.candidate_json);

    // 자체 fixture를 과거 confirmed 저장 표현으로 준비한다. 제품 경로가 이 원형을 다시 쓰면 안 된다.
    const savedResult = (await pool.query("SELECT result_json FROM learning_plan_proposals WHERE id=$1",[created.proposal.proposalId])).rows[0].result_json;
    const legacyResult = { ...savedResult, version:{ ...savedResult.version,candidate:oldCandidate,catalogHash:sourceHash },
      basis:{ ...savedResult.basis,catalogHash:sourceHash } };
    await pool.query("UPDATE learning_plan_versions SET candidate_json=$2,catalog_hash=$3 WHERE id=$1",[confirmed.version.versionId,oldCandidate,sourceHash]);
    await pool.query("UPDATE learning_plan_proposals SET result_json=$2 WHERE id=$1",[created.proposal.proposalId,legacyResult]);
    let beforeOldReplay = await readLearningPlanStateAudit(pool,studentId);
    const oldReceipt = await legacyRequest(path,{expectedBasis:oldBasis});
    assert.equal(oldReceipt.replayed,true); assert.equal(oldReceipt.version.versionId,confirmed.version.versionId); metadataOnly(oldReceipt.version.candidate);
    assert.deepEqual(await readLearningPlanStateAudit(pool,studentId),beforeOldReplay);
    assert.deepEqual((await pool.query("SELECT result_json FROM learning_plan_proposals WHERE id=$1",[created.proposal.proposalId])).rows[0].result_json,legacyResult);
    const unprojectable = { ...oldCandidate,conditions:{...oldCandidate.conditions,note:"https://private.example.invalid/receipt?token=fixture-receipt-only"} };
    const unavailableResult = { ...legacyResult,version:{...legacyResult.version,candidate:unprojectable} };
    await pool.query("UPDATE learning_plan_versions SET candidate_json=$2 WHERE id=$1",[confirmed.version.versionId,unprojectable]);
    await pool.query("UPDATE learning_plan_proposals SET result_json=$2 WHERE id=$1",[created.proposal.proposalId,unavailableResult]);
    beforeOldReplay = await readLearningPlanStateAudit(pool,studentId);
    const receipt = await legacyRequest(path,{expectedBasis:oldBasis});
    assert.equal(receipt.replayed,true); assert.equal(receipt.version.candidate,null);
    assert.equal(receipt.metadataUnavailable.code,"METADATA_REPAIR_REQUIRED");
    assert.equal(receipt.version.versionId,confirmed.version.versionId); assert.equal(receipt.basis.sourceHash,sourceHash);
    assert.ok(!JSON.stringify(receipt).includes("fixture-receipt-only"));
    assert.deepEqual(await readLearningPlanStateAudit(pool,studentId),beforeOldReplay);
    assert.deepEqual((await pool.query("SELECT result_json FROM learning_plan_proposals WHERE id=$1",[created.proposal.proposalId])).rows[0].result_json,unavailableResult);
  }
  checks.push("구형 미검증 공개/합성 개인 원본의 조회·생성·pending 호환 확정·부분 수강·재편성·조정·replay·raw/hash/최초 basis 보존");
  checks.push("과거 raw confirmed의 읽기 전용 메타데이터 응답·변환 불가 확정 영수증·저장 원형 불변");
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
