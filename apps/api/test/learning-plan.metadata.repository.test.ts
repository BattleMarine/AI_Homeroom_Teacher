import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { openLearningPlanTestPool } from "./helpers/learning-plan-http-harness.js";
import { createSourcePlanStudent, cleanupSourcePlanStudents } from "./helpers/source-plan-fixture.js";
import { readLearningPlanStateAudit } from "./helpers/learning-plan-state-audit.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { learningSourceRegistrationRequestFingerprint } from "../src/learning-source/learning-source.registration-request.js";
import { learningPlanConfirmationRequestHash } from "../src/learning-plan/learning-plan.confirmation-contract.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createLearningPlanService } from "../src/learning-plan/learning-plan.service.js";

/** 구형 원형 변환은 legacy-transition.db.test.ts가 전용 격리 스키마에서 검사한다. */
test("canonical 원본·제안·영수증의 무결성과 원자적 확정", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const pool = await openLearningPlanTestPool(), students: string[] = [];
  const plans = createPostgresLearningPlanRepository(pool), sources = createPostgresLearningSourceRepository(pool);
  const service = createLearningPlanService(plans, () => new Date("2040-01-01T00:00:00Z"), "sources-v1");
  const trigger = `test_metadata_${randomUUID().replaceAll("-", "")}`;
  let triggerCreated = false;
  try {
    const student = await createSourcePlanStudent(pool); students.push(student);
    const other = await createSourcePlanStudent(pool); students.push(other);
    const normalized = normalizeLearningSourceDraft({ title: "가상 목록", subjectCode: "국어", orderConfirmed: true,
      source: { providerId: "fixture", externalId: randomUUID() }, items: [
        { title: "첫 강의", sequence: 1, durationSeconds: 3600 }, { title: "둘째 강의", sequence: 2, durationSeconds: 1800 },
      ] });
    if (normalized.kind !== "valid") throw new Error("가상 입력 오류");
    const source = (await sources.register({ studentId: student, draft: normalized.draft, contentHash: normalized.contentHash, idempotencyKey: randomUUID(),
      requestFingerprint: learningSourceRegistrationRequestFingerprint({ studentId: student, draft: normalized.draft }) })).source;
    const selection = [{ kind: "user" as const, sourceId: source.sourceId, versionId: source.versionId }];
    const before = await readLearningPlanStateAudit(pool, student);
    const created = await service.create({ studentId: student, selections: [], sourceSelections: selection,
      startDate: "2040-01-01", deadlineDate: "2040-01-10", availableSecondsPerDay: 3600 });
    if (created.kind !== "proposed") throw new Error("가상 제안 실패");
    assert.deepEqual(await readLearningPlanStateAudit(pool, student), before);
    const id = created.proposal.proposalId, expected = created.proposal.expectedBasis;
    const stored = async () => (await pool.query("SELECT expected_basis_json,input_json,status,result_json,request_hash,capability FROM learning_plan_proposals WHERE id=$1", [id])).rows[0];
    const pending = await stored();
    assert.equal(pending.status, "pending");
    assert.equal(pending.input_json.candidate.snapshotSchema, "metadata-v1");
    assert.equal(Object.hasOwn(pending.input_json, "studentId"), false);
    assert.equal(pending.request_hash, learningPlanConfirmationRequestHash({ studentId: student, proposalId: id, capability: "sources-v1", expectedBasis: expected }));
    const confirm = (studentId = student) => plans.confirmProposal({ studentId, proposalId: id, expectedBasis: expected, expectedFormat: "sources-v1" });
    await assert.rejects(confirm(other), { code: "NOT_FOUND" });
    for (const column of ["duration_seconds", "sequence"] as const) {
      await pool.query(`UPDATE learning_source_items SET ${column}=${column}+10 WHERE id=$1`, [source.items[0].itemId]);
      try { await assert.rejects(confirm(), { code: "CATALOG_CONFLICT" }); }
      finally { await pool.query(`UPDATE learning_source_items SET ${column}=${column}-10 WHERE id=$1`, [source.items[0].itemId]); }
      assert.deepEqual(await stored(), pending);
    }
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '확정 검증 실패'; END $$`);
    triggerCreated = true;
    await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON learning_plan_assignments FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    try { await assert.rejects(confirm()); assert.deepEqual(await readLearningPlanStateAudit(pool, student), before); assert.deepEqual(await stored(), pending); }
    finally { await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON learning_plan_assignments`); await pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`); triggerCreated = false; }
    const outcomes = await Promise.all([confirm(), confirm(), confirm()]);
    assert.equal(outcomes.filter(value => !value.replayed).length, 1);
    const confirmed = await stored();
    assert.equal(confirmed.status, "confirmed");
    assert.equal(confirmed.result_json.schema, "confirmation-receipt-v1");
    assert.deepEqual(Object.keys(confirmed.result_json).sort(), ["completionRevision", "metadataHash", "planRevision", "schema"]);
    assert.equal(Object.hasOwn(confirmed.input_json, "candidate"), false);
    assert.equal(confirmed.request_hash, pending.request_hash);
    assert.deepEqual(confirmed.expected_basis_json, expected);
    assert.equal((await confirm()).replayed, true);
    assert.deepEqual(await stored(), confirmed);
  } finally {
    if (triggerCreated) { await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON learning_plan_assignments`); await pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`); }
    await cleanupSourcePlanStudents(pool, students); await pool.end();
  }
});
