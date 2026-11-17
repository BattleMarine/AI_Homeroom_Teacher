import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { openLearningPlanTestPool } from "./helpers/learning-plan-http-harness.js";
import { createSourcePlanStudent, cleanupSourcePlanStudents } from "./helpers/source-plan-fixture.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { LearningSourceAccessError } from "../src/learning-source/learning-source.access.postgres-repository.js";
import { learningSourceRegistrationRequestFingerprint } from "../src/learning-source/learning-source.registration-request.js";

test("신규 메타데이터와 공개 접근 정보의 원자적 분리", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const pool = await openLearningPlanTestPool(), students: string[] = [], repo = createPostgresLearningSourceRepository(pool);
  try {
    const owner = await createSourcePlanStudent(pool); students.push(owner);
    const other = await createSourcePlanStudent(pool); students.push(other);
    const normalized = normalizeLearningSourceDraft({ title: "가상 목록", subjectCode: "가상 과목", orderConfirmed: true,
      source: { providerId: "fixture", externalId: randomUUID() }, items: [
        { title: "첫 항목", sequence: 3, durationSeconds: 120 }, { title: "둘째 항목", sequence: 7, durationSeconds: 180 },
      ] });
    if (normalized.kind !== "valid") throw new Error("가상 원본 오류");
    const url = "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123";
    const request = { studentId: owner, draft: normalized.draft, contentHash: normalized.contentHash, idempotencyKey: randomUUID(),
      access: { sourceUrl: url, items: [{ sequence: 7, url }] } };
    const fingerprinted = { ...request, requestFingerprint: learningSourceRegistrationRequestFingerprint(request) };
    const result = await repo.register(fingerprinted);
    const versions = (await pool.query("SELECT source_json,content_hash FROM learning_source_versions WHERE id=$1", [result.source.versionId])).rows;
    const items = (await pool.query("SELECT source_json FROM learning_source_items WHERE version_id=$1", [result.source.versionId])).rows;
    assert.equal(Object.hasOwn(versions[0].source_json, "url"), false);
    assert.ok(items.every(item => !Object.hasOwn(item.source_json, "url")));
    assert.equal(versions[0].content_hash, normalized.contentHash);
    assert.ok(repo.readAccess && repo.replaceAccess);
    const ref = { studentId: owner, sourceId: result.source.sourceId, versionId: result.source.versionId };
    const access = await repo.readAccess(ref);
    assert.equal(access.revision, 1); assert.equal(access.sourceUrl, url);
    assert.equal(access.items.find(item => item.itemId === result.source.items.find(entry => entry.sequence === 7)?.itemId)?.url, url);
    assert.equal((await repo.register(fingerprinted)).replayed, true);
    await assert.rejects(repo.readAccess({ ...ref, studentId: other }),
      (error: unknown) => error instanceof LearningSourceAccessError && error.code === "NOT_FOUND");
    const candidates = await Promise.allSettled([1, 2].map(() => repo.replaceAccess!({ ...ref, expectedRevision: 1,
      access: { sourceUrl: null, items: [] } })));
    assert.equal(candidates.filter(value => value.status === "fulfilled").length, 1);
    assert.equal((await repo.readAccess(ref)).revision, 2);
    const before = (await pool.query("SELECT count(*)::int n FROM learning_sources WHERE owner_student_id=$1", [owner])).rows[0].n;
    const invalidAccessDraft = normalizeLearningSourceDraft({ ...normalized.draft,
      source: { ...normalized.draft.source, externalId: randomUUID() } });
    if (invalidAccessDraft.kind !== "valid") throw new Error("가상 원본 오류");
    await assert.rejects(async () => repo.register({ ...request, idempotencyKey: randomUUID(),
      draft: invalidAccessDraft.draft, contentHash: invalidAccessDraft.contentHash,
      access: { sourceUrl: url, items: [{ sequence: 999, url }] },
      requestFingerprint: learningSourceRegistrationRequestFingerprint({ studentId: owner, draft: invalidAccessDraft.draft,
        access: { sourceUrl: url, items: [{ sequence: 999, url }] } }) }));
    assert.equal((await pool.query("SELECT count(*)::int n FROM learning_sources WHERE owner_student_id=$1", [owner])).rows[0].n, before);
  } finally { await cleanupSourcePlanStudents(pool, students); await pool.end(); }
});
