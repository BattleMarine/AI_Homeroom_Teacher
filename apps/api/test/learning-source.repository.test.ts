import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { openLearningPlanTestPool } from "./helpers/learning-plan-http-harness.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { LearningSourceRepositoryError } from "../src/learning-source/learning-source.types.js";
import { learningSourceRegistrationRequestFingerprint } from "../src/learning-source/learning-source.registration-request.js";

test("개인 목록 저장의 소유권·멱등성·원자성", { skip: !process.env.TEST_DATABASE_URL }, async (suite) => {
  const pool = await openLearningPlanTestPool();
  const repository = createPostgresLearningSourceRepository(pool);
  const register = (value: any) => repository.register({ ...value, requestFingerprint: learningSourceRegistrationRequestFingerprint(value) });
  const students = ["a", "b", "inactive"].map(s => `source-test-${randomUUID()}-${s}`);
  const name = `test_source_fail_${randomUUID().replaceAll("-", "")}`;
  const failureTitle = `failure-${randomUUID()}`;
  const makeDraft = (title: string, rowTitle = "첫 강의") => normalizeLearningSourceDraft({ title, subjectCode: "국어", orderConfirmed: true,
    items: [{ title: rowTitle, sequence: 5, durationSeconds: 60 }, { title: "둘째 강의", sequence: 9, durationSeconds: 120 }] });
  const first = makeDraft("목록"); const changed = makeDraft("다른 목록"); const failing = makeDraft("실패 검증", failureTitle);
  assert.equal(first.kind, "valid"); assert.equal(changed.kind, "valid"); assert.equal(failing.kind, "valid");
  if (first.kind !== "valid" || changed.kind !== "valid" || failing.kind !== "valid") throw new Error("fixture 오류");
  const input = { studentId: students[0], draft: first.draft, contentHash: first.contentHash, idempotencyKey: "retry" };
  try {
    for (const [index,id] of students.entries()) await pool.query("INSERT INTO students(id,status,created_at,updated_at) VALUES($1,$2,now(),now())", [id,index === 2 ? "inactive" : "active"]);
    await suite.test("동시 같은 키는 최초 결과 하나만 만들고 변경된 내용은 충돌한다", async () => {
      const results = await Promise.all(Array.from({ length: 5 }, () => register(input)));
      assert.equal(results.filter(r => !r.replayed).length, 1);
      assert.ok(results.every(r => r.source.sourceId === results[0].source.sourceId && r.source.versionId === results[0].source.versionId));
      assert.deepEqual(results.map(r => r.source), Array(5).fill(results[0].source));
      await assert.rejects(register({ ...input, draft: changed.draft, contentHash: changed.contentHash }),
        (e: unknown) => e instanceof LearningSourceRepositoryError && e.code === "IDEMPOTENCY_CONFLICT");
      assert.equal((await pool.query("SELECT count(*)::int n FROM learning_sources WHERE owner_student_id=$1", [students[0]])).rows[0].n,1);
    });
    await suite.test("학생 격리·다른 키·원본 순서와 비활성 차단", async () => {
      const original = (await repository.listOwned({ studentId: students[0] }))[0];
      assert.equal(original.items.length, 2); assert.deepEqual(original.items.map(i => i.sequence), [5,9]);
      assert.equal(await repository.getOwnedVersion({ studentId: students[1], sourceId: original.sourceId, versionId: original.versionId }), undefined);
      assert.deepEqual(await repository.listOwned({ studentId: students[1] }), []);
      const other = await register({ ...input, studentId: students[1] });
      assert.notEqual(other.source.sourceId, original.sourceId);
      const another = await register({ ...input, idempotencyKey: "new" });
      assert.notEqual(another.source.sourceId, original.sourceId);
      assert.deepEqual(await repository.getOwnedVersion({ studentId: students[0], sourceId: original.sourceId, versionId: original.versionId }), original);
      await assert.rejects(register({ ...input, studentId: students[2] }),
        (e: unknown) => e instanceof LearningSourceRepositoryError && e.code === "NOT_FOUND");
    });
    await suite.test("중간 항목 저장 실패는 원본·버전·항목·키 전체를 롤백한다", async () => {
      await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title='${failureTitle}' THEN RAISE EXCEPTION '저장 검증 실패'; END IF; RETURN NEW; END $$`);
      try {
        await pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON learning_source_items FOR EACH ROW EXECUTE FUNCTION ${name}()`);
        const before = await repository.listOwned({ studentId: students[0] });
        await assert.rejects(register({ ...input, draft: failing.draft, contentHash: failing.contentHash, idempotencyKey: "failure" }));
        assert.deepEqual(await repository.listOwned({ studentId: students[0] }), before);
        assert.equal((await pool.query("SELECT count(*)::int n FROM learning_source_registration_keys WHERE owner_student_id=$1 AND idempotency_key='failure'", [students[0]])).rows[0].n,0);
      } finally { await pool.query(`DROP TRIGGER IF EXISTS ${name} ON learning_source_items`); await pool.query(`DROP FUNCTION IF EXISTS ${name}()`); }
      const recovered = await register({ ...input, draft: failing.draft, contentHash: failing.contentHash, idempotencyKey: "failure" });
      assert.equal(recovered.replayed, false);
    });
    await suite.test("숨긴 원본의 외부 ID만 겹치면 후보에서 제외하고 최초 등록 키는 당시 결과를 유지한다", async () => {
      const identified = normalizeLearningSourceDraft({ ...first.draft, source: { providerId: "fixture-provider", externalId: "fixture-visibility" } });
      if (identified.kind !== "valid") throw new Error("중복 검증용 목록이 유효하지 않습니다.");
      const input = { studentId: students[1], draft: identified.draft, contentHash: identified.contentHash, idempotencyKey: "identified-visibility" };
      const { source } = await register(input);
      const otherComposition = normalizeLearningSourceDraft({ ...identified.draft,
        items: identified.draft.items.map(item => ({ ...item, durationSeconds: item.durationSeconds + 1 })) });
      if (otherComposition.kind !== "valid") throw new Error("별도 구성 검증용 목록이 유효하지 않습니다.");
      const review = { studentId: students[1], draft: otherComposition.draft, contentHash: otherComposition.contentHash };
      assert.deepEqual((await repository.findDuplicates!(review)).matches.map(row => row.sourceId), [source.sourceId]);
      assert.equal(await repository.hideOwned!({ studentId: students[1], sourceId: source.sourceId }), true);
      assert.deepEqual(await repository.findDuplicates!(review), { status: "checked", matches: [], confirmation: null });
      assert.deepEqual(await register(input), { source, replayed: true });
      assert.ok(!(await repository.listOwned({ studentId: students[1] })).some(row => row.sourceId === source.sourceId));
    });
  } finally {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM learning_source_registration_keys WHERE owner_student_id=ANY($1::varchar[])",[students]);
      await client.query("DELETE FROM learning_source_items WHERE version_id IN (SELECT v.id FROM learning_source_versions v JOIN learning_sources s ON s.id=v.source_id WHERE s.owner_student_id=ANY($1::varchar[]))",[students]);
      await client.query("DELETE FROM learning_source_versions WHERE source_id IN (SELECT id FROM learning_sources WHERE owner_student_id=ANY($1::varchar[]))",[students]);
      await client.query("DELETE FROM learning_sources WHERE owner_student_id=ANY($1::varchar[])",[students]);
      await client.query("DELETE FROM students WHERE id=ANY($1::varchar[])",[students]);
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; }
    finally { client.release(); await pool.end(); }
  }
});
