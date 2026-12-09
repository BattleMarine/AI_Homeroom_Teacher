import type { LearningPlanCandidate } from "../learning-plan/learning-plan.repository.js";
import type { RebalanceLearningPlanInput } from "../learning-plan/learning-plan.service.js";

type TodayTime = NonNullable<RebalanceLearningPlanInput["todayTime"]>;
export type TodayTimeDisplayFacts = {
  date: string;
  mode: TodayTime["mode"];
  requestedSeconds: number;
  spentSeconds: number;
  totalLimitSeconds: number;
  availableSeconds: number;
  assignedSeconds: number;
  usualLimitPreserved?: boolean;
};

export function todayTimeDisplayFacts(candidate: LearningPlanCandidate, date: string, request: TodayTime,
  previousUsualSeconds?: unknown): TodayTimeDisplayFacts | undefined {
  const day = candidate.normalizedDays.find(day => day.date === date);
  const dailyUsage = candidate.progressSnapshot?.dailyUsage;
  if (!day || !Array.isArray(dailyUsage)) return;
  const spentSeconds = dailyUsage.find(entry => entry.studyDate === date)?.spentSeconds ?? 0;
  const assignedSeconds = candidate.assignments.reduce((sum, entry) => entry.date === date ? sum + entry.durationSeconds : sum, 0);
  const usualSeconds = candidate.conditions?.availableSecondsPerDay;
  return { date, mode: request.mode, requestedSeconds: request.seconds, spentSeconds, totalLimitSeconds: day.capacitySeconds,
    availableSeconds: Math.max(0, day.capacitySeconds - spentSeconds), assignedSeconds,
    ...(typeof previousUsualSeconds === "number" && typeof usualSeconds === "number" && { usualLimitPreserved: usualSeconds === previousUsualSeconds }) };
}

function duration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  const remainder = seconds % 60;
  return [hours && `${hours}시간`, minutes && `${minutes}분`, remainder && `${remainder}초`].filter(Boolean).join(" ") || "0분";
}

export const todayTimeAnswerInstruction = "이번 턴의 오늘 시간 변경은 서버가 결과와 미확정 상태를 직접 표시합니다. 추가 도구가 필요하면 기존처럼 호출하세요. " +
  '최종 텍스트는 JSON 하나만 출력하세요. 오늘 시간 조정만 요청했다면 {"independentAnswer":null}입니다. ' +
  '마지막 학생 발화가 독립적인 개념 질문이나 별도 조언도 요청했다면 {"independentAnswer":{"timeRequest":"시간 조정 요청을 그대로 인용","request":"독립 질문을 그대로 인용","content":"독립 질문만 답변"}}입니다. ' +
  "두 인용은 마지막 학생 발화에서 겹치지 않는 원문이어야 합니다. 독립 답변에 오늘이나 평소의 학습 계획 변경, 수강 기록, 제안·확정 결과를 설명하거나 수치를 추정하지 마세요. 코드 블록이나 다른 필드를 붙이지 마세요.";

/** 완성 문장을 분해하지 않는다. 독립 요청에 결속된 응답 필드만 별도로 사용한다. */
export function readIndependentTodayAnswer(raw: string, latest: string): string | undefined {
  let body: { independentAnswer?: unknown };
  try { body = JSON.parse(raw); } catch { return; }
  if (!body || typeof body !== "object" || Object.keys(body).length !== 1) return;
  const answer = body.independentAnswer as { timeRequest?: unknown; request?: unknown; content?: unknown } | null;
  if (!answer || typeof answer !== "object" || Object.keys(answer).length !== 3) return;
  const { timeRequest, request, content } = answer;
  if (typeof timeRequest !== "string" || !timeRequest.trim() || typeof request !== "string" || !request.trim() ||
      typeof content !== "string" || !content.trim() || content.length > 4_000) return;
  const [userText] = latest.split("\n\n첨부한 내 등록 목록:", 1);
  const timeStart = userText.indexOf(timeRequest), requestStart = userText.indexOf(request);
  if (timeStart < 0 || requestStart < 0 || userText.lastIndexOf(timeRequest) !== timeStart || userText.lastIndexOf(request) !== requestStart ||
      (timeStart < requestStart + request.length && requestStart < timeStart + timeRequest.length)) return;
  return content.trim();
}

export function presentTodayTime(facts: TodayTimeDisplayFacts) {
  const requested = facts.mode === "additional"
    ? `요청한 추가 시간은 ${duration(facts.requestedSeconds)}, 제안의 오늘 총한도는 ${duration(facts.totalLimitSeconds)}입니다.`
    : `요청한 오늘 총한도는 ${duration(facts.requestedSeconds)}입니다.`;
  const overLimit = facts.spentSeconds > facts.totalLimitSeconds ? "이미 요청한 총한도를 넘었으며, 실제 수강 기록은 그대로 유지됩니다." : "";
  const summary = [
    `오늘 이미 기록된 수강 시간은 ${duration(facts.spentSeconds)}입니다.`, requested, overLimit,
    `앞으로 남은 가용 시간은 ${duration(facts.availableSeconds)}이고, 이 제안에서 오늘 새로 배정한 시간은 ${duration(facts.assignedSeconds)}입니다.`,
    facts.usualLimitPreserved ? "평소 공부 시간 한도는 유지됩니다." : "",
    "아직 확정되지 않은 제안입니다.",
  ].filter(Boolean).join(" ");
  return { ...facts, content: summary };
}
