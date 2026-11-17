import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { checkLearningPlanIndependently } from "./learning-plan-independent-check.js";
import type { LearningPlanCandidate } from "../../src/learning-plan/learning-plan.repository.js";

const oldTables = ["students", "courses", "lessons", "student_learning_states", "student_curricula", "curriculum_versions", "curriculum_steps", "curriculum_items", "lesson_feedback_events", "subject_enrollment_proposals", "session_adjustment_proposals",
  "learning_plans", "learning_plan_versions", "learning_plan_items", "learning_plan_assignments", "learning_plan_completions", "learning_plan_completion_keys", "learning_plan_feedbacks", "learning_plan_progress_events", "learning_plan_proposals",
  "learning_sources", "learning_source_versions", "learning_source_items", "learning_source_registration_keys", "learning_source_access", "course_access", "lesson_access"];
export async function readOriginalRows(pool: Pool) {
  const result: Record<string, unknown> = {};
  for (const table of oldTables) result[table] = (await pool.query(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) AS rows FROM ${table} t`)).rows[0].rows;
  return result;
}
export async function createSourcePlanStudent(pool: Pool) {
  const id = `source-plan-test-${randomUUID()}`;
  await pool.query("INSERT INTO students(id,status,created_at,updated_at) VALUES($1,'active',now(),now())", [id]); return id;
}
/** 제품 정규화·편성 함수를 사용하지 않고 원본 행·FK·구간·시간을 별도 대조한다. */
export async function checkSourcePlan(pool: Pool, studentId: string, plan: { plan: { planId: string; currentVersionId: string }; version: { candidate: LearningPlanCandidate }; assignments: LearningPlanCandidate["assignments"];
  progress?: Array<{ itemKey: string; positionSeconds: number; carryoverSinceDate: string | null }>; dailyUsage?: Array<{ studyDate: string; spentSeconds: number }> }) {
  const candidate = plan.version.candidate;
  assert.equal(candidate.format, "sources-v1"); assert.deepEqual(candidate.catalogSnapshot, []);
  assert.ok(candidate.sourceSnapshots); assert.ok(candidate.progressSnapshot);
  const versions = candidate.sourceSnapshots.map(source => source.versionId);
  const originals = (await pool.query(`SELECT s.id AS source_id,s.owner_student_id,v.id AS version_id,v.title AS source_title,v.subject_code,
    i.id AS item_id,i.title,i.sequence,i.duration_seconds FROM learning_sources s JOIN learning_source_versions v ON v.source_id=s.id
    JOIN learning_source_items i ON i.version_id=v.id WHERE s.owner_student_id=$1 AND v.id=ANY($2::uuid[]) ORDER BY s.id,i.sequence`, [studentId, versions])).rows;
  const catalog = originals.map(row => ({ lessonId: `user:${row.item_id}`, courseId: `user:${row.source_id}:${row.version_id}`, sequence: row.sequence, durationSeconds: row.duration_seconds }));
  for (const item of candidate.items) {
    assert.equal(item.reference?.kind, "user");
    const reference = item.reference as { kind: "user"; sourceId: string; versionId: string; itemId: string };
    const row = originals.find(row => row.source_id === reference.sourceId && row.version_id === reference.versionId && row.item_id === reference.itemId);
    assert.ok(row); assert.equal(item.durationSeconds, row.duration_seconds); assert.equal(item.sequence, row.sequence); assert.equal(item.subjectCode, row.subject_code);
  }
  const storedItems = (await pool.query("SELECT item_key,lesson_id,source_owner_student_id,source_id,source_version_id,source_item_id FROM learning_plan_items WHERE plan_id=$1", [plan.plan.planId])).rows;
  for (const item of candidate.items) {
    const stored = storedItems.find(row => row.item_key === item.itemKey), ref = item.reference!;
    assert.ok(stored); assert.equal(stored.lesson_id, null); assert.equal(stored.source_owner_student_id, studentId);
    assert.equal(stored.source_id, ref.sourceId); assert.equal(stored.source_version_id, ref.versionId); assert.equal(stored.source_item_id, ref.itemId);
  }
  if (plan.progress) {
    const stored = (await pool.query(`SELECT item_key AS "itemKey",position_seconds AS "positionSeconds",to_char(carryover_since_date,'YYYY-MM-DD') AS "carryoverSinceDate"
      FROM learning_plan_items WHERE plan_id=$1 ORDER BY item_key`, [plan.plan.planId])).rows;
    assert.deepEqual(stored, [...plan.progress].map(({ itemKey, positionSeconds, carryoverSinceDate }) => ({ itemKey, positionSeconds, carryoverSinceDate })).sort((a, b) => a.itemKey.localeCompare(b.itemKey)));
  }
  if (plan.dailyUsage) {
    const usage = (await pool.query(`SELECT to_char(study_date,'YYYY-MM-DD') AS "studyDate",sum(spent_seconds)::int AS "spentSeconds" FROM learning_plan_progress_events WHERE plan_id=$1 GROUP BY study_date ORDER BY study_date`, [plan.plan.planId])).rows;
    assert.deepEqual(usage, plan.dailyUsage);
  }
  const positions = new Map(candidate.progressSnapshot.progress.map(row => [row.itemKey, row.positionSeconds]));
  const report = checkLearningPlanIndependently({ catalog, items: candidate.items.map(item => ({ ...item, positionSeconds: positions.get(item.itemKey) ?? 0 })),
    segments: plan.assignments, capacities: candidate.normalizedDays, dailyUsage: candidate.progressSnapshot.dailyUsage });
  const version = (await pool.query("SELECT candidate_json FROM learning_plan_versions WHERE id=$1 AND plan_id=$2", [plan.plan.currentVersionId, plan.plan.planId])).rows[0];
  assert.deepEqual(version.candidate_json, candidate);
  const segments = (await pool.query(`SELECT item_key AS "itemKey",segment_key AS "segmentKey",to_char(scheduled_date,'YYYY-MM-DD') AS date,
    item_order AS "order",start_offset_seconds AS "startOffsetSeconds",end_offset_seconds AS "endOffsetSeconds",duration_seconds AS "durationSeconds"
    FROM learning_plan_assignments WHERE plan_id=$1 AND version_id=$2 ORDER BY scheduled_date,item_order`, [plan.plan.planId, plan.plan.currentVersionId])).rows;
  assert.deepEqual(segments, plan.assignments.map(({ itemKey, segmentKey, date, order, startOffsetSeconds, endOffsetSeconds, durationSeconds }) => ({ itemKey, segmentKey, date, order, startOffsetSeconds, endOffsetSeconds, durationSeconds })));
  return report;
}
/** 호출자가 생성한 무작위 학생 ID만 정리한다. 실제 계획/원본 참조 순서를 지킨다. */
export async function cleanupSourcePlanStudents(pool: Pool, students: string[]) {
  assert.ok(students.every(id => /^source-plan-test-[0-9a-f-]{36}$/.test(id)));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const plans = (await client.query("SELECT id FROM learning_plans WHERE student_id=ANY($1::varchar[])", [students])).rows.map(row => row.id);
    await client.query("DELETE FROM learning_plan_proposals WHERE student_id=ANY($1::varchar[])", [students]);
    await client.query("UPDATE learning_plans SET current_version_id=NULL WHERE student_id=ANY($1::varchar[])", [students]);
    for (const table of ["learning_plan_progress_events", "learning_plan_feedbacks", "learning_plan_completion_keys", "learning_plan_completions", "learning_plan_assignments", "learning_plan_items", "learning_plan_versions"]) await client.query(`DELETE FROM ${table} WHERE plan_id=ANY($1::varchar[])`, [plans]);
    await client.query("DELETE FROM learning_plans WHERE student_id=ANY($1::varchar[])", [students]);
    const sources = (await client.query("SELECT id FROM learning_sources WHERE owner_student_id=ANY($1::varchar[])", [students])).rows.map(row => row.id);
    const versions = (await client.query("SELECT id FROM learning_source_versions WHERE source_id=ANY($1::uuid[])", [sources])).rows.map(row => row.id);
    await client.query("DELETE FROM learning_source_access WHERE owner_student_id=ANY($1::varchar[])", [students]);
    await client.query("DELETE FROM learning_source_registration_keys WHERE owner_student_id=ANY($1::varchar[])", [students]);
    await client.query("DELETE FROM learning_source_items WHERE version_id=ANY($1::uuid[])", [versions]);
    await client.query("DELETE FROM learning_source_versions WHERE source_id=ANY($1::uuid[])", [sources]);
    await client.query("DELETE FROM learning_sources WHERE owner_student_id=ANY($1::varchar[])", [students]);
    await client.query("DELETE FROM students WHERE id=ANY($1::varchar[])", [students]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
