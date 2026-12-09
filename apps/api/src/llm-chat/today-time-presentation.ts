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
};

export function todayTimeDisplayFacts(candidate: LearningPlanCandidate, date: string, request: TodayTime): TodayTimeDisplayFacts | undefined {
  const day = candidate.normalizedDays.find(day => day.date === date);
  const dailyUsage = candidate.progressSnapshot?.dailyUsage;
  if (!day || !Array.isArray(dailyUsage)) return;
  const spentSeconds = dailyUsage.find(entry => entry.studyDate === date)?.spentSeconds ?? 0;
  const assignedSeconds = candidate.assignments.reduce((sum, entry) => entry.date === date ? sum + entry.durationSeconds : sum, 0);
  return { date, mode: request.mode, requestedSeconds: request.seconds, spentSeconds, totalLimitSeconds: day.capacitySeconds,
    availableSeconds: Math.max(0, day.capacitySeconds - spentSeconds), assignedSeconds };
}

function duration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  const remainder = seconds % 60;
  return [hours && `${hours}시간`, minutes && `${minutes}분`, remainder && `${remainder}초`].filter(Boolean).join(" ") || "0분";
}

const durationMention = /(?:\d+(?:\.\d+)?|[영일이삼사오육칠팔구십백천한두세네다섯여덟아홉열스무스물서른반]+)\s*(?:시간|분|초)(?!의)/u;
const remainingTime = /(?:남은|추가로\s*쓰는|추가\s*가용)\s*(?:가용\s*)?(?:학습|공부)?\s*시간/u;
const todayMention = /오늘|당일|지금\s*부터|이미\s*(?:들|공부|수강)|앞으로\s*(?:더|남은)/u;
const timeAdjustment = /한도|총량|총\s*(?:\*\*\s*)?\S|수강|공부|학습량|학습\s*시간|배정|들을|들었|들은|더\s*(?:할|들|공부)|시간.*(?:남|조정|맞|반영)/u;

function keepOtherClauses(text: string) {
  // 줄, 종결부호, 접속어의 경계만 나눈다. 개념 설명이나 다른 날짜의 문장은 그대로 유지한다.
  return text.split(/(?<=\n)|(?<=[.!?。！？,，;])(?=\s)|(?=\s+(?:그리고|또한|다만|한편|별도로|참고로)\s)/u)
    .filter(clause => !(durationMention.test(clause) && (remainingTime.test(clause) || (todayMention.test(clause) && timeAdjustment.test(clause)))))
    .join("").trim();
}

export function presentTodayTime(content: string, facts: TodayTimeDisplayFacts) {
  const requested = facts.mode === "additional"
    ? `요청한 추가 시간은 ${duration(facts.requestedSeconds)}, 제안의 오늘 총한도는 ${duration(facts.totalLimitSeconds)}입니다.`
    : `요청한 오늘 총한도는 ${duration(facts.requestedSeconds)}입니다.`;
  const overLimit = facts.spentSeconds > facts.totalLimitSeconds ? "이미 요청한 총한도를 넘었으며, 실제 수강 기록은 그대로 유지됩니다." : "";
  const summary = [
    `오늘 이미 기록된 수강 시간은 ${duration(facts.spentSeconds)}입니다.`, requested, overLimit,
    `앞으로 남은 가용 시간은 ${duration(facts.availableSeconds)}이고, 이 제안에서 오늘 새로 배정한 시간은 ${duration(facts.assignedSeconds)}입니다.`,
    "아직 확정되지 않은 제안입니다.",
  ].filter(Boolean).join(" ");
  return { ...facts, content: [keepOtherClauses(content), summary].filter(Boolean).join("\n\n") };
}
