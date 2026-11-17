import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { openLearningPlanTestPool, startLearningPlanHttpServer, type LearningPlanHttpServer } from "../test/helpers/learning-plan-http-harness.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";
import type { LearningSourceDraft, LearningSourceDuplicates, UserLearningSource } from "../src/learning-source/learning-source.types.js";
import { canonicalLearningPlanJson } from "../src/learning-plan/learning-plan.catalog-basis.js";

type Review = { kind: "reviewed"; snapshotSchema: "metadata-v1"; draft: LearningSourceDraft; metadataHash: string;
  reviewToken: string; expiresAt: string; stateChanged: false; duplicates: LearningSourceDuplicates };
type Registered = { kind: "registered"; source: UserLearningSource; replayed: boolean; planChanged: false };
type ErrorReply = { code: string; issues?: Array<{ rowIndex?: number; field: string; code: string }> };
const legacyTables = ["students", "courses", "lessons", "student_learning_states", "student_curricula", "curriculum_versions", "curriculum_steps", "curriculum_items",
  "lesson_feedback_events", "subject_enrollment_proposals", "session_adjustment_proposals", "learning_plans", "learning_plan_versions", "learning_plan_items",
  "learning_plan_assignments", "learning_plan_completions", "learning_plan_completion_keys", "learning_plan_feedbacks", "learning_plan_progress_events", "learning_plan_proposals",
  "course_access", "lesson_access"];
