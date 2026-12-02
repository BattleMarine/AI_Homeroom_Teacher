import { StrictMode, useEffect, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { ebsiLink, readCatalog, readCourses, readHealth, type Catalog } from "./catalog";
import { ManualSources } from "./ManualSources";
import { StudyReminder } from "./StudyReminder";
import { MocaPreview, watchModule } from "./MocaPreview";
import { SourcePlans } from "../../src/features/learning-list/SourcePlans";
import type { Binding, UserSource } from "../../src/features/learning-list/types";
import { sourceApi } from "./source-api";
import { planChat, planRequest } from "./plan-api";
import { usePublicCatalogAccess } from "./usePublicCatalogAccess";
import { readTestVideoPosition, testVideoEnabled } from "./test-video";
import "../../src/features/llm-chat/llm-chat.css";
import "./style.css";

type Course = Awaited<ReturnType<typeof readCourses>>[number];
function Link({ value, label }: { value: string | null; label: string }) {
  const href = ebsiLink(value);
  if (value === null || value === "") return <span className="link-state">링크 정보 없음</span>;
  if (!href) return <span className="link-state" role="note">유효하지 않은 EBSi HTTPS 링크</span>;
  return <a href={href} target="_blank" rel="noopener noreferrer">{label}</a>;
}
export function StudyWorkspace() {
  const [boardHost, setBoardHost] = useState<HTMLDivElement | null>(null);
  const [binding, setBinding] = useState<Binding | null>(null);
  const [consult, setConsult] = useState<{source: UserSource} | null>(null);
  const [reuseSource, setReuseSource] = useState<{ source: UserSource; nonce: number } | null>(null);
  const [studentLocked, setStudentLocked] = useState(false);
  const [courses, setCourses] = useState<Course[]>([]);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [manualUrl, setManualUrl] = useState("");
  const [linkError, setLinkError] = useState("");
  const access = usePublicCatalogAccess(courses.map(course => course.id));
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function load() {
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    setBusy(true); setError("");
    try {
      await readHealth(controller.signal); const next = await readCourses(controller.signal);
      if (controller.signal.aborted) return;
      setCourses(next); setLoaded(true);
      if (selected && !next.some(course => course.id === selected)) { setSelected(""); setCatalog(null); }
    } catch (failure) { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "읽기에 실패했습니다."); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  async function detail(courseId: string) {
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    setSelected(courseId); setBusy(true); setError("");
    try { const next = await readCatalog(courseId, controller.signal); if (!controller.signal.aborted) setCatalog(next); }
    catch (failure) { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "읽기에 실패했습니다."); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  useEffect(() => { void load(); }, []);
  function openManual(event: FormEvent) {
    event.preventDefault();
    const url = ebsiLink(manualUrl);
    if (!url) { setLinkError("EBSi의 올바른 HTTPS 강좌·강의 링크를 입력해주세요."); return; }
    setLinkError(""); window.open(url, "_blank", "noopener,noreferrer");
  }
  return <div>
    <div ref={setBoardHost} />
    {!binding && <p>내 오늘 계획을 보려면 아래에서 학생을 연결하세요.</p>}
    <details><summary>학습 알림 설정</summary><StudyReminder /></details>
    <details><summary>강의 사이트 열기</summary>
    <a href="https://www.ebsi.co.kr/" target="_blank" rel="noopener noreferrer">EBSi 홈 열기</a>
    <form onSubmit={openManual}><label htmlFor="manual-link">EBSi 강좌·강의 링크 직접 입력</label>
      <input id="manual-link" type="url" value={manualUrl} onChange={event => { setManualUrl(event.target.value); setLinkError(""); }} required />
      <button type="submit">입력한 링크 열기</button>{linkError && <p role="alert">{linkError}</p>}</form>
    <p>현재 EBSi 홈과 검증된 공개 강좌 상세 링크만 열 수 있습니다. 이전 플레이어 링크, 강의 사이트 목록 가져오기와 자동 진도 감지는 지원하지 않습니다.</p>
    </details>
    <ManualSources onConsult={source => setConsult({source})} onBindingChange={next => { if (!next) { setReuseSource(null); setConsult(null); } setBinding(next); }}
      onReuseSource={source => setReuseSource(current => ({ source, nonce: (current?.nonce ?? 0) + 1 }))} studentLocked={studentLocked} />
    {binding && <SourcePlans key={binding.studentId} integration={{ binding, request: planRequest, sendChat: planChat,
      querySources: sourceApi.query, queryVersion: sourceApi.queryVersion, onLockChange: setStudentLocked, reuseSource, consult, boardHost, reminderCard:minutes=><StudyReminder key={minutes} minutes={minutes}/>,
      ...(testVideoEnabled ? { detectPosition: readTestVideoPosition } : {}) }} />}
    <details><summary>공개 강좌 둘러보기</summary><section aria-label="공개 강좌"><h2>공개 강좌</h2><button onClick={() => void load()} disabled={busy}>연결 및 강좌 다시 읽기</button>
      {busy && <p role="status">읽는 중입니다.</p>}{error && <p role="alert">{error} 이전에 읽은 내용은 유지됩니다.</p>}
      {loaded && courses.length === 0 && <p>공개 강좌가 없습니다.</p>}
      {courses.map(entry => <article key={entry.id}><h3>{entry.title}</h3>
        {access.entries[entry.id]?.status === "error" ? <span role="alert">링크 조회 실패 <button onClick={access.retry}>링크 다시 조회</button></span>
          : access.entries[entry.id]?.status === "ready" ? <Link value={access.entries[entry.id].value?.sourceUrl ?? null} label="강좌 페이지 열기" /> : <span>링크 확인 중</span>}{" "}
        <button disabled={busy} onClick={() => void detail(entry.id)}>강의 목록 읽기</button></article>)}
    </section>
    {catalog && <section aria-label="공개 강의"><h2>{catalog.course.title} 강의</h2>
      {catalog.course.id !== selected && <p>선택한 강좌를 읽지 못해 이전 결과를 표시합니다.</p>}
      {catalog.course.id === selected && access.entries[selected]?.status === "error" && <p role="alert">학습 링크를 불러오지 못했습니다. 계획과 수동 기록은 계속 사용할 수 있습니다. <button onClick={access.retry}>링크 다시 조회</button></p>}
      <button disabled={busy} onClick={() => void detail(selected)}>선택 강좌 다시 읽기</button>
      {catalog.lessons.length ? <ol>{catalog.lessons.map(entry => <li key={entry.id}>{entry.title} {catalog.course.id === selected && access.entries[selected]?.status === "ready"
        ? <Link value={access.entries[selected].value?.items.find(item => item.itemId === entry.id)?.url ?? access.entries[selected].value?.sourceUrl ?? null} label="강의 페이지 열기" />
        : <span>링크 정보 없음</span>}</li>)}</ol> : <p>공개된 강의가 없습니다.</p>}
    </section>}
    {!catalog && selected && !busy && <button onClick={() => void detail(selected)}>선택 강좌 다시 읽기</button>}</details>
  </div>;
}
function Panel() {
  const [moduleId,setModuleId]=useState<number|null|undefined>(undefined);
  const [outlineFor,setOutlineFor]=useState<number|null>(null);
  const activeModule=useRef<number|null|undefined>(undefined);
  useEffect(()=>watchModule(id=>{
    if(id===activeModule.current)return;
    activeModule.current=id;setModuleId(id);setOutlineFor(null);
  }),[]);
  const moca=typeof moduleId==="number";
  const outline=moca && outlineFor===moduleId;
  return <main><header><h1>AI 담임 · 오늘 학습</h1></header>
    {moca && <nav aria-label="패널 화면">
      <button aria-pressed={!outline} onClick={() => setOutlineFor(null)}>오늘 보드·담임 채팅</button>
      <button aria-pressed={outline} onClick={() => setOutlineFor(moduleId)}>MOCA 목차 보기</button>
    </nav>}
    {moca && <div hidden={!outline}><MocaPreview key={moduleId} /></div>}
    <div hidden={outline}><StudyWorkspace /></div>
  </main>;
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<StrictMode><Panel /></StrictMode>);
