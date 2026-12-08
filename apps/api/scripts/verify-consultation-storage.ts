import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createPostgresConsultationRepository } from "../src/db/consultation-repository.js";

// 임의 DB에 실행하지 않도록 전용 DB 이름과 현재 접속을 독립적으로 확인한다.
const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const db = (await pool.query<{ name: string }>("SELECT current_database() AS name")).rows[0].name;
assert.match(db, /^test_learning_plan_[a-f0-9]{32}$/);
const student = `consultation-${randomUUID()}`, other = `consultation-${randomUUID()}`;
const source = randomUUID(), version = randomUUID(), secondVersion = randomUUID(), id = randomUUID();
try {
  await pool.query("INSERT INTO students(id,status,created_at,updated_at) VALUES($1,'active',now(),now()),($2,'active',now(),now())", [student, other]);
  await pool.query("INSERT INTO learning_sources(id,owner_student_id,created_at) VALUES($1,$2,now())", [source, student]);
  await pool.query(`INSERT INTO learning_source_versions(id,source_id,version_number,title,subject_code,source_json,content_hash,created_at)
    VALUES($1,$3,1,'합성','test','{}',$4,now()),($2,$3,2,'합성','test','{}',$4,now())`, [version, secondVersion, source, "0".repeat(64)]);
  const repo = createPostgresConsultationRepository<{ conditions: { availableSecondsPerDay: number } }>(pool);
  const scope = { studentId: student, id, sourceId: source, versionId: version };
  assert.equal(await repo.load(scope), undefined);
  await repo.exclusive(scope, 0, async (current, save) => {
    assert.equal(current, undefined);
    await assert.rejects(repo.exclusive(scope, 0, async () => {}), { code: "BUSY" });
    assert.equal(await repo.load(scope), undefined);
    assert.equal((await save({ conditions: { availableSecondsPerDay: 1800 } })).revision, 1);
  });
  await assert.rejects(repo.exclusive(scope, 0, async () => {}), { code: "CONFLICT" });
  await assert.rejects(repo.load({ ...scope, versionId: secondVersion }), { code: "CONFLICT" });
  await assert.rejects(repo.load({ ...scope, studentId: other }), { code: "NOT_FOUND" });
  const independent = await pool.query("SELECT revision,state_json FROM plan_consultations WHERE student_id=$1 AND id=$2", [student,id]);
  assert.deepEqual(independent.rows[0], { revision: 1, state_json: { conditions: { availableSecondsPerDay: 1800 } } });
  await repo.exclusive(scope, 1, async current => { assert.equal(current?.state.conditions.availableSecondsPerDay, 1800); });
  assert.equal((await repo.load(scope))?.revision, 1);
  await pool.query("UPDATE learning_sources SET hidden_at=now() WHERE id=$1", [source]);
  await assert.rejects(repo.load(scope), { code: "NOT_FOUND" });
  console.log("상담 저장소 격리 DB: 소유·버전·동시성·낡은 revision·독립 SQL·읽기만 유지 통과");
} finally { await pool.end(); }
