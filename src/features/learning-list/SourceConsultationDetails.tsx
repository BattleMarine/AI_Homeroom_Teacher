import { duration } from "../llm-chat/PlanPreview";
import type { ConsultationConditions, SourceChatConsultation } from "./source-chat";

const weekdays = ["", "월", "화", "수", "목", "금", "토", "일"];

export function restWeekdaysLabel(days: number[] | undefined) {
  return days?.length ? days.map(day => weekdays[day]).join("·") : "없음";
}

function Conditions({ conditions }: { conditions: Partial<ConsultationConditions> }) {
  return <><dl>
    {conditions.startDate && <><dt>시작일</dt><dd>{conditions.startDate}</dd></>}
    {conditions.deadlineDate && <><dt>마감일</dt><dd>{conditions.deadlineDate}</dd></>}
    {conditions.availableSecondsPerDay !== undefined && <><dt>평소 하루</dt><dd>{duration(conditions.availableSecondsPerDay)}</dd></>}
    {conditions.restWeekdays && <><dt>매주 쉬는 요일</dt><dd>{restWeekdaysLabel(conditions.restWeekdays)}</dd></>}
    {conditions.maxItemsPerDay !== undefined && <><dt>하루 최대 강의 수</dt><dd>{conditions.maxItemsPerDay}강 · 이어보기 포함</dd></>}
  </dl>
  {!!conditions.dateOverrides?.length && <details><summary>날짜별 시간 예외 {conditions.dateOverrides.length}건</summary>
    <ul>{conditions.dateOverrides.map(day => <li key={day.date}>{day.date} · {duration(day.totalSeconds)}</li>)}</ul>
  </details>}</>;
}

export function SourceConsultationDetails({ consultation, answer }: { consultation: Omit<SourceChatConsultation, "token">; answer: string }) {
  const { estimate, question, adopted, dateBasis } = consultation;
  return <>
    {question && !answer.includes(question) && <section className="pocket-card" aria-label="조건 확인">
      <h3>조건 확인</h3><p>{question}</p>
    </section>}
    {estimate?.kind === "estimated" && <section className="pocket-card" aria-label="공부 기간 견적">
      <h3>공부 기간 견적</h3>
      <dl>
        <dt>예상 완료일</dt><dd>{estimate.completionDate ?? "남은 수강 분량 없음"}</dd>
        <dt>예상 소요</dt><dd>학습일 {estimate.studyDayCount}일 · 전체 {estimate.calendarDayCount}일</dd>
        <dt>계산한 남은 분량</dt><dd>{duration(estimate.totalDurationSeconds)}</dd>
      </dl>
      <h4>견적에 사용한 조건</h4>
      <Conditions conditions={estimate.conditions} />
    </section>}
    {adopted && Object.keys(adopted).length > 0 && <section className="pocket-card" aria-label="상담 초안 조건">
      <h3>상담 초안 조건</h3>
      <p>계획 적용 전</p>
      <Conditions conditions={adopted} />
    </section>}
    {dateBasis && <p>기간 기준 {dateBasis.baseDate} · {dateBasis.mode === "after" ? `${dateBasis.days}일 뒤`
      : dateBasis.mode === "inclusive" ? `기준일 포함 ${dateBasis.days}일` : `${dateBasis.days}일 안에`} · 마감 {dateBasis.deadlineDate}</p>}
  </>;
}
