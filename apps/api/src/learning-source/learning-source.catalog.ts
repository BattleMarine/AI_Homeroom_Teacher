import { createHash } from "node:crypto";
import type { CourseCatalog } from "../course-catalog/course-catalog.types.js";
import { canonicalLearningPlanJson } from "../learning-plan/learning-plan.catalog-basis.js";
import type { CatalogLearningSource, SourceMetadata } from "./learning-source.types.js";

/** 기존 ID와 모든 원본 강의를 보존하는 읽기 전용 변환이다. */
export function catalogToLearningSource(catalog: CourseCatalog): CatalogLearningSource {
  const hash = createHash("sha256").update(canonicalLearningPlanJson(catalog)).digest("hex");
  const metadata = (url: string | null): SourceMetadata => ({ providerId: catalog.course.provider.id, providerName: catalog.course.provider.name, externalId: null, url });
  return { kind: "catalog", sourceId: catalog.course.id, versionId: hash, versionNumber: null, ownerStudentId: null,
    visibility: "public", title: catalog.course.title, subjectCode: catalog.course.primarySubject, source: metadata(catalog.course.sourceUrl),
    items: [...catalog.lessons].sort((a, b) => a.sequence - b.sequence).map((lesson) => ({ itemId: lesson.id, title: lesson.title,
      sequence: lesson.sequence, durationSeconds: lesson.duration.seconds, source: metadata(lesson.sourceUrl),
      legacyReference: { courseId: lesson.courseId, lessonId: lesson.id, lessonType: lesson.lessonType, lectureNumber: lesson.lectureNumber } })),
    contentHash: hash, createdAt: null };
}