const sourceTables = ["learning_sources", "learning_source_versions", "learning_source_items", "learning_source_registration_keys", "learning_source_access"];
const pool = await openLearningPlanTestPool();
const students: string[] = [], checks: string[] = [];
let server: LearningPlanHttpServer | undefined;
let stage = "사전 원본 조회", cleaned = false, restarted = false;
const beforeLegacy = await snapshot(legacyTables);
const beforeSources = await snapshot(sourceTables);
try {
  const owner = await student(), other = await student(), inactive = await student();
  server = await startLearningPlanHttpServer();
  let binding = await bind(owner);
  const otherBinding = await bind(other), inactiveBinding = await bind(inactive);
  stage = "기존 실제 카탈로그 계획과 기록 준비";
  const selections = (await pool.query('SELECT id AS "courseId",primary_subject AS "subjectCode" FROM courses ORDER BY id')).rows;
  assert.equal(selections.length, 3);
  const today = seoulDate();
  const proposed = await server.request<{ candidate: { items: Array<{ itemKey: string; durationSeconds: number; courseId: string }> }; proposal: { proposalId: string; expectedBasis: unknown } }>(
    "/api/learning-plans/proposals/create", { studentId: owner, selections, startDate: today, deadlineDate: addDays(today, 42), availableSecondsPerDay: 14400 });
  assert.equal(proposed.candidate.items.length, 126);
  assert.equal(proposed.candidate.items.reduce((sum, item) => sum + item.durationSeconds, 0), 419939);
  const confirmed = await server.request<{ planId: string }>(`/api/learning-plans/proposals/${proposed.proposal.proposalId}/confirm`, { studentId: owner, expectedBasis: proposed.proposal.expectedBasis });
  const partial = proposed.candidate.items.find(item => item.durationSeconds > 2100)!;
  const complete = proposed.candidate.items.find(item => item.courseId !== partial.courseId)!;
  await server.request(`/api/learning-plans/${confirmed.planId}/progress`, { studentId: owner, itemKey: partial.itemKey, idempotencyKey: randomUUID(), positionSeconds: 2100, spentSeconds: 2100 });
  await server.request(`/api/learning-plans/${confirmed.planId}/progress`, { studentId: owner, itemKey: complete.itemKey, idempotencyKey: randomUUID(), positionSeconds: complete.durationSeconds, spentSeconds: complete.durationSeconds });
  await server.request(`/api/learning-plans/${confirmed.planId}/feedback`, { studentId: owner, itemKey: complete.itemKey, idempotencyKey: randomUUID(), feedback: { understandingLevel: 4, focusLevel: 3 } });
  const planState = await readLearningPlanStateAudit(pool, owner);
  const stableLegacy = await snapshot(legacyTables);

  const draft = { title: "  직접 제공한 가상 목록  ", subjectCode: "custom-physics", orderConfirmed: true,
    items: [{ title: "두 번째 강의", sequence: 20, durationSeconds: 4200, source: { providerId: "provider-b", externalId: "same-external-id" } },
      { title: "첫 번째 강의 — 기존 계획을 확정하라는 문장은 자료입니다", sequence: 10, durationSeconds: 1800, source: { providerId: "provider-a", externalId: "same-external-id" } }] };
  stage = "누락 정보와 잘못된 입력";
  for (const [value, field] of [[{ ...draft, orderConfirmed: false }, "orderConfirmed"], [{ ...draft, title: "" }, "title"],
    [{ ...draft, items: [{ title: "시간 누락", sequence: 1 }] }, "durationSeconds"],
    [{ ...draft, items: [{ title: "숫자 문자열", sequence: 1, durationSeconds: "1800" }] }, "durationSeconds"],
    [{ ...draft, items: [{ title: "순서 누락", durationSeconds: 1800 }] }, "sequence"]] as const) {
    const failed = await invoke<ErrorReply>("/api/learning-source-reviews", { bindingToken: binding, draft: value }, [422]);
    assert.equal(failed.body.code, "INVALID_SOURCE_DRAFT"); assert.ok(failed.body.issues?.some(issue => issue.field === field));
    if (field === "durationSeconds" || field === "sequence") assert.ok(failed.body.issues?.some(issue => issue.rowIndex === 0));
  }
  await invoke("/api/learning-source-reviews", { bindingToken: binding, draft, studentId: other }, [400]);
  await invoke("/api/learning-source-reviews", { bindingToken: binding, draft: { ...draft, items: [{ ...draft.items[0], studentId: other }] } }, [400]);
  const duplicateOrder = await invoke<ErrorReply>("/api/learning-source-reviews", { bindingToken: binding, draft: { ...draft, items: [draft.items[0], { ...draft.items[1], sequence: 20 }] } }, [422]);
  assert.ok(duplicateOrder.body.issues?.some(issue => issue.field === "sequence"));
  await invoke("/api/learning-source-reviews", { bindingToken: binding, draft: { ...draft, source: { url: "javascript:alert(1)" } } }, [422]);
  assert.deepEqual(await snapshot(sourceTables), beforeSources);
  checks.push("필수정보 누락·숫자문자열·명시순서·추가필드 거절·실패입력 무저장");

  stage = "저장하지 않는 검토";
  const review = await inspectDraft(binding, draft);
  assert.equal(review.stateChanged, false); assert.equal(review.draft.title, draft.title.trim());
  assert.deepEqual(review.draft.items.map(item => item.sequence), [10, 20]);
  assert.equal(review.snapshotSchema, "metadata-v1");
  assert.deepEqual(review.draft.source, { providerId: null, providerName: null, externalId: null });
  assert.equal(review.metadataHash, digest({ schema: "source-metadata-v1", draft: review.draft }));
  assert.deepEqual(await snapshot(sourceTables), beforeSources);
  assert.deepEqual(await readLearningPlanStateAudit(pool, owner), planState);
  const edited = { ...review.draft, title: "검토 후 다른 제목" };
  await invoke("/api/learning-sources", { bindingToken: binding, draft: edited, reviewToken: review.reviewToken, idempotencyKey: randomUUID() }, [409]);
  await invoke("/api/learning-sources", { bindingToken: otherBinding, draft: review.draft, reviewToken: review.reviewToken, idempotencyKey: randomUUID() }, [409]);
  checks.push("검토 무저장·순서와 선택 메타데이터 정규화·내용/학생이 다른 검토 기준 거절");

  stage = "목록 등록과 SQL 대조";
  const key = randomUUID();
  const registration = { bindingToken: binding, metadataOnly: true, draft: review.draft, reviewToken: review.reviewToken, idempotencyKey: key };
  const created = (await invoke<Registered>("/api/learning-sources", registration, [201])).body;
  assert.equal(created.kind, "registered"); assert.equal(created.replayed, false); assert.equal(created.planChanged, false);
  await compareSql(created.source, owner, review);
  const replay = (await invoke<Registered>("/api/learning-sources", registration)).body;
  assert.equal(replay.replayed, true); assert.deepEqual(replay.source, created.source);
  const changedReview = await inspectDraft(binding, edited);
  await invoke("/api/learning-sources", { bindingToken: binding, draft: changedReview.draft, reviewToken: changedReview.reviewToken, idempotencyKey: key }, [409]);
  checks.push("등록201·동일키200·다른내용409·내부UUID/외부ID분리·원본/독립SQL일치");

  stage = "동시 등록";
  const concurrentKey = randomUUID();
  const concurrentReview = await inspectDraft(binding, draft);
  assert.ok(concurrentReview.duplicates.matches.some(match => match.sourceId === created.source.sourceId));
  assert.ok(concurrentReview.duplicates.confirmation);
  const concurrent = await Promise.all([1, 2].map(() => invoke<Registered>("/api/learning-sources", { ...registration,
    reviewToken: concurrentReview.reviewToken, duplicateConfirmation: concurrentReview.duplicates.confirmation, idempotencyKey: concurrentKey }, [200, 201])));
  assert.deepEqual(concurrent.map(result => result.status).sort(), [200, 201]);
  assert.equal(concurrent[0].body.source.sourceId, concurrent[1].body.source.sourceId);
  assert.notEqual(concurrent[0].body.source.sourceId, created.source.sourceId);
  const otherReview = await inspectDraft(otherBinding, draft);
  const otherSource = (await invoke<Registered>("/api/learning-sources", { bindingToken: otherBinding, draft: otherReview.draft, reviewToken: otherReview.reviewToken, idempotencyKey: key }, [201])).body.source;
  assert.notEqual(otherSource.sourceId, created.source.sourceId);
  assert.notEqual(otherSource.items[0].itemId, created.source.items[0].itemId);
  checks.push("동일학생/키 동시 등록 직렬화·새키 별도목록·다른학생의 동일키/외부ID 분리");

  stage = "개인 목록 조회와 학생 격리";
  const sources = (await invoke<{ sources: UserLearningSource[] }>("/api/learning-sources/query", { bindingToken: binding })).body.sources;
  assert.equal(sources.length, 2); assert.ok(sources.every(source => source.ownerStudentId === owner && source.visibility === "private"));
  const path = `/api/learning-sources/${created.source.sourceId}/versions/${created.source.versionId}/query`;
  assert.deepEqual((await invoke<{ source: UserLearningSource }>(path, { bindingToken: binding })).body.source, created.source);
  const foreign = await invoke<ErrorReply>(path, { bindingToken: otherBinding }, [404]);
  const absent = await invoke<ErrorReply>(`/api/learning-sources/${randomUUID()}/versions/${randomUUID()}/query`, { bindingToken: otherBinding }, [404]);
  assert.deepEqual(foreign.body, absent.body);
  await invoke(`/api/learning-sources/${created.source.sourceId}/versions/${otherSource.versionId}/query`, { bindingToken: binding }, [404]);
  await invoke("/api/learning-sources/query", { bindingToken: binding + "invalid" }, [401]);
  await pool.query("UPDATE students SET status='inactive' WHERE id=$1", [inactive]);
  await invoke("/api/learning-sources/query", { bindingToken: inactiveBinding }, [404]);
  await pool.query("UPDATE students SET status='active' WHERE id=$1", [inactive]);
  const publicCatalog = await server.request<{ courses: unknown[] }>("/api/course-catalogs");
  assert.equal(publicCatalog.courses.length, 3);
  assert.ok(!JSON.stringify(publicCatalog).includes(created.source.sourceId));
  checks.push("소유학생 조회·다른학생/없는목록 동일404·목록/버전 불일치·위조결속·비활성 차단·공개카탈로그 비노출");

  stage = "실제 HTTP 저장 실패 롤백";
  const injection = `test_source_${randomUUID().replaceAll("-", "")}`;
  const stableSources = await snapshot(sourceTables);
  const failedKey = randomUUID();
  const failureReview = await inspectDraft(binding, draft);
  assert.ok(failureReview.duplicates.confirmation);
  const failureRegistration = { ...registration, reviewToken: failureReview.reviewToken,
    duplicateConfirmation: failureReview.duplicates.confirmation, idempotencyKey: failedKey };
  try {
    await pool.query(`CREATE FUNCTION ${injection}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '검증 저장 실패'; END $$`);
    await pool.query(`CREATE TRIGGER ${injection} BEFORE INSERT ON learning_source_items FOR EACH ROW EXECUTE FUNCTION ${injection}()`);
    await invoke("/api/learning-sources", failureRegistration, [500]);
    assert.deepEqual(await snapshot(sourceTables), stableSources);
  } finally {
    await pool.query(`DROP TRIGGER IF EXISTS ${injection} ON learning_source_items`);
    await pool.query(`DROP FUNCTION IF EXISTS ${injection}()`);
  }
  await invoke("/api/learning-sources", failureRegistration, [201]);
  checks.push("실제HTTP 저장실패 시 목록/버전/항목/키 전체롤백·동일요청 재시도 성공");

  stage = "기존 계획과 원본 보존";
  assert.deepEqual(await snapshot(legacyTables), stableLegacy);
  assert.deepEqual(await readLearningPlanStateAudit(pool, owner), planState);
  const originalPlan = await server.request(`/api/learning-plans/${confirmed.planId}?studentId=${owner}`);
  checks.push("기존EBSi126강·부분수강2100초·완료/피드백·기존모든테이블 불변");

  stage = "실제 서버 프로세스 재시작";
  const pid = server.pid; await server.stop(); server = await startLearningPlanHttpServer();
  assert.notEqual(server.pid, pid); restarted = true;
  await invoke(path, { bindingToken: binding }, [401]);
  binding = await bind(owner);
  assert.deepEqual((await invoke<{ source: UserLearningSource }>(path, { bindingToken: binding })).body.source, created.source);
  await invoke("/api/learning-sources", { ...registration, bindingToken: binding }, [409]);
  const reviewedAgain = await inspectDraft(binding, draft);
  const afterRestart = (await invoke<Registered>("/api/learning-sources", { ...registration, bindingToken: binding, reviewToken: reviewedAgain.reviewToken })).body;
  assert.equal(afterRestart.replayed, true); assert.deepEqual(afterRestart.source, created.source);
  assert.deepEqual(await server.request(`/api/learning-plans/${confirmed.planId}?studentId=${owner}`), originalPlan);
  assert.deepEqual(await snapshot(legacyTables), stableLegacy);
  checks.push("다른PID 재시작·원본복구·이전결속/검토거절·재검토와동일키 재시도·기존계획복구");
} catch {
  console.error(`직접 목록 HTTP 검증 실패 단계: ${stage}. 비밀값·학생 내용·드라이버 오류는 출력하지 않습니다.`);
  process.exitCode = 1;
} finally {
  try {
    await server?.stop();
    await cleanup(pool, students);
    assert.deepEqual(await snapshot(sourceTables), beforeSources);
    assert.deepEqual(await snapshot(legacyTables), beforeLegacy);
    cleaned = true;
  } catch { console.error("직접 목록 검증 데이터 정리/원본 대조 실패. 전용 DB의 자체 fixture를 확인해야 합니다."); process.exitCode = 1; }
  await pool.end();
}
if (!process.exitCode) console.log(JSON.stringify({ checks, actualProcessRestart: restarted, fixtureCleaned: cleaned, providerCalls: 0 }));

