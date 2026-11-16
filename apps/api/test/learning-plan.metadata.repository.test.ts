import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { openLearningPlanTestPool } from "./helpers/learning-plan-http-harness.js";
import { createSourcePlanStudent, cleanupSourcePlanStudents } from "./helpers/source-plan-fixture.js";
import { readLearningPlanStateAudit } from "./helpers/learning-plan-state-audit.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createLearningPlanService } from "../src/learning-plan/learning-plan.service.js";
import { learningPlanSourceHash } from "../src/learning-plan/learning-plan.sources.js";
import { LearningPlanRepositoryError } from "../src/learning-plan/learning-plan.repository.js";
import type { UserLearningSource } from "../src/learning-source/learning-source.types.js";

test("구형 원본 검증·pending 안전 전환·독립 주소 CAS", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const pool = await openLearningPlanTestPool(), students: string[] = [];
  const planRepository = createPostgresLearningPlanRepository(pool), sources = createPostgresLearningSourceRepository(pool);
  const service = createLearningPlanService(planRepository, () => new Date("2040-01-01T00:00:00Z"), "sources-v1");
  const trigger = `test_metadata_${randomUUID().replaceAll("-", "")}`;
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  let triggerCreated = false;
  try {
    const student = await createSourcePlanStudent(pool); students.push(student);
    const other = await createSourcePlanStudent(pool); students.push(other);
    const normalized = normalizeLearningSourceDraft({ title: "가상 목록", subjectCode: "국어", orderConfirmed: true,
      source: { providerId: "fixture", externalId: randomUUID() }, items: [
        { title: "첫 강의", sequence: 1, durationSeconds: 3600 }, { title: "둘째 강의", sequence: 2, durationSeconds: 1800 },
      ] });
    if (normalized.kind !== "valid") throw new Error("가상 입력 오류");
    const source = (await sources.register({ studentId: student, draft: normalized.draft, contentHash: normalized.contentHash, idempotencyKey: randomUUID() })).source;
    // 이 테스트가 만든 가상 행만 과거 형식으로 바꾼다. 실제 사용자 주소는 사용하지 않는다.
    const synthetic = normalizeLearningSourceDraft({ ...normalized.draft,
      source: { ...normalized.draft.source, url: "https://private.invalid/watch?token=synthetic" } });
    if (synthetic.kind !== "valid") throw new Error("가상 구형 입력 오류");
    await pool.query("UPDATE learning_source_versions SET source_json=$2,content_hash=$3 WHERE id=$1",
      [source.versionId, JSON.stringify(synthetic.draft.source), synthetic.contentHash]);
    await pool.query("UPDATE learning_source_registration_keys SET content_hash=$2 WHERE source_id=$1", [source.sourceId, synthetic.contentHash]);
    const raw = async () => (await pool.query("SELECT source_json,content_hash FROM learning_source_versions WHERE id=$1", [source.versionId])).rows;
    const rawHash = digest(await raw());
    const selection = [{ kind: "user" as const, sourceId: source.sourceId, versionId: source.versionId }];
    const created = await service.create({ studentId: student, selections: [], sourceSelections: selection,
      startDate: "2040-01-01", deadlineDate: "2040-01-10", availableSecondsPerDay: 3600 });
    if (created.kind !== "proposed") throw new Error("가상 제안 실패");
    const read = await planRepository.readBasis({ studentId: student, selections: [], sourceSelections: selection });
    const rawSources = read.sourceSnapshots as UserLearningSource[];
    assert.equal(rawSources.length, 1);
    const oldBasis = { ...created.proposal.expectedBasis, catalogHash: learningPlanSourceHash(rawSources, read.catalogSnapshot) };
    const { snapshotSchema: _schema, ...metadataCandidate } = created.candidate;
    const legacyCandidate = { ...metadataCandidate, sourceSnapshots: rawSources, catalogSnapshot: read.catalogSnapshot };
    const pending = async (reason: string) => {
      const proposalId = randomUUID(), targetPlanId = randomUUID();
      const saved = { studentId: student, expectedBasis: oldBasis, kind: "create", scope: {}, reason, diff: {}, candidate: legacyCandidate };
      await pool.query(`INSERT INTO learning_plan_proposals(id,student_id,target_plan_id,expected_plan_id,expected_basis_json,input_json,status,created_at,expires_at)
        VALUES($1,$2,$3,NULL,$4,$5,'pending',clock_timestamp(),clock_timestamp()+interval '30 minutes')`,
        [proposalId, student, targetPlanId, JSON.stringify(oldBasis), JSON.stringify(saved)]);
      return proposalId;
    };
    const unsafe = await pending("https://private.invalid/watch?token=synthetic");
    const safe = await pending("구형 가상 제안");
    const stored = async (id: string) => (await pool.query("SELECT expected_basis_json,input_json,status,result_json FROM learning_plan_proposals WHERE id=$1", [id])).rows[0];
    const unsafeBefore = digest(await stored(unsafe)), beforeRow = await stored(safe), safeBefore = digest(beforeRow);
    const originalInputHash = digest(beforeRow.input_json);
    const confirm = (proposalId: string, studentId = student) => planRepository.confirmProposal({ studentId, proposalId, expectedBasis: oldBasis, expectedFormat: "sources-v1" });
    await assert.rejects(confirm(unsafe), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "INVALID_CANDIDATE");
    assert.equal(digest(await stored(unsafe)), unsafeBefore);
    await assert.rejects(confirm(safe, other), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "NOT_FOUND");
    for (const column of ["duration_seconds", "sequence"] as const) {
      await pool.query(`UPDATE learning_source_items SET ${column}=${column}+10 WHERE id=$1`, [source.items[0].itemId]);
      try { await assert.rejects(confirm(safe), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "CATALOG_CONFLICT"); }
      finally { await pool.query(`UPDATE learning_source_items SET ${column}=${column}-10 WHERE id=$1`, [source.items[0].itemId]); }
      assert.equal(digest(await stored(safe)), safeBefore);
    }
    const access = createPostgresLearningSourceRepository(pool);
    assert.ok(access.readAccess && access.replaceAccess);
    const initialBasis = (await planRepository.readBasis({ studentId: student, selections: [], sourceSelections: selection })).basis;
    await access.replaceAccess({ studentId: student, sourceId: source.sourceId, versionId: source.versionId, expectedRevision: 0,
      access: { sourceUrl: "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123", items: [] } });
    const concurrentAccess = await Promise.allSettled([1, 2].map(() => access.replaceAccess!({ studentId: student, sourceId: source.sourceId,
      versionId: source.versionId, expectedRevision: 1, access: { sourceUrl: null, items: [] } })));
    assert.equal(concurrentAccess.filter(value => value.status === "fulfilled").length, 1);
    assert.deepEqual((await planRepository.readBasis({ studentId: student, selections: [], sourceSelections: selection })).basis, initialBasis);
    assert.equal(digest(await raw()), rawHash);
    const beforeFailure = await readLearningPlanStateAudit(pool, student);
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '확정 검증 실패'; END $$`);
    triggerCreated = true;
    await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON learning_plan_assignments FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    try { await assert.rejects(confirm(safe)); assert.deepEqual(await readLearningPlanStateAudit(pool, student), beforeFailure); assert.equal(digest(await stored(safe)), safeBefore); }
    finally { await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON learning_plan_assignments`); await pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`); triggerCreated = false; }
    const outcomes = await Promise.all([confirm(safe), confirm(safe), confirm(safe)]);
    assert.equal(outcomes.filter(value => !value.replayed).length, 1);
    assert.equal(outcomes[0].version.candidate.snapshotSchema, "metadata-v1");
    assert.equal(JSON.stringify(outcomes[0].version.candidate).includes("private.invalid"), false);
    assert.equal((await confirm(safe)).replayed, true);
    const proposalAfter = await stored(safe);
    assert.equal(digest(proposalAfter.input_json), originalInputHash);
    assert.deepEqual(proposalAfter.expected_basis_json, oldBasis);
    assert.equal(digest(await raw()), rawHash);
  } finally {
    if (triggerCreated) { await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON learning_plan_assignments`); await pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`); }
    await cleanupSourcePlanStudents(pool, students); await pool.end();
  }
});
