import type { PoolClient } from "pg";
declare const freshProofBrand: unique symbol;
export type FreshDatabaseProof = { readonly [freshProofBrand]: true };
const proofs = new WeakMap<object, { proof: FreshDatabaseProof; transactionId: string }>();

/** 이력 테이블 생성 전에 호출한다. 기존 객체의 내용이나 이름은 반환하지 않는다. */
export async function freshDatabaseProof(client: PoolClient): Promise<FreshDatabaseProof | undefined> {
  proofs.delete(client);
  const result = await client.query<{ occupied: boolean }>(`SELECT
    NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname='public')
    OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname='plpgsql')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema','public')
      AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp_%')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' OR n.nspname LIKE 'pg_temp_%')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace n ON n.oid=o.oprnamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_opclass o JOIN pg_catalog.pg_namespace n ON n.oid=o.opcnamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_opfamily o JOIN pg_catalog.pg_namespace n ON n.oid=o.opfnamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_collation o JOIN pg_catalog.pg_namespace n ON n.oid=o.collnamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_conversion o JOIN pg_catalog.pg_namespace n ON n.oid=o.connamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_ts_config o JOIN pg_catalog.pg_namespace n ON n.oid=o.cfgnamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_ts_dict o JOIN pg_catalog.pg_namespace n ON n.oid=o.dictnamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_ts_parser o JOIN pg_catalog.pg_namespace n ON n.oid=o.prsnamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_ts_template o JOIN pg_catalog.pg_namespace n ON n.oid=o.tmplnamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_language WHERE lanname NOT IN ('internal','c','sql','plpgsql'))
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_cast WHERE oid >= 16384)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_am WHERE oid >= 16384)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_transform WHERE oid >= 16384)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_event_trigger)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_publication)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_subscription WHERE subdbid=(SELECT oid FROM pg_catalog.pg_database WHERE datname=pg_catalog.current_database()))
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_foreign_data_wrapper)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_foreign_server)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_largeobject_metadata)
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl) AS occupied`);
  if (result.rows[0]?.occupied !== false) return undefined;
  const transactionId = (await client.query<{ id: string }>("SELECT pg_catalog.pg_current_xact_id()::text AS id")).rows[0]?.id;
  if (!transactionId || !/^\d+$/.test(transactionId)) throw new Error("빈 DB의 트랜잭션을 확인할 수 없습니다.");
  const proof = Object.freeze(Object.create(null)) as FreshDatabaseProof;
  proofs.set(client, { proof, transactionId });
  return proof;
}

const beforeTransitionTables = ["app_schema_migrations", "courses", "curriculum_items", "curriculum_steps", "curriculum_versions",
  "learning_plan_assignments", "learning_plan_completion_keys", "learning_plan_completions", "learning_plan_feedbacks", "learning_plan_items",
  "learning_plan_progress_events", "learning_plan_proposals", "learning_plan_versions", "learning_plans", "learning_source_access",
  "learning_source_items", "learning_source_registration_keys", "learning_source_versions", "learning_sources", "lesson_feedback_events", "lessons",
  "session_adjustment_proposals", "student_curricula", "student_learning_states", "students", "subject_enrollment_proposals"].sort();
const beforeTransitionMigrations = ["0000_initial_schema.sql", "0001_student_curricula.sql", "0002_curriculum_read_model.sql",
  "0003_subject_enrollment_proposals.sql", "0007_learning_plans.sql", "0008_learning_plan_segments_and_progress.sql", "0009_learning_sources.sql",
  "0010_learning_plan_source_references.sql", "0011_learning_source_access.sql"];

/** 같은 연결·트랜잭션, 예상 이력·테이블과 전체 빈 행을 확인한다. */
export async function assertFreshDatabaseProof(client: PoolClient, proof: FreshDatabaseProof, stage: "before" | "after" = "before"): Promise<void> {
  const state = proofs.get(client);
  if (!state || state.proof !== proof) throw new Error("초기 설치 증거를 확인할 수 없습니다.");
  const transactionId = (await client.query<{ id: string }>("SELECT pg_catalog.pg_current_xact_id()::text AS id")).rows[0]?.id;
  if (transactionId !== state.transactionId) throw new Error("초기 설치 트랜잭션이 변경되었습니다.");
  const tables = (await client.query<{ tablename: string }>("SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
  const expected = stage === "after" ? [...beforeTransitionTables, "course_access", "lesson_access"].sort() : beforeTransitionTables;
  if (JSON.stringify(tables.map(row => row.tablename).sort()) !== JSON.stringify(expected)) throw new Error("초기 설치 스키마를 확인할 수 없습니다.");
  const migrations = (await client.query<{ id: string }>("SELECT id FROM public.app_schema_migrations ORDER BY id")).rows.map(row => row.id);
  if (JSON.stringify(migrations) !== JSON.stringify(beforeTransitionMigrations)) throw new Error("초기 설치 이력을 확인할 수 없습니다.");
  const unexpected = (await client.query<{ found: boolean }>(`SELECT
    EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname NOT IN ('pg_catalog','information_schema','public')
      AND nspname NOT LIKE 'pg_toast%' AND nspname NOT LIKE 'pg_temp_%')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind NOT IN ('r','p','i','I'))
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql') AS found`)).rows[0];
  if (!unexpected || unexpected.found) throw new Error("초기 설치 중 예상하지 못한 객체가 발견되었습니다.");
  for (const { tablename } of tables) {
    if (tablename === "app_schema_migrations") continue;
    if (!/^[a-z_0-9]+$/.test(tablename)) throw new Error("초기 설치 테이블을 확인할 수 없습니다.");
    const row = (await client.query<{ has_rows: boolean }>(`SELECT EXISTS (SELECT 1 FROM public."${tablename}" LIMIT 1) AS has_rows`)).rows[0];
    if (!row || row.has_rows) throw new Error("초기 설치 중 예상하지 못한 데이터가 발견되었습니다.");
  }
}
