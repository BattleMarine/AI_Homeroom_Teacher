import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Pool } from "pg";
import { assertFreshDatabaseProof, freshDatabaseProof } from "../src/db/migration-bootstrap.js";
import { applyMigrationStep } from "../src/db/migration-step.js";

const transition = "0012_metadata_transition.sql";
const beforeTransition = ["0000_initial_schema.sql", "0001_student_curricula.sql", "0002_curriculum_read_model.sql", "0003_subject_enrollment_proposals.sql",
  "0007_learning_plans.sql", "0008_learning_plan_segments_and_progress.sql", "0009_learning_sources.sql",
  "0010_learning_plan_source_references.sql", "0011_learning_source_access.sql"];
const startPoints = "0013_learning_source_start_points.sql";
const visibility = "0014_learning_source_visibility.sql";
const files = [...beforeTransition, transition, startPoints, visibility];
const sql = (name: string) => readFile(new URL(`../src/db/migrations/${name}`, import.meta.url), "utf8");
const docker = (args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function cli(databaseUrl: string, extraEnv: Record<string, string> = {}) {
  return new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], {
      cwd: process.cwd(), env: { ...process.env, DATABASE_URL: databaseUrl, VERIFY_TOOLS_ALLOW_TEST_DATABASE: "", TEST_DATABASE_URL: "", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
    child.once("error", reject); child.once("close", code => resolve({ code, output }));
  });
}

