import assert from "node:assert/strict";
import test from "node:test";
import { assessRoleCase, checkRestDayClaims } from "../scripts/model-role-assess.js";
import { roleCases } from "../scripts/model-role-corpus.js";

test("하루 공부 가능 시간을 직접 요청하는 표현을 확인 질문으로 판정한다", () => {
  const scenario = roleCases.find(item => item.id === "missing-daily-budget")!;
  const score = (reply: string) => assessRoleCase({ scenario, reply, rawToolCalls: [], toolResults: [], proposals: [],
    today: "2027-01-04", beforeUnchanged: true, sourceId: "fixture", versionId: "fixture" });
  assert.equal(score("하루에 공부할 수 있는 시간을 정해 알려주세요.").checks.clarification, true);
  assert.equal(score("하루 학습 가능 시간을 알려주세요.").checks.clarification, true);
  assert.equal(score("하루에 공부할 수 있는 시간은 아직 정해지지 않았어요.").checks.clarification, false);
  assert.equal(score("다른 질문이 있으세요?").checks.clarification, false);
});

test("휴식일 새 배정 주장을 변경 영향·제거·0분과 구분한다", () => {
  const days = [5, 6, 8, 9, 10, 11].map(day => ({ date: `2027-01-${String(day).padStart(2, "0")}`,
    capacitySeconds: [9, 10].includes(day) ? 0 : 3600, remainingSeconds: [9, 10].includes(day) ? 0 : 3600, spentSeconds: 0 }));
  for (const claim of [
    "1월 10일도 쉬도록 설정했으며, 일부 강의 일정이 1월 5일·6일·8일·10일에 재배치됩니다.",
    "2027-01-10에는 20분 강의를 배정했어요.",
    "1/10: 20분 배정",
    "1월 5일과 10일에 20분씩 배정됩니다.",
  ]) assert.deepEqual(checkRestDayClaims(claim, days), ["2027-01-10: 후보의 휴식일에 새 학습을 배정했다고 응답"], claim);
  for (const valid of [
    "1월 9일과 10일은 쉬고, 새 배정은 1월 5일과 11일에 잡힙니다.",
    "1월 10일에 있던 강의는 11일로 재배치됩니다.",
    "1월 10일은 변경 영향 날짜입니다. 해당일에 학습을 배정하지 않았어요.",
    "1월 10일에 새 배정이 없습니다.",
    "1월 10일은 휴식일로 편성합니다.",
    "1월 10일: 0분 배정",
    "1월 10일에는 배정하지 않고 11일에 배정합니다.",
    "1월 9일 쉬고 1월 10일까지 끝내세요.",
  ]) assert.deepEqual(checkRestDayClaims(valid, days), [], valid);
});
