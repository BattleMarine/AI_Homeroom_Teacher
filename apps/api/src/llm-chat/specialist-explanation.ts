import { matches, type Schema } from "./learning-plan-tools.js";

// 자유 입력을 받지 않는다. 전문 모델은 서버가 정한 개념과 설명 방식만 받는다.
const concepts = {
  graph_traversal: "그래프 탐색(BFS와 DFS)",
  derivative: "미분계수와 접선의 기울기",
  conditional_probability: "조건부확률과 독립",
  reading_inference: "글의 명시적 근거와 추론",
} as const;
const approaches = { intuition: "직관과 짧은 예시", comparison: "차이와 적용 기준 비교" } as const;
export const specialistToolName = "request_specialist_explanation";
const parameters: Schema = { type: "object", additionalProperties: false, required: ["concept", "approach"], properties: {
  concept: { type: "string", enum: Object.keys(concepts) },
  approach: { type: "string", enum: Object.keys(approaches) },
} };
export const specialistTool = { type: "function" as const, function: {
  name: specialistToolName, parameters,
  description: "지원 개념: graph_traversal=그래프 BFS/DFS, derivative=미분계수, conditional_probability=조건부확률, reading_inference=글의 근거와 추론. "
    + "상세 이해나 복합 설명에 실질적 도움이 될 때 해당 개념의 짧은 설명 자료만 한 번 요청한다. intuition=직관·예시, comparison=차이·적용 비교. "
    + "일상, 알림, 시간·일정 조작, 불명확하거나 목록에 없는 개념에는 사용하지 않는다.",
} };

export function specialistMessages(input: unknown) {
  if (!matches(parameters, input)) return undefined;
  const { concept, approach } = input as { concept: keyof typeof concepts; approach: keyof typeof approaches };
  return [
    { role: "system", content: "한국어 학습 개념 설명만 짧게 작성하세요. 학습자의 정보나 학습 상태를 추측하지 말고 일정·진도·알림·도구 사용을 제안하거나 실행했다고 말하지 마세요." },
    { role: "user", content: `${concepts[concept]}: ${approaches[approach]}로 설명해 주세요.` },
  ];
}
