import assert from "node:assert/strict";
import test from "node:test";
import { consultationDateRanges, consultationDateValues, consultationDeadlineEvidence, consultationDeadlineReply,
  consultationDurationValues, explicitConsultationDeadlines, protectCalendarDateSpans, supportsConsultationDeadline,
  supportsConsultationTime } from "../src/llm-chat/create-plan-evidence.js";

test("달력 날짜는 보호하고 단독 상대 기간은 보호하지 않는다", () => {
  const text = "12월 31일 안에, 31일 안에, 15일 뒤인 23일까지";
  const protectedText = protectCalendarDateSpans(text);
  assert.equal(protectedText.length, text.length);
  assert.equal(protectedText, " ".repeat("12월 31일".length) + " 안에, 31일 안에, 15일 뒤인 23일까지");
  assert.equal(protectCalendarDateSpans("2026-12-31, 26년 12월 31일"), "          , ".concat(" ".repeat("26년 12월 31일".length)));
});

test("기한에 근거한 유효한 달력 날짜만 정규화한다", () => {
  const today = "2026-12-08";
  assert.deepEqual(explicitConsultationDeadlines("주말을 제외하고 12월 31일 안에 끝내고 싶어.", today), ["2026-12-31"]);
  assert.deepEqual(explicitConsultationDeadlines("12월 31", today, true), ["2026-12-31"]);
  assert.deepEqual(explicitConsultationDeadlines("26년 12월 31일.", today, true), ["2026-12-31"]);
  assert.deepEqual(explicitConsultationDeadlines("12월 31일 말고 12월 30일까지", today), ["2026-12-30"]);
  assert.deepEqual(explicitConsultationDeadlines("2월 30일까지", today), []);
  assert.deepEqual(explicitConsultationDeadlines("12월 31일에 알림만 줘", today, true), []);
  assert.equal(supportsConsultationDeadline("2027-01-08", "31일 안에", today), true);
  assert.deepEqual(consultationDateValues("15일 뒤인 23일까지", today), ["2026-12-23"]);
});

test("서울 상대 연도의 날짜와 주 생략 요일을 실제 달력으로 해석한다", () => {
  const today = "2026-12-08";
  assert.deepEqual(explicitConsultationDeadlines("내년 첫날까지 짜줘. 새해 첫날은 쉴게", today), ["2027-01-01"]);
  assert.deepEqual(consultationDateValues("내후년 2월 말부터 내후년 2월 29일까지", today),
    ["2028-02-29", "2028-02-29"]);
  assert.deepEqual(consultationDateValues("다음 월요일부터 시작해서 이번 금요일까지", today),
    ["2026-12-14", "2026-12-11"]);
  assert.deepEqual(explicitConsultationDeadlines("다음 월요일부터 시작해서 이번 금요일까지", today), ["2026-12-11"]);
  assert.deepEqual(explicitConsultationDeadlines("오늘 안에 전부 듣고 싶어", today), [today]);
  assert.deepEqual(explicitConsultationDeadlines("1일 안에 전부 듣고 싶어", today), []);
  assert.equal(supportsConsultationDeadline("2026-12-09", "1일 안에 전부 듣고 싶어", today), true);
});

