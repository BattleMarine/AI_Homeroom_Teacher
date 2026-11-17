import type { CourseCatalog, CourseCatalogRepository } from "./course-catalog.types.js";
import { LearningPlanInputError } from "../learning-plan/learning-plan.calendar.js";
import { assertCanonicalMetadataStructure } from "../learning-source/learning-source.canonical.js";
import { canonicalLearningPlanJson } from "../learning-plan/learning-plan.catalog-basis.js";

export type CourseCatalogMetadata = {
  course: Omit<CourseCatalog["course"], "sourceUrl">;
  lessons: Array<Omit<CourseCatalog["lessons"][number], "sourceUrl" | "playbackTargetId">>;
};
export type CourseCatalogMetadataRepository = {
  listCourses(): Promise<CourseCatalogMetadata["course"][]>;
  getCourseCatalog(courseId: string): Promise<CourseCatalogMetadata | undefined>;
  getDefaultCourseCatalog(): Promise<CourseCatalogMetadata>;
};
const invalid = () => new LearningPlanInputError("INVALID_CATALOG", "공개 원본의 실제 식별자·제목·순서·시간을 확인해주세요.");

/** 명시적인 접근 필드만 제외한다. 자유 텍스트의 원문은 변경하지 않는다. */
export function projectCourseCatalogMetadata(catalog: CourseCatalog | CourseCatalogMetadata): CourseCatalogMetadata {
  try {
    const c = catalog.course;
    const result: CourseCatalogMetadata = { course: { id: c.id, provider: { id: c.provider.id, name: c.provider.name },
      instructor: { id: c.instructor.id, name: c.instructor.name }, title: c.title, primarySubject: c.primarySubject,
      includedSubjects: [...c.includedSubjects], curriculumYear: c.curriculumYear, lessonCount: c.lessonCount,
      orientationCount: c.orientationCount, contentLessonCount: c.contentLessonCount, totalDurationSeconds: c.totalDurationSeconds,
      status: c.status }, lessons: catalog.lessons.map(l => ({ id: l.id, courseId: l.courseId, sequence: l.sequence,
        lectureNumber: l.lectureNumber, title: l.title, lessonType: l.lessonType, subjectAreas: [...l.subjectAreas],
        unitNames: [...l.unitNames], duration: { display: l.duration.display, seconds: l.duration.seconds } })).sort((a, b) => a.sequence - b.sequence) };
    assertCanonicalMetadataStructure(result);
    const id = (v: unknown) => typeof v === "string" && !!v.trim() && v === v.trim();
    const text = (v: unknown) => typeof v === "string" && !!v.trim();
    const integer = (v: unknown, min = 0) => Number.isSafeInteger(v) && (v as number) >= min;
    const strings = (v: unknown) => Array.isArray(v) && v.every(text);
    const course = result.course;
    if (!id(course.id) || !id(course.provider.id) || !text(course.provider.name) || !id(course.instructor.id) || !text(course.instructor.name)
      || !text(course.title) || !id(course.primarySubject) || !strings(course.includedSubjects) || !integer(course.curriculumYear)
      || !integer(course.lessonCount) || !integer(course.orientationCount) || !integer(course.contentLessonCount)
      || !integer(course.totalDurationSeconds) || course.status !== "metadata_only") throw invalid();
    const ids = new Set<string>(), sequences = new Set<number>();
    for (const l of result.lessons) {
      if (!id(l.id) || ids.has(l.id) || l.courseId !== course.id || !integer(l.sequence) || sequences.has(l.sequence)
        || (l.lectureNumber !== null && !integer(l.lectureNumber)) || !text(l.title) || !["orientation", "lecture", "mock_exam"].includes(l.lessonType)
        || !strings(l.subjectAreas) || !strings(l.unitNames) || !text(l.duration.display) || !integer(l.duration.seconds, 1)) throw invalid();
      ids.add(l.id); sequences.add(l.sequence);
    }
    if (!Number.isSafeInteger(result.lessons.reduce((sum, l) => sum + l.duration.seconds, 0))) throw invalid();
    return result;
  } catch { throw invalid(); }
}

/** 구형 입력은 받지 않는 새 저장 표현의 검사. 알 수 없는 구조도 조용히 버리지 않는다. */
export function canonicalCourseCatalogMetadata(value: CourseCatalogMetadata): CourseCatalogMetadata {
  assertCanonicalMetadataStructure(value);
  const result = projectCourseCatalogMetadata(value);
  const ordered = { ...value, lessons: [...value.lessons].sort((a, b) => a.sequence - b.sequence) };
  if (canonicalLearningPlanJson(ordered) !== canonicalLearningPlanJson(result)) throw invalid();
  return result;
}

/** 전환 전후 조립에 사용하는 어댑터. 접근정보 조회는 이 인터페이스에 없다. */
export function createCourseCatalogMetadataRepository(repository: CourseCatalogRepository): CourseCatalogMetadataRepository {
  return {
    async listCourses() {
      // 기본 목록 조회도 원본 repository 오류를 그대로 전파한다. 접근 저장소는 읽지 않는다.
      const courses = await repository.listCourses();
      return courses.map(course => projectCourseCatalogMetadata({ course, lessons: [] }).course);
    },
    async getCourseCatalog(courseId) {
      const value = await repository.getCourseCatalog(courseId);
      return value ? projectCourseCatalogMetadata(value) : undefined;
    },
    async getDefaultCourseCatalog() { return projectCourseCatalogMetadata(await repository.getDefaultCourseCatalog()); },
  };
}
