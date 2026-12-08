import { seoulToday } from "../learning-plan/learning-plan.calendar.js";
import type { createLearningPlanService } from "../learning-plan/learning-plan.service.js";
import { effectiveLearningPositionSeconds } from "../learning-source/learning-source.start-point.js";

export type ChatCurrentPlan = Awaited<ReturnType<ReturnType<typeof createLearningPlanService>["read"]>>;
type ReviewSuggestion = Pick<ChatCurrentPlan["assignments"][number], "itemKey" | "startOffsetSeconds" | "endOffsetSeconds">;

/** 같은 조회 snapshot의 예정·실제를 표시용으로 결합한다. 배치·진도·시간 원본은 수정하지 않는다. */
export function buildLearningPlanView(plan: ChatCurrentPlan, now: Date = new Date()) {
  const courses = new Map(plan.version.candidate.catalogSnapshot.map(({ catalog }) => [catalog.course.id, catalog.course]));
  const lessons = new Map(plan.version.candidate.catalogSnapshot.map(({ catalog }) => [catalog.course.id,
    new Map(catalog.lessons.map((lesson) => [lesson.id, lesson] as const))]));
  const sources = new Map((plan.version.candidate.sourceSnapshots ?? []).map((source) => [source.versionId, source]));
  const progress = new Map(plan.progress.map((entry) => [entry.itemKey, entry]));
  const completions = new Map(plan.completions.map((entry) => [entry.itemKey, entry]));
  const reviewable = new Set<string>();
  const isCurrent = plan.plan?.currentVersionId === plan.version.versionId;
  const items = plan.version.candidate.items.map((item) => {
    const course = courses.get(item.courseId);
    const lesson = lessons.get(item.courseId)?.get(item.lessonId);
    const completion = completions.get(item.itemKey);
    const actual = progress.get(item.itemKey);
    const source = item.reference ? sources.get(item.reference.versionId) : undefined;
    const sourceItem = source?.sourceId === item.reference?.sourceId ? source?.items.find((entry) => entry.itemId === item.reference!.itemId) : undefined;
    const actualPositionSeconds = actual?.positionSeconds ?? 0;
    const positionSeconds = effectiveLearningPositionSeconds(item, actualPositionSeconds);
    const understanding = completion?.payload?.understandingLevel;
    const originalDuration = item.reference ? sourceItem?.durationSeconds : lesson?.duration.seconds;
    const hasOriginal = item.reference ? source?.ownerStudentId === plan.plan?.studentId && !!source?.title?.trim() && !!sourceItem?.title?.trim()
      : lesson?.courseId === item.courseId && !!course?.title?.trim() && !!lesson?.title?.trim();
    if (isCurrent && (understanding === 1 || understanding === 2) && hasOriginal
      && Number.isSafeInteger(item.durationSeconds) && item.durationSeconds > 0 && originalDuration === item.durationSeconds
      && completion?.planId === plan.plan?.planId && actual?.planId === plan.plan?.planId && actualPositionSeconds === item.durationSeconds) {
      reviewable.add(item.itemKey);
    }
    return { ...item, lessonTitle: sourceItem?.title ?? lesson?.title ?? null, courseTitle: source?.title ?? course?.title ?? null, lectureNumber: lesson?.lectureNumber ?? null,
      ...(sourceItem ? { source: { providerId: sourceItem.source.providerId ?? source!.source.providerId,
        providerName: sourceItem.source.providerName ?? source!.source.providerName, externalId: sourceItem.source.externalId },
        sourceUrl: null, sourceReference: item.reference }
        : course && lesson ? { source: { providerId: course.provider.id, providerName: course.provider.name, externalId: null }, sourceUrl: null } : {}),
      metadataMissing: item.reference ? !sourceItem : !course || !lesson, carryoverSinceDate: actual?.carryoverSinceDate ?? item.carryoverSinceDate ?? null,
      actualPositionSeconds, positionSeconds, remainingSeconds: Math.max(0, item.durationSeconds - positionSeconds),
      completed: !!completion, completedAt: completion?.completedAt ?? null, feedbackSubmitted: completion?.payload != null,
      feedback: completion?.payload ?? null, feedbackSubmittedAt: completion?.feedbackSubmittedAt ?? null };
  });
  const byKey = new Map(items.map((item) => [item.itemKey, item]));
  const reviewSuggestions: ReviewSuggestion[] = [];
  const assignments = plan.assignments.map((assignment) => {
    const item = byKey.get(assignment.itemKey);
    const { itemKey, startOffsetSeconds, endOffsetSeconds } = assignment;
    // 기존 구간을 그대로 제시한다. 어려웠던 위치를 추정하거나 새 구간을 만들지 않는다.
    if (item && reviewable.has(itemKey) && assignment.courseId === item.courseId && assignment.lessonId === item.lessonId
      && Number.isSafeInteger(startOffsetSeconds) && Number.isSafeInteger(endOffsetSeconds)
      && startOffsetSeconds >= (item.startPoint?.positionSeconds ?? 0) && startOffsetSeconds < endOffsetSeconds && endOffsetSeconds <= item.actualPositionSeconds
      && assignment.durationSeconds === endOffsetSeconds - startOffsetSeconds) {
      reviewSuggestions.push({ itemKey, startOffsetSeconds, endOffsetSeconds });
    }
    const remainingSeconds = Math.max(0, assignment.endOffsetSeconds - Math.max(assignment.startOffsetSeconds, item?.positionSeconds ?? 0));
    return { ...assignment, lessonTitle: item?.lessonTitle ?? null, courseTitle: item?.courseTitle ?? null,
      lectureNumber: item?.lectureNumber ?? null, remainingSeconds, completed: (item?.actualPositionSeconds ?? 0) >= assignment.endOffsetSeconds };
  });
  const remainingByDate = new Map<string, number>();
  for (const assignment of assignments) remainingByDate.set(assignment.date, (remainingByDate.get(assignment.date) ?? 0) + assignment.remainingSeconds);
  const days = plan.days.map((day) => ({ ...day, remainingScheduledSeconds: remainingByDate.get(day.date) ?? 0 }));
  const todayDate = seoulToday(now);
  const today = days.find((day) => day.date === todayDate);
  return { todayDate, items, assignments, days, reviewSuggestions,
    today: { ...(today ?? { date: todayDate, totalSeconds: 0, spentSeconds: plan.dailyUsage.find((usage) => usage.studyDate === todayDate)?.spentSeconds ?? 0,
      remainingSeconds: 0, scheduledSeconds: 0, remainingScheduledSeconds: 0 }), inPlanPeriod: !!today,
      assignments: assignments.filter((assignment) => assignment.date === todayDate) } };
}
export type LearningPlanView = ReturnType<typeof buildLearningPlanView>;
