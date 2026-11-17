import type { Pool } from "pg";
import { courseCatalogAccessView, type CourseCatalogAccessRepository } from "./course-catalog.access.js";

/** 강좌 식별과 접근 주소만 읽으며 편성 메타데이터를 조회하지 않는다. */
export function createPostgresCourseCatalogAccessRepository(pool: Pool): CourseCatalogAccessRepository {
  return {
    async readCourseAccess(courseId) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const course = await client.query<{ source_url: string | null }>(`SELECT a.source_url FROM courses c
          LEFT JOIN course_access a ON a.course_id=c.id WHERE c.id=$1`, [courseId]);
        if (!course.rowCount) { await client.query("COMMIT"); return undefined; }
        const items = await client.query<{ item_id: string; source_url: string | null }>(`SELECT l.id AS item_id,a.source_url FROM lessons l
          LEFT JOIN lesson_access a ON a.lesson_id=l.id WHERE l.course_id=$1 ORDER BY l.sequence`, [courseId]);
        const result = courseCatalogAccessView({ sourceUrl: course.rows[0].source_url,
          items: items.rows.map(item => ({ itemId: item.item_id, url: item.source_url })) });
        await client.query("COMMIT");
        return result;
      } catch (error) { await client.query("ROLLBACK"); throw error; }
      finally { client.release(); }
    },
  };
}
