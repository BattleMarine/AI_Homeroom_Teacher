import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresCourseCatalogAccessRepository } from "../src/course-catalog/course-catalog.access.postgres-repository.js";

test("별도 접근 저장소가 공개 링크만 반환하고 없는 강좌와 DB 오류를 구분한다", async () => {
  let exists = true, broken = false;
  const calls: string[] = [];
  const client = { release() {}, async query(sql: string) {
    calls.push(sql);
    if (sql.startsWith("BEGIN") || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
    if (broken) throw new Error("합성 DB 오류");
    if (sql.includes("FROM courses")) return exists ? { rows: [{ source_url: "https://www.ebsi.co.kr/" }], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (sql.includes("FROM lessons")) return { rows: [{ item_id: "lesson", source_url: "https://example.invalid/?token=fixture" }], rowCount: 1 };
    throw new Error("예상하지 못한 SQL");
  } };
  const repo = createPostgresCourseCatalogAccessRepository({ connect: async () => client } as unknown as Pool);
  assert.deepEqual(await repo.readCourseAccess("course"), { sourceUrl: "https://www.ebsi.co.kr/", items: [{ itemId: "lesson", url: null }] });
  exists = false;
  assert.equal(await repo.readCourseAccess("missing"), undefined);
  broken = true;
  await assert.rejects(repo.readCourseAccess("course"), /합성 DB 오류/);
  assert.equal(calls.at(-1), "ROLLBACK");
  assert.ok(!calls.some(sql => /candidate_json|source_json|learning_plan/i.test(sql)));
});
