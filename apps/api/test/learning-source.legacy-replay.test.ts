import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { canonicalLearningSourceDraft, hashCanonicalLearningSourceDraft } from "../src/learning-source/learning-source.canonical.js";
import { learningSourceRegistrationRequestFingerprint } from "../src/learning-source/learning-source.registration-request.js";
import { legacySourceDraftHash } from "../src/db/legacy-plan-fingerprints.js";

const raw = { title: "가상 원본", subjectCode: "국어", orderConfirmed: true,
  source: { providerId: "p", externalId: "c", url: "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123" },
  items: [{ title: "가상 항목", sequence: 1, durationSeconds: 60 }] };
const draft = canonicalLearningSourceDraft({ ...raw, source: { providerId: "p", providerName: null, externalId: "c" } });
const contentHash = hashCanonicalLearningSourceDraft(draft), originalHash = legacySourceDraftHash(raw);
function fixture(tamper = false) {
  const statements: string[] = [];
  const row = { source_id: "source", owner_student_id: "student", version_id: "version", version_number: 1,
    title: draft.title, subject_code: draft.subjectCode, source_json: draft.source, content_hash: contentHash,
    items: draft.items.map(item => ({ ...item, durationSeconds: tamper ? 61 : item.durationSeconds, itemId: "item" })) };
  const client = { async query(sql: string) {
    const q = sql.trim().replace(/\s+/g, " "); statements.push(q);
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(q)) return { rows: [], rowCount: 0 };
    if (q.startsWith("SELECT id FROM students")) return { rows: [{ id: "student" }], rowCount: 1 };
    if (q.startsWith("SELECT request_schema,request_hash")) return { rows: [{ request_schema: "legacy-source-draft-v1", request_hash: originalHash, source_id: "source", version_id: "version" }], rowCount: 1 };
    if (q.startsWith("SELECT s.id AS source_id")) return { rows: [row], rowCount: 1 };
    throw new Error("예상하지 못한 SQL");
  }, release() {} };
  return { repository: createPostgresLearningSourceRepository({ async connect() { return client; } } as unknown as Pool), statements };
}
const input = { studentId: "student", draft, contentHash, idempotencyKey: "key", legacyRequestHash: originalHash,
  requestFingerprint: learningSourceRegistrationRequestFingerprint({ studentId: "student", draft }) };
test("전환 후 구형 지문과 메타데이터가 일치하면 쓰기 없이 재시도한다", async () => {
  const f = fixture(); const result = await f.repository.register(input);
  assert.equal(result.replayed, true); assert.equal(result.source.sourceId, "source");
  assert.equal(f.statements.at(-1), "COMMIT"); assert.ok(f.statements.every(sql => !/^(INSERT|UPDATE|DELETE)/.test(sql)));
});
test("구형 지문 누락·변경, 메타데이터 변조와 추가 접근 주소를 거절한다", async () => {
  await assert.rejects(fixture().repository.register({ ...input, legacyRequestHash: undefined }), { code: "IDEMPOTENCY_CONFLICT" });
  await assert.rejects(fixture().repository.register({ ...input, legacyRequestHash: "a".repeat(64) }), { code: "IDEMPOTENCY_CONFLICT" });
  await assert.rejects(fixture(true).repository.register(input), { code: "INVALID_CANDIDATE" });
  const access = { sourceUrl: "https://www.ebsi.co.kr/" };
  await assert.rejects(fixture().repository.register({ ...input, access,
    requestFingerprint: learningSourceRegistrationRequestFingerprint({ studentId: "student", draft, access }) }), { code: "IDEMPOTENCY_CONFLICT" });
});
