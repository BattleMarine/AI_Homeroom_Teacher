import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresCourseCatalogMetadataRepository } from "../src/course-catalog/course-catalog.metadata.postgres-repository.js";

test("메타데이터 PostgreSQL 조회는 접근 주소를 읽지 않으며 없는 강좌를 구분한다", async () => {
  const queries: string[] = [];
  let exists = true;
  const course = { id: "course", provider_id: "p", provider_name: "제공처", instructor_id: "i", instructor_name: "강사", title: "과목",
    primary_subject: "국어", included_subjects: ["국어"], curriculum_year: 2026, lesson_count: 1, orientation_count: 0,
    content_lesson_count: 1, total_duration_seconds: 60, status: "metadata_only" };
  const item = { id: "lesson", course_id: "course", sequence: 1, lecture_number: 1, title: "강의", lesson_type: "lecture",
    subject_areas: ["국어"], unit_names: [], duration_display: "1:00", duration_seconds: 60 };
  const client = { release() {}, async query(sql: string) {
    queries.push(sql);
    if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [], rowCount: 0 };
    if (sql.includes("FROM courses")) return exists ? { rows: [course], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (sql.includes("FROM lessons")) return { rows: [item], rowCount: 1 };
    throw new Error("예상하지 못한 SQL");
  } };
  const repo = createPostgresCourseCatalogMetadataRepository({ connect: async () => client } as unknown as Pool);
  const result = await repo.getCourseCatalog("course");
  assert.equal(result?.lessons[0].duration.seconds, 60);
  assert.equal(Object.hasOwn(result!.course, "sourceUrl"), false);
  assert.equal(Object.hasOwn(result!.lessons[0], "playbackTargetId"), false);
  assert.ok(queries.every(sql => !/source_url|course_access|lesson_access|playback_target_id/.test(sql)));
  exists = false;
  assert.equal(await repo.getCourseCatalog("missing"), undefined);
});
