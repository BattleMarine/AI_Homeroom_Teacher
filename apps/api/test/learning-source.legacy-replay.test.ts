import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { LearningSourceRepositoryError } from "../src/learning-source/learning-source.types.js";

const legacy = normalizeLearningSourceDraft({ title: "가상 원본", subjectCode: "국어", orderConfirmed: true,
  source: { providerId: "p", externalId: "c", url: "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123" },
  items: [{ title: "가상 항목", sequence: 1, durationSeconds: 60 }] });
if (legacy.kind !== "valid") throw new Error("검증 원본 오류");
const metadata = normalizeLearningSourceDraft({ ...legacy.draft, source: { ...legacy.draft.source, url: null } });
if (metadata.kind !== "valid") throw new Error("검증 메타데이터 오류");

function fixture(tamper = false) {
  const statements: string[] = [];
  const row = { source_id: "source", owner_student_id: "student", version_id: "version", version_number: 1,
    title: legacy.draft.title, subject_code: legacy.draft.subjectCode, source_json: legacy.draft.source,
    content_hash: legacy.contentHash, created_at: new Date("2026-01-01T00:00:00Z"),
    items: legacy.draft.items.map(item => ({ ...item, durationSeconds: tamper ? 61 : item.durationSeconds, itemId: "item" })) };
  const client = {
    async query(sql: string) {
      const q = sql.trim().replace(/\s+/g, " "); statements.push(q);
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (q.startsWith("SELECT id FROM students")) return { rows: [{ id: "student" }], rowCount: 1 };
      if (q.startsWith("SELECT content_hash,source_id,version_id FROM learning_source_registration_keys"))
        return { rows: [{ content_hash: legacy.contentHash, source_id: "source", version_id: "version" }], rowCount: 1 };
      if (q.startsWith("SELECT s.id AS source_id")) return { rows: [row], rowCount: 1 };
      throw new Error("예상하지 못한 SQL");
    }, release() {},
  };
  const repository = createPostgresLearningSourceRepository({ async connect() { return client; } } as unknown as Pool);
  return { repository, statements };
}
const input = { studentId: "student", draft: metadata.draft, contentHash: metadata.contentHash, idempotencyKey: "key", legacyContentHash: legacy.contentHash };
const conflict = (error: unknown) => error instanceof LearningSourceRepositoryError && error.code === "IDEMPOTENCY_CONFLICT";

test("구형 공개 URL 원문의 해시와 실제 raw·메타데이터가 일치하면 쓰기 없이 재생한다", async () => {
  const f = fixture(); const result = await f.repository.register(input);
  assert.equal(result.replayed, true); assert.equal(result.source.sourceId, "source");
  assert.equal(f.statements.at(-1), "COMMIT"); assert.equal(f.statements.some(sql => /^(INSERT|UPDATE|DELETE)/.test(sql)), false);
});
test("구형 해시 누락·다른 내용·실제 원본 변조는 모두 충돌한다", async () => {
  const changed = normalizeLearningSourceDraft({ ...metadata.draft, title: "다른 제목" });
  if (changed.kind !== "valid") throw new Error("검증 메타데이터 오류");
  await assert.rejects(fixture().repository.register({ ...input, legacyContentHash: undefined }), conflict);
  await assert.rejects(fixture().repository.register({ ...input, draft: changed.draft, contentHash: changed.contentHash }), conflict);
  await assert.rejects(fixture(true).repository.register(input), conflict);
});
