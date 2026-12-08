import { useEffect, useRef, useState } from "react";
import { LearningListController } from "../../src/features/learning-list/controller";
import { addRow, emptyDraft, removeRow, updateRow } from "../../src/features/learning-list/draft";
import { DuplicateReview } from "../../src/features/learning-list/DuplicateReview";
import { SourceHideControls } from "../../src/features/learning-list/SourceHideControls";
import type { Binding, RestoredDuplicate, SourceDraft, UserSource } from "../../src/features/learning-list/types";
import { sourceApi } from "./source-api";

export function PocketSources({ binding, onAttach, inputRequest, onLockChange, onHidden, restoredDuplicate, onRestored, mutationsBlocked = false }: {
  binding: Binding; onAttach: (source: UserSource) => void; inputRequest: number; onLockChange: (locked: boolean) => void;
  onHidden?: (sourceId: string) => void; restoredDuplicate?: RestoredDuplicate | null; onRestored?: (restored: RestoredDuplicate) => void;
  mutationsBlocked?: boolean;
}) {
  const controller = useRef(new LearningListController(sourceApi)).current;
  const [revision, redraw] = useState(0); void revision;
  const [mode, setMode] = useState<"list" | "input">("list");
  const [sources, setSources] = useState<UserSource[]>([]); const [loaded, setLoaded] = useState(false);
  const [querying, setQuerying] = useState(false); const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const queryAbort = useRef<AbortController | null>(null);
  const queryButton = useRef<HTMLButtonElement>(null);
  const hiddenSources = useRef(new Set<string>());
  const lastInputRequest = useRef(0);
  useEffect(() => { controller.selectStudent(binding); redraw(n => n + 1); return () => { queryAbort.current?.abort(); controller.selectStudent(null); }; }, [controller, binding.studentId, binding.bindingToken]);
  useEffect(() => {
    if (!restoredDuplicate || restoredDuplicate.source.ownerStudentId !== binding.studentId) return;
    hiddenSources.current.delete(restoredDuplicate.source.sourceId);
    setSources(restoredDuplicate.sources.filter(source => source.ownerStudentId === binding.studentId && !hiddenSources.current.has(source.sourceId)));
    setLoaded(true);
  }, [restoredDuplicate, binding.studentId]);
  useEffect(() => {
    if (!inputRequest || inputRequest === lastInputRequest.current) return;
    lastInputRequest.current = inputRequest;
    const current = controller.getState();
    if (!current) return;
    if (current.attempt || current.busy) { setError("진행 중인 목록 등록을 먼저 확인해주세요."); return; }
    const hasDraft = !!current.draft.title || !!current.draft.subjectCode || !!current.draft.items?.length;
    if (hasDraft && !window.confirm("기존 직접 입력을 지우고 빈 입력을 시작할까요?")) return;
    controller.setDraft(addRow(emptyDraft())); redraw(n => n + 1); setError(""); setMode("input");
  }, [inputRequest, controller]);
  const state = controller.getState();
  useEffect(() => { onLockChange(querying || !!state?.busy || !!state?.attempt); return () => onLockChange(false); }, [querying, state?.busy, !!state?.attempt]);
  async function query() {
    if (queryAbort.current) return;
    const abort = new AbortController(); queryAbort.current = abort; setQuerying(true); setError("");
    try { const result = await sourceApi.query(binding.bindingToken, abort.signal);
      if (!abort.signal.aborted) { if (result.sources.some(source => source.ownerStudentId !== binding.studentId || hiddenSources.current.has(source.sourceId))) throw new Error("새 목록 조회 결과를 확인하지 못했습니다."); setSources(result.sources); setLoaded(true); }
    } catch (failure) { if (!abort.signal.aborted) setError(failure instanceof Error ? failure.message : "목록 조회에 실패했습니다."); }
    finally { if (queryAbort.current === abort) { queryAbort.current = null; setQuerying(false); } }
  }
  async function hide(source: UserSource) {
    if (queryAbort.current || mutationsBlocked || source.ownerStudentId !== binding.studentId || !sources.some(item => item.sourceId === source.sourceId)) return;
    const abort = new AbortController(); queryAbort.current = abort; setQuerying(true); setError(""); setNotice("");
    let saved = false;
    try {
      await sourceApi.hide(binding.bindingToken, source.sourceId, abort.signal);
      if (abort.signal.aborted) return;
      saved = true;
      hiddenSources.current.add(source.sourceId);
      setSources(current => current.filter(item => item.sourceId !== source.sourceId));
      onHidden?.(source.sourceId);
      const result = await sourceApi.query(binding.bindingToken, abort.signal);
      if (abort.signal.aborted) return;
      if (result.sources.some(item => item.ownerStudentId !== binding.studentId || hiddenSources.current.has(item.sourceId)))
        throw new Error("새 목록 조회 결과를 확인하지 못했습니다.");
      setSources(result.sources); setLoaded(true); setNotice(`${source.title} 목록을 숨겼습니다. 현재 계획과 수강 기록은 유지됐습니다.`);
    } catch (failure) {
      if (!abort.signal.aborted) setError(saved ? "목록은 숨겼지만 새 목록을 불러오지 못했습니다. 등록 목록을 다시 조회해주세요."
        : failure instanceof Error ? failure.message : "목록 숨기기 결과를 확인하지 못했습니다. 등록 목록을 다시 조회해주세요.");
    } finally {
      if (queryAbort.current === abort) { queryAbort.current = null; setQuerying(false); if (saved) requestAnimationFrame(() => queryButton.current?.focus()); }
    }
  }
  function update(value: SourceDraft) { controller.setDraft(value); redraw(n => n + 1); }
  async function act(kind: "review" | "register") {
    if (!state || state.busy) return;
    const task = kind === "review" ? controller.review({ metadataOnly: true }) : controller.register();
    redraw(n => n + 1); await task; redraw(n => n + 1);
  }
  async function attach(source: UserSource) {
    if (queryAbort.current || mutationsBlocked || hiddenSources.current.has(source.sourceId) || !source.sourceId || !source.versionId) return;
    const abort = new AbortController(); queryAbort.current = abort; setQuerying(true); setError("");
    try { const result = await sourceApi.queryVersion(binding.bindingToken, source.sourceId, source.versionId, abort.signal);
      if (!abort.signal.aborted) { if (result.source.ownerStudentId !== binding.studentId || result.source.sourceId !== source.sourceId || result.source.versionId !== source.versionId) throw new Error("등록 목록의 학생 또는 버전이 일치하지 않습니다."); onAttach(result.source); }
    } catch (failure) { if (!abort.signal.aborted) setError(failure instanceof Error ? failure.message : "등록 목록을 확인하지 못했습니다."); }
    finally { if (queryAbort.current === abort) { queryAbort.current = null; setQuerying(false); } }
  }
  if (!state) return <p role="status">학생 연결을 확인하고 있습니다.</p>;
  const locked = !!state.busy || !!state.attempt;
  return <section className="screen pocket-sources" aria-label="내 학습 목록"><h2>내 학습 목록</h2>
    <p>직접 적은 목록만 등록합니다. 등록해도 계획은 바뀌지 않아요.</p>
    <div className="pocket-actions"><button onClick={() => setMode("list")}>등록 목록</button><button onClick={() => { if (!state.draft.items?.length && !state.attempt) update(addRow(state.draft)); setMode("input"); }}>목록 직접 입력</button></div>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {mode === "list" ? <div className="pocket-card"><button ref={queryButton} disabled={querying} onClick={() => void query()}>등록 목록 조회</button>
      {loaded && !sources.length && <p>등록된 목록이 없습니다.</p>}
      {sources.map(source => <article key={source.sourceId + source.versionId}><b>{source.title}</b><p>{source.subjectCode}{Array.isArray(source.items) ? ` · ${source.items.length}강` : ""}</p>
        {Array.isArray(source.items) && source.items.some(item => "startPoint" in item && item.startPoint) && <details><summary>강의별 시작 기준</summary><p>목록의 시작 기준은 실제 공부 기록이 아닙니다.</p><ul>{source.items.map(item => { const start = (item as typeof item & { startPoint?: { mode: string; positionSeconds: number } }).startPoint; return <li key={item.itemId}>{item.title} · {start ? `${start.mode === "resume" ? "이어 듣기" : "처음부터"} ${start.positionSeconds}초` : "시작 기준 없음"}</li>; })}</ul></details>}
        <button disabled={locked || querying || mutationsBlocked} onClick={() => void attach(source)}>이 목록 첨부</button>{" "}
        <SourceHideControls source={source} disabled={locked || querying || mutationsBlocked} onHide={() => void hide(source)} /></article>)}
    </div> : <div className="pocket-card"><h3>목록 직접 입력</h3>
      <p>목차의 제목·진도·주소는 가져오지 않습니다. 필요한 내용을 직접 적어주세요.</p>
      <fieldset disabled={locked}><label>목록 제목 <input value={String(state.draft.title ?? "")} onChange={event => update({ ...state.draft, title: event.target.value, orderConfirmed: false })} /></label>
      <label>과목 또는 분류 <input value={String(state.draft.subjectCode ?? "")} onChange={event => update({ ...state.draft, subjectCode: event.target.value, orderConfirmed: false })} /></label>
      {(state.draft.items ?? []).map((row, index) => <fieldset key={index}><legend>강의 {index + 1}</legend>
        <label>강의 제목 <input value={String(row.title ?? "")} onChange={event => update(updateRow(state.draft, index, { ...row, title: event.target.value }))} /></label>
        <label>명시 순서 <input type="number" min="1" value={String(row.sequence ?? "")} onChange={event => update(updateRow(state.draft, index, { ...row, sequence: event.target.value === "" ? undefined : Number(event.target.value) }))} /></label>
        <label>소요 시간(초) <input type="number" min="1" value={String(row.durationSeconds ?? "")} onChange={event => update(updateRow(state.draft, index, { ...row, durationSeconds: event.target.value === "" ? undefined : Number(event.target.value) }))} /></label>
        <button onClick={() => update(removeRow(state.draft, index))}>강의 삭제</button></fieldset>)}
      <button onClick={() => update(addRow(state.draft))}>강의 추가</button>
      <label><input type="checkbox" checked={state.draft.orderConfirmed === true} onChange={event => update({ ...state.draft, orderConfirmed: event.target.checked })} /> 학습 순서를 확인했습니다</label></fieldset>
      {state.issues.map((issue, i) => <p role="alert" key={i}>{issue.rowIndex === undefined ? "목록" : `강의 ${issue.rowIndex + 1}`} · {issue.message}</p>)}
      {state.error && <p role="alert">{state.error} {state.attempt && "결과가 불명확하면 같은 요청을 재시도하세요."}</p>}
      <button disabled={!!state.busy} onClick={() => void act("review")}>{state.attempt ? "같은 내용 다시 검토" : "목록 검토"}</button>
      {state.review && <section aria-label="검토한 목록"><h3>검토한 목록</h3><p>{state.review.draft.title} · {state.review.draft.subjectCode}</p>
        <ol>{state.review.draft.items.map(row => <li key={row.sequence}>{row.sequence} · {row.title} · {row.durationSeconds}초</li>)}</ol>
        <DuplicateReview state={state} binding={binding} queryVersion={sourceApi.queryVersion} controller={controller} redraw={() => redraw(n => n + 1)} onRestored={onRestored}
          onUse={source => { if (controller.cancelReview()) { redraw(n => n + 1); onAttach(source); } }} />
        <button disabled={!!state.busy || !!state.registered || state.needsDuplicateReconfirmation || (!state.attempt && state.review.duplicates.matches.length > 0 && !state.duplicateAccepted)} onClick={() => void act("register")}>{state.attempt ? "같은 목록 등록 재시도" : "검토한 목록 등록"}</button></section>}
      {state.registered && <div role="status"><p>목록이 등록됐습니다. 계획은 아직 바뀌지 않았습니다.</p>{!hiddenSources.current.has(state.registered.source.sourceId) && <button disabled={querying || mutationsBlocked} onClick={() => void attach(state.registered!.source)}>이 목록 첨부</button>}</div>}
    </div>}
  </section>;
}
