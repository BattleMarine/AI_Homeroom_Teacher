import type { Pool, PoolClient } from "pg";
import { canonicalCourseCatalogMetadata, type CourseCatalogMetadata, type CourseCatalogMetadataRepository } from "./course-catalog.metadata.js";

type CourseRow = { id: string; provider_id: string; provider_name: string; instructor_id: string; instructor_name: string;
  title: string; primary_subject: string; included_subjects: string[]; curriculum_year: number; lesson_count: number;
  orientation_count: number; content_lesson_count: number; total_duration_seconds: number; status: "metadata_only" };
type LessonRow = { id: string; course_id: string; sequence: number; lecture_number: number | null; title: string;
  lesson_type: "orientation" | "lecture" | "mock_exam"; subject_areas: string[]; unit_names: string[]; duration_display: string; duration_seconds: number };
const defaultId = "ebsi-2026-suneungwanseong-namchiyeol-math-calculus-all";
const course = (row: CourseRow): CourseCatalogMetadata["course"] => ({ id: row.id, provider: { id: row.provider_id, name: row.provider_name },
  instructor: { id: row.instructor_id, name: row.instructor_name }, title: row.title, primarySubject: row.primary_subject,
  includedSubjects: row.included_subjects, curriculumYear: row.curriculum_year, lessonCount: row.lesson_count,
  orientationCount: row.orientation_count, contentLessonCount: row.content_lesson_count, totalDurationSeconds: row.total_duration_seconds, status: row.status });
const lesson = (row: LessonRow): CourseCatalogMetadata["lessons"][number] => ({ id: row.id, courseId: row.course_id, sequence: row.sequence,
  lectureNumber: row.lecture_number, title: row.title, lessonType: row.lesson_type, subjectAreas: row.subject_areas,
  unitNames: row.unit_names, duration: { display: row.duration_display, seconds: row.duration_seconds } });
const courseColumns = "id,provider_id,provider_name,instructor_id,instructor_name,title,primary_subject,included_subjects,curriculum_year,lesson_count,orientation_count,content_lesson_count,total_duration_seconds,status";
const lessonColumns = "id,course_id,sequence,lecture_number,title,lesson_type,subject_areas,unit_names,duration_display,duration_seconds";

/** 호출자가 보유한 트랜잭션에서 같은 snapshot을 조회한다. */
export async function readPostgresCourseCatalogMetadata(client: Pick<PoolClient, "query">, id: string): Promise<CourseCatalogMetadata | undefined> {
  const found = await client.query<CourseRow>(`SELECT ${courseColumns} FROM courses WHERE id=$1`, [id]);
  if (!found.rowCount) return undefined;
  const items = await client.query<LessonRow>(`SELECT ${lessonColumns} FROM lessons WHERE course_id=$1 ORDER BY sequence`, [id]);
  return canonicalCourseCatalogMetadata({ course: course(found.rows[0]), lessons: items.rows.map(lesson) });
}

/** 접근 저장소를 참조하지 않는 단일 메타데이터 PostgreSQL 조회기다. */
export function createPostgresCourseCatalogMetadataRepository(pool: Pool): CourseCatalogMetadataRepository {
  async function getCourseCatalog(id: string) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const result = await readPostgresCourseCatalogMetadata(client, id);
      await client.query("COMMIT");
      return result;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  return {
    async listCourses() { return (await pool.query<CourseRow>(`SELECT ${courseColumns} FROM courses ORDER BY title ASC`)).rows.map(course); },
    getCourseCatalog,
    async getDefaultCourseCatalog() {
      const value = await getCourseCatalog(defaultId);
      if (!value) throw new Error("기준 강좌 카탈로그가 없습니다. 전용 DB의 seed를 확인해주세요.");
      return value;
    },
  };
}