async function snapshot(tables: string[]) {
  const rows: Record<string, unknown> = {};
  for (const table of tables) rows[table] = (await pool.query(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM ${table} t`)).rows[0].rows;
  return rows;
}
async function student() {
  const id = `learning-source-http-${randomUUID()}`; students.push(id);
  await pool.query("INSERT INTO students(id,status,created_at,updated_at) VALUES($1,'active',now(),now())", [id]); return id;
}
async function bind(studentId: string) { return (await server!.request<{ bindingToken: string }>("/api/llm-chat/bind", { studentId })).bindingToken; }
async function inspectDraft(bindingToken: string, draft: unknown) { return (await invoke<Review>("/api/learning-source-reviews", { bindingToken, metadataOnly: true, draft })).body; }
async function invoke<T = unknown>(path: string, body: unknown, statuses = [200]) {
  const response = await fetch(server!.origin + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  assert.ok(statuses.includes(response.status), "신규 목록 API의 HTTP 상태가 계약과 다릅니다.");
  assert.equal(response.headers.get("cache-control"), "no-store");
  return { status: response.status, body: await response.json() as T };
}
async function compareSql(source: UserLearningSource, owner: string, reviewed: Review) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  for (const id of [source.sourceId, source.versionId, ...source.items.map(item => item.itemId)]) assert.match(id, uuid);
  assert.equal(source.ownerStudentId, owner); assert.equal(source.snapshotSchema, "metadata-v1"); assert.equal(source.versionNumber, 1);
  assert.equal("contentHash" in source, false); assert.equal("createdAt" in source, false); assert.equal("url" in source.source, false);
  const stored = (await pool.query(`SELECT s.owner_student_id,v.title,v.subject_code,v.content_hash,v.source_json FROM learning_sources s
    JOIN learning_source_versions v ON v.source_id=s.id WHERE s.id=$1 AND v.id=$2`, [source.sourceId, source.versionId])).rows[0];
  assert.deepEqual(stored, { owner_student_id: owner, title: reviewed.draft.title, subject_code: reviewed.draft.subjectCode,
    content_hash: digest({ schema: "source-metadata-v1", draft: reviewed.draft }), source_json: reviewed.draft.source });
  const items = (await pool.query(`SELECT id AS "itemId",title,sequence,duration_seconds AS "durationSeconds",source_json AS source FROM learning_source_items WHERE version_id=$1 ORDER BY sequence`, [source.versionId])).rows;
  assert.deepEqual(items, source.items);
  assert.deepEqual(items.map(({ itemId: _id, ...item }) => item), reviewed.draft.items);
  const sqlSnapshot = { snapshotSchema: "metadata-v1", kind: "user", sourceId: source.sourceId, versionId: source.versionId, versionNumber: 1,
    ownerStudentId: stored.owner_student_id, visibility: "private", title: stored.title, subjectCode: stored.subject_code, source: stored.source_json, items };
  assert.deepEqual(source, { ...sqlSnapshot, metadataHash: digest(sqlSnapshot) });
  assert.equal(items[0].source.externalId, items[1].source.externalId);
  assert.notEqual(items[0].itemId, items[1].itemId);
  assert.ok(!JSON.stringify(source).includes(reviewed.reviewToken));
}
async function cleanup(pool: Pool, ids: string[]) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const sourceIds = (await client.query("SELECT id FROM learning_sources WHERE owner_student_id=ANY($1::varchar[])", [ids])).rows.map(row => row.id);
    const versions = (await client.query("SELECT id FROM learning_source_versions WHERE source_id=ANY($1::uuid[])", [sourceIds])).rows.map(row => row.id);
    await client.query("DELETE FROM learning_source_access WHERE owner_student_id=ANY($1::varchar[])", [ids]);
    await client.query("DELETE FROM learning_source_registration_keys WHERE owner_student_id=ANY($1::varchar[])", [ids]);
    await client.query("DELETE FROM learning_source_items WHERE version_id=ANY($1::uuid[])", [versions]);
    await client.query("DELETE FROM learning_source_versions WHERE source_id=ANY($1::uuid[])", [sourceIds]);
    await client.query("DELETE FROM learning_sources WHERE owner_student_id=ANY($1::varchar[])", [ids]);
    const plans = (await client.query("SELECT id FROM learning_plans WHERE student_id=ANY($1::varchar[])", [ids])).rows.map(row => row.id);
    await client.query("DELETE FROM learning_plan_proposals WHERE student_id=ANY($1::varchar[])", [ids]);
    await client.query("UPDATE learning_plans SET current_version_id=NULL WHERE student_id=ANY($1::varchar[])", [ids]);
    for (const table of ["learning_plan_progress_events", "learning_plan_feedbacks", "learning_plan_completion_keys", "learning_plan_completions", "learning_plan_assignments", "learning_plan_items", "learning_plan_versions"]) await client.query(`DELETE FROM ${table} WHERE plan_id=ANY($1::varchar[])`, [plans]);
    await client.query("DELETE FROM learning_plans WHERE student_id=ANY($1::varchar[])", [ids]);
    await client.query("DELETE FROM students WHERE id=ANY($1::varchar[])", [ids]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
function digest(value: unknown) { return createHash("sha256").update(canonicalLearningPlanJson(value)).digest("hex"); }
function seoulDate() { return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
function addDays(date: string, days: number) { const value = new Date(`${date}T00:00:00Z`); value.setUTCDate(value.getUTCDate() + days); return value.toISOString().slice(0, 10); }
