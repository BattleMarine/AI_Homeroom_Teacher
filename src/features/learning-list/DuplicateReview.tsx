import { useEffect, useRef, useState } from "react";
import type { LearningListApi } from "./api";
import type { LearningListController, LearningListState } from "./controller";
import type { Binding, NormalizedDraft, RestoredDuplicate, SourceDuplicateMatch, UserSource } from "./types";

export function DuplicateReview({ state, binding, queryVersion, controller, redraw, onRestored, onUse }: {
  state: LearningListState; binding: Binding; queryVersion: LearningListApi["queryVersion"];
  controller: LearningListController; redraw: () => void; onRestored?: (restored: RestoredDuplicate) => void;
  onUse: (source: UserSource, match: SourceDuplicateMatch) => void;
}) {
  const [detail, setDetail] = useState<UserSource | null>(null); const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => { abort.current?.abort(); abort.current = null; setDetail(null); setRestoreTarget(null); setError(""); setBusy(false); },
    [binding.studentId, binding.bindingToken, state.review?.reviewToken, state.review?.duplicates.confirmation]);
  const duplicates = state.review?.duplicates; if (!duplicates) return null;
  const canChange = !state.busy && !state.registered && (!state.attempt || state.needsDuplicateReconfirmation);
  async function inspect(sourceId: string, versionId: string) {
    if (!canChange || abort.current) return; const request = new AbortController(); abort.current = request; setBusy(true); setError(""); setDetail(null);
    try { const data = await queryVersion(binding.bindingToken, sourceId, versionId, request.signal);
      if (request.signal.aborted) return;
      if (data.source?.ownerStudentId !== binding.studentId || data.source.sourceId !== sourceId || data.source.versionId !== versionId || !Array.isArray(data.source.items)) throw new Error("기존 원본의 학생 또는 버전이 일치하지 않습니다.");
      setDetail(data.source);
    } catch { if (!request.signal.aborted) setError("기존 원본을 확인하지 못했습니다. 다시 조회해주세요."); }
    finally { if (abort.current === request) { abort.current = null; setBusy(false); } }
  }
  async function restore(match: SourceDuplicateMatch) {
    const task = controller.restoreDuplicate(match.sourceId, match.versionId); redraw();
    const restored = await task; redraw();
    if (restored && controller.getState()?.restored?.sourceId === restored.source.sourceId) {
      setRestoreTarget(null); onRestored?.(restored);
    }
  }
  const current = detail ?? state.restored;
  const currentMatch = current && duplicates.matches.find(match => !match.hidden && match.sourceId === current.sourceId && match.versionId === current.versionId);
  const showsComposition = duplicates.matches.some(match => match.matchedBy.sameComposition);
  const basis = (items: NormalizedDraft["items"]) => JSON.stringify([...items].sort((a, b) => a.sequence - b.sequence)
    .map(item => [item.startPoint?.mode ?? "from-start", item.startPoint?.positionSeconds ?? 0]));
  const startPointsDiffer = !!(current && currentMatch?.matchedBy.sameComposition && (currentMatch.startPointsDiffer ||
    (state.review && basis(current.items) !== basis(state.review.draft.items))));
  return <section aria-label="기존 목록 중복 확인"><h4>기존 목록 확인</h4>
    {duplicates.status === "unidentified" && <p>제공처·외부 ID가 불완전해 식별자 중복은 모두 확인할 수 없습니다.</p>}
    {duplicates.status === "checked" && duplicates.matches.length === 0 && <p>검토한 조건에 맞는 기존 목록이 없습니다.</p>}
    {showsComposition && <p>같은 제공처에서 강의 수와 순서별 제목·원래 길이가 모두 같은 목록입니다. 목록명과 시작 기준은 달라도 됩니다.</p>}
    {duplicates.matches.length > 0 && <>
        {duplicates.matches.some(match => match.matchedBy.course || match.matchedBy.items.length > 0) && <p>같은 학생의 제공처·외부 ID가 겹치는 후보도 표시합니다.</p>}
        <ul>{duplicates.matches.map(match => {
          const identity = JSON.stringify([match.sourceId, match.versionId]);
          return <li key={identity}>{match.title} · 원본 {match.sourceId} · 버전 {match.versionId}
            {match.matchedBy.sameComposition && <span> · 같은 구성{match.startPointsDiffer ? " · 시작 기준 다름" : ""}</span>}
            {(match.matchedBy.course || match.matchedBy.items.length > 0) && <span> · {match.matchedBy.course ? "강좌 ID 일치" : "강좌 ID 미확인"} · 항목 ID {match.matchedBy.items.length}개 겹침</span>}
            {match.hidden ? <>
              <span> · 숨긴 목록 </span>
              {restoreTarget === identity ? <div role="group" aria-label="숨김 해제 확인"><p>{match.title} 목록을 내 목록에 다시 표시할까요? 기존 목록과 수강 기록은 그대로 유지됩니다.</p>
                <button disabled={!canChange || busy} onClick={() => setRestoreTarget(null)}>숨김 해제 취소</button>{" "}
                <button disabled={!canChange || busy || !!state.attempt} onClick={() => void restore(match)}>숨김 해제 확인</button></div>
                : <button disabled={!canChange || busy || !!state.attempt} onClick={() => { setRestoreTarget(identity); setDetail(null); }}>숨김 해제</button>}
            </> : <button disabled={!canChange || busy} onClick={() => { setRestoreTarget(null); void inspect(match.sourceId, match.versionId); }}>기존 목록 상세 확인</button>}
          </li>;
        })}</ul>
        {state.restored && <p role="status">{state.restored.title} 목록을 다시 표시했습니다. 학습 계획은 그대로입니다.</p>}
        {current && currentMatch && <div><p>기존 원본: {current.title} · 원본 {current.sourceId} · 버전 {current.versionId} · 항목 {current.items.length}개</p>
          {startPointsDiffer && <p>시작 기준이 이번 입력과 다릅니다. 기존 목록을 사용하면 아래에 표시한 시작 기준이 유지됩니다.</p>}
          <ol>{current.items.map(item => <li key={item.itemId}>{item.title} · 순서 {item.sequence} · {item.durationSeconds}초 · {item.startPoint?.mode === "resume" ? `이어 듣기 ${item.startPoint.positionSeconds}초` : "처음부터"}</li>)}</ol>
          <button disabled={!canChange || busy} onClick={() => onUse(current, currentMatch)}>{startPointsDiffer ? "기존 시작 기준으로 사용" : "이 원본을 계획 선택에 사용"}</button></div>}
      </>}
    {error && <p role="alert">{error}</p>}
    {state.busy === "restore" && <p role="status">숨김 해제한 목록과 버전을 다시 조회하고 있습니다.</p>}
    {(duplicates.matches.length > 0 || state.needsDuplicateReconfirmation) && <button disabled={!canChange || busy || state.duplicateAccepted}
      onClick={() => { controller.confirmDuplicate(); redraw(); }}>{state.needsDuplicateReconfirmation ? "변경된 후보 확인 후 같은 시도 재개" : "기존 목록과 별도 원본 등록 확인"}</button>}
    {state.duplicateAccepted && duplicates.matches.length > 0 && <p>별도 원본 등록을 확인했습니다. 아래 등록 버튼을 눌러야 저장됩니다.</p>}
    <button disabled={!canChange || busy} onClick={() => { controller.cancelReview(); redraw(); }}>중복 확인 취소</button>
  </section>;
}
