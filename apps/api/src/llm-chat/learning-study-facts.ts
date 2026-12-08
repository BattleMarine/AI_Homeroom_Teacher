import type { LearningPlanScheduleResult } from "../learning-plan/learning-plan.scheduler.js";

type CapacityFailure = Extract<LearningPlanScheduleResult, { kind: "not-plannable" }> & {
  alternatives?: ReadonlyArray<{ kind: string; deadlineDate?: string }>;
};

export type StudyFacts = {
  kind: "capacity";
  reason: "INSUFFICIENT_CAPACITY";
  remainingSeconds: number;
  availableSeconds: number;
  minimumAdditionalSeconds: number;
  deadlineAlternative?: string;
};

export function capacityStudyFacts(failure: CapacityFailure): StudyFacts | undefined {
  if (failure.code !== "INSUFFICIENT_CAPACITY" || !Array.isArray(failure.unassigned)) return;
  // 시간 총량 검사에서 중단하므로 아직 배정한 구간이 없다.
  const remainingSeconds = failure.unassigned.reduce((sum, item) => sum + item.remainingSeconds, 0);
  const minimumAdditionalSeconds = failure.shortageSeconds;
  const availableSeconds = remainingSeconds - minimumAdditionalSeconds;
  if (!Number.isSafeInteger(remainingSeconds) || !Number.isSafeInteger(minimumAdditionalSeconds) ||
    minimumAdditionalSeconds <= 0 || availableSeconds < 0) return;
  const deadlineAlternative = failure.alternatives?.find(alternative => alternative.kind === "extend-deadline")?.deadlineDate;
  return { kind: "capacity", reason: failure.code, remainingSeconds, availableSeconds, minimumAdditionalSeconds,
    ...(deadlineAlternative && { deadlineAlternative }) };
}

function duration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  const remainder = seconds % 60;
  return [hours && `${hours}시간`, minutes && `${minutes}분`, remainder && `${remainder}초`].filter(Boolean).join(" ") || "0분";
}

export function describeStudyFacts(facts: StudyFacts): string {
  const alternative = facts.deadlineAlternative ? ` 마감을 ${facts.deadlineAlternative}로 늘리면 배정 가능한 안이 있어요.` : "";
  return `남은 강의는 ${duration(facts.remainingSeconds)}, 이 기간의 실제 가용 시간은 ${duration(facts.availableSeconds)}이에요. ` +
    `시간만 비교해도 최소 ${duration(facts.minimumAdditionalSeconds)}이 더 필요해요.${alternative} 새 제안은 만들지 않았어요.`;
}
