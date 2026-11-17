import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresLearningSourceAccessRepository, LearningSourceAccessError } from "../src/learning-source/learning-source.access.postgres-repository.js";

const sourceId = "00000000-0000-4000-8000-000000000001";
const versionId = "00000000-0000-4000-8000-000000000002";
const itemId = "00000000-0000-4000-8000-000000000003";
const otherItem = "00000000-0000-4000-8000-000000000004";
const publicUrl = "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123";
const privateUrl = "https://private.invalid/watch?token=synthetic";
const ref = { studentId: "owner", sourceId, versionId };

function fixture() {
  let stored: { access_json: unknown; access_revision: number } | undefined;
  const statements: string[] = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.trim().replace(/\s+/g, " "); statements.push(q);
      if (q.startsWith("BEGIN") || q === "COMMIT" || q === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (q.startsWith("SELECT COALESCE(")) {
        if (params[0] !== "owner" || params[1] !== sourceId || params[2] !== versionId) return { rows: [], rowCount: 0 };
        return { rows: [{ items: [{ itemId }] }], rowCount: 1 };
      }
      if (q.startsWith("SELECT access_json,access_revision")) return { rows: stored ? [structuredClone(stored)] : [], rowCount: stored ? 1 : 0 };
      if (q.startsWith("INSERT INTO learning_source_access")) {
        if (stored) return { rows: [], rowCount: 0 };
        stored = { access_json: JSON.parse(params[3] as string), access_revision: 1 };
        return { rows: [{ access_revision: 1 }], rowCount: 1 };
      }
      if (q.startsWith("UPDATE learning_source_access")) {
        if (!stored || stored.access_revision !== params[4]) return { rows: [], rowCount: 0 };
        stored = { access_json: JSON.parse(params[3] as string), access_revision: stored.access_revision + 1 };
        return { rows: [{ access_revision: stored.access_revision }], rowCount: 1 };
      }
      throw new Error("예상하지 못한 SQL");
    },
    release() {},
  };
  const repo = createPostgresLearningSourceAccessRepository({ async connect() { return client; } } as unknown as Pool);
  return { repo, statements, stored: () => structuredClone(stored) };
}

test("독립 접근 행이 없으면 원형에서 주소를 복구하지 않는다", async () => {
  const { repo, statements } = fixture();
  assert.deepEqual(await repo.readAccess(ref), { revision: 0, sourceUrl: null, items: [{ itemId, url: null }] });
  assert.ok(statements.every(q => !q.includes("source_json")));
  assert.equal(statements.some(q => /^(INSERT|UPDATE|DELETE)/.test(q)), false);
});

test("독립 access revision으로 교체·충돌·삭제 표현을 처리한다", async () => {
  const { repo, stored } = fixture();
  const first = await repo.replaceAccess({ ...ref, expectedRevision: 0, access: { sourceUrl: publicUrl, items: [{ itemId, url: null }] } });
  assert.equal(first.revision, 1); assert.equal(first.sourceUrl, publicUrl);
  await assert.rejects(repo.replaceAccess({ ...ref, expectedRevision: 0, access: { sourceUrl: null, items: [] } }),
    (error: unknown) => error instanceof LearningSourceAccessError && error.code === "ACCESS_REVISION_CONFLICT");
  const second = await repo.replaceAccess({ ...ref, expectedRevision: 1, access: { sourceUrl: null, items: [] } });
  assert.deepEqual(second, { revision: 2, sourceUrl: null, items: [{ itemId, url: null }] });
  assert.deepEqual(await repo.readAccess(ref), second); assert.equal(stored()?.access_revision, 2);
});

test("미검증 URL과 다른 버전의 항목을 저장하지 않는다", async () => {
  const { repo, statements, stored } = fixture();
  await assert.rejects(repo.replaceAccess({ ...ref, expectedRevision: 0, access: { sourceUrl: privateUrl, items: [] } }),
    (error: unknown) => error instanceof LearningSourceAccessError && error.code === "INVALID_CANDIDATE");
  assert.deepEqual(statements, []);
  await assert.rejects(repo.replaceAccess({ ...ref, expectedRevision: 0, access: { sourceUrl: null, items: [{ itemId: otherItem, url: publicUrl }] } }),
    (error: unknown) => error instanceof LearningSourceAccessError && error.code === "INVALID_CANDIDATE");
  assert.equal(statements.at(-1), "ROLLBACK"); assert.equal(stored(), undefined);
  await assert.rejects(repo.readAccess({ ...ref, studentId: "other" }),
    (error: unknown) => error instanceof LearningSourceAccessError && error.code === "NOT_FOUND");
});
