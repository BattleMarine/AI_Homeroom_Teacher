import { useEffect, useRef, useState } from "react";
import { LearningListController } from "../../src/features/learning-list/controller";
import { addRow, updateRow, removeRow, issuesByField } from "../../src/features/learning-list/draft";
import type { Binding, RestoredDuplicate, SourceDraft, SourceItemDraft, UserSource } from "../../src/features/learning-list/types";
import { bind, sourceApi, students } from "./source-api";
import { DuplicateReview } from "../../src/features/learning-list/DuplicateReview";
import { discardChatDraft } from "./chat-draft";

const numeric = (value: string) => value === "" ? undefined : Number(value);
// 브라우저 세션에서 마지막으로 연결한 학생만 기억한다. 토큰은 매번 새로 받는다.
const connectionKey = "study-session-student";
const session = () => (globalThis as {chrome?: {storage?: {session?: {
  get(key:string):Promise<Record<string,unknown>>; set(value:Record<string,string>):Promise<void>; remove(key:string):Promise<void>;
}}}}).chrome?.storage?.session;
let sessionWrite = Promise.resolve();
function rememberStudent(id: string | null) {
  sessionWrite = sessionWrite.then(async () => {
    const storage = session();
    if (id) await storage?.set({ [connectionKey]: id });
    else await storage?.remove(connectionKey);
  }).catch(() => {});
}
export function ManualSources({ onBindingChange, onReuseSource, onRestored, onConsult, studentLocked = false, keepChatDraft = false, connectionOnly = false }: {
  onBindingChange?: (binding: Binding | null) => void; onReuseSource?: (source: UserSource) => void; onRestored?: (restored: RestoredDuplicate) => void;
  onConsult: (source: UserSource) => void; studentLocked?: boolean; keepChatDraft?: boolean; connectionOnly?: boolean;
}) {
  const list = useRef(new LearningListController(sourceApi)).current;
  const [targets, setTargets] = useState<Array<{ studentId: string }>>([]);
  const [studentId, setStudentId] = useState(""); const [binding, setBinding] = useState<Binding | null>(null);
  const [sources, setSources] = useState<UserSource[]>([]); const [sourcesLoaded, setSourcesLoaded] = useState(false);
  const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const [, setRevision] = useState(0); const redraw = () => setRevision(n => n + 1);
  const epoch = useRef(0); const task = useRef<AbortController | null>(null);
  const studentRequest = useRef<AbortController | null>(null);
  const state = list.getState(); const fields = issuesByField(state?.issues ?? []);
  async function loadStudents(restore = false) {
    studentRequest.current?.abort(); const abort = new AbortController(); studentRequest.current = abort;
    const initialEpoch = epoch.current;
    try { const next = await students(abort.signal); if (!abort.signal.aborted) { setTargets(next); setError("");
      if (restore) {
        const previous = (await session()?.get(connectionKey).catch(()=>undefined))?.[connectionKey];
        if (!abort.signal.aborted && initialEpoch === epoch.current && typeof previous === "string") {
          if (next.some(s=>s.studentId===previous)) await select(previous);
          else rememberStudent(null);
        }
      }
    } }
    catch (e) { if (!abort.signal.aborted) setError(e instanceof Error ? e.message : "학생 조회 실패"); }
  }
  useEffect(() => { void loadStudents(true);
    return () => { studentRequest.current?.abort(); epoch.current++; task.current?.abort(); list.selectStudent(null); }; }, [list]);
  async function select(id: string, explicit = false) {
    rememberStudent(null);
    epoch.current++; task.current?.abort(); list.selectStudent(null); redraw(); setStudentId(id); setBinding(null);
    const version = epoch.current;
    if (id !== studentId) onBindingChange?.(null);
    setSources([]); setSourcesLoaded(false); setBusy(false); setError("");
    if (keepChatDraft && explicit && id !== studentId) {
      try { await discardChatDraft(); }
      catch { if (version === epoch.current) setError("이전 대화 입력을 세션에서 지우지 못했습니다. 브라우저를 종료하면 세션 입력이 사라집니다."); }
    }
    if (version !== epoch.current) return;
    if (!id) return;
    const abort = new AbortController(); task.current = abort; setBusy(true);
    try { const target = await bind(id, abort.signal); if (version !== epoch.current || abort.signal.aborted) return;
      setBinding(target); list.selectStudent(target); onBindingChange?.(target); redraw();
      rememberStudent(target.studentId);
    } catch (e) { if (version === epoch.current && !abort.signal.aborted) setError(e instanceof Error ? e.message : "학생 연결 실패"); }
    finally { if (version === epoch.current && !abort.signal.aborted) { task.current = null; setBusy(false); } }
  }
  async function query(target = binding) {
    if (!target || task.current) return;
    const version = epoch.current; const abort = new AbortController(); task.current = abort; setBusy(true); setError("");
    try { const result = await sourceApi.query(target.bindingToken, abort.signal);
      if (version !== epoch.current || abort.signal.aborted) return;
      if (result.sources.some(source => source.ownerStudentId !== target.studentId)) throw new Error("학생의 목록 응답이 일치하지 않습니다.");
      setSources(result.sources); setSourcesLoaded(true);
    } catch (e) { if (version === epoch.current && !abort.signal.aborted) setError(e instanceof Error ? e.message : "목록 조회 실패"); }
    finally { if (version === epoch.current && !abort.signal.aborted) { task.current = null; setBusy(false); } }
  }
  function update(draft: SourceDraft, confirmOnly = false) {
    list.setDraft(confirmOnly ? draft : { ...draft, orderConfirmed: false }); redraw();
  }
  async function action(kind: "review" | "register", metadataOnly = false) {
    if (busy || !binding) return; const version = epoch.current; const target = binding;
    const pending = kind === "review" ? list.review({ metadataOnly }) : list.register(); redraw(); await pending; redraw();
    if (kind === "register" && version === epoch.current && list.getState()?.registered) await query(target);
  }
  const disabled = busy || !!state?.busy || !!state?.attempt;
  if (connectionOnly) return <details className="student-settings" open={!binding || !!error}>
    <summary>학생 연결</summary>
    <label htmlFor="manual-student">학생 선택</label> <select id="manual-student" value={studentId} disabled={studentLocked} onChange={e => void select(e.target.value, true)}><option value="">학생 선택</option>
      {targets.map(target => <option key={target.studentId} value={target.studentId}>{target.studentId}</option>)}</select>
    <button onClick={() => void loadStudents()}>학생 목록 다시 조회</button>
    {studentId && <button disabled={busy || studentLocked || !!state?.busy} onClick={() => void select(studentId)}>같은 학생 다시 연결</button>}
    {error && <p role="alert">{error}</p>}
  </details>;
  return <section aria-label="직접 학습 목록"><h2>직접 학습 목록</h2>
    <p>사용자가 제공한 목록을 직접 입력합니다. EBSi 페이지 가져오기는 이용 조건과 전체 목록·시간 확인이 해결될 때까지 사용할 수 없습니다.</p>
    <p>목록 등록과 학습 계획 변경은 별개입니다. 등록해도 계획은 바뀌지 않습니다.</p>
    <label htmlFor="manual-student">학생 선택</label> <select id="manual-student" value={studentId} disabled={studentLocked} onChange={e => void select(e.target.value, true)}><option value="">학생 선택</option>
      {targets.map(target => <option key={target.studentId} value={target.studentId}>{target.studentId}</option>)}</select>
    <button onClick={() => void loadStudents()}>학생 목록 다시 조회</button>
    {studentId && <button disabled={busy || !!state?.busy} onClick={() => void select(studentId)}>같은 학생 다시 연결</button>}
    {error && <p role="alert">{error}</p>}
    {binding && state && <details><summary>직접 학습 목록 등록·조회</summary>
      <button disabled={busy || !!state.busy} onClick={() => void query()}>내 등록 목록 다시 조회</button>
      {sourcesLoaded && <section aria-label="등록된 내 목록"><h3>등록된 내 목록</h3>{sources.length ? <ul>{sources.map(source => <li key={source.sourceId + source.versionId}>{source.title} · {source.subjectCode} · 버전 {source.versionNumber} <button disabled={busy || studentLocked} onClick={() => onConsult(source)}>이 목록으로 계획 상담</button></li>)}</ul> : <p>등록된 목록이 없습니다.</p>}</section>}
      <p>패널을 닫으면 입력과 미확정 요청이 사라집니다. 결과가 불명확했다면 다시 열어 등록 목록부터 확인하세요. 제목만으로 성공 여부를 확정하지 마세요.</p>
      <fieldset disabled={disabled}><legend>직접 입력한 목록</legend>
        <p>제공처 ID와 외부 ID는 선택 입력이며, 입력만으로 해당 제공처의 진위가 검증되지는 않습니다.</p>
        <label>목록 제목 <input value={String(state.draft.title ?? "")} onChange={e => update({ ...state.draft, title: e.target.value })} /></label>
        <label>과목 또는 분류 <input value={String(state.draft.subjectCode ?? "")} onChange={e => update({ ...state.draft, subjectCode: e.target.value })} /></label>
        <label>목록 출처 이름 (선택) <input value={String(state.draft.source?.providerName ?? "")} onChange={e => update({ ...state.draft, source: { ...state.draft.source, providerName: e.target.value } })} /></label>
        <label>목록 제공처 ID (선택) <input value={String(state.draft.source?.providerId ?? "")} onChange={e => update({ ...state.draft, source: { ...state.draft.source, providerId: e.target.value } })} /></label>
        <label>목록 외부 ID (선택) <input value={String(state.draft.source?.externalId ?? "")} onChange={e => update({ ...state.draft, source: { ...state.draft.source, externalId: e.target.value } })} /></label>
        <label>목록 링크 (선택) <input value={String(state.draft.source?.url ?? "")} onChange={e => update({ ...state.draft, source: { ...state.draft.source, url: e.target.value } })} /></label>
        {state.draft.items?.map((row, index) => <fieldset key={index}><legend>항목 {index + 1}</legend>
          {([ ["title", "강의 제목"], ["sequence", "명시 순서"], ["durationSeconds", "소요 시간(초)"] ] as const).map(([key, label]) =>
            <label key={key}>{label} <input type={key === "title" ? "text" : "number"} value={String(row[key] ?? "")}
              onChange={e => update(updateRow(state.draft, index, { ...row, [key]: key === "title" ? e.target.value : numeric(e.target.value) } as SourceItemDraft))} /></label>)}
          <label>강의 출처 이름 (선택) <input value={String(row.source?.providerName ?? "")} onChange={e => update(updateRow(state.draft, index, { ...row, source: { ...row.source, providerName: e.target.value } }))} /></label>
          <label>강의 제공처 ID (선택) <input value={String(row.source?.providerId ?? "")} onChange={e => update(updateRow(state.draft, index, { ...row, source: { ...row.source, providerId: e.target.value } }))} /></label>
          <label>강의 외부 ID (선택) <input value={String(row.source?.externalId ?? "")} onChange={e => update(updateRow(state.draft, index, { ...row, source: { ...row.source, externalId: e.target.value } }))} /></label>
          <label>강의 링크 (선택) <input value={String(row.source?.url ?? "")} onChange={e => update(updateRow(state.draft, index, { ...row, source: { ...row.source, url: e.target.value } }))} /></label>
          {Object.values(fields.rows[index] ?? {}).flat().map((issue, i) => <p role="alert" key={i}>{issue.message}</p>)}
          <button onClick={() => update(removeRow(state.draft, index))}>항목 삭제</button></fieldset>)}
        <button onClick={() => update(addRow(state.draft))}>항목 추가</button>
        <label><input type="checkbox" checked={state.draft.orderConfirmed === true} onChange={e => update({ ...state.draft, orderConfirmed: e.target.checked }, true)} />명시된 학습 순서를 확인했습니다</label>
      </fieldset>
      {Object.values(fields.list).flat().map((issue, i) => <p role="alert" key={i}>{issue.message}</p>)}
      {state.error && <p role="alert">{state.error} {state.attempt && "등록 결과가 불명확하면 내용을 바꾸지 말고 같은 요청을 재시도하거나 같은 내용으로 다시 검토하세요."}</p>}
      <button disabled={busy || !!state.busy} onClick={() => void action("review")}>{state.attempt ? "같은 내용 다시 검토" : "목록 검토"}</button>
      {!state.attempt && <button disabled={busy || !!state.busy} onClick={() => void action("review", true)}>주소 제외하고 메타데이터만 검토</button>}
      {state.review && <section aria-label="검토한 목록"><h3>검토한 목록</h3><p>{state.review.draft.title} · {state.review.draft.subjectCode}</p>
        {state.metadataOnlyReview && <p>주소를 제외한 검토 사본입니다. 원래 입력은 유지되며 이 사본의 등록 요청에는 주소가 없습니다.</p>}
        <p>출처: {state.review.draft.source?.providerName || "없음"} · 링크: 별도 접근 정보</p>
        <ol>{state.review.draft.items.map(row => <li key={row.sequence}>{row.sequence} · {row.title} · {row.durationSeconds}초 · 출처: {row.source?.providerName || "없음"} · 링크: 별도 접근 정보</li>)}</ol>
        <DuplicateReview state={state} binding={binding} queryVersion={sourceApi.queryVersion} controller={list} redraw={redraw}
          onRestored={result => { setSources(result.sources); setSourcesLoaded(true); onRestored?.(result); }}
          onUse={source => { if (!list.cancelReview()) return; onReuseSource?.(source); redraw(); }} />
        <button disabled={busy || !!state.busy || !!state.registered || state.needsDuplicateReconfirmation || (!state.attempt && state.review.duplicates.matches.length > 0 && !state.duplicateAccepted)} onClick={() => void action("register")}>{state.attempt ? "같은 목록 등록 재시도" : "검토한 목록 등록"}</button>
      </section>}
      {state.registered && <div><p role="status">목록이 등록됐습니다. 학습 계획은 변경되지 않았습니다.</p>
        <button disabled={busy || studentLocked} onClick={() => onConsult(state.registered!.source)}>방금 등록한 목록으로 계획 상담</button></div>}
    </details>}
  </section>;
}
