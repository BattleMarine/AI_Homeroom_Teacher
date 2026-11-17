import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { inspectLegacyCatalogAccess, requireSafeLegacyCatalogAccess } from "../src/db/legacy-catalog-access-preflight.js";

function client(courses: unknown[], lessons: unknown[]) {
  const sql: string[] = [];
  const result = { sql, query: async (query: string) => {
    sql.push(query);
    if (query === "SELECT source_url FROM courses") return { rows: courses };
    if (query === "SELECT id, source_url, playback_target_id FROM lessons") return { rows: lessons };
    throw new Error("예상하지 못한 SQL");
  } };
  return result as unknown as Pick<PoolClient, "query"> & { sql: string[] };
}

test("공개 주소와 일치하는 seed 모의 표식만 분류하고 원본을 수정하지 않는다", async () => {
  const courses = [{ source_url: null }, { source_url: "https://www.ebsi.co.kr/" }];
  const lessons = [{ id: "fixture-lesson", source_url: null, playback_target_id: "mock-video:fixture-lesson" }];
  const original = structuredClone({ courses, lessons });
  const db = client(courses, lessons);
  const result = await inspectLegacyCatalogAccess(db);
  assert.deepEqual(result, { courseUrls: { empty: 1, verifiedPublic: 1, private: 0, rejected: 0 },
    lessonUrls: { empty: 1, verifiedPublic: 0, private: 0, rejected: 0 }, playbackTargets: { empty: 0, seedMock: 1, rejected: 0 } });
  assert.doesNotThrow(() => requireSafeLegacyCatalogAccess(result));
  assert.deepEqual({ courses, lessons }, original);
  assert.ok(db.sql.every(query => query.startsWith("SELECT ")));
});

test("미검증·개인 주소와 다른 ID의 모의 표식도 원문 없이 차단한다", async () => {
  const secret = "https://example.invalid/watch?token=fixture-secret";
  const db = client([{ source_url: secret }], [
    { id: "fixture-lesson", source_url: "https://example.invalid/", playback_target_id: "mock-video:other" },
    { id: "fixture-lesson-2", source_url: null, playback_target_id: "other-scheme:fixture" },
    { id: "fixture-lesson-3", source_url: null, playback_target_id: null },
  ]);
  const result = await inspectLegacyCatalogAccess(db);
  assert.equal(result.courseUrls.private, 1);
  assert.equal(result.lessonUrls.rejected, 1);
  assert.deepEqual(result.playbackTargets, { empty: 1, seedMock: 0, rejected: 2 });
  assert.throws(() => requireSafeLegacyCatalogAccess(result), error => error instanceof Error && !error.message.includes(secret));
});
