import { useEffect, useRef, useState } from "react";
import { useLlmChat } from "../llm-chat/useLlmChat";
import { LlmChatPanel } from "../llm-chat/LlmChat";
import { PlanView, duration } from "../llm-chat/PlanPreview";
import { chatRequest, type LearningAssignment } from "../llm-chat/llm-chat.api";
import { useSourceAccess, type AccessTarget } from "../learning-list/useSourceAccess";
import "./homeroom.css";

const subject = (code: string) => ({ math: "수학", korean: "국어", english: "영어" }[code] ?? code);

export function Homeroom() {
  const model = useLlmChat();
  const [page, setPage] = useState(window.location.hash === "#chat" ? "chat" : "journey");
  const [modal, setModal] = useState<"plan" | LearningAssignment | null>(null);
  const [recordItemKey, setRecordItemKey] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const view = model.plan?.learningView;
  const conditions = model.plan?.version.candidate.conditions;
  const today = view?.today;
  const items = view?.items ?? [];
  const completed = items.filter(item => item.completed).length;
  const courses = model.plan?.version.candidate.catalogSnapshot ?? [];
  const targets: AccessTarget[] = courses.map(({ catalog }) => ({ kind: "catalog", courseId: catalog.course.id, itemIds: catalog.lessons.map(lesson => lesson.id) }));
  const access = useSourceAccess(model.binding, targets, chatRequest);
  useEffect(() => {
    const change = () => setPage(window.location.hash === "#chat" ? "chat" : "journey");
    window.addEventListener("hashchange", change);
    return () => window.removeEventListener("hashchange", change);
  }, []);
  useEffect(() => { if (modal) dialog.current?.showModal(); else dialog.current?.close(); }, [modal]);
  const chat = (draft?: string) => { if (draft) model.setDraft(draft); window.location.hash = "chat"; setPage("chat"); };
  const selectedTarget = typeof modal === "object" && modal
    ? targets.find(entry => entry.kind === "catalog" && entry.courseId === modal.courseId) : undefined;
  const lessonLink = selectedTarget && typeof modal === "object" && modal ? access.link(selectedTarget, modal.lessonId) : null;
  const lesson = (entry: LearningAssignment, index: number) => <button key={entry.segmentKey}
    className={"hr-lesson " + (index === 0 ? "featured" : "")} onClick={() => setModal(entry)}>
    <span className="hr-kicker">{entry.completed ? "예정 구간 완료" : "오늘의 강의"} · {subject(entry.subjectCode)}</span>
    <strong>{entry.lessonTitle ?? "강의 제목 정보 없음"}</strong><span>{entry.courseTitle ?? "강좌 정보 없음"}</span>
    <span className="hr-lesson-bottom">예정 {duration(entry.durationSeconds)} · {duration(entry.startOffsetSeconds)}부터 <b>강의 열기 ↗</b></span>
  </button>;
  return <div className="homeroom">
    <header className="hr-header"><a className="hr-brand" href="#journey"><span>o.</span> 온도 <small>나의 속도로, 꾸준히.</small></a>
      <nav aria-label="주요 화면"><a href="#journey" aria-current={page === "journey" ? "page" : undefined}>학습 여정</a>
        <a href="#chat" aria-current={page === "chat" ? "page" : undefined}>담임과 대화</a></nav><span className="hr-profile">나</span></header>
    <div className="hr-account"><label htmlFor="hr-student">학습할 학생</label>
      <select id="hr-student" value={model.studentId} disabled={!!model.busy || model.loadingSetup || !!model.recordAttempt}
        onChange={event => { setModal(null); setRecordItemKey(""); void model.selectStudent(event.target.value); }}>
        <option value="">학생을 선택해주세요</option>{model.students.map(student => <option key={student.studentId} value={student.studentId}>{student.studentId}</option>)}
      </select><button disabled={!!model.busy || model.loadingSetup} onClick={() => void model.loadSetup()}>연결 상태 새로고침</button>
      {model.binding && !model.planFormatUnsupported && <button disabled={!!model.busy} onClick={() => void model.refreshPlan()}>계획 다시 조회</button>}
      {model.studentId && (!model.binding || model.bindingError) && <button disabled={!!model.busy} onClick={() => void model.reconnectStudent()}>학생 다시 연결</button>}
      <small>인증 없는 로컬 개발용 · 개인정보를 입력하지 마세요</small></div>
    {model.planFormatUnsupported ? <p className="hr-alert" role="alert">{model.planError} <a href="/?view=lists">직접 목록 계획에서 열기</a></p>
      : (model.setupError || model.planError || model.error) && <p className="hr-alert" role="alert">{model.setupError || model.planError || model.error} 마지막 정상 상태는 유지됩니다.</p>}
    {model.busy && <p className="hr-status" role="status">{model.busy === "send" ? "담임이 요청을 확인하고 있어요…" : "서버와 학습 상태를 확인하고 있어요…"}</p>}
    {model.recordAttempt && <p className="hr-alert">결과 확인이 필요한 학습 기록이 있습니다. <button onClick={() => chat()}>대화 화면에서 기록 확인</button></p>}
    {access.hasError && <p className="hr-alert">일부 학습 링크를 불러오지 못했습니다. 계획과 수동 기록은 계속 사용할 수 있습니다. <button onClick={access.retry}>링크 다시 조회</button></p>}
    {!model.planFormatUnsupported && (page === "journey" ? <main className="hr-board">
      <section className="hr-greeting"><div><span className="hr-kicker">MY LEARNING JOURNEY {view && `· ${view.todayDate}`}</span>
        <h1>조금씩, 나의 속도로.<br />오늘의 배움을 시작해요.</h1><p>{conditions ? `${conditions.deadlineDate}까지, 나에게 맞는 학습 여정` : "담임과 이야기하며 나에게 맞는 학습 여정을 만들어보세요."}</p></div>
        {view && <div className="hr-progress"><strong>{completed}<small> / {items.length}</small></strong><span>실제 완료 강의</span><progress value={completed} max={items.length || 1} /></div>}</section>
      <div className="hr-grid"><aside className="hr-route"><span className="hr-kicker">함께 배우는 과목</span>
        {courses.map(entry => <div className="hr-course" key={entry.catalog.course.id}><i /><strong>{subject(entry.subjectCode)}</strong><p>{entry.catalog.course.title}</p></div>)}
        {!courses.length && <p>아직 등록된 계획이 없어요.</p>}<button onClick={() => setModal("plan")} disabled={!model.plan}>전체 계획 보기 ↗</button></aside>
        <section className="hr-today"><div className="hr-section-title"><h2>오늘의 학습</h2><span>{today ? `예정 ${duration(today.scheduledSeconds)}` : "서버 계획 기준"}</span>
          <button disabled={!model.plan} onClick={() => setModal("plan")}>전체 일정 ↗</button></div>
          {today?.assignments.map(lesson)}
          {!today?.assignments.length && <div className="hr-empty"><span>◌</span><h2>{!model.binding ? "먼저 학생을 선택해주세요" : !model.planLoaded ? "학습 계획을 확인해주세요" : !view ? "첫 계획을 함께 만들어볼까요?" : "오늘 배정된 강의가 없어요"}</h2>
            <p>{view ? "전체 일정을 확인하거나 담임에게 일정 조정을 요청할 수 있어요." : "수강할 과목, 기한, 하루 공부할 시간을 담임에게 알려주세요."}</p>
            <button className="hr-primary" onClick={() => chat()}>담임과 계획 이야기하기 →</button></div>}
        </section>
        <aside className="hr-coach"><div className="hr-coach-icon">o.</div><span className="hr-kicker">언제나 곁에, AI 담임</span><h2>계획은 유연하게,<br />배움은 꾸준하게.</h2><p>시간이 부족하거나 다른 과목을 듣고 싶다면, 편하게 이야기해주세요.</p>
          <button className="hr-primary" onClick={() => chat()}>담임과 대화하기 →</button>
          <button onClick={() => chat("오늘 학습 시간을 줄이고 싶어. 현재 계획을 확인하고 조정 방법을 알려줘.")}>오늘은 시간이 부족해요</button>
          {today && <dl><dt>오늘 총한도</dt><dd>{duration(today.totalSeconds)}</dd><dt>실제 학습 시간</dt><dd>{duration(today.spentSeconds)}</dd><dt>남은 가용 시간</dt><dd>{duration(today.remainingSeconds)}</dd></dl>}
        </aside></div>
    </main> : <div className="hr-chat-layout"><aside className="hr-chat-nav"><span className="hr-kicker">나의 학습 공간</span><a href="#journey">← 학습 여정으로</a>
      <button disabled={!model.plan} onClick={() => setModal("plan")}>전체 학습 계획 ↗</button><p>대화로 조율하고,<br />확인한 뒤 적용해요.</p></aside>
      <div className="hr-chat-content"><LlmChatPanel model={model} compact recordItemKey={recordItemKey} /></div>
      <aside className="hr-chat-today"><span className="hr-kicker">오늘의 학습</span>{today?.assignments.map((entry, index) => lesson(entry, index + 1))}
        {!today?.assignments.length && <p>오늘 예정된 강의가 없습니다.</p>}<p>계획 변경은 제안을 확인한 뒤에만 저장됩니다.</p></aside></div>)}
    <footer className="hr-footer">온도 · 계획은 나에게 맞추고, 배움은 나의 속도로.<span>대화는 화면 내 이동 시 유지되며 새로고침하면 초기화됩니다.</span></footer>
    <dialog className="hr-dialog" ref={dialog} onCancel={() => setModal(null)} onClose={() => setModal(null)} aria-labelledby="hr-dialog-title">
      <header><h2 id="hr-dialog-title">{modal === "plan" ? "나의 전체 학습 계획" : modal?.lessonTitle ?? "강의 안내"}</h2><button aria-label="팝업 닫기" onClick={() => setModal(null)}>닫기 ×</button></header>
      {modal === "plan" ? <PlanView plan={model.plan} /> : modal && <><span className="hr-kicker">{subject(modal.subjectCode)}</span><p>{modal.courseTitle}</p>
        <div className="hr-video-placeholder"><span>▶</span><h3>강의는 제공 사이트에서 수강해요</h3><p>예정 구간: {duration(modal.startOffsetSeconds)} ~ {duration(modal.endOffsetSeconds)}</p>
          {lessonLink ? <a className="hr-primary" href={lessonLink} target="_blank" rel="noopener noreferrer">학습 페이지 열기 ↗</a> : <p>현재 이용할 수 있는 학습 링크가 없습니다. 수동 기록은 계속할 수 있습니다.</p>}</div>
        <p>외부 영상의 시청 시간은 자동으로 추적되지 않습니다. 실제 시청한 위치와 사용 시간을 직접 기록해주세요.</p>
        <button className="hr-primary" onClick={() => { setRecordItemKey(modal.itemKey); setModal(null); chat(); window.setTimeout(() => document.querySelector(".hr-chat-content .llm-record-panel")?.scrollIntoView({ behavior: "smooth" }), 100); }}>진도·완료·피드백 기록하기 →</button></>}
    </dialog>
  </div>;
}
