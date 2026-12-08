import { StrictMode, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { ebsiLink, readCatalog, readCourses, readHealth, type Catalog } from "./catalog";
import { ManualSources } from "./ManualSources";
import { StudyReminder } from "./StudyReminder";
import { SourcePlans } from "../../src/features/learning-list/SourcePlans";
import type { Binding, RestoredDuplicate, UserSource } from "../../src/features/learning-list/types";
import { sourceApi } from "./source-api";
import { planChat, planRequest } from "./plan-api";
import { usePublicCatalogAccess } from "./usePublicCatalogAccess";
import { readTestVideoPosition, testVideoEnabled } from "./test-video";
import { chatDraftStore } from "./chat-draft";
import { PocketSources } from "./PocketSources";
import { PocketOutline, type SelectedLecture } from "./PocketOutline";
import { PocketSelectedPlan } from "./PocketSelectedPlan";
import "../../src/features/llm-chat/llm-chat.css";
import "./style.css";
import "./pocket.css";

type Course = Awaited<ReturnType<typeof readCourses>>[number];
function Link({ value, label }: { value: string | null; label: string }) {
  const href = ebsiLink(value);
  if (value === null || value === "") return <span className="link-state">링크 정보 없음</span>;
  if (!href) return <span className="link-state" role="note">유효하지 않은 EBSi HTTPS 링크</span>;
  return <a href={href} target="_blank" rel="noopener noreferrer">{label}</a>;
}
type PocketControls = { screen: "board" | "chat" | "sources" | "outline" | "record"; setScreen: (screen: "board" | "chat" | "sources" | "outline" | "record") => void; fold: () => void; setRemaining: (count: number | null) => void };
export function StudyWorkspace({ onDraftFlushChange, pocket }: { onDraftFlushChange?: (flush: (() => Promise<void>) | null) => void; pocket?: PocketControls } = {}) {
  const [boardHost, setBoardHost] = useState<HTMLDivElement | null>(null);
  const [binding, setBinding] = useState<Binding | null>(null);
  useEffect(() => { if (!binding) pocket?.setRemaining(null); }, [binding?.studentId]);
  const keepDraft = !!onDraftFlushChange && location.protocol === "chrome-extension:";
  const draftStore = useMemo(() => keepDraft && binding ? chatDraftStore(binding.studentId) : undefined, [keepDraft, binding?.studentId]);
  const [consult, setConsult] = useState<{source: UserSource} | null>(null);
  const [hiddenSourceId, setHiddenSourceId] = useState<string | null>(null);
  const [restoredDuplicate, setRestoredDuplicate] = useState<RestoredDuplicate | null>(null);
  const [reuseSource, setReuseSource] = useState<{ source: UserSource; nonce: number } | null>(null);
  const [studentLocked, setStudentLocked] = useState(false);
  const [sourceLocked, setSourceLocked] = useState(false);
  const [selectionLocked, setSelectionLocked] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState<SelectedLecture[] | null>(null);
  useEffect(() => { if (!selectedPlan) return; requestAnimationFrame(() => {
    const body = document.querySelector<HTMLElement>(".pocket-body"); if (body) body.scrollTop = 0;
    document.querySelector<HTMLElement>('[aria-label="선택 강의 계획 준비"]')?.focus();
  }); }, [selectedPlan]);
  const [inputRequest, setInputRequest] = useState(0);
  const [outlineEditing, setOutlineEditing] = useState(false);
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
  useEffect(() => { if (!pocket) void load(); }, []);
  function openManual(event: FormEvent) {
    event.preventDefault();
    const url = ebsiLink(manualUrl);
    if (!url) { setLinkError("EBSi의 올바른 HTTPS 강좌·강의 링크를 입력해주세요."); return; }
    setLinkError(""); window.open(url, "_blank", "noopener,noreferrer");
  }
  function onRestored(receipt: RestoredDuplicate) {
    if (receipt.source.ownerStudentId !== binding?.studentId) return;
    setHiddenSourceId(current => current === receipt.source.sourceId ? null : current);
    setRestoredDuplicate(receipt);
  }
  if (pocket) return <div className="pocket-workspace">
    <div className="student-card"><ManualSources connectionOnly keepChatDraft={keepDraft} onConsult={() => {}} onBindingChange={next => { if (next?.studentId !== binding?.studentId || !next) { setConsult(null); setReuseSource(null); setSelectedPlan(null); setHiddenSourceId(null); setRestoredDuplicate(null); } setBinding(next); }} studentLocked={studentLocked || sourceLocked || selectionLocked} /></div>
    {!binding && <section className="screen" aria-label={pocket.screen === "chat" ? "담임과 대화" : "오늘 학습 보드"}><div className="pocket-card"><h2>{pocket.screen === "chat" ? "담임과 대화" : "오늘의 학습"}</h2><p>학생을 연결하면 오늘 학습과 담임 대화를 이용할 수 있어요.</p></div></section>}
    {binding && <SourcePlans key={binding.studentId} integration={{ binding, request: planRequest, sendChat: planChat,
      querySources: sourceApi.query, queryVersion: sourceApi.queryVersion, hideSource: sourceApi.hide, hiddenSourceId, sourceListBusy: sourceLocked, restoredDuplicate,
      onLockChange: setStudentLocked, consult, pocket, chatDraftStore: draftStore, onDraftFlushChange, reminderCard: minutes => <StudyReminder key={minutes} minutes={minutes} />,
      ...(testVideoEnabled ? { detectPosition: readTestVideoPosition } : {}) }} />}
    <div hidden={pocket.screen !== "outline" || !!selectedPlan}><PocketOutline canPlan={!!binding && !sourceLocked && !selectionLocked && !selectedPlan} canInput={!selectionLocked && !selectedPlan} onPlan={rows => { setOutlineEditing(false); setSelectedPlan(rows); }} onInput={() => { setOutlineEditing(true); setInputRequest(value => value + 1); }} /></div>
    {binding && selectedPlan && <div hidden={pocket.screen !== "outline"}><PocketSelectedPlan key={binding.studentId} binding={binding} rows={selectedPlan} onLockChange={setSelectionLocked} onCancel={() => setSelectedPlan(null)} onRestored={onRestored} onAttach={source => { setConsult({ source }); pocket.setScreen("chat"); }} /></div>}
    {binding && <div hidden={pocket.screen !== "sources" && !(pocket.screen === "outline" && outlineEditing)}><PocketSources key={binding.studentId} binding={binding} inputRequest={inputRequest}
      onLockChange={setSourceLocked} mutationsBlocked={studentLocked || selectionLocked} restoredDuplicate={restoredDuplicate} onRestored={onRestored}
      onHidden={sourceId => { setHiddenSourceId(sourceId); setConsult(current => current?.source.sourceId === sourceId ? null : current); }}
      onAttach={source => { setConsult({ source }); pocket.setScreen("chat"); }} /></div>}
  </div>;
  return <div>
    <div ref={setBoardHost} />
    {!binding && <p>내 오늘 계획을 보려면 아래에서 학생을 연결하세요.</p>}
    <div>
    <details><summary>학습 알림 설정</summary><StudyReminder /></details>
    <details><summary>강의 사이트 열기</summary>
    <a href="https://www.ebsi.co.kr/" target="_blank" rel="noopener noreferrer">EBSi 홈 열기</a>
    <form onSubmit={openManual}><label htmlFor="manual-link">EBSi 강좌·강의 링크 직접 입력</label>
      <input id="manual-link" type="url" value={manualUrl} onChange={event => { setManualUrl(event.target.value); setLinkError(""); }} required />
      <button type="submit">입력한 링크 열기</button>{linkError && <p role="alert">{linkError}</p>}</form>
    <p>현재 EBSi 홈과 검증된 공개 강좌 상세 링크만 열 수 있습니다. 이전 플레이어 링크, 강의 사이트 목록 가져오기와 자동 진도 감지는 지원하지 않습니다.</p>
    </details>
    <ManualSources keepChatDraft={keepDraft} onConsult={source => setConsult({source})} onRestored={onRestored} onBindingChange={next => { if (!next || next.studentId !== binding?.studentId) { setReuseSource(null); setConsult(null); setRestoredDuplicate(null); } setBinding(next); }}
      onReuseSource={source => setReuseSource(current => ({ source, nonce: (current?.nonce ?? 0) + 1 }))} studentLocked={studentLocked} />
    </div>
    {binding && <SourcePlans key={binding.studentId} integration={{ binding, request: planRequest, sendChat: planChat,
      querySources: sourceApi.query, queryVersion: sourceApi.queryVersion, hideSource: sourceApi.hide, onLockChange: setStudentLocked, reuseSource, consult, boardHost, restoredDuplicate, chatDraftStore: draftStore, onDraftFlushChange, reminderCard:minutes=><StudyReminder key={minutes} minutes={minutes}/>,
      ...(testVideoEnabled ? { detectPosition: readTestVideoPosition } : {}) }} />}
    <div>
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
    {!catalog && selected && !busy && <button onClick={() => void detail(selected)}>선택 강좌 다시 읽기</button>}</details></div>
  </div>;
}
export function Pocket({ native = false }: { native?: boolean } = {}) {
  const [folded, setFolded] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [screen, setScreen] = useState<PocketControls["screen"]>("board");
  const [closeNotice, setCloseNotice] = useState("");
  const flush = useRef<(() => Promise<void>) | null>(null);
  function size(value: boolean) {
    if (native) {
      if (!value) return;
      const api = (globalThis as { chrome?: { windows?: { getCurrent(): Promise<{ id?: number }> }; sidePanel?: { close?(options: { windowId: number }): Promise<void> } } }).chrome;
      void (async () => { try { if (!api?.sidePanel?.close || !api.windows?.getCurrent) throw new Error();
        if (flush.current) await flush.current(); const current = await api.windows.getCurrent();
        if (typeof current.id !== "number") throw new Error(); await api.sidePanel.close({ windowId: current.id });
      } catch { setCloseNotice("브라우저 패널의 닫기 버튼을 눌러주세요. 다시 열 때는 확장 아이콘을 누르세요."); } })();
      return;
    }
    if (value) void flush.current?.().catch(() => {});
    setFolded(value);
  }
  useEffect(() => { document.body.classList.add("pocket"); return () => document.body.classList.remove("pocket"); }, []);
  useEffect(() => {
    if (!native) window.parent.postMessage({ type: "ai-homeroom-pocket-size", mode: folded ? "folded" : expanded ? "expanded" : "open" }, "https://moca.ajou.ac.kr");
  }, [native, folded, expanded]);
  useEffect(() => { const key = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && !folded) size(true); }; window.addEventListener("keydown", key); return () => window.removeEventListener("keydown", key); }, [native, folded]);
  useEffect(() => { requestAnimationFrame(() => document.getElementById(folded ? "launcher" : "fold")?.focus()); }, [folded]);
  return <><button id="launcher" hidden={!folded} onClick={() => size(false)} aria-controls="phone"><img src="/pocket-art/robot.svg" alt="" /> AI 담임{remaining !== null ? ` · 오늘 ${remaining}강 남음` : ""} ⌃</button>
    <aside id="phone" hidden={folded} aria-label="AI 담임"><div className="grip" /><div className="head"><img className="avatar" src="/pocket-art/robot.svg" alt="" /><div className="head-title"><b>AI 담임</b><small>아주 MOCA · 오늘 학습</small></div><div className="head-actions">
      {!native && <button type="button" aria-label={expanded ? "담임 창 축소" : "담임 창 확대"} aria-controls="phone" onClick={() => setExpanded(value => !value)}>{expanded ? "축소" : "확대"}</button>}
      <button id="fold" type="button" aria-label="담임 접고 수강하기" onClick={() => size(true)}>−</button>
    </div></div>
      {closeNotice && <p role="alert">{closeNotice}</p>}
      <nav className="pocket-nav" aria-label="담임 화면"><button aria-label="오늘" aria-current={screen === "board" ? "page" : undefined} onClick={() => setScreen("board")}>⌂ 오늘</button><button aria-label="담임 채팅" aria-current={screen === "chat" ? "page" : undefined} onClick={() => setScreen("chat")}>◉ 담임 채팅</button><button aria-label="내 목록" aria-current={screen === "sources" ? "page" : undefined} onClick={() => setScreen("sources")}>▤ 내 목록</button><button aria-label="목차" aria-current={screen === "outline" ? "page" : undefined} onClick={() => setScreen("outline")}>☷ 목차</button></nav>
      <div className={screen === "chat" ? "pocket-body pocket-body-chat" : "pocket-body"}><StudyWorkspace pocket={{ screen, setScreen, fold: () => size(true), setRemaining }} onDraftFlushChange={callback => { flush.current = callback; }} /></div>
    </aside></>;
}
function Panel() {
  const [moca,setMoca]=useState<boolean | null>(null);
  const flushDraft = useRef<(() => Promise<void>) | null>(null);
  const [closeNotice, setCloseNotice] = useState("");
  const [closing, setClosing] = useState(false);
  async function closePanel() {
    const api = (globalThis as { chrome?: { windows?: { getCurrent(): Promise<{ id?: number }> }; sidePanel?: { close?(options: { windowId: number }): Promise<void> } } }).chrome;
    if (!api?.sidePanel?.close || !api.windows?.getCurrent) {
      setCloseNotice("브라우저 패널의 닫기 버튼을 눌러주세요. 다시 열 때는 확장 아이콘을 누르세요."); return;
    }
    setClosing(true); setCloseNotice("");
    try {
      if (flushDraft.current) await flushDraft.current();
      const current = await api.windows.getCurrent();
      if (typeof current.id !== "number") throw new Error();
      await api.sidePanel.close({ windowId: current.id });
    } catch { setCloseNotice("패널을 닫거나 대화 입력을 보관하지 못했습니다. 입력을 확인한 뒤 브라우저 패널의 닫기 버튼을 이용하세요."); }
    finally { setClosing(false); }
  }
  useEffect(() => {
    type Event = { addListener(fn: (...args: never[]) => void): void; removeListener(fn: (...args: never[]) => void): void };
    const tabs = (globalThis as { chrome?: { tabs?: { query(query: { active: true; currentWindow: true }): Promise<Array<{ url?: string }>>; onActivated?: Event; onUpdated?: Event } } }).chrome?.tabs;
    let revision = 0;
    const refresh = () => { const current = ++revision; void tabs?.query({ active: true, currentWindow: true }).then(([tab]) => {
      if (current !== revision) return; try { setMoca(!!tab?.url && new URL(tab.url).origin === "https://moca.ajou.ac.kr"); } catch { setMoca(false); }
    }).catch(() => { if (current === revision) setMoca(false); }); if (!tabs) setMoca(false); };
    tabs?.onActivated?.addListener(refresh); tabs?.onUpdated?.addListener(refresh); refresh();
    return () => { revision++; tabs?.onActivated?.removeListener(refresh); tabs?.onUpdated?.removeListener(refresh); };
  }, []);
  if (moca === null) return <p role="status">현재 학습 화면을 확인하고 있습니다.</p>;
  if (moca) return <Pocket native />;
  return <main><header><h1>AI 담임 · 오늘 학습</h1><button disabled={closing} onClick={() => void closePanel()}>수강 화면으로 돌아가기</button>
    <p>다시 열려면 확장 아이콘을 누르세요. 대화 입력만 같은 브라우저 세션에 보관하며, 전송 중 닫으면 결과를 다시 확인해야 합니다.</p>
    {closeNotice && <p role="alert">{closeNotice}</p>}</header>
    <StudyWorkspace onDraftFlushChange={flush => { flushDraft.current = flush; }} />
  </main>;
}
const root = document.getElementById("root");
if (root && (location.pathname === "/" || location.pathname.endsWith("/index.html")) && window.parent === window) createRoot(root).render(<StrictMode><Panel /></StrictMode>);
