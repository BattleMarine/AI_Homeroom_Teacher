import type { Pool, PoolClient } from "pg";

type JsonObject = Record<string, any>;
const identity = (source: JsonObject | null | undefined) => ({ providerId: source?.providerId ?? null,
  providerName: source?.providerName ?? null, externalId: source?.externalId ?? null });

/** 제품의 변환기·해시를 호출하지 않고 학습 의미와 실제 기록을 대조할 읽기 사본을 만든다. */
function semanticCandidate(value: JsonObject): JsonObject {
  const candidate = structuredClone(value);
  delete candidate.snapshotSchema;
  if (Array.isArray(candidate.sourceSnapshots)) candidate.sourceSnapshots = candidate.sourceSnapshots.map((source: JsonObject) => ({
    kind: source.kind, sourceId: source.sourceId, versionId: source.versionId, versionNumber: source.versionNumber,
    ownerStudentId: source.ownerStudentId, visibility: source.visibility, title: source.title, subjectCode: source.subjectCode,
    source: identity(source.source), items: source.items.map((item: JsonObject) => ({ itemId: item.itemId, title: item.title,
      sequence: item.sequence, durationSeconds: item.durationSeconds, source: identity(item.source) })).sort((a: JsonObject, b: JsonObject) => a.sequence-b.sequence),
  })).sort((a: JsonObject, b: JsonObject) => a.sourceId.localeCompare(b.sourceId) || a.versionId.localeCompare(b.versionId));
  if (Array.isArray(candidate.catalogSnapshot)) for (const selection of candidate.catalogSnapshot) {
    delete selection.catalog.course.sourceUrl;
    for (const lesson of selection.catalog.lessons) { delete lesson.sourceUrl; delete lesson.playbackTargetId; }
    selection.catalog.lessons.sort((a: JsonObject, b: JsonObject) => a.sequence-b.sequence);
  }
  candidate.catalogSnapshot?.sort((a: JsonObject, b: JsonObject) => a.catalog.course.id.localeCompare(b.catalog.course.id) || a.subjectCode.localeCompare(b.subjectCode));
  // 0008이 부여한 전체 강의 구간과 같은 의미인지 비교한다. 실제 진행 기록은 별도 SQL로 대조한다.
  candidate.assignments = candidate.assignments.map((segment: JsonObject) => ({ ...segment,
    segmentKey: segment.segmentKey ?? segment.itemKey, startOffsetSeconds: segment.startOffsetSeconds ?? 0,
    endOffsetSeconds: segment.endOffsetSeconds ?? segment.durationSeconds })).sort((a: JsonObject, b: JsonObject) => a.date.localeCompare(b.date) || a.order-b.order);
  candidate.progressSnapshot ??= null;
  candidate.carryoverCandidates ??= [];
  return candidate;
}

/** 호출자가 소유한 트랜잭션 안에서 전환 전후 의미를 비교한다. 트랜잭션을 종료하지 않는다. */
export async function readMetadataTransitionAuditOnClient(client: Pick<PoolClient, "query">) {
    const fixed: Record<string, unknown> = {};
    const names = ["students", "student_learning_states", "student_curricula", "curriculum_versions", "curriculum_steps", "curriculum_items",
      "lesson_feedback_events", "subject_enrollment_proposals", "session_adjustment_proposals", "learning_plans", "learning_sources",
      "learning_plan_items", "learning_plan_assignments", "learning_plan_completions", "learning_plan_completion_keys",
      "learning_plan_feedbacks", "learning_plan_progress_events"];
    for (const name of names) fixed[name] = (await client.query(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) rows FROM ${name} t`)).rows[0].rows;
    for (const name of ["courses", "lessons"]) fixed[name] = (await client.query(`SELECT COALESCE(jsonb_agg(v ORDER BY v::text),'[]'::jsonb) rows
      FROM (SELECT to_jsonb(t)-ARRAY['source_url','playback_target_id'] v FROM ${name} t) s`)).rows[0].rows;
    const sourceVersions = (await client.query("SELECT * FROM learning_source_versions ORDER BY id")).rows.map(row => ({
      id: row.id, sourceId: row.source_id, versionNumber: row.version_number, title: row.title, subjectCode: row.subject_code,
      source: identity(row.source_json), createdAt: row.created_at.toISOString(),
    }));
    const sourceItems = (await client.query("SELECT * FROM learning_source_items ORDER BY id")).rows.map(row => ({
      id: row.id, versionId: row.version_id, title: row.title, sequence: row.sequence, durationSeconds: row.duration_seconds, source: identity(row.source_json),
    }));
    const versions = (await client.query("SELECT * FROM learning_plan_versions ORDER BY id")).rows.map(row => ({
      id: row.id, planId: row.plan_id, versionNumber: row.version_number, kind: row.kind, scope: row.scope_json,
      reason: row.reason, diff: row.diff_json, candidate: semanticCandidate(row.candidate_json), createdAt: row.created_at.toISOString(),
    }));
    const registrations = (await client.query("SELECT owner_student_id,idempotency_key,source_id,version_id FROM learning_source_registration_keys ORDER BY owner_student_id,idempotency_key")).rows;
    const proposals = (await client.query("SELECT id,student_id,target_plan_id,expected_plan_id,created_at,expires_at,confirmed_at,confirmed_version_id FROM learning_plan_proposals ORDER BY id")).rows;
    return { fixed, sourceVersions, sourceItems, versions, registrations, proposals };
}

export async function readMetadataTransitionAudit(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await readMetadataTransitionAuditOnClient(client);
    await client.query("COMMIT");
    return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
