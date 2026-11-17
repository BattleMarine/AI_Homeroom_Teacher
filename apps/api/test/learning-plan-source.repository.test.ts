import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { openLearningPlanTestPool } from "./helpers/learning-plan-http-harness.js";
import { readLearningPlanStateAudit } from "./helpers/learning-plan-state-audit.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createLearningPlanService } from "../src/learning-plan/learning-plan.service.js";
import { LearningPlanRepositoryError } from "../src/learning-plan/learning-plan.repository.js";
import { learningSourceRegistrationRequestFingerprint } from "../src/learning-source/learning-source.registration-request.js";

test("개인 원본 계획의 저장·격리·진도", { skip: !process.env.TEST_DATABASE_URL }, async (suite) => {
  const pool = await openLearningPlanTestPool();
  const student = `source-plan-test-${randomUUID()}`, other = `source-plan-test-${randomUUID()}`;
  const name = `test_source_plan_${randomUUID().replaceAll("-", "")}`;
  const repo = createPostgresLearningPlanRepository(pool), sources = createPostgresLearningSourceRepository(pool);
  const service = createLearningPlanService(repo, () => new Date("2040-01-01T00:00:00Z"), "sources-v1");
  const draft = normalizeLearningSourceDraft({ title: "개인 목록", subjectCode: "국어", orderConfirmed: true,
    items: [{ title: "첫 강의", sequence: 1, durationSeconds: 3600 }, { title: "둘째 강의", sequence: 2, durationSeconds: 1800 }] });
  if (draft.kind !== "valid") throw new Error("목록 검증 실패");
  try {
    for (const id of [student,other]) await pool.query("INSERT INTO students(id,status,created_at,updated_at) VALUES($1,'active',now(),now())", [id]);
    const source = (await sources.register({ studentId: student, draft: draft.draft, contentHash: draft.contentHash, idempotencyKey: "source",
      requestFingerprint: learningSourceRegistrationRequestFingerprint({ studentId: student, draft: draft.draft }) })).source;
    const selections = [{ kind: "user" as const, sourceId: source.sourceId, versionId: source.versionId }];
    let confirmed: Awaited<ReturnType<typeof repo.confirmProposal>>;
    await suite.test("타 학생 원본 차단과 확인 전 불변·동시 재확정", async () => {
      await assert.rejects(repo.readBasis({ studentId: other, selections: [], sourceSelections: selections }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "NOT_FOUND");
      const before = await readLearningPlanStateAudit(pool, student);
      const result = await service.create({ studentId: student, selections: [], sourceSelections: selections, startDate: "2040-01-01", deadlineDate: "2040-01-10", availableSecondsPerDay: 3600 });
      if (result.kind !== "proposed") throw new Error("제안 없음");
      assert.deepEqual(await readLearningPlanStateAudit(pool, student), before);
      const tampered = structuredClone(result.candidate);
      tampered.sourceSnapshots![0].items[0].durationSeconds += 1;
      await assert.rejects(repo.saveProposal({ studentId: student, expectedBasis: result.proposal.expectedBasis, kind: "create", scope: {}, reason: "후보 변조 검사", diff: {}, candidate: tampered }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "INVALID_CANDIDATE");
      await assert.rejects(repo.confirmProposal({ studentId: student, proposalId: result.proposal.proposalId, expectedBasis: result.proposal.expectedBasis, expectedFormat: "legacy" }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "INVALID_CANDIDATE");
      await assert.rejects(repo.confirmProposal({ studentId: other, proposalId: result.proposal.proposalId, expectedBasis: result.proposal.expectedBasis }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "NOT_FOUND");
      const outcomes = await Promise.all(Array.from({ length: 3 }, () => repo.confirmProposal({ studentId: student, proposalId: result.proposal.proposalId, expectedBasis: result.proposal.expectedBasis })));
      assert.equal(outcomes.filter(x => !x.replayed).length,1); confirmed = outcomes[0];
      assert.ok(outcomes.every(x => x.version.versionId === confirmed.version.versionId));
      await assert.rejects(repo.confirmProposal({ studentId: student, proposalId: result.proposal.proposalId, expectedBasis: result.proposal.expectedBasis, expectedFormat: "legacy" }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "INVALID_CANDIDATE");
      assert.equal((await repo.confirmProposal({ studentId: student, proposalId: result.proposal.proposalId, expectedBasis: result.proposal.expectedBasis, expectedFormat: "sources-v1" })).replayed,true);
      const rows = await pool.query("SELECT lesson_id,source_owner_student_id,source_id,source_version_id,source_item_id FROM learning_plan_items WHERE plan_id=$1 ORDER BY source_item_id", [confirmed.planId]);
      assert.equal(rows.rowCount,2); assert.ok(rows.rows.every(row => row.lesson_id === null && row.source_owner_student_id === student && row.source_id === source.sourceId && row.source_version_id === source.versionId));
      await assert.rejects(pool.query("UPDATE learning_plan_items SET source_owner_student_id=$2 WHERE plan_id=$1", [confirmed.planId,other]), { code: "23503" });
      await assert.rejects(pool.query("UPDATE learning_plan_items SET source_item_id=NULL WHERE plan_id=$1", [confirmed.planId]), { code: "23514" });
    });
    await suite.test("부분 진도 재시도와 오래된 제안 차단", async () => {
      const current = await repo.readBasis({ studentId: student, planId: confirmed.planId, selections: [], sourceSelections: selections });
      const proposal = await service.rebalance({ studentId: student, planId: confirmed.planId, expectedBasis: current.basis, fromDate: "2040-01-01" });
      if (proposal.kind !== "proposed") throw new Error("제안 없음");
      const event = { studentId: student, planId: confirmed.planId, itemKey: confirmed.version.candidate.items[0].itemKey, idempotencyKey: "progress", positionSeconds: 300, spentSeconds: 420 };
      await repo.recordProgress(event); const audit = await readLearningPlanStateAudit(pool, student);
      assert.equal((await repo.recordProgress(event)).replayed,true); assert.deepEqual(await readLearningPlanStateAudit(pool, student),audit);
      await assert.rejects(repo.confirmProposal({ studentId: student, proposalId: proposal.proposal.proposalId, expectedBasis: proposal.proposal.expectedBasis }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "BASIS_CONFLICT");
    });
    await suite.test("원본 변경은 확정 차단, 저장 실패는 전체 롤백 후 복구", async () => {
      const basis = await repo.readBasis({ studentId: student, planId: confirmed.planId, selections: [], sourceSelections: selections });
      const proposal = await service.rebalance({ studentId: student, planId: confirmed.planId, expectedBasis: basis.basis, fromDate: "2040-01-01" });
      if (proposal.kind !== "proposed") throw new Error("제안 없음");
      try {
        await pool.query("UPDATE learning_source_items SET duration_seconds=duration_seconds+1 WHERE id=$1", [source.items[0].itemId]);
        await assert.rejects(repo.confirmProposal({ studentId: student, proposalId: proposal.proposal.proposalId, expectedBasis: proposal.proposal.expectedBasis }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "CATALOG_CONFLICT");
      } finally { await pool.query("UPDATE learning_source_items SET duration_seconds=$2 WHERE id=$1", [source.items[0].itemId,source.items[0].durationSeconds]); }
      const before = await readLearningPlanStateAudit(pool, student);
      await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.plan_id='${confirmed.planId}' THEN RAISE EXCEPTION '검사 실패'; END IF; RETURN NEW; END $$`);
      try {
        await pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON learning_plan_assignments FOR EACH ROW EXECUTE FUNCTION ${name}()`);
        await assert.rejects(repo.confirmProposal({ studentId: student, proposalId: proposal.proposal.proposalId, expectedBasis: proposal.proposal.expectedBasis }));
        assert.deepEqual(await readLearningPlanStateAudit(pool, student), before);
      } finally { await pool.query(`DROP TRIGGER IF EXISTS ${name} ON learning_plan_assignments`); await pool.query(`DROP FUNCTION IF EXISTS ${name}()`); }
      const result = await repo.confirmProposal({ studentId: student, proposalId: proposal.proposal.proposalId, expectedBasis: proposal.proposal.expectedBasis });
      assert.equal(result.basis.planRevision,2);
      assert.equal((await repo.readPlan({ studentId: student }))?.progress.find(x => x.itemKey === confirmed.version.candidate.items[0].itemKey)?.positionSeconds,300);
    });
    await suite.test("실제 완료와 첫 피드백은 재시도에 중복 기록되지 않는다", async () => {
      const item = confirmed.version.candidate.items[1];
      const event = { studentId: student, planId: confirmed.planId, itemKey: item.itemKey, idempotencyKey: "finish", positionSeconds: item.durationSeconds, spentSeconds: 1800 };
      const finished = await repo.recordProgress(event); assert.ok(finished.completion);
      const feedback = { studentId: student, planId: confirmed.planId, itemKey: item.itemKey, idempotencyKey: "feedback", payload: { understandingLevel: 3 } };
      assert.equal((await repo.recordCompletion(feedback)).replayed, false);
      const before = await readLearningPlanStateAudit(pool, student);
      assert.equal((await repo.recordCompletion(feedback)).replayed, true);
      assert.equal((await repo.recordProgress(event)).replayed, true);
      assert.deepEqual(await readLearningPlanStateAudit(pool, student), before);
    });
  } finally {
    const c=await pool.connect();
    try {
      await c.query("BEGIN"); const ids=(await c.query("SELECT id FROM learning_plans WHERE student_id=ANY($1::varchar[])",[[student,other]])).rows.map(r=>r.id);
      await c.query("DELETE FROM learning_plan_proposals WHERE student_id=ANY($1::varchar[])",[[student,other]]);
      await c.query("UPDATE learning_plans SET current_version_id=NULL WHERE id=ANY($1::varchar[])",[ids]);
      for(const table of ["learning_plan_progress_events","learning_plan_completion_keys","learning_plan_feedbacks","learning_plan_completions","learning_plan_assignments","learning_plan_items","learning_plan_versions"]) await c.query(`DELETE FROM ${table} WHERE plan_id=ANY($1::varchar[])`,[ids]);
      await c.query("DELETE FROM learning_plans WHERE id=ANY($1::varchar[])",[ids]);
      await c.query("DELETE FROM learning_source_registration_keys WHERE owner_student_id=ANY($1::varchar[])",[[student,other]]);
      await c.query("DELETE FROM learning_source_items WHERE version_id IN (SELECT v.id FROM learning_source_versions v JOIN learning_sources s ON s.id=v.source_id WHERE s.owner_student_id=ANY($1::varchar[]))",[[student,other]]);
      await c.query("DELETE FROM learning_source_versions WHERE source_id IN (SELECT id FROM learning_sources WHERE owner_student_id=ANY($1::varchar[]))",[[student,other]]);
      await c.query("DELETE FROM learning_sources WHERE owner_student_id=ANY($1::varchar[])",[[student,other]]);
      await c.query("DELETE FROM students WHERE id=ANY($1::varchar[])",[[student,other]]); await c.query("COMMIT");
    } catch(e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); await pool.end(); }
  }
});
