import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { openLearningPlanTestPool } from "./helpers/learning-plan-http-harness.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { LearningSourceRepositoryError } from "../src/learning-source/learning-source.types.js";

test("외부 식별 중복·동시 등록·소유자 격리와 신규 링크 차단", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const pool = await openLearningPlanTestPool();
  const repository = createPostgresLearningSourceRepository(pool);
  const students = ["a", "b", "race"].map(x => `source-duplicate-test-${randomUUID()}-${x}`);
  const make = (providerId: string, courseId: string, lessonId: string, url?: string) => {
    const value = normalizeLearningSourceDraft({ title: "가상 목록", subjectCode: "국어", orderConfirmed: true,
      source: { providerId, externalId: courseId, ...(url ? { url } : {}) },
      items: [{ title: "가상 강의", sequence: 1, durationSeconds: 60, source: { externalId: lessonId } }] });
    assert.equal(value.kind, "valid"); if (value.kind !== "valid") throw new Error("가상 입력 오류"); return value;
  };
  const fixture = make("provider-a", "course", "lesson");
  const input = (studentId: string, source = fixture, idempotencyKey = randomUUID()) =>
    ({ studentId, draft: source.draft, contentHash: source.contentHash, idempotencyKey });
  const find = (studentId: string, source = fixture) => repository.findDuplicates!({ studentId, draft: source.draft, contentHash: source.contentHash });
  const conflict = (e: unknown): e is LearningSourceRepositoryError => e instanceof LearningSourceRepositoryError && e.code === "SOURCE_DUPLICATE_CONFIRMATION_REQUIRED";
  try {
    for (const id of students) await pool.query("INSERT INTO students(id,status,created_at,updated_at) VALUES($1,'active',now(),now())", [id]);
    assert.deepEqual(await find(students[0]), { status: "checked", matches: [], confirmation: null });
    const firstInput = input(students[0]); const first = await repository.register(firstInput);
    assert.equal((await repository.register(firstInput)).source.sourceId, first.source.sourceId);
    const before = await find(students[0]); assert.equal(before.matches.length, 1); assert.equal(before.matches[0].matchedBy.course, true);
    const newKey = input(students[0]); await assert.rejects(repository.register(newKey), (error: unknown) => {
      assert.ok(conflict(error)); assert.deepEqual(error.details?.duplicates, before); return true;
    });
    assert.equal((await pool.query("SELECT count(*)::int n FROM learning_source_registration_keys WHERE owner_student_id=$1 AND idempotency_key=$2", [students[0], newKey.idempotencyKey])).rows[0].n, 0);
    assert.equal((await pool.query("SELECT count(*)::int n FROM learning_sources WHERE owner_student_id=$1", [students[0]])).rows[0].n, 1);
    const second = await repository.register({ ...newKey, duplicateConfirmation: before.confirmation! });
    assert.notEqual(second.source.sourceId, first.source.sourceId);
    assert.equal((await repository.register(newKey)).source.sourceId, second.source.sourceId);
    const staleKey = input(students[0]); await assert.rejects(repository.register({ ...staleKey, duplicateConfirmation: before.confirmation! }), (error: unknown) => {
      assert.ok(conflict(error)); assert.notEqual(error.details?.duplicates.confirmation, before.confirmation); return true;
    });
    const after = await find(students[0]); assert.equal(after.matches.length, 2);
    assert.equal((await pool.query("SELECT count(*)::int n FROM learning_sources WHERE owner_student_id=$1", [students[0]])).rows[0].n, 2);

    const differentProvider = make("provider-b", "course", "lesson");
    assert.equal((await find(students[0], differentProvider)).matches.length, 0);
    await repository.register(input(students[0], differentProvider));
    assert.equal((await find(students[1])).matches.length, 0);
    await repository.register(input(students[1]));
    const partial = make("provider-a", "another-course", "lesson");
    const overlap = await find(students[0], partial);
    assert.equal(overlap.matches.length, 2); assert.ok(overlap.matches.every(match => !match.matchedBy.course && match.matchedBy.items.length === 1));
    await assert.rejects(repository.register(input(students[0], partial)), conflict);

    const results = await Promise.allSettled([repository.register(input(students[2])), repository.register(input(students[2]))]);
    assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
    const rejection = results.find(x => x.status === "rejected"); assert.ok(rejection && rejection.status === "rejected" && conflict(rejection.reason));
    assert.equal((await pool.query("SELECT count(*)::int n FROM learning_sources WHERE owner_student_id=$1", [students[2]])).rows[0].n, 1);

    const counts = async () => (await pool.query(`SELECT
      (SELECT count(*)::int FROM learning_sources WHERE owner_student_id=ANY($1::varchar[])) sources,
      (SELECT count(*)::int FROM learning_source_versions v JOIN learning_sources s ON s.id=v.source_id WHERE s.owner_student_id=ANY($1::varchar[])) versions,
      (SELECT count(*)::int FROM learning_source_items i JOIN learning_source_versions v ON v.id=i.version_id JOIN learning_sources s ON s.id=v.source_id WHERE s.owner_student_id=ANY($1::varchar[])) items,
      (SELECT count(*)::int FROM learning_source_registration_keys WHERE owner_student_id=ANY($1::varchar[])) keys`, [students])).rows[0];
    const beforeUnsafe = await counts();
    const unsafe = make("provider-private", "course", "lesson", "https://private.invalid/watch?token=synthetic");
    await assert.rejects(repository.register(input(students[0], unsafe)),
      (e: unknown) => e instanceof LearningSourceRepositoryError && e.code === "INVALID_CANDIDATE");
    assert.deepEqual(await counts(), beforeUnsafe);
    assert.deepEqual(await repository.getOwnedVersion({ studentId: students[0], sourceId: first.source.sourceId, versionId: first.source.versionId }), first.source);
  } finally {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM learning_source_registration_keys WHERE owner_student_id=ANY($1::varchar[])", [students]);
      await client.query("DELETE FROM learning_source_items WHERE version_id IN (SELECT v.id FROM learning_source_versions v JOIN learning_sources s ON s.id=v.source_id WHERE s.owner_student_id=ANY($1::varchar[]))", [students]);
      await client.query("DELETE FROM learning_source_versions WHERE source_id IN (SELECT id FROM learning_sources WHERE owner_student_id=ANY($1::varchar[]))", [students]);
      await client.query("DELETE FROM learning_sources WHERE owner_student_id=ANY($1::varchar[])", [students]);
      await client.query("DELETE FROM students WHERE id=ANY($1::varchar[])", [students]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); await pool.end(); }
  }
});
