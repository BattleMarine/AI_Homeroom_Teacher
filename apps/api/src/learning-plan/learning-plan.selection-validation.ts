import { LearningPlanInputError } from "./learning-plan.calendar.js";
import type { LearningPlanSelection } from "./learning-plan.repository.js";

/** 병합·삭제 전에 기존 강좌의 과목 관계를 검사하며 기대 식별자는 노출하지 않는다. */
export function validateExistingCourseSubjects(current: readonly LearningPlanSelection[], choices: readonly LearningPlanSelection[]): void {
  const subjects = new Map(current.map(({ courseId, subjectCode }) => [courseId, subjectCode]));
  for (const choice of choices) {
    if (subjects.has(choice.courseId) && subjects.get(choice.courseId) !== choice.subjectCode)
      throw new LearningPlanInputError("SUBJECT_COURSE_MISMATCH", "강좌의 실제 과목 관계를 확인해주세요.");
  }
}
