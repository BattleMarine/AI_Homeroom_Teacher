import type { PoolClient } from "pg";

// 현재 파일에는 없지만 기존 설치에 기록된 정상적인 과거 이력이다.
const historical = new Set(["0004_feedback_event_idempotency.sql", "0005_curriculum_plan_proposals.sql", "0006_student_plan.sql"]);
const finalTables = ["students", "courses", "lessons", "student_learning_states", "student_curricula", "curriculum_versions", "curriculum_steps",
  "curriculum_items", "lesson_feedback_events", "subject_enrollment_proposals", "session_adjustment_proposals", "learning_plans", "learning_plan_versions",
  "learning_plan_items", "learning_plan_assignments", "learning_plan_completions", "learning_plan_completion_keys", "learning_plan_feedbacks",
  "learning_plan_progress_events", "learning_plan_proposals", "learning_sources", "learning_source_versions", "learning_source_items",
  "learning_source_registration_keys", "learning_source_access", "course_access", "lesson_access"];
const finalColumns: Array<[string, string]> = [["learning_plan_proposals", "request_hash"], ["learning_plan_proposals", "capability"],
  ["learning_plan_proposals", "result_json"], ["learning_source_registration_keys", "request_hash"], ["learning_source_registration_keys", "request_schema"],
  ["course_access", "source_url"], ["lesson_access", "source_url"]];

/** DDL 전에 실제 파일의 연속 prefix와 완료된 스키마의 최소 구조를 확인한다. */
export async function readValidatedMigrationHistory(client: Pick<PoolClient, "query">, fileNames: string[]): Promise<Set<string>> {
  const object = (await client.query<{ kind: string | null }>(`SELECT c.relkind::text AS kind FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='app_schema_migrations'`)).rows[0];
  if (!object) return new Set();
  if (!["r", "p"].includes(object.kind ?? "")) throw new Error("마이그레이션 이력 테이블이 유효하지 않습니다.");
  const ids = (await client.query<{ id: string }>("SELECT id FROM public.app_schema_migrations ORDER BY id")).rows.map(row => row.id);
  const files = new Set(fileNames);
  if (ids.some(id => !files.has(id) && !historical.has(id))) throw new Error("알 수 없는 마이그레이션 이력이 있습니다.");
  const current = ids.filter(id => !historical.has(id));
  if (current.length > fileNames.length || current.some((id, index) => id !== fileNames[index]))
    throw new Error("마이그레이션 이력이 연속적이지 않습니다.");
  if (ids.some(id => historical.has(id)) && current.length < 4) throw new Error("과거 마이그레이션 이력의 선행 조건이 없습니다.");
  if (current.length === fileNames.length && fileNames.includes("0012_metadata_transition.sql")) {
    const tables = (await client.query<{ name: string }>(`SELECT c.relname AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p')`)).rows.map(row => row.name);
    if (finalTables.some(name => !tables.includes(name))) throw new Error("완료된 마이그레이션의 필수 테이블이 없습니다.");
    const columns = (await client.query<{ table_name: string; column_name: string }>(`SELECT table_name,column_name FROM information_schema.columns
      WHERE table_schema='public'`)).rows;
    const requiredColumns = [...finalColumns];
    if (files.has("0013_learning_source_start_points.sql"))
      requiredColumns.push(["learning_source_items", "start_point_mode"], ["learning_source_items", "start_point_position_seconds"]);
    if (files.has("0014_learning_source_visibility.sql")) requiredColumns.push(["learning_sources", "hidden_at"]);
    if (files.has("0015_plan_consultations.sql")) {
      if (!tables.includes("plan_consultations")) throw new Error("완료된 상담 저장 테이블이 없습니다.");
      requiredColumns.push(["plan_consultations", "student_id"], ["plan_consultations", "id"],
        ["plan_consultations", "source_id"], ["plan_consultations", "version_id"],
        ["plan_consultations", "revision"], ["plan_consultations", "state_json"]);
    }
    if (requiredColumns.some(([table, column]) => !columns.some(row => row.table_name === table && row.column_name === column))
      || columns.some(row => (row.table_name === "courses" && row.column_name === "source_url")
        || (row.table_name === "lessons" && ["source_url", "playback_target_id"].includes(row.column_name))))
      throw new Error("완료된 마이그레이션의 필수 열이 유효하지 않습니다.");
  }
  return new Set(ids);
}
