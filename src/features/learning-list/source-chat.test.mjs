import { test } from "node:test";
import assert from "node:assert/strict";
import { recentConsultationMessages, repeatsConsultationQuestion, selectableComparison } from "./source-chat.ts";

test("마감 확인의 중복만 합치고 다른 질문과 질문 없는 답변은 보존한다", () => {
  const question = "마감일을 언제로 할까요?";
  assert.equal(repeatsConsultationQuestion("언제까지 마치고 싶나요?", question), true);
  assert.equal(repeatsConsultationQuestion("마감일을 알려주세요.", question), true);
  assert.equal(repeatsConsultationQuestion("마감 전에 하루 몇 분 공부할까요?", question), false);
  assert.equal(repeatsConsultationQuestion("20분을 반영했어요.", question), false);
  assert.equal(repeatsConsultationQuestion(question, question), true);
});

test("상담 전송은 최근 완전한 문답과 새 발화를 한도 안에서 보낸다", () => {
  const history = Array.from({ length: 20 }, (_, index) => [
    { role: "user", content: `질문 ${index}` }, { role: "assistant", content: `답 ${index}` },
  ]).flat();
  const original = [...history, { role: "user", content: "새 질문" }];
  const limited = recentConsultationMessages(original);
  assert.equal(limited.length, 31);
  assert.equal(limited[0].content, "질문 5");
  assert.equal(limited.at(-1).content, "새 질문");
  assert.equal(original.length, 41);
  assert.deepEqual(recentConsultationMessages(original.slice(-3)), original.slice(-3));
  const large = [{ role: "user", content: "가".repeat(30000) }, { role: "assistant", content: "나".repeat(30000) }, { role: "user", content: "새 질문" }];
  assert.deepEqual(recentConsultationMessages(large), [large[2]]);
});

test("현재 비교에 서로 다른 두 견적의 선택 식별자가 모두 있어야 한다", () => {
  const estimate = { kind: "estimated" };
  const first = { estimate, optionId: "first" };
  const second = { estimate, optionId: "second" };
  const comparison = { id: "comparison", selectedOptionId: "second" };
  const consultation = { displayed: [first, second], comparison };
  assert.deepEqual(selectableComparison(consultation), { ...comparison, optionIds: ["first", "second"] });
  assert.equal(selectableComparison({ ...consultation, comparison: undefined }), null);
  assert.equal(selectableComparison({ ...consultation, displayed: [first] }), null);
  assert.equal(selectableComparison({ ...consultation, displayed: [first, first] }), null);
  assert.equal(selectableComparison({ ...consultation, displayed: [first, { estimate }] }), null);
  assert.equal(selectableComparison({ ...consultation, comparison: { ...comparison, selectedOptionId: "out-of-scope" } }), null);
});
