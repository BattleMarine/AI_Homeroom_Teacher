import { duration } from "../llm-chat/PlanPreview";
import type { ConsultationConditions, SourceChatConsultation } from "./source-chat";
import { repeatsConsultationQuestion, selectableComparison } from "./source-chat";

const weekdays = ["", "월", "화", "수", "목", "금", "토", "일"];

export function restWeekdaysLabel(days: number[] | undefined) {
  return days?.length ? days.map(day => weekdays[day]).join("·") : "없음";
}

function Conditions({ conditions }: { conditions: Partial<ConsultationConditions> }) {
  return <><dl className="consultation-chips">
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

export function SourceConsultationDetails({ consultation, answer, compact = false, onSelectOption, selectionDisabled }: {
  consultation: SourceChatConsultation; answer: string; compact?: boolean; onSelectOption?: (optionId: string) => void; selectionDisabled?: boolean;
}) {
  const { question, dateBasis } = consultation;
  const estimates = consultation.displayed ?? [];
  const adopted = consultation.conditions;
  const comparison = onSelectOption ? selectableComparison(consultation) : null;
  const summary = [
    "상담 조건",
    adopted?.availableSecondsPerDay === undefined ? "" : "하루 " + duration(adopted.availableSecondsPerDay),
    adopted?.deadlineDate ? "마감 " + adopted.deadlineDate : "",
  ].filter(Boolean).join(" · ");
  const details = adopted && Object.keys(adopted).length > 0 && <>
    <p>계획 적용 전</p>
    <Conditions conditions={adopted} />
    {dateBasis && <p>기간 기준 {dateBasis.baseDate} · {dateBasis.mode === "after" ? `${dateBasis.days}일 뒤`
      : dateBasis.mode === "inclusive" ? `기준일 포함 ${dateBasis.days}일` : `${dateBasis.days}일 안에`} · 마감 {dateBasis.deadlineDate}</p>}
  </>;
  return <>
    {question && !repeatsConsultationQuestion(answer, question) && <section className="pocket-card" aria-label="조건 확인">
      <h3>조건 확인</h3><p>{question}</p>
    </section>}
    {comparison && <p>안을 고르면 상담 조건에 반영돼요. 계획을 적용하려면 변경안을 따로 확정해주세요.</p>}
    {estimates.map(({ estimate, dateBasis: basis }, index) => <section key={index} className="pocket-card" aria-label="공부 기간 견적">
      <h3>공부 기간 견적{estimates.length > 1 ? ` · ${index + 1}번 안` : ""}</h3>
      <dl>
        <dt>예상 완료일</dt><dd>{estimate.completionDate ?? "남은 수강 분량 없음"}</dd>
        <dt>예상 소요</dt><dd>학습일 {estimate.studyDayCount}일 · 전체 {estimate.calendarDayCount}일</dd>
        <dt>계산한 남은 분량</dt><dd>{duration(estimate.totalDurationSeconds)}</dd>
      </dl>
      <h4>견적에 사용한 조건</h4>
      <Conditions conditions={estimate.conditions} />
      {basis && <p>기간 기준 {basis.baseDate} · {basis.mode === "after" ? `${basis.days}일 뒤`
        : basis.mode === "inclusive" ? `기준일 포함 ${basis.days}일` : `${basis.days}일 안에`} · 마감 {basis.deadlineDate}</p>}
      {comparison && <div>
        <button type="button" aria-pressed={comparison.selectedOptionId === comparison.optionIds[index]}
          disabled={selectionDisabled || comparison.selectedOptionId === comparison.optionIds[index]}
          onClick={() => onSelectOption?.(comparison.optionIds[index])}>{index === 0 ? "첫 번째 안 선택" : "두 번째 안 선택"}</button>
        {comparison.selectedOptionId === comparison.optionIds[index] && <p>선택한 안</p>}
      </div>}
    </section>)}
    {details && (compact ? <details className="pocket-card" aria-label="상담 초안 조건">
      <summary>{summary}</summary>{details}
    </details> : <section className="pocket-card" aria-label="상담 초안 조건">
      <h3>상담 초안 조건</h3>{details}
    </section>)}
  </>;
}
