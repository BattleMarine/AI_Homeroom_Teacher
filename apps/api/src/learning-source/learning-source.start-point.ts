/** 사용자가 정한 편성 시작점이다. 실제 수강·완료 기록이 아니다. */
export type LearningStartPoint = { mode: "from-start" | "resume"; positionSeconds: number };

export function isLearningStartPoint(value: unknown, durationSeconds: unknown): value is LearningStartPoint {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { mode, positionSeconds, ...extra } = value as Record<string, unknown>;
  return !Object.keys(extra).length && Object.hasOwn(value, "mode") && Object.hasOwn(value, "positionSeconds")
    && typeof durationSeconds === "number" && Number.isSafeInteger(durationSeconds) && durationSeconds > 0
    && typeof positionSeconds === "number" && Number.isSafeInteger(positionSeconds) && positionSeconds >= 0
    && positionSeconds <= durationSeconds && (mode === "resume" || (mode === "from-start" && positionSeconds === 0));
}

/** 편성·조회 전용이다. 결과를 실제 위치나 소비 초로 저장하지 않는다. */
export function effectiveLearningPositionSeconds(item: { startPoint?: LearningStartPoint }, actualPositionSeconds = 0) {
  return Math.max(item.startPoint?.positionSeconds ?? 0, actualPositionSeconds);
}

export function sameLearningStartPoint(a: LearningStartPoint | undefined, b: LearningStartPoint | undefined) {
  return a?.mode === b?.mode && a?.positionSeconds === b?.positionSeconds;
}
