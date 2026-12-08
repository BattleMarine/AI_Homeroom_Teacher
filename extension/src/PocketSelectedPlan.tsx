import { useEffect, useRef, useState } from "react";
import { LearningListController } from "../../src/features/learning-list/controller";
import { DuplicateReview } from "../../src/features/learning-list/DuplicateReview";
import type { Binding, RestoredDuplicate, SourceDraft, UserSource } from "../../src/features/learning-list/types";
import type { SelectedLecture } from "./PocketOutline";
import { sourceApi } from "./source-api";

const mocaSource = { providerId: "ajou-moca", providerName: "아주 MOCA", externalId: null };

export function PocketSelectedPlan({ binding, rows, onAttach, onCancel, onLockChange, onRestored }: {
  binding: Binding; rows: SelectedLecture[]; onAttach: (source: UserSource) => void; onCancel: () => void;
  onLockChange: (locked: boolean) => void; onRestored?: (restored: RestoredDuplicate) => void;
}) {
  const controller = useRef(new LearningListController(sourceApi)).current;
  const [revision, redraw] = useState(0); void revision;
  const [title, setTitle] = useState("MOCA 학습 목록"); const subject = "MOCA";
  const [error, setError] = useState(""); const [checking, setChecking] = useState(false);
  const request = useRef<AbortController | null>(null);
  function matchesPositions(value: unknown): boolean {
    if (!Array.isArray(value) || value.length !== rows.length) return false;
    return rows.every(expected => value.some(item => item && item.sequence === expected.sequence && item.title === expected.title &&
      item.durationSeconds === expected.durationSeconds && item.startPoint?.mode === expected.startPoint.mode && item.startPoint?.positionSeconds === expected.startPoint.positionSeconds));
  }
  function matchesComposition(source: UserSource): boolean {
    if (source.source.providerId !== mocaSource.providerId || source.items.length !== rows.length) return false;
    const selected = [...rows].sort((a, b) => a.sequence - b.sequence);
    const items = [...source.items].sort((a, b) => a.sequence - b.sequence);
    return selected.every((row, index) => row.title === items[index].title && row.durationSeconds === items[index].durationSeconds);
  }
  useEffect(() => { controller.selectStudent(binding); redraw(n => n + 1); return () => { request.current?.abort(); controller.selectStudent(null); }; }, [controller, binding.studentId, binding.bindingToken]);
  const state = controller.getState();
  useEffect(() => { onLockChange(checking || !!state?.busy || !!state?.attempt); return () => onLockChange(false); }, [checking, state?.busy, !!state?.attempt]);
  async function review() {
    if (!state || state.busy) return;
    if (!title.trim()) { setError("목록 제목을 입력해주세요."); return; }
    setError("");
    if (!state.attempt) {
      const draft: SourceDraft = { title: title.trim(), subjectCode: subject.trim(), orderConfirmed: true, source: mocaSource,
        items: rows.map(row => ({ title: row.title, sequence: row.sequence, durationSeconds: row.durationSeconds, startPoint: { ...row.startPoint } })) };
      if (!controller.setDraft(draft)) return;
    }
    const pending = controller.review(); redraw(n => n + 1); await pending; redraw(n => n + 1);
  }
  async function register() {
    if (!state || state.busy) return;
    const pending = controller.register(); redraw(n => n + 1); await pending; redraw(n => n + 1);
  }
  async function attach(source: UserSource) {
    if (request.current) return; const abort = new AbortController(); request.current = abort; setChecking(true); setError("");
    try { const result = await sourceApi.queryVersion(binding.bindingToken, source.sourceId, source.versionId, abort.signal);
      if (!abort.signal.aborted) { if (result.source.ownerStudentId !== binding.studentId || result.source.sourceId !== source.sourceId || result.source.versionId !== source.versionId || !matchesPositions(result.source.items)) throw new Error("등록된 학생·목록 버전 또는 시작 기준이 일치하지 않습니다."); onAttach(result.source); }
    } catch (failure) { if (!abort.signal.aborted) setError(failure instanceof Error ? failure.message : "등록 버전을 확인하지 못했습니다."); }
    finally { if (request.current === abort) { request.current = null; setChecking(false); } }
  }
  if (!state) return <p role="status">학생 연결을 확인하고 있습니다.</p>;
  const locked = !!state.busy || !!state.attempt || checking;
  const validReview = !state.review || matchesPositions(state.review.draft.items);
  return <section className="screen" aria-label="선택 강의 계획 준비" tabIndex={-1}><div className="pocket-card"><h2>선택한 강의로 계획 만들기</h2>
    <p>선택한 {rows.length}강의 제목·순서·원래 길이와 시작 기준을 목록으로 검토합니다. 진도율·재생 주소·로그인 정보는 보내지 않습니다. 시작 기준은 실제 수강 기록이 아닙니다.</p>
    <details><summary>선택한 강의 {rows.length}개 확인</summary><ol>{rows.map(row => <li key={row.sequence}>{row.sequence} · {row.title} · 원래 길이 {row.durationSeconds}초 · {row.startPoint.mode === "resume" ? `이어 듣기 기준 ${row.startPoint.positionSeconds}초` : "처음부터"}</li>)}</ol></details>
    <label>목록 제목 <input value={title} disabled={locked || !!state.registered} onChange={event => { if (state.review) controller.cancelReview(); setTitle(event.target.value); redraw(n => n + 1); }} /></label>
    <p>분류: {subject} (기본 분류)</p>
    {error && <p role="alert">{error}</p>}{state.error && <p role="alert">{state.error}{state.attempt && " 같은 내용으로 다시 시도해주세요."}</p>}
    {state.issues.map((issue, index) => <p role="alert" key={index}>{issue.rowIndex === undefined ? "목록" : `강의 ${issue.rowIndex + 1}`} · {issue.message}</p>)}
    <button disabled={!!state.busy || checking || !!state.registered} onClick={() => void review()}>{state.attempt ? "같은 내용 다시 검토" : "선택 강의 검토"}</button>
    {state.review && <section aria-label="선택 강의 검토 결과"><h3>검토한 목록</h3><p>{state.review.draft.title} · {state.review.draft.subjectCode}</p><details><summary>검토한 강의 {state.review.draft.items.length}개 확인</summary><ol>{state.review.draft.items.map(row => { const chosen = rows.find(item => item.sequence === row.sequence); return <li key={row.sequence}>{row.sequence} · {row.title} · 원래 길이 {row.durationSeconds}초 · {chosen && validReview ? `시작 기준 ${chosen.startPoint.positionSeconds}초` : "시작 기준 미확인"}</li>; })}</ol></details>
      {!validReview && <p role="alert">서버의 검토 결과에서 시작 기준을 확인하지 못했습니다. 등록하지 않고 다시 확인해주세요.</p>}
      <DuplicateReview state={state} binding={binding} queryVersion={sourceApi.queryVersion} controller={controller} redraw={() => redraw(n => n + 1)} onRestored={onRestored}
        onUse={(source, match) => {
          if (match.matchedBy.sameComposition ? !matchesComposition(source) : !matchesPositions(source.items)) {
            setError("기존 목록의 강의 구성 또는 시작 기준을 확인하지 못했습니다. 다시 검토해주세요."); return;
          }
          if (controller.cancelReview()) { redraw(n => n + 1); onAttach(source); }
        }} />
      <button disabled={!validReview || !!state.busy || checking || !!state.registered || state.needsDuplicateReconfirmation || (!state.attempt && state.review.duplicates.matches.length > 0 && !state.duplicateAccepted)} onClick={() => void register()}>{state.attempt ? "같은 목록 등록 재시도" : "검토한 선택 강의 등록"}</button></section>}
    {state.registered && <div role="status"><p>목록이 등록됐습니다. 아직 계획은 바뀌지 않았습니다.</p><button disabled={checking} onClick={() => void attach(state.registered!.source)}>등록 목록으로 담임 상담</button></div>}
    <button disabled={locked} onClick={onCancel}>선택 취소</button>
  </div></section>;
}
