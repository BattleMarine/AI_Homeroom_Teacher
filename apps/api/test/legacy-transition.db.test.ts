import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { applyMigrationStep } from "../src/db/migration-step.js";
import { legacyCatalogHash as learningPlanCatalogHash } from "../src/db/legacy-plan-fingerprints.js";
import { learningPlanConfirmationRequestHash } from "../src/learning-plan/learning-plan.confirmation-contract.js";
import { legacySourceDraftHash } from "../src/db/legacy-plan-fingerprints.js";
import { openLearningPlanTestPool } from "./helpers/learning-plan-http-harness.js";
import { readMetadataTransitionAudit } from "./helpers/metadata-transition-audit.js";
import type { Pool } from "pg";

test("0012는 전용 DB에서 원형을 검증하고 원자적으로 변환하며 재실행하지 않는다", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const pool = await openLearningPlanTestPool(), client = await pool.connect();
  const schema = `legacy_transition_${randomUUID().replaceAll("-", "")}`;
  assert.match(schema, /^legacy_transition_[a-f0-9]{32}$/);
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await client.query("CREATE TABLE app_schema_migrations(id varchar(255) PRIMARY KEY,applied_at timestamptz NOT NULL)");
    for (const name of ["0000_initial_schema.sql", "0001_student_curricula.sql", "0002_curriculum_read_model.sql",
      "0003_subject_enrollment_proposals.sql", "0007_learning_plans.sql", "0008_learning_plan_segments_and_progress.sql",
      "0009_learning_sources.sql", "0010_learning_plan_source_references.sql", "0011_learning_source_access.sql"]) {
      await applyMigrationStep(client, name, await readFile(new URL(`../src/db/migrations/${name}`, import.meta.url), "utf8"));
    }
    await client.query("INSERT INTO students(id,status,created_at,updated_at) VALUES ('owner','active',now(),now()),('other','active',now(),now())");
    await client.query(`INSERT INTO courses(id,provider_id,provider_name,instructor_id,instructor_name,title,primary_subject,included_subjects,
      curriculum_year,lesson_count,orientation_count,content_lesson_count,total_duration_seconds,source_url,status,created_at,updated_at)
      VALUES('course','provider','제공처','teacher','교사','과목','국어','["국어"]',2026,1,0,1,60,$1,'metadata_only',now(),now())`, ["https://www.ebsi.co.kr/"]);
    await client.query(`INSERT INTO lessons(id,course_id,sequence,lecture_number,title,lesson_type,subject_areas,unit_names,duration_display,
      duration_seconds,source_url,playback_target_id,created_at,updated_at) VALUES('lesson','course',1,1,'강의','lecture','["국어"]','[]','1:00',60,NULL,'mock-video:lesson',now(),now())`);
    await client.query(`INSERT INTO lessons(id,course_id,sequence,lecture_number,title,lesson_type,subject_areas,unit_names,duration_display,
      duration_seconds,source_url,playback_target_id,created_at,updated_at) VALUES('lesson2','course',2,2,'강의 2','lecture','["국어"]','[]','1:00',60,NULL,'mock-video:lesson2',now(),now())`);
    await client.query("UPDATE courses SET lesson_count=2,content_lesson_count=2,total_duration_seconds=120 WHERE id='course'");
    const sourceId = randomUUID(), versionId = randomUUID(), itemId = randomUUID();
    const metadata = (url: string | null) => ({ providerId: null, providerName: null, externalId: null, url });
    const draft = { title: "원문 https://example.invalid/fixture", subjectCode: "국어", orderConfirmed: true as const,
      source: metadata("https://www.ebsi.co.kr/"), items: [{ title: "항목", sequence: 1, durationSeconds: 60, source: metadata(null) }] };
    const source = { draft, contentHash: legacySourceDraftHash(draft) };
    await client.query("INSERT INTO learning_sources VALUES ($1,'owner',now())", [sourceId]);
    await client.query("INSERT INTO learning_source_versions VALUES ($1,$2,1,$3,'국어',$4,$5,now())",
      [versionId, sourceId, source.draft.title, JSON.stringify(source.draft.source), source.contentHash]);
    await client.query("INSERT INTO learning_source_items VALUES ($1,$2,'항목',1,60,$3)", [itemId, versionId, JSON.stringify(source.draft.items[0].source)]);
    await client.query("INSERT INTO learning_source_registration_keys VALUES ('owner','key',$1,$2,$3)", [source.contentHash, sourceId, versionId]);
    await client.query(`INSERT INTO learning_source_access(owner_student_id,source_id,version_id,access_json,access_revision,updated_at)
      VALUES('owner',$1,$2,$3,2,now())`, [sourceId, versionId, JSON.stringify({ sourceUrl: null, items: [{ itemId, url: null }] })]);
    const items = [{ itemKey: "item", lessonId: "lesson", courseId: "course", subjectCode: "국어", sequence: 1, durationSeconds: 60, lessonType: "lecture" },
      { itemKey: "item2", lessonId: "lesson2", courseId: "course", subjectCode: "국어", sequence: 2, durationSeconds: 60, lessonType: "lecture" }];
    const assignments = items.map((item, order) => ({ ...item, date: "2026-10-01", order, durationSeconds: 60 }));
    const hash = learningPlanCatalogHash([]), candidate = { items, assignments, normalizedDays: [], conditions: {}, catalogSnapshot: [],
      excludedItems: [], progressSnapshot: { progress: [], dailyUsage: [] }, carryoverCandidates: [] };
    const basis = { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, catalogHash: hash };
    const currentBasis = { planId: "plan", currentVersionId: "version", planRevision: 1, completionRevision: 3, catalogHash: hash };
    const input = { studentId: "owner", expectedBasis: basis, kind: "create", scope: {}, reason: "기존 이유", diff: {}, candidate };
    const version = { versionId: "version", planId: "plan", versionNumber: 1, kind: "create", scope: {}, reason: "기존 이유", diff: {}, candidate, catalogHash: hash };
    const result = { planId: "plan", version, basis: { ...currentBasis, completionRevision: 0 } };
    await client.query("INSERT INTO learning_plans(id,student_id,plan_revision,completion_revision,created_at,updated_at) VALUES ('plan','owner',1,3,now(),now())");
    await client.query(`INSERT INTO learning_plan_versions(id,plan_id,version_number,kind,scope_json,reason,diff_json,candidate_json,catalog_hash,created_at)
      VALUES('version','plan',1,'create','{}','기존 이유','{}',$1,$2,now())`, [JSON.stringify(candidate), hash]);
    await client.query("UPDATE learning_plans SET current_version_id='version' WHERE id='plan'");
    for (const [index, item] of items.entries()) {
      await client.query(`INSERT INTO learning_plan_items(plan_id,item_key,lesson_id,subject_code,item_snapshot_json,position_seconds,carryover_since_date)
        VALUES('plan',$1,$2,'국어',$3,$4,'2026-09-25')`, [item.itemKey, item.lessonId, JSON.stringify(item), index ? 60 : 20]);
      await client.query(`INSERT INTO learning_plan_assignments(plan_id,version_id,item_key,scheduled_date,item_order,duration_seconds,segment_key,start_offset_seconds,end_offset_seconds)
        VALUES('plan','version',$1,'2026-10-01',$2,60,$1,0,60)`, [item.itemKey, index]);
    }
    await client.query("INSERT INTO learning_plan_completions VALUES ('plan','item2',NULL,now(),2)");
    await client.query("INSERT INTO learning_plan_feedbacks VALUES ('plan','item2',$1,now(),3)", [JSON.stringify({ comment: "완료 기록" })]);
    await client.query("INSERT INTO learning_plan_completion_keys VALUES ('plan','feedback-key','item2')");
    await client.query(`INSERT INTO learning_plan_progress_events VALUES ($1,'plan','item','progress-key',20,20,'2026-10-01',now(),1,$2,$3)`,
      [randomUUID(), JSON.stringify({ positionSeconds: 20 }), JSON.stringify({ accepted: true })]);
    const immutableTables = ["learning_plans", "learning_plan_items", "learning_plan_assignments", "learning_plan_completions",
      "learning_plan_completion_keys", "learning_plan_feedbacks", "learning_plan_progress_events"];
    const state = async () => {
      const result: Record<string, string[]> = {};
      for (const table of immutableTables) result[table] = (await client.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows.map(row => row.row);
      return result;
    };
    const before = await state();
    // 동일 트랜잭션의 합성 스키마를 독립 감사 SQL로 읽는다. 별도 연결·실제 서버 재시작 검사는 아니다.
    const auditPool = { connect: async () => ({ query: (sql: string) => /^(BEGIN|COMMIT|ROLLBACK)/.test(sql)
      ? Promise.resolve({ rows: [] }) : client.query(sql), release: () => undefined }) } as unknown as Pool;
    await client.query(`INSERT INTO learning_plan_proposals(id,student_id,target_plan_id,expected_basis_json,input_json,status,created_at,expires_at,
      confirmed_at,confirmed_version_id,result_json) VALUES ('confirmed','owner','plan',$1,$2,'confirmed',now()-interval '1 hour',now()+interval '1 hour',now(),'version',$3)`,
      [JSON.stringify(basis), JSON.stringify(input), JSON.stringify(result)]);
    const pendingInput = { ...input, kind: "adjust", expectedBasis: currentBasis };
    await client.query(`INSERT INTO learning_plan_proposals(id,student_id,target_plan_id,expected_plan_id,expected_basis_json,input_json,status,created_at,expires_at)
      VALUES ('pending','owner','plan','plan',$1,$2,'pending',now(),now()+interval '1 hour')`, [JSON.stringify(currentBasis), JSON.stringify(pendingInput)]);
    const badCatalog = [{ subjectCode: "국어", catalog: { course: { id: "course", provider: { id: "provider", name: "제공처" },
      instructor: { id: "teacher", name: "교사" }, title: "과목", primarySubject: "국어", includedSubjects: ["국어"], curriculumYear: 2026,
      lessonCount: 2, orientationCount: 0, contentLessonCount: 2, totalDurationSeconds: 120, status: "metadata_only", sourceUrl: "https://unknown.invalid/" },
      lessons: [{ id: "lesson", courseId: "course", sequence: 1, lectureNumber: 1, title: "강의", lessonType: "lecture", subjectAreas: ["국어"], unitNames: [], duration: { display: "1:00", seconds: 60 }, sourceUrl: null, playbackTargetId: "mock-video:lesson" },
        { id: "lesson2", courseId: "course", sequence: 2, lectureNumber: 2, title: "강의 2", lessonType: "lecture", subjectAreas: ["국어"], unitNames: [], duration: { display: "1:00", seconds: 60 }, sourceUrl: null, playbackTargetId: "mock-video:lesson2" }] } }];
    const badHash = learningPlanCatalogHash(badCatalog as never), badBasis = { ...currentBasis, catalogHash: badHash };
    await client.query(`INSERT INTO learning_plan_proposals(id,student_id,target_plan_id,expected_plan_id,expected_basis_json,input_json,status,created_at,expires_at)
      VALUES ('invalid-pending','owner','plan','plan',$1,$2,'pending',now(),now()+interval '1 hour')`,
      [JSON.stringify(badBasis), JSON.stringify({ ...pendingInput, expectedBasis: badBasis, candidate: { ...candidate, catalogSnapshot: badCatalog } })]);
    const auditBefore = await readMetadataTransitionAudit(auditPool);
    const migration = await readFile(new URL("../src/db/migrations/0012_metadata_transition.sql", import.meta.url), "utf8");
    const name = "0012_metadata_transition.sql";
    await client.query("SAVEPOINT rejected");
    await client.query("UPDATE lessons SET playback_target_id='unknown:synthetic'");
    await assert.rejects(applyMigrationStep(client, name, migration));
    await client.query("ROLLBACK TO SAVEPOINT rejected");
    assert.equal((await client.query("SELECT playback_target_id FROM lessons")).rows[0].playback_target_id, "mock-video:lesson");
    assert.equal((await client.query("SELECT count(*)::int n FROM app_schema_migrations WHERE id=$1", [name])).rows[0].n, 0);
    await client.query("SAVEPOINT invalid_assignment");
    await client.query("UPDATE learning_plan_assignments SET duration_seconds=59,end_offset_seconds=59 WHERE item_key='item'");
    await assert.rejects(applyMigrationStep(client, name, migration));
    await client.query("ROLLBACK TO SAVEPOINT invalid_assignment");
    await client.query("SAVEPOINT invalid_revision");
    await client.query("UPDATE learning_plan_proposals SET result_json=jsonb_set(result_json,'{basis,completionRevision}','1') WHERE id='confirmed'");
    await assert.rejects(applyMigrationStep(client, name, migration));
    await client.query("ROLLBACK TO SAVEPOINT invalid_revision");
    await client.query("SAVEPOINT invalid_owner");
    await client.query("UPDATE learning_plan_proposals SET student_id='other' WHERE id='confirmed'");
    await assert.rejects(applyMigrationStep(client, name, migration));
    await client.query("ROLLBACK TO SAVEPOINT invalid_owner");
    await client.query("SAVEPOINT invalid_fingerprint");
    await client.query("UPDATE learning_source_registration_keys SET content_hash=$1", ["a".repeat(64)]);
    await assert.rejects(applyMigrationStep(client, name, migration));
    await client.query("ROLLBACK TO SAVEPOINT invalid_fingerprint");
    await client.query("SAVEPOINT mid_transaction_failure");
    await client.query(`CREATE FUNCTION synthetic_fail_transition() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic mid-transition failure'; END $$`);
    await client.query(`CREATE TRIGGER synthetic_fail_transition BEFORE UPDATE ON learning_plan_versions
      FOR EACH ROW EXECUTE FUNCTION synthetic_fail_transition()`);
    await assert.rejects(applyMigrationStep(client, name, migration));
    await client.query("ROLLBACK TO SAVEPOINT mid_transaction_failure");
    assert.deepEqual(await state(), before);
    assert.equal((await client.query("SELECT content_hash FROM learning_source_versions WHERE id=$1", [versionId])).rows[0].content_hash, source.contentHash);
    assert.equal((await client.query("SELECT count(*)::int n FROM app_schema_migrations WHERE id=$1", [name])).rows[0].n, 0);
    await client.query("SAVEPOINT private_access");
    await client.query("UPDATE courses SET source_url=$1", ["https://example.invalid/watch?token=synthetic"]);
    await applyMigrationStep(client, name, migration);
    assert.equal((await client.query("SELECT count(*)::int n FROM course_access")).rows[0].n, 0);
    await client.query("ROLLBACK TO SAVEPOINT private_access");
    await client.query("SAVEPOINT changed_access");
    await client.query("UPDATE learning_source_access SET access_json=jsonb_set(access_json,'{sourceUrl}',to_jsonb($2::text)) WHERE version_id=$1",
      [versionId, "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123"]);
    await applyMigrationStep(client, name, migration);
    assert.equal((await client.query("SELECT access_json->>'sourceUrl' AS url FROM learning_source_access WHERE version_id=$1", [versionId])).rows[0].url,
      "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123");
    await client.query("ROLLBACK TO SAVEPOINT changed_access");
    assert.equal(await applyMigrationStep(client, name, migration), true);
    assert.equal(await applyMigrationStep(client, name, migration), false);
    assert.deepEqual(await state(), before);
    assert.deepEqual(await readMetadataTransitionAudit(auditPool), auditBefore);
    const keys = (await client.query("SELECT request_hash,request_schema FROM learning_source_registration_keys")).rows[0];
    assert.deepEqual(keys, { request_hash: source.contentHash, request_schema: "legacy-source-draft-v1" });
    const storedSource = (await client.query("SELECT title,source_json FROM learning_source_versions")).rows[0];
    assert.equal(storedSource.title, source.draft.title);
    assert.equal(Object.hasOwn(storedSource.source_json, "url"), false);
    assert.equal((await client.query("SELECT access_json->'sourceUrl' AS url FROM learning_source_access WHERE version_id=$1", [versionId])).rows[0].url, null);
    assert.equal((await client.query("SELECT count(*)::int n FROM course_access")).rows[0].n, 1);
    const confirmed = (await client.query("SELECT request_hash,capability,input_json,result_json FROM learning_plan_proposals WHERE id='confirmed'")).rows[0];
    assert.equal(confirmed.request_hash, learningPlanConfirmationRequestHash({ studentId: "owner", proposalId: "confirmed", capability: "legacy", expectedBasis: basis }));
    assert.equal(confirmed.capability, "legacy");
    assert.equal(Object.hasOwn(confirmed.input_json, "candidate"), false);
    assert.equal(confirmed.result_json.schema, "confirmation-receipt-v1");
    assert.equal(confirmed.result_json.planRevision, 1);
    const pending = (await client.query("SELECT status,input_json FROM learning_plan_proposals WHERE id='pending'")).rows[0];
    assert.equal(pending.status, "pending");
    assert.equal(pending.input_json.candidate.snapshotSchema, "metadata-v1");
    const invalid = (await client.query("SELECT status,expiration_reason,request_hash,input_json FROM learning_plan_proposals WHERE id='invalid-pending'")).rows[0];
    assert.equal(invalid.status, "expired");
    assert.equal(invalid.expiration_reason, "legacy-invalid-reproposal-required");
    assert.equal(invalid.request_hash, learningPlanConfirmationRequestHash({ studentId: "owner", proposalId: "invalid-pending", capability: "legacy", expectedBasis: badBasis }));
    assert.equal(Object.hasOwn(invalid.input_json, "candidate"), false);
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await pool.end();
  }
});
