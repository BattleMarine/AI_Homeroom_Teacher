import assert from "node:assert/strict";
import type { Pool } from "pg";
import type { LearningPlanCandidate } from "../../src/learning-plan/learning-plan.repository.js";
import { checkLearningPlanIndependently } from "./learning-plan-independent-check.js";

/** 양쪽 원본 SQL을 직접 조회한다. 제품의 공통 정규화/hash/편성기를 호출하지 않는다. */
export async function checkMixedPlan(pool: Pool, studentId: string, plan: { plan: { planId: string; currentVersionId: string }; version: { candidate: LearningPlanCandidate }; assignments: LearningPlanCandidate["assignments"] }) {
  const c = plan.version.candidate; assert.equal(c.format, "sources-v1"); assert.ok(c.sourceSnapshots); assert.ok(c.progressSnapshot);
  const courses = c.catalogSnapshot.map(row => row.catalog.course.id), versions = c.sourceSnapshots.map(row => row.versionId);
  const catalog = (await pool.query(`SELECT l.id AS "lessonId",l.course_id AS "courseId",l.sequence,l.duration_seconds AS "durationSeconds",l.lesson_type AS "lessonType"
    FROM lessons l WHERE l.course_id=ANY($1::varchar[]) ORDER BY l.course_id,l.sequence`, [courses])).rows;
  const personal = (await pool.query(`SELECT s.id AS source_id,v.id AS version_id,i.id AS item_id,v.subject_code,i.sequence,i.duration_seconds
    FROM learning_sources s JOIN learning_source_versions v ON v.source_id=s.id JOIN learning_source_items i ON i.version_id=v.id
    WHERE s.owner_student_id=$1 AND v.id=ANY($2::uuid[]) ORDER BY s.id,i.sequence`, [studentId, versions])).rows;
  const expected = [...catalog.filter(row => row.lessonType === "lecture" || row.lessonType === "mock_exam"),
    ...personal.map(row => ({ lessonId: `user:${row.item_id}`, courseId: `user:${row.source_id}:${row.version_id}`, sequence: row.sequence, durationSeconds: row.duration_seconds }))];
  const excluded = catalog.filter(row => !["lecture", "mock_exam"].includes(row.lessonType));
  assert.deepEqual(c.excludedItems.map(row => row.lessonId).sort(), excluded.map(row => row.lessonId).sort());
  const stored = (await pool.query("SELECT item_key,lesson_id,source_owner_student_id,source_id,source_version_id,source_item_id,position_seconds FROM learning_plan_items WHERE plan_id=$1", [plan.plan.planId])).rows;
  const usage = (await pool.query(`SELECT to_char(study_date,'YYYY-MM-DD') AS "studyDate",sum(spent_seconds)::int AS "spentSeconds" FROM learning_plan_progress_events WHERE plan_id=$1 GROUP BY study_date ORDER BY study_date`, [plan.plan.planId])).rows;
  const snapshotPositions = new Map(c.progressSnapshot.progress.map(row => [row.itemKey, row.positionSeconds]));
  const positions = new Map(stored.map(row => [row.item_key, row.position_seconds]));
  for (const item of c.items) {
    const original = expected.find(row => row.lessonId === item.lessonId); assert.ok(original);
    assert.equal(item.courseId,original.courseId);assert.equal(item.sequence,original.sequence);assert.equal(item.durationSeconds,original.durationSeconds);
    assert.equal(snapshotPositions.get(item.itemKey) ?? 0, positions.get(item.itemKey));
  }
  assert.deepEqual(c.progressSnapshot.dailyUsage,usage);
  const report = checkLearningPlanIndependently({ catalog: expected,
    items: c.items.map(item => ({ ...item, positionSeconds: positions.get(item.itemKey) ?? 0 })), segments: plan.assignments,
    capacities: c.normalizedDays, dailyUsage: usage });
  for (const item of c.items) {
    const row = stored.find(row => row.item_key === item.itemKey); assert.ok(row);
    if (item.reference?.kind === "user") {
      assert.equal(row.lesson_id, null); assert.equal(row.source_owner_student_id, studentId);
      assert.equal(row.source_id, item.reference.sourceId); assert.equal(row.source_version_id, item.reference.versionId); assert.equal(row.source_item_id, item.reference.itemId);
    } else {
      assert.equal(row.lesson_id, item.lessonId);
      for (const field of ["source_owner_student_id", "source_id", "source_version_id", "source_item_id"]) assert.equal(row[field], null);
    }
  }
  const actualVersion = (await pool.query("SELECT candidate_json FROM learning_plan_versions WHERE id=$1 AND plan_id=$2", [plan.plan.currentVersionId, plan.plan.planId])).rows[0];
  assert.deepEqual(actualVersion.candidate_json, c);
  const segments = (await pool.query(`SELECT item_key AS "itemKey",segment_key AS "segmentKey",to_char(scheduled_date,'YYYY-MM-DD') AS date,item_order AS "order",
    start_offset_seconds AS "startOffsetSeconds",end_offset_seconds AS "endOffsetSeconds",duration_seconds AS "durationSeconds" FROM learning_plan_assignments WHERE plan_id=$1 AND version_id=$2 ORDER BY scheduled_date,item_order`, [plan.plan.planId, plan.plan.currentVersionId])).rows;
  assert.deepEqual(segments, plan.assignments.map(({ itemKey, segmentKey, date, order, startOffsetSeconds, endOffsetSeconds, durationSeconds }) => ({ itemKey, segmentKey, date, order, startOffsetSeconds, endOffsetSeconds, durationSeconds })));
  return report;
}
