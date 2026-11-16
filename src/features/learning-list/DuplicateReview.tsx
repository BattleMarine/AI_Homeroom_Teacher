import { useEffect, useRef, useState } from "react";
import type { LearningListApi } from "./api";
import type { LearningListState } from "./controller";
import type { Binding, UserSource } from "./types";

export function DuplicateReview({ state, binding, queryVersion, onConfirm, onCancel, onUse }: {
  state: LearningListState; binding: Binding; queryVersion: LearningListApi["queryVersion"];
  onConfirm: () => void; onCancel: () => void; onUse: (source: UserSource) => void;
}) {
  const [detail, setDetail] = useState<UserSource | null>(null); const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => { abort.current?.abort(); abort.current = null; setDetail(null); setError(""); setBusy(false); }, [binding.studentId, state.review?.reviewToken, state.review?.duplicates.confirmation]);
  const duplicates = state.review?.duplicates; if (!duplicates) return null;
  const canChange = !state.busy && (!state.attempt || state.needsDuplicateReconfirmation);
  async function inspect(sourceId: string, versionId: string) {
    if (!canChange || abort.current) return; const request = new AbortController(); abort.current = request; setBusy(true); setError(""); setDetail(null);
    try { const data = await queryVersion(binding.bindingToken, sourceId, versionId, request.signal);
      if (request.signal.aborted) return;
      if (data.source?.ownerStudentId !== binding.studentId || data.source.sourceId !== sourceId || data.source.versionId !== versionId || !Array.isArray(data.source.items)) throw new Error("기존 원본의 학생 또는 버전이 일치하지 않습니다.");
      setDetail(data.source);
    } catch { if (!request.signal.aborted) setError("기존 원본을 확인하지 못했습니다. 다시 조회해주세요."); }
    finally { if (abort.current === request) { abort.current = null; setBusy(false); } }
  }
  return <section aria-label="기존 목록 중복 확인"><h4>기존 목록 확인</h4>
    {duplicates.status === "unidentified" && <p>안정적인 제공처·외부 ID가 불완전해 중복 여부를 모두 판별할 수 없습니다. 제목이나 링크로 판단하지 않습니다.</p>}
    {duplicates.status === "checked" && duplicates.matches.length === 0 && <p>확인한 식별자로 일치하는 기존 목록이 없습니다.</p>}
    {duplicates.matches.length > 0 && <><p>같은 학생의 제공처·외부 ID가 겹치는 목록입니다. 일부 항목 겹침만으로 같은 강좌라고 확정하지 않습니다.</p>
        <ul>{duplicates.matches.map(match => <li key={JSON.stringify([match.sourceId, match.versionId])}>{match.title} · 원본 {match.sourceId} · 버전 {match.versionId}
          <span> · {match.matchedBy.course ? "강좌 ID 일치" : "강좌 ID 미확인"} · 항목 ID {match.matchedBy.items.length}개 겹침</span>
          <button disabled={!canChange || busy} onClick={() => void inspect(match.sourceId, match.versionId)}>기존 목록 상세 확인</button></li>)}</ul>
        {detail && <div><p>기존 원본: {detail.title} · 원본 {detail.sourceId} · 버전 {detail.versionId} · 항목 {detail.items.length}개</p>
          <ol>{detail.items.map(item => <li key={item.itemId}>{item.title} · 순서 {item.sequence} · {item.durationSeconds}초</li>)}</ol>
          <button disabled={!canChange || busy} onClick={() => onUse(detail)}>이 원본을 계획 선택에 사용</button></div>}
      </>}
    {error && <p role="alert">{error}</p>}
    {(duplicates.matches.length > 0 || state.needsDuplicateReconfirmation) && <button disabled={!canChange || busy || state.duplicateAccepted}
      onClick={onConfirm}>{state.needsDuplicateReconfirmation ? "변경된 후보 확인 후 같은 시도 재개" : "기존 목록과 별도 원본 등록 확인"}</button>}
    {state.duplicateAccepted && duplicates.matches.length > 0 && <p>별도 원본 등록을 확인했습니다. 아래 등록 버튼을 눌러야 저장됩니다.</p>}
    <button disabled={!canChange || busy} onClick={onCancel}>중복 확인 취소</button>
  </section>;
}