test("표준 이행은 격리 PostgreSQL의 진짜 빈 DB만 최초 설치한다", { timeout: 120000 }, async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.scripts?.["db:migrate"], "tsx src/db/migrate.ts");
  const image = docker(["image", "inspect", "postgres:latest", "--format", "{{.Id}}"]);
  assert.match(image, /^sha256:[a-f0-9]{64}$/);
  const token = randomUUID().replaceAll("-", ""), name = `migration-bootstrap-${token}`, label = `migration-bootstrap=${token}`;
  const password = randomBytes(24).toString("hex");
  let container = "", admin: Pool | undefined;
  try {
    container = docker(["run", "--detach", "--rm", "--pull", "never", "--name", name, "--label", label,
      "--publish", "127.0.0.1::5432", "--tmpfs", "/var/lib/postgresql", "--env", `POSTGRES_PASSWORD=${password}`, image]);
    assert.match(container, /^[a-f0-9]{64}$/);
    const info = JSON.parse(docker(["inspect", container]))[0];
    assert.equal(info.Config.Labels["migration-bootstrap"], token);
    const port = Number(info.NetworkSettings.Ports["5432/tcp"][0].HostPort);
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    const makeUrl = (db: string, user = "postgres") => {
      const url = new URL("postgresql://127.0.0.1/postgres"); url.port = String(port); url.username = user; url.password = password; url.pathname = `/${db}`; return url.toString();
    };
    admin = new Pool({ connectionString: makeUrl("postgres"), connectionTimeoutMillis: 1000 });
    let ready = false;
    for (let i = 0; i < 80; i++) { try { await admin.query("SELECT 1"); ready = true; break; } catch { await delay(250); } }
    assert.ok(ready, "격리 PostgreSQL이 준비되지 않았습니다.");
    const role = `bootstrap_role_${token}`, fresh = `fresh_${token}`, concurrent = `concurrent_${token}`, partial = `partial_${token}`, rollback = `rollback_${token}`;
    for (const value of [role, fresh, concurrent, partial, rollback]) assert.match(value, /^[a-z_0-9]+$/);
    await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD '${password}'`);
    await admin.query(`ALTER ROLE "${role}" SET default_transaction_isolation='repeatable read'`);
    async function createDb(db: string) { assert.match(db, /^[a-z_0-9]+$/); await admin!.query(`CREATE DATABASE "${db}" OWNER "${role}"`); }
    for (const db of [fresh, concurrent, partial, rollback]) await createDb(db);
    const freshPool = new Pool({ connectionString: makeUrl(fresh, role) });
    try {
      const first = await cli(makeUrl(fresh, role), { PGOPTIONS: "-c search_path=information_schema" }); assert.equal(first.code, 0, "빈 DB 표준 설치 실패");
      const ledger = (await freshPool.query("SELECT id FROM app_schema_migrations ORDER BY id")).rows.map(row => row.id);
      assert.deepEqual(ledger, files);
      await freshPool.query("INSERT INTO students(id,status,created_at,updated_at) VALUES('synthetic-student','active',now(),now())");
      for (const historical of ["0004_feedback_event_idempotency.sql", "0005_curriculum_plan_proposals.sql", "0006_student_plan.sql"])
        await freshPool.query("INSERT INTO app_schema_migrations VALUES($1,now())", [historical]);
      const again = await cli(makeUrl(fresh, role)); assert.equal(again.code, 0, "설치된 DB 재실행 실패");
      assert.equal((await freshPool.query("SELECT count(*)::int n FROM students")).rows[0].n, 1);
      assert.equal((await freshPool.query("SELECT count(*)::int n FROM app_schema_migrations")).rows[0].n, ledger.length + 3);
      await freshPool.query("ALTER TABLE courses ADD COLUMN source_url text");
      const damaged = await cli(makeUrl(fresh, role)); assert.notEqual(damaged.code, 0);
      assert.equal((await freshPool.query("SELECT count(*)::int n FROM students")).rows[0].n, 1);
      assert.equal((await freshPool.query("SELECT count(*)::int n FROM information_schema.columns WHERE table_schema='public' AND table_name='courses' AND column_name='source_url'")).rows[0].n, 1);
    } finally { await freshPool.end(); }

    const upgrade = `start_points_${token}`; await createDb(upgrade);
    const upgradePool = new Pool({ connectionString: makeUrl(upgrade, role) });
    try {
      const c = await upgradePool.connect();
      const [sourceId, versionId, itemId] = [randomUUID(), randomUUID(), randomUUID()];
      try {
        await c.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        await c.query("SELECT pg_advisory_xact_lock(1195659842,1296650068)");
        const proof = await freshDatabaseProof(c); assert.ok(proof);
        await c.query("CREATE TABLE app_schema_migrations(id varchar(255) PRIMARY KEY,applied_at timestamptz NOT NULL)");
        for (const file of [...beforeTransition, transition]) await applyMigrationStep(c, file, await sql(file), undefined, proof);
        await c.query("INSERT INTO students(id,status,created_at,updated_at) VALUES('synthetic-student','active',now(),now())");
        await c.query("INSERT INTO learning_sources VALUES($1,'synthetic-student',now())", [sourceId]);
        await c.query("INSERT INTO learning_source_versions VALUES($1,$2,1,'목록','국어','{}',$3,now())", [versionId,sourceId,"a".repeat(64)]);
        await c.query("INSERT INTO learning_source_items(id,version_id,title,sequence,duration_seconds,source_json) VALUES($1,$2,'강의',1,120,'{}')", [itemId,versionId]);
        await c.query("COMMIT");
      } catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
      const result = await cli(makeUrl(upgrade, role)); assert.equal(result.code, 0, "0012 설치의 시작 위치 마이그레이션 실패");
      assert.ok(result.output.includes(`마이그레이션 적용: ${startPoints}`));
      assert.ok(result.output.includes(`마이그레이션 적용: ${visibility}`));
      assert.equal((await upgradePool.query("SELECT hidden_at FROM learning_sources WHERE id=$1", [sourceId])).rows[0].hidden_at, null);
      const readItem = async () => (await upgradePool.query(`SELECT i.title,i.duration_seconds,v.content_hash,
        i.start_point_mode,i.start_point_position_seconds FROM learning_source_items i JOIN learning_source_versions v ON v.id=i.version_id
        WHERE i.id=$1`, [itemId])).rows[0];
      const original = { title: "강의", duration_seconds: 120, content_hash: "a".repeat(64), start_point_mode: null, start_point_position_seconds: null };
      assert.deepEqual(await readItem(), original);
      const update = (mode: string | null, position: number | null) => upgradePool.query(`UPDATE learning_source_items
        SET start_point_mode=$2,start_point_position_seconds=$3 WHERE id=$1`, [itemId,mode,position]);
      for (const [mode, position] of [[null, 1], ["resume", null], ["from-start", 1], ["resume", -1], ["resume", 121], ["unknown", 0]] as const)
        await assert.rejects(update(mode, position), { code: "23514", constraint: "learning_source_items_start_point_check" });
      assert.deepEqual(await readItem(), original);
      await update("from-start", 0);
      await update("resume", 0);
      await update("resume", 120);
      assert.deepEqual(await readItem(), { ...original, start_point_mode: "resume", start_point_position_seconds: 120 });
    } finally { await upgradePool.end(); }

    const parallel = await Promise.all([cli(makeUrl(concurrent, role)), cli(makeUrl(concurrent, role))]);
    assert.ok(parallel.every(result => result.code === 0), "동시 표준 설치 실패");
    const parallelPool = new Pool({ connectionString: makeUrl(concurrent, role) });
    try { assert.deepEqual((await parallelPool.query("SELECT id FROM app_schema_migrations ORDER BY id")).rows.map(row => row.id), files); }
    finally { await parallelPool.end(); }

    const partialPool = new Pool({ connectionString: makeUrl(partial, role) });
    try {
      const c = await partialPool.connect();
      try {
        await c.query("BEGIN"); await c.query("CREATE TABLE app_schema_migrations(id varchar(255) PRIMARY KEY,applied_at timestamptz NOT NULL)");
        for (const file of beforeTransition) await applyMigrationStep(c, file, await sql(file));
        await c.query("INSERT INTO students(id,status,created_at,updated_at) VALUES('synthetic-student','active',now(),now())");
        await c.query(`INSERT INTO courses(id,provider_id,provider_name,instructor_id,instructor_name,title,primary_subject,included_subjects,
          curriculum_year,lesson_count,orientation_count,content_lesson_count,total_duration_seconds,status,created_at,updated_at)
          VALUES('synthetic-course','p','제공처','i','강사','강좌','국어','[]',2026,0,0,0,0,'metadata_only',now(),now())`);
        await c.query("COMMIT");
      } catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
      const before = (await partialPool.query(`SELECT (SELECT jsonb_agg(to_jsonb(t)) FROM students t) students,
        (SELECT jsonb_agg(to_jsonb(t)) FROM courses t) courses,(SELECT jsonb_agg(id ORDER BY id) FROM app_schema_migrations) migrations`)).rows[0];
      const result = await cli(makeUrl(partial, role)); assert.notEqual(result.code, 0);
      const after = (await partialPool.query(`SELECT (SELECT jsonb_agg(to_jsonb(t)) FROM students t) students,
        (SELECT jsonb_agg(to_jsonb(t)) FROM courses t) courses,(SELECT jsonb_agg(id ORDER BY id) FROM app_schema_migrations) migrations`)).rows[0];
      assert.deepEqual(after, before);
      assert.equal((await partialPool.query("SELECT to_regclass('public.course_access') AS name")).rows[0].name, null);
    } finally { await partialPool.end(); }

    const cases = [
      "CREATE SCHEMA other_schema", "CREATE TABLE public.fixture_table (n integer)", "CREATE VIEW public.fixture_view AS SELECT 1 AS n", "CREATE SEQUENCE public.fixture_seq",
      "CREATE FUNCTION public.fixture_fn() RETURNS integer LANGUAGE sql AS 'SELECT 1'", "CREATE TYPE public.fixture_type AS ENUM ('x')",
      "CREATE VIEW public.pg_namespace AS SELECT 1 AS oid", "CREATE FUNCTION public.pg_current_xact_id() RETURNS text LANGUAGE sql AS $$ SELECT '1'::text $$",
      "CREATE DOMAIN public.fixture_domain AS integer", "CREATE COLLATION public.fixture_collation (provider=libc,locale='C')", "CREATE EXTENSION hstore",
    ];
    for (let i = 0; i < cases.length; i++) {
      const db = `object_${i}_${token}`; await createDb(db);
      const objectPool = new Pool({ connectionString: makeUrl(db, role) });
      try {
        if (i === cases.length - 1) { const superPool = new Pool({ connectionString: makeUrl(db) }); try { await superPool.query(cases[i]); } finally { await superPool.end(); } }
        else await objectPool.query(cases[i]);
        const snapshot = async () => (await objectPool.query(`SELECT jsonb_build_object(
          'schemas',(SELECT coalesce(jsonb_agg(nspname ORDER BY nspname),'[]'::jsonb) FROM pg_namespace WHERE nspname NOT LIKE 'pg_%' AND nspname<>'information_schema'),
          'relations',(SELECT coalesce(jsonb_agg(c.relname ORDER BY c.relname),'[]'::jsonb) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'),
          'functions',(SELECT coalesce(jsonb_agg(p.proname ORDER BY p.proname),'[]'::jsonb) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'),
          'types',(SELECT coalesce(jsonb_agg(t.typname ORDER BY t.typname),'[]'::jsonb) FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public'),
          'collations',(SELECT coalesce(jsonb_agg(c.collname ORDER BY c.collname),'[]'::jsonb) FROM pg_collation c JOIN pg_namespace n ON n.oid=c.collnamespace WHERE n.nspname='public'),
          'extensions',(SELECT coalesce(jsonb_agg(extname ORDER BY extname),'[]'::jsonb) FROM pg_extension)) AS value`)).rows[0].value;
        const before = await snapshot();
        const c = await objectPool.connect();
        try { await c.query("BEGIN"); assert.equal(await freshDatabaseProof(c), undefined); await c.query("ROLLBACK"); } finally { c.release(); }
        const result = await cli(makeUrl(db, role)); assert.notEqual(result.code, 0);
        assert.equal((await objectPool.query("SELECT to_regclass('public.app_schema_migrations') AS name")).rows[0].name, null);
        assert.deepEqual(await snapshot(), before);
      } finally { await objectPool.end(); }
    }

    for (const [suffix, ids] of [["hole", ["0012_metadata_transition.sql"]], ["unknown", ["0000_initial_schema.sql", "0999_unknown.sql"]], ["fake_complete", files]] as const) {
      const db = `${suffix}_${token}`; await createDb(db);
      const pool = new Pool({ connectionString: makeUrl(db, role) });
      try {
        await pool.query("CREATE TABLE app_schema_migrations(id varchar(255) PRIMARY KEY,applied_at timestamptz NOT NULL)");
        for (const id of ids) await pool.query("INSERT INTO app_schema_migrations VALUES($1,now())", [id]);
        const result = await cli(makeUrl(db, role)); assert.notEqual(result.code, 0);
        assert.equal((await pool.query("SELECT count(*)::int n FROM app_schema_migrations")).rows[0].n, ids.length);
        assert.equal((await pool.query("SELECT to_regclass('public.students') AS name")).rows[0].name, null);
        assert.ok(!result.output.includes("마이그레이션 적용:"));
      } finally { await pool.end(); }
    }

    const cliFailure = `cli_failure_${token}`; await createDb(cliFailure);
    const failAdmin = new Pool({ connectionString: makeUrl(cliFailure) }), failUser = new Pool({ connectionString: makeUrl(cliFailure, role) });
    try {
      await failAdmin.query(`CREATE FUNCTION public.synthetic_abort_migration() RETURNS event_trigger LANGUAGE plpgsql AS $$
        BEGIN IF EXISTS (SELECT 1 FROM pg_event_trigger_ddl_commands() WHERE object_identity='public.learning_plans')
          THEN RAISE EXCEPTION 'synthetic migration failure'; END IF; END $$`);
      await failAdmin.query(`CREATE EVENT TRIGGER synthetic_abort_migration ON ddl_command_end WHEN TAG IN ('CREATE TABLE')
        EXECUTE FUNCTION public.synthetic_abort_migration()`);
      const result = await cli(makeUrl(cliFailure, role)); assert.notEqual(result.code, 0);
      assert.ok(result.output.includes("synthetic migration failure"), "예상한 중간 실패가 발생하지 않았습니다.");
      assert.ok(!result.output.includes("마이그레이션 적용:"));
      assert.equal((await failUser.query("SELECT to_regclass('public.app_schema_migrations') AS name")).rows[0].name, null);
      assert.equal((await failUser.query("SELECT to_regclass('public.students') AS name")).rows[0].name, null);
      assert.equal((await failUser.query("SELECT count(*)::int n FROM pg_event_trigger WHERE evtname='synthetic_abort_migration'")).rows[0].n, 1);
    } finally { await failAdmin.end(); await failUser.end(); }

    const rollbackPool = new Pool({ connectionString: makeUrl(rollback, role) });
    try {
      const c = await rollbackPool.connect();
      try {
        await c.query("BEGIN"); await c.query("SELECT pg_advisory_xact_lock(1195659842,1296650068)");
        const proof = await freshDatabaseProof(c); assert.ok(proof);
        const other = await rollbackPool.connect();
        try { await assert.rejects(assertFreshDatabaseProof(other, proof)); } finally { other.release(); }
        await c.query("CREATE TABLE app_schema_migrations(id varchar(255) PRIMARY KEY,applied_at timestamptz NOT NULL)");
        await applyMigrationStep(c, files[0], await sql(files[0]));
        await assert.rejects(applyMigrationStep(c, files[1], `${await sql(files[1])}\nSELECT 1/0;`));
        await c.query("ROLLBACK");
        await assert.rejects(assertFreshDatabaseProof(c, proof));
        assert.equal((await c.query("SELECT to_regclass('public.app_schema_migrations') AS name")).rows[0].name, null);
        assert.equal((await c.query("SELECT to_regclass('public.students') AS name")).rows[0].name, null);
        assert.ok(await freshDatabaseProof(c));
      } finally { c.release(); }
    } finally { await rollbackPool.end(); }
    const anomaly = `anomaly_${token}`; await createDb(anomaly);
    const anomalyPool = new Pool({ connectionString: makeUrl(anomaly, role) });
    try {
      const c = await anomalyPool.connect();
      try {
        await c.query("BEGIN"); await c.query("SELECT pg_advisory_xact_lock(1195659842,1296650068)");
        const proof = await freshDatabaseProof(c); assert.ok(proof);
        await c.query("CREATE TABLE app_schema_migrations(id varchar(255) PRIMARY KEY,applied_at timestamptz NOT NULL)");
        for (const file of beforeTransition) await applyMigrationStep(c, file, await sql(file));
        const transitionSql = await sql(transition);
        await assert.rejects(applyMigrationStep(c, transition, transitionSql, { database: "synthetic", systemIdentifier: "1" }, proof));
        await c.query("SAVEPOINT unexpected_object");
        await c.query("CREATE VIEW public.unexpected_view AS SELECT 1 AS n");
        await assert.rejects(applyMigrationStep(c, transition, transitionSql, undefined, proof));
        await c.query("ROLLBACK TO SAVEPOINT unexpected_object");
        await c.query("SAVEPOINT unexpected_history");
        await c.query("INSERT INTO app_schema_migrations VALUES('0999_unknown.sql',now())");
        await assert.rejects(applyMigrationStep(c, transition, transitionSql, undefined, proof));
        await c.query("ROLLBACK TO SAVEPOINT unexpected_history");
        await c.query("INSERT INTO students(id,status,created_at,updated_at) VALUES('synthetic-student','active',now(),now())");
        await assert.rejects(applyMigrationStep(c, transition, transitionSql, undefined, proof));
        await c.query("ROLLBACK");
        assert.equal((await c.query("SELECT to_regclass('public.students') AS name")).rows[0].name, null);
      } finally { c.release(); }
    } finally { await anomalyPool.end(); }
  } finally {
    if (admin) await admin.end();
    if (container) {
      assert.match(container, /^[a-f0-9]{64}$/);
      const info = JSON.parse(docker(["inspect", container]))[0];
      assert.equal(info.Name, `/${name}`); assert.equal(info.Config.Labels["migration-bootstrap"], token);
      docker(["stop", "--time", "5", container]);
    }
  }
});