test("무효·과거 마감일의 기준 연월을 질문에만 넘겨 날짜를 정정한다", () => {
  const today = "2026-12-08";
  assert.deepEqual(consultationDeadlineEvidence("2월 30일까지 가능해?", today),
    [{ date: "2026-02-30", status: "invalid", baseMonth: "2026-02" }]);
  assert.deepEqual(consultationDeadlineEvidence("12월 7일까지 끝내고 싶어", today),
    [{ date: "2026-12-07", status: "past", baseMonth: "2026-12" }]);
  assert.deepEqual(consultationDeadlineReply("그럼 내년 2월 28일", today, "2026-02"),
    [{ date: "2027-02-28", status: "valid", baseMonth: "2027-02" }]);
  assert.deepEqual(consultationDeadlineReply("아 맞다 17일이야", today, "2027-02"),
    [{ date: "2027-02-17", status: "valid", baseMonth: "2027-02" }]);
  assert.deepEqual(consultationDeadlineReply("아 맞다 17일이야", today), []);
  assert.deepEqual(consultationDeadlineReply("17일까지 알림을 맞춰줘", today, "2027-02"), []);
  assert.deepEqual(consultationDeadlineReply("17일로 할까요?", today, "2027-02"), []);
  assert.deepEqual(consultationDeadlineEvidence("아 맞다 17일이야", today, false, "2027-02"), []);
  assert.deepEqual(explicitConsultationDeadlines("1월 20일 말고 17일까지", today, true, "2027-02"), ["2026-01-17"]);
});

test("같은 달의 정정은 신뢰된 연월에 결속하고 명시한 월을 우선한다", () => {
  const today = "2026-12-08";
  const correction = "날짜를 잘못 봤다. 같은 달 18일로 해 줘.";
  assert.deepEqual(consultationDeadlineReply(correction, today, "2026-12"),
    [{ date: "2026-12-18", status: "valid", baseMonth: "2026-12" }]);
  assert.equal(supportsConsultationDeadline("2026-12-18", correction, today, true, "2026-12"), true);
  assert.deepEqual(consultationDeadlineReply("제가 기한을 잘못 적었어요. 그 달의 15일로 잡아 주세요.", today, "2027-02"),
    [{ date: "2027-02-15", status: "valid", baseMonth: "2027-02" }]);
  assert.deepEqual(consultationDeadlineReply("그달이 아니라 내년 1월 19일로 정해 줘.", today, "2027-02"),
    [{ date: "2027-01-19", status: "valid", baseMonth: "2027-01" }]);
  assert.deepEqual(explicitConsultationDeadlines("그달 18일 안에 끝내고 싶어", today, true, "2027-02"), ["2027-02-18"]);
  assert.equal(protectCalendarDateSpans("그달 18일 안에"), "그달     안에");
  assert.deepEqual(consultationDeadlineReply(correction, today), []);
  assert.deepEqual(consultationDeadlineReply(correction, today, "2027-13"), []);
  assert.deepEqual(consultationDeadlineEvidence("그달 18일까지", today, false, "2027-02"), []);
  assert.deepEqual(consultationDeadlineEvidence("다른 달 18일까지", today, true, "2027-02"), []);
  assert.deepEqual(consultationDeadlineReply("그 달 18일까지 알림을 맞춰줘", today, "2027-02"), []);
});

test("요일 한정과 날짜 범위의 근거를 구분한다", () => {
  const today = "2026-12-08";
  assert.deepEqual(consultationDateRanges("이번 주는 하루도 못 들어.", today),
    [{ startDate: "2026-12-07", endDate: "2026-12-13" }]);
  assert.deepEqual(consultationDateRanges("다음 주 월요일까지", today), []);
  assert.deepEqual(consultationDateRanges("다음 주말에는 못 들어", today), []);
  assert.deepEqual(consultationDateRanges("이번 주중에는 공부할래", today), []);
  assert.deepEqual(consultationDateRanges("내년 1월 3일부터 9일까지", today),
    [{ startDate: "2027-01-03", endDate: "2027-01-09" }]);
  assert.deepEqual(consultationDateRanges("12월 12일에서 12월 9일까지", today), []);
});

test("음수로 말한 시간과 알림 시간은 평소 총시간의 근거가 아니다", () => {
  for (const phrase of ["하루 -20분", "하루 −20분", "하루 마이너스 20분", "하루 집중하기 20분 뒤에 알려줘"]) {
    assert.deepEqual(consultationDurationValues(phrase), []);
    assert.equal(supportsConsultationTime(1200, phrase), false);
  }
  assert.equal(supportsConsultationTime(1200, "하루 20분씩 공부할래"), true);
});
