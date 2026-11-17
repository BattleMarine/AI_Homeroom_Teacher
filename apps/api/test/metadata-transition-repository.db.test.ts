import assert from "node:assert/strict";
import test from "node:test";
import { Pool } from "pg";
import { openLearningPlanTestPool } from "./helpers/learning-plan-http-harness.js";
import { prepareMetadataTransitionHttpFixture, applyMetadataTransitionHttpFixture } from "./helpers/metadata-transition-http-fixture.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { legacySourceDraftHash } from "../src/db/legacy-plan-fingerprints.js";
import { canonicalLearningSourceDraft, hashCanonicalLearningSourceDraft } from "../src/learning-source/learning-source.canonical.js";
import { learningSourceRegistrationRequestFingerprint } from "../src/learning-source/learning-source.registration-request.js";
import { randomUUID } from "node:crypto";

test("0012 이전 확정·원본 요청의 정확 재시도와 대기 확정을 전용 DB에서 검증한다", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const pool = await openLearningPlanTestPool();
  let fixture: Awaited<ReturnType<typeof prepareMetadataTransitionHttpFixture>> | undefined, scoped: Pool | undefined;
  try {
    fixture = await prepareMetadataTransitionHttpFixture(pool);
    assert.match(fixture.schema, /^metadata_http_[a-f0-9]{32}$/);
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set("options", `-c search_path=${fixture.schema}`);
    scoped = new Pool({ connectionString: url.toString() });
    const rawNoUrl = { title: "주소 없는 옛 목록", subjectCode: "과목", orderConfirmed: true as const,
      items: [{ title: "항목", sequence: 1, durationSeconds: 60 }] };
    const oldSource = randomUUID(), oldVersion = randomUUID(), oldItem = randomUUID(), oldKey = randomUUID();
    const legacyHash = legacySourceDraftHash(rawNoUrl);
    await scoped.query("INSERT INTO learning_sources(id,owner_student_id,created_at) VALUES($1,$2,now())", [oldSource, fixture.newStudentId]);
    await scoped.query(`INSERT INTO learning_source_versions(id,source_id,version_number,title,subject_code,source_json,content_hash,created_at)
      VALUES($1,$2,1,$3,$4,'{}',$5,now())`, [oldVersion,oldSource,rawNoUrl.title,rawNoUrl.subjectCode,legacyHash]);
    await scoped.query("INSERT INTO learning_source_items(id,version_id,title,sequence,duration_seconds,source_json) VALUES($1,$2,'항목',1,60,'{}')", [oldItem,oldVersion]);
    await scoped.query("INSERT INTO learning_source_registration_keys(owner_student_id,idempotency_key,content_hash,source_id,version_id) VALUES($1,$2,$3,$4,$5)",
      [fixture.newStudentId,oldKey,legacyHash,oldSource,oldVersion]);
    await applyMetadataTransitionHttpFixture(pool, fixture.schema);
    const writes: string[] = [];
    const tracked = { connect: async () => {
      const client = await scoped!.connect();
      return { query: (sql: string, params?: unknown[]) => {
        if (/^\s*(?:INSERT|UPDATE|DELETE|MERGE)\b/i.test(sql)) writes.push(sql);
        return client.query(sql, params);
      }, release: () => client.release() };
    } } as unknown as Pool;
    const plans = createPostgresLearningPlanRepository(tracked);
    const confirmedInput = { studentId: fixture.studentId, ...fixture.confirmed, expectedFormat: "sources-v1" as const };
    const before = (await scoped.query("SELECT to_jsonb(t)::text row FROM learning_plan_proposals t WHERE id=$1", [fixture.confirmed.proposalId])).rows[0].row;
    const replay = await plans.confirmProposal(confirmedInput);
    assert.equal(replay.replayed, true);
    assert.deepEqual(writes, []);
    assert.equal((await scoped.query("SELECT to_jsonb(t)::text row FROM learning_plan_proposals t WHERE id=$1", [fixture.confirmed.proposalId])).rows[0].row, before);
    await assert.rejects(plans.confirmProposal({ ...confirmedInput, studentId: fixture.otherStudentId }), { code: "NOT_FOUND" });
    await assert.rejects(plans.confirmProposal({ ...confirmedInput, expectedBasis: { ...confirmedInput.expectedBasis, completionRevision: 1 } }), { code: "BASIS_CONFLICT" });
    const pending = { studentId: fixture.studentId, ...fixture.pending, expectedFormat: "sources-v1" as const };
    assert.equal((await plans.confirmProposal(pending)).replayed, false);
    writes.length = 0;
    assert.equal((await plans.confirmProposal(pending)).replayed, true);
    assert.deepEqual(writes, []);

    const sources = createPostgresLearningSourceRepository(scoped);
    const raw = fixture.registration.draft;
    const identity = (value: { providerId: string | null; providerName: string | null; externalId: string | null }) =>
      ({ providerId: value.providerId, providerName: value.providerName, externalId: value.externalId });
    const draft = canonicalLearningSourceDraft({ ...raw, source: identity(raw.source), items: raw.items.map(item => ({ ...item, source: identity(item.source) })) });
    const input = { studentId: fixture.studentId, draft, contentHash: hashCanonicalLearningSourceDraft(draft), idempotencyKey: fixture.registration.idempotencyKey,
      requestFingerprint: { requestSchema: "legacy-source-draft-v1" as const, requestHash: legacySourceDraftHash(raw) } };
    assert.equal((await sources.register(input)).replayed, true);
    await assert.rejects(sources.register({ ...input, requestFingerprint: { ...input.requestFingerprint,
      requestHash: legacySourceDraftHash({ ...raw, source: identity(raw.source) }) } }), { code: "IDEMPOTENCY_CONFLICT" });
    assert.equal((await sources.readAccess!({ studentId: fixture.studentId, sourceId: fixture.sourceId, versionId: fixture.sourceVersionId })).sourceUrl, null);
    const noUrlDraft = canonicalLearningSourceDraft(rawNoUrl), noUrlContentHash = hashCanonicalLearningSourceDraft(noUrlDraft);
    const requestFingerprint = learningSourceRegistrationRequestFingerprint({ studentId: fixture.newStudentId, draft: noUrlDraft });
    const noUrlInput = { studentId: fixture.newStudentId, draft: noUrlDraft, contentHash: noUrlContentHash, idempotencyKey: oldKey,
      requestFingerprint, legacyRequestHash: legacyHash };
    assert.equal((await sources.register(noUrlInput)).replayed, true);
    const explicitAccess = { sourceUrl: "https://www.ebsi.co.kr/" };
    await assert.rejects(sources.register({ ...noUrlInput, access: explicitAccess,
      requestFingerprint: learningSourceRegistrationRequestFingerprint({ studentId: fixture.newStudentId, draft: noUrlDraft, access: explicitAccess }) }),
      { code: "IDEMPOTENCY_CONFLICT" });
    const newKey = randomUUID(), newInput = { studentId: fixture.otherStudentId, draft: noUrlDraft, contentHash: noUrlContentHash,
      idempotencyKey: newKey, requestFingerprint: learningSourceRegistrationRequestFingerprint({ studentId: fixture.otherStudentId, draft: noUrlDraft }) };
    assert.equal((await sources.register(newInput)).replayed, false);
    assert.equal((await sources.register(newInput)).replayed, true);
  } finally {
    if (scoped) await scoped.end();
    if (fixture) { assert.match(fixture.schema, /^metadata_http_[a-f0-9]{32}$/); await pool.query(`DROP SCHEMA ${fixture.schema} CASCADE`); }
    await pool.end();
  }
});
