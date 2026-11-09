import { useEffect, useRef, useState } from "react";
import { chatRequest, ChatApiError, type StudentBinding, type StudentTarget, type LearningView, type ProgressInput, type FeedbackInput } from "../llm-chat/llm-chat.api";
import { LearningRecorder } from "../llm-chat/LearningRecorder";
import { recordRejection } from "../llm-chat/record-errors";
import { duration } from "../llm-chat/PlanPreview";
import { LearningListController } from "./controller";
import { learningListApi } from "./api";
import { addRow, updateRow, removeRow, issuesByField } from "./draft";
import type { SourceDraft, SourceItemDraft, UserSource } from "./types";
import type { CatalogLearningSource } from "../../../apps/api/src/learning-source/learning-source.types";
import { sendSourceChat, SourceChatError, type SourceDraftCard } from "./source-chat";

type Basis = { planId: string | null; currentVersionId: string | null; planRevision: number; completionRevision: number; sourceHash: string };
type Assignment = { itemKey: string; segmentKey: string; date: string; order: number; durationSeconds: number; startOffsetSeconds: number; endOffsetSeconds: number };
type Selection = { kind: "user"; sourceId: string; versionId: string } | { kind: "catalog"; subjectCode: string; courseId: string };
type SourceCandidate = { selection: Selection; title: string; subjectCode: string; visibility: "public" | "private"; providerName: string | null; itemCount: number; totalDurationSeconds: number; reason?: string };
type Candidate = { format?: "sources-v1"; sourceSnapshots?: UserSource[]; catalogSnapshot: Array<{ subjectCode: string; catalog: { course: { id: string; title: string; provider?: { id: string; name: string }; sourceUrl?: string | null }; lessons: Array<{ id: string; title: string; sourceUrl?: string | null }> } }>;
  items: Array<{ itemKey: string; courseId: string; lessonId: string; reference?: { itemId: string; sourceId: string; versionId: string } }>; assignments: Assignment[];
  normalizedDays: Array<{ date: string; capacitySeconds: number }>;
  conditions: { startDate: string; deadlineDate: string; availableSecondsPerDay: number; dateOverrides: Array<{ date: string; totalSeconds: number }> } };
type Snapshot = { plan: { studentId: string }; basis: Basis; version: { candidate: Candidate; versionNumber: number }; learningView: LearningView };
type Proposal = { kind: "proposed"; proposal: { proposalId: string; studentId?: string; expectedBasis: Basis }; candidate: Candidate;
  diff: { affectedDates?: string[]; changedSegmentKeys?: string[]; addedSourceIds?: string[]; removedSourceIds?: string[]; addedCourseIds?: string[]; removedCourseIds?: string[]; noChange?: boolean };
  warnings: Array<string | { message?: string }> };
type NotPlannable = { kind: string; code?: string; message?: string; shortageSeconds?: number;
  alternatives?: Array<{ kind: string; deadlineDate?: string; additionalCapacitySecondsLowerBound?: number }> };
type Attempt = { kind: "progress" | "feedback"; payload: (ProgressInput | FeedbackInput) & { idempotencyKey: string } };
const api = "/api/source-learning-plans";
const numeric = (value: string): number | undefined => value === "" ? undefined : Number(value);
function itemTitle(candidate: Candidate, key: string) {
  const item = candidate.items.find(entry => entry.itemKey === key); const ref = item?.reference;
  return (candidate.sourceSnapshots ?? []).find(source => source.sourceId === ref?.sourceId && source.versionId === ref.versionId)?.items.find(entry => entry.itemId === ref?.itemId)?.title
    ?? candidate.catalogSnapshot.find(entry => entry.catalog.course.id === item?.courseId)?.catalog.lessons.find(entry => entry.id === item?.lessonId)?.title ?? "항목 제목 정보 없음";
}
type DraftCard = SourceDraftCard;
type Message = { role: "user" | "assistant"; content: string };
type SourceChat = { message: Message; proposalCards: Proposal[]; sourceDraftCards: DraftCard[]; toolResults: Array<{ message?: string }> };
const keyOf = (selection: Selection) => JSON.stringify(selection.kind === "user" ? ["user", selection.sourceId, selection.versionId] : ["catalog", selection.subjectCode, selection.courseId]);

export function SourcePlans() {
  const list = useRef(new LearningListController()).current;
  const [students, setStudents] = useState<StudentTarget[]>([]); const [studentId, setStudentId] = useState("");
  const [binding, setBinding] = useState<StudentBinding | null>(null); const [sources, setSources] = useState<UserSource[]>([]);
  const [revision, setRevision] = useState(0); const redraw = () => setRevision(value => value + 1);
  const [plan, setPlan] = useState<Snapshot | null>(null); const [proposal, setProposal] = useState<Proposal | null>(null);
  const [otherProposals, setOtherProposals] = useState<Proposal[]>([]);
  const [planFresh, setPlanFresh] = useState(false); const [stale, setStale] = useState(false);
  const [result, setResult] = useState(""); const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState<Attempt | null>(null); const [confirmPending, setConfirmPending] = useState(false);
  const [recordRejected, setRecordRejected] = useState(false);
  const [recordNeedsRefresh, setRecordNeedsRefresh] = useState(false);
  const [recorded, setRecorded] = useState({ progress: 0, feedback: 0 });
  const [selected, setSelected] = useState<string[]>([]); const [start, setStart] = useState(""); const [deadline, setDeadline] = useState("");
  const [candidates, setCandidates] = useState<SourceCandidate[]>([]); const [chosenCandidates, setChosenCandidates] = useState<SourceCandidate[]>([]);
  const [candidateQuery, setCandidateQuery] = useState(""); const [candidateDetail, setCandidateDetail] = useState<UserSource | CatalogLearningSource | null>(null);
  const [useSelection, setUseSelection] = useState(false); const [messages, setMessages] = useState<Message[]>([]);
  const [chatDraft, setChatDraft] = useState(""); const [draftCards, setDraftCards] = useState<DraftCard[]>([]); const [draftContext, setDraftContext] = useState<SourceDraft | null>(null);
  const [available, setAvailable] = useState(""); const [overrideDate, setOverrideDate] = useState(""); const [overrideSeconds, setOverrideSeconds] = useState("");
  const [extraOverrides, setExtraOverrides] = useState<Array<{ date: string; totalSeconds: number }>>([]);
  const [segment, setSegment] = useState(""); const [moveDate, setMoveDate] = useState(""); const [order, setOrder] = useState("");
  const [fromDate, setFromDate] = useState(""); const [todayMode, setTodayMode] = useState(""); const [todaySeconds, setTodaySeconds] = useState("");
  const [removeAll, setRemoveAll] = useState(false);
  const abort = useRef<AbortController | null>(null); const generation = useRef(0);
  const draftState = list.getState(); void revision;
  useEffect(() => { const controller = new AbortController(); void chatRequest<{ students: StudentTarget[] }>("/api/llm-chat/students", controller.signal)
    .then(data => setStudents(data.students)).catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "학생 조회 실패"); });
    return () => { generation.current++; controller.abort(); abort.current?.abort(); list.selectStudent(null); }; }, [list]);
  async function run<T>(action: (signal: AbortSignal) => Promise<T>, success: (data: T) => void, onFailure?: (failure: unknown) => void) {
    if (abort.current) return;
    const controller = new AbortController(); abort.current = controller; const epoch = generation.current; setBusy(true); setError("");
    try { const data = await action(controller.signal); if (epoch === generation.current && !controller.signal.aborted) success(data); }
    catch (failure) { if (epoch === generation.current && !controller.signal.aborted) { setError(failure instanceof Error ? failure.message : "서버 요청에 실패했습니다."); onFailure?.(failure); } }
    finally { if (epoch === generation.current && abort.current === controller) { abort.current = null; setBusy(false); } }
  }
  async function selectStudent(id: string) {
    generation.current++; abort.current?.abort(); abort.current = null; list.selectStudent(null); setBusy(false);
    setStudentId(id); setBinding(null); setSources([]); setPlan(null); setPlanFresh(false); setStale(false); setProposal(null); setOtherProposals([]); setResult(""); setError(""); setAttempt(null); setRecordRejected(false); setRecordNeedsRefresh(false); setConfirmPending(false); setSelected([]); redraw();
    setStart(""); setDeadline(""); setAvailable(""); setOverrideDate(""); setOverrideSeconds(""); setExtraOverrides([]); setSegment(""); setMoveDate(""); setOrder(""); setFromDate(""); setTodayMode(""); setTodaySeconds(""); setRemoveAll(false); setRecorded({ progress: 0, feedback: 0 });
    setCandidates([]); setChosenCandidates([]); setCandidateQuery(""); setCandidateDetail(null); setUseSelection(false); setMessages([]); setChatDraft(""); setDraftCards([]); setDraftContext(null);
    if (!id) return;
    await run(signal => chatRequest<StudentBinding>("/api/llm-chat/bind", signal, { studentId: id }), data => {
      if (data.studentId !== id) { setError("학생 연결이 일치하지 않습니다."); return; }
      setBinding(data); list.selectStudent(data); redraw();
    });
  }
  async function rebind() { if (!studentId) return; await run(signal => chatRequest<StudentBinding>("/api/llm-chat/bind", signal, { studentId }), data => {
    if (data.studentId !== studentId) { setError("학생 연결이 일치하지 않습니다."); return; } setBinding(data); list.selectStudent(data); redraw();
  }); }
  async function refreshSources() { if (!binding) return; await run(signal => learningListApi.query(binding.bindingToken, signal), data => setSources(data.sources)); }
  async function refreshPlan() { if (!binding) return; await run(async signal => {
    try { return await chatRequest<Snapshot>(api + "/current", signal, { bindingToken: binding.bindingToken }); }
    catch (failure) { if (failure instanceof ChatApiError && failure.status === 404 && failure.code === "NOT_FOUND") return null; throw failure; }
  }, data => { if (data && data.plan.studentId !== studentId) { setError("학생의 계획이 일치하지 않습니다."); setPlanFresh(false); return; }
    if (proposal && !confirmPending) { const expected = proposal.proposal.expectedBasis;
      const current = data?.basis; if (current ? expected.planId !== current.planId || expected.currentVersionId !== current.currentVersionId ||
        expected.planRevision !== current.planRevision || expected.completionRevision !== current.completionRevision : expected.planId !== null) setStale(true); }
    setPlan(data); setPlanFresh(true); if (data) setRecordNeedsRefresh(false); }, () => setPlanFresh(false)); }
  function updateDraft(value: Parameters<LearningListController["setDraft"]>[0]) { if (list.setDraft(value) && draftContext) setDraftContext({ ...value, orderConfirmed: false }); redraw(); }
  async function listAction(kind: "review" | "register") { if (busy) return; setBusy(true); try { await list[kind](); } finally { setBusy(false); redraw(); } }
  function selections(): Selection[] { const chosen: Selection[] = sources.filter(source => selected.includes(source.sourceId)).map(source => ({ kind: "user", sourceId: source.sourceId, versionId: source.versionId }));
    for (const candidate of chosenCandidates) if (!chosen.some(selection => keyOf(selection) === keyOf(candidate.selection))) chosen.push(candidate.selection);
    return chosen; }
  async function queryCandidates(recommend: boolean) { if (!binding) return;
    await run(signal => chatRequest<{ candidates: SourceCandidate[]; placementComputed?: false }>(`/api/learning-sources/candidates/${recommend ? "recommend" : "query"}`, signal,
      { bindingToken: binding.bindingToken, ...(candidateQuery.trim() ? { query: candidateQuery.trim() } : {}) }), data => { setCandidates(data.candidates); setCandidateDetail(null); }); }
  async function inspectCandidate(selection: Selection) { if (!binding) return;
    await run(signal => chatRequest<{ source: UserSource | CatalogLearningSource }>("/api/learning-sources/candidates/get", signal,
      { bindingToken: binding.bindingToken, selection }), data => setCandidateDetail(data.source)); }
  function receiveProposals(cards: Proposal[]) {
    const own = cards.filter(card => card?.kind === "proposed" && card.proposal && (!card.proposal.studentId || card.proposal.studentId === studentId));
    const known = new Set([...(proposal ? [proposal] : []), ...otherProposals].map(card => card.proposal.proposalId));
    const fresh = own.filter(card => { if (known.has(card.proposal.proposalId)) return false; known.add(card.proposal.proposalId); return true; });
    if (!fresh.length) return;
    if (proposal) setOtherProposals(current => [...current, ...fresh]);
    else { setProposal(fresh[0]); setOtherProposals(current => [...current, ...fresh.slice(1)]); setStale(false); }
  }
  function receiveDrafts(cards: DraftCard[]) {
    setDraftCards(current => { const seen = new Set(current.map(card => JSON.stringify(card)));
      return [...current, ...cards.filter(card => { const key = JSON.stringify(card); if (seen.has(key)) return false; seen.add(key); return true; })]; });
  }
  async function sendMessage() { if (!binding || !chatDraft.trim() || attempt || confirmPending) return;
    const next: Message[] = [...messages, { role: "user", content: chatDraft.trim() }];
    await run(signal => sendSourceChat<SourceChat>({ bindingToken: binding.bindingToken, messages: next,
      ...(draftContext ? { draftContext } : {}) }, signal), data => {
      if (data.message?.role !== "assistant" || !Array.isArray(data.sourceDraftCards) || !Array.isArray(data.proposalCards) ||
        data.proposalCards.some(card => card.proposal.studentId && card.proposal.studentId !== studentId)) { setError("대화 응답을 확인하지 못했습니다. 입력은 유지됩니다."); return; }
      setMessages([...next, data.message]); setChatDraft(""); receiveDrafts(data.sourceDraftCards); receiveProposals(data.proposalCards);
      const notice = data.toolResults?.map(entry => entry.message).filter(Boolean).join(" "); if (notice) setResult(notice);
    }, failure => {
      setError((failure instanceof Error ? failure.message : "대화 요청에 실패했습니다.") + " 다시 보내면 제공사 요청 비용이 추가될 수 있습니다.");
      if (!(failure instanceof SourceChatError) || !failure.cards) return;
      receiveDrafts(failure.cards.sourceDraftCards);
      const cards = failure.cards.proposalCards as Proposal[]; receiveProposals(cards);
      const guidance = failure.cards.toolResults.map(entry => entry.message).filter(Boolean).join(" ");
      if (cards.length || failure.cards.sourceDraftCards.length || guidance) setResult(["대화 설명은 실패했습니다.", guidance,
        cards.length || failure.cards.sourceDraftCards.length ? "서버에서 반환한 변경안 또는 초안이 있습니다. 직접 검토해주세요." : ""].filter(Boolean).join(" "));
    }); }
  function useDraft(card: DraftCard) {
    if (draftState?.attempt) { setError("등록 결과를 확인한 뒤 초안을 가져와주세요."); return; }
    if (draftState && (draftState.draft.title || draftState.draft.items?.length) && !window.confirm("현재 입력 중인 목록을 대화 초안으로 바꿀까요?")) return;
    const draft = { ...card.draft, orderConfirmed: false }; if (list.setDraft(draft)) { setDraftContext(draft); redraw(); }
  }
  const overrides = [...extraOverrides, ...(overrideDate && overrideSeconds !== "" ? [{ date: overrideDate, totalSeconds: Number(overrideSeconds) }] : [])];
  async function propose(kind: "create" | "adjust" | "rebalance") {
    if (!binding || attempt || confirmPending) return;
    if (!!overrideDate !== (overrideSeconds !== "")) { setError("예외 날짜와 총시간을 함께 입력해주세요."); return; }
    const data = kind === "create" ? { sourceSelections: selections(), ...(start ? { startDate: start } : {}), deadlineDate: deadline, availableSecondsPerDay: Number(available), ...(overrides.length ? { dateOverrides: overrides } : {}) }
      : kind === "adjust" ? { expectedBasis: plan?.basis, moves: [{ segmentKey: segment, date: moveDate, order: Number(order) }] }
      : { expectedBasis: plan?.basis, ...(fromDate ? { fromDate } : {}), ...(deadline ? { deadlineDate: deadline } : {}), ...(available !== "" ? { availableSecondsPerDay: Number(available) } : {}),
        ...(overrides.length ? { dateOverrides: overrides } : {}), ...(todayMode && todaySeconds !== "" ? { todayTime: { mode: todayMode, seconds: Number(todaySeconds) } } : {}), ...(removeAll ? { sourceSelections: [] } : useSelection ? { sourceSelections: selections() } : {}) };
    await run(signal => chatRequest<Proposal | NotPlannable>(api + "/proposals/" + kind, signal, { bindingToken: binding.bindingToken, ...data }), response => {
      if (response.kind === "proposed" && "proposal" in response) { receiveProposals([response]); setResult(""); }
      else { const outcome = response as NotPlannable;
        const alternatives = outcome.alternatives?.map(item => item.kind === "extend-deadline" && item.deadlineDate ? `기한 연장 대안: ${item.deadlineDate}`
          : item.kind === "increase-time" && typeof item.additionalCapacitySecondsLowerBound === "number" ? `추가 시간 하한: ${duration(item.additionalCapacitySecondsLowerBound)} (이 시간만 추가해도 성공한다는 보장은 없습니다.)` : "").filter(Boolean) ?? [];
        setResult([outcome.message ?? "조건을 확인하고 다시 요청해주세요.", ...alternatives].join(" ")); }
    });
  }
  async function confirm() { if (!binding || !proposal || attempt || abort.current || stale) return; setConfirmPending(true); let saved = false;
    await run(signal => chatRequest(api + "/proposals/" + encodeURIComponent(proposal.proposal.proposalId) + "/confirm", signal,
      { bindingToken: binding.bindingToken, expectedBasis: proposal.proposal.expectedBasis }), () => { saved = true; setProposal(null); setConfirmPending(false); setPlanFresh(false); setResult("계획이 확정됐습니다. 현재 계획을 다시 조회합니다."); }, failure => {
        if (failure instanceof ChatApiError && failure.status === 409) { setStale(true); setConfirmPending(false); setPlanFresh(false); }
      }); if (saved) await refreshPlan(); }
  async function record(next: Attempt) { if (!binding || abort.current || (attempt && attempt.payload.idempotencyKey !== next.payload.idempotencyKey)) return; setAttempt(next); setRecordRejected(false); let saved = false;
    await run(signal => chatRequest<{ replayed: boolean; progress?: unknown; completion?: unknown }>(api + "/" + next.kind, signal, { bindingToken: binding.bindingToken, ...next.payload }), data => {
      if (typeof data.replayed !== "boolean" || (next.kind === "progress" ? !data.progress : !data.completion)) { setError("기록 결과를 확인하지 못했습니다. 같은 기록으로 재시도해주세요."); return; }
      saved = true; setAttempt(null); if (proposal) setStale(true); setPlanFresh(false); setRecorded(old => ({ ...old, [next.kind]: old[next.kind] + 1 })); setResult("기록을 저장했습니다. 현재 계획을 다시 조회합니다.");
    }, failure => { const classification = recordRejection(failure, next.kind); setRecordRejected(classification.rejected);
      if (classification.needsRefresh) { setRecordNeedsRefresh(true); setPlanFresh(false); } }); if (saved) await refreshPlan(); }
  const fields = draftState ? issuesByField(draftState.issues) : null;
  const disabled = busy || !binding; const locked = disabled || !!attempt || confirmPending || (!!plan && !planFresh);
  return <main className="llm-chat"><header><h1>직접 목록과 학습 계획</h1><a href="/">학습 여정으로</a></header>
    <p>목록 등록과 계획 제안·확정은 별도입니다. 자동 시청 추적 없이 직접 기록합니다.</p>
    <label>학습할 학생 <select value={studentId} disabled={busy || !!attempt || confirmPending || !!draftState?.attempt} onChange={event => void selectStudent(event.target.value)}>
      <option value="">학생 선택</option>{students.map(student => <option key={student.studentId} value={student.studentId}>{student.studentId}</option>)}</select></label>
    {studentId && <button disabled={busy} onClick={() => void rebind()}>같은 학생 다시 연결</button>}
    {error && <p role="alert">{error} 마지막 정상 상태를 유지합니다.</p>}{result && <p role="status">{result}</p>}
    {binding && <section aria-label="학습 목록 대화"><h2>담임과 학습 목록 대화</h2>
      <p>대화 초안은 아직 등록되거나 계획에 적용되지 않습니다. 내용을 확인하고 직접 순서를 확인해주세요.</p>
      <div role="log" aria-label="학습 목록 대화 내용">{messages.map((message, index) => <p key={index}><strong>{message.role === "user" ? "나" : "담임"}:</strong> {message.content}</p>)}</div>
      <button disabled={locked || (!messages.length && !draftCards.length)} onClick={() => { setMessages([]); setChatDraft(""); setDraftCards([]); setDraftContext(null); }}>새 대화</button>
      <label>대화 메시지 <textarea value={chatDraft} maxLength={4000} disabled={locked} onChange={event => setChatDraft(event.target.value)} /></label>
      <button disabled={locked || !chatDraft.trim()} onClick={() => void sendMessage()}>대화 보내기</button>
      {draftCards.map((card, index) => <section key={index} aria-label="대화 목록 초안"><h3>검토가 필요한 목록 초안</h3>
        <p>{typeof card.draft.title === "string" ? card.draft.title : "목록 제목 미입력"} · 순서 확인 필요</p>
        <ul>{card.draft.items?.map((item, i) => <li key={i}>{typeof item.title === "string" ? item.title : "제목 미입력"} · {typeof item.durationSeconds === "number" ? duration(item.durationSeconds) : "시간 미입력"}</li>)}</ul>
        {card.issues.map((issue, i) => <p key={i}>{issue.rowIndex === undefined ? "목록" : `항목 ${issue.rowIndex + 1}`} · {issue.message}</p>)}
        <button disabled={locked || !!draftState?.attempt} onClick={() => useDraft(card)}>초안을 입력란에서 정정하기</button></section>)}
    </section>}
    {draftState && <section aria-label="직접 목록 입력"><h2>직접 목록 입력</h2>
      <label>목록 제목 <input value={String(draftState.draft.title ?? "")} disabled={disabled || !!draftState.attempt} onChange={e => updateDraft({ ...draftState.draft, title: e.target.value })} /></label>
      <label>과목 또는 분류 <input value={String(draftState.draft.subjectCode ?? "")} disabled={disabled || !!draftState.attempt} onChange={e => updateDraft({ ...draftState.draft, subjectCode: e.target.value })} /></label>
      <label>목록 출처 이름 (선택) <input value={String(draftState.draft.source?.providerName ?? "")} disabled={disabled || !!draftState.attempt}
        onChange={e => updateDraft({ ...draftState.draft, source: { ...draftState.draft.source, providerName: e.target.value } })} /></label>
      <label>목록 링크 (선택) <input value={String(draftState.draft.source?.url ?? "")} disabled={disabled || !!draftState.attempt}
        onChange={e => updateDraft({ ...draftState.draft, source: { ...draftState.draft.source, url: e.target.value } })} /></label>
      {draftState.draft.items?.map((row, index) => <fieldset key={index} disabled={disabled || !!draftState.attempt}><legend>항목 {index + 1}</legend>
        {([ ["title", "강의 제목"], ["sequence", "명시 순서"], ["durationSeconds", "소요 시간(초)"] ] as const).map(([key, label]) => <label key={key}>{label} <input type={key === "title" ? "text" : "number"} value={String(row[key] ?? "")}
          onChange={event => { const value = key === "title" ? event.target.value : numeric(event.target.value); updateDraft(updateRow(draftState.draft, index, { ...row, [key]: value } as SourceItemDraft)); }} /></label>)}
        <label>강의 링크 (선택) <input value={String(row.source?.url ?? "")} onChange={event => updateDraft(updateRow(draftState.draft, index, { ...row, source: { ...row.source, url: event.target.value } }))} /></label>
        {Object.values(fields?.rows[index] ?? {}).flat().map((issue, i) => <p role="alert" key={i}>{issue.message}</p>)}
        <button onClick={() => updateDraft(removeRow(draftState.draft, index))}>항목 삭제</button></fieldset>)}
      <button disabled={disabled || !!draftState.attempt} onClick={() => updateDraft(addRow(draftState.draft))}>항목 추가</button>
      <label><input type="checkbox" checked={draftState.draft.orderConfirmed === true} disabled={disabled || !!draftState.attempt} onChange={event => updateDraft({ ...draftState.draft, orderConfirmed: event.target.checked })} />명시된 학습 순서를 확인했습니다</label>
      {Object.values(fields?.list ?? {}).flat().map((issue, i) => <p role="alert" key={i}>{issue.message}</p>)}
      {draftState.error && <p role="alert">{draftState.error}</p>}
      <button disabled={disabled} onClick={() => void listAction("review")}>목록 검토</button>
      {draftState.review && <><h3>검토한 목록</h3><p>{draftState.review.draft.title} · {draftState.review.draft.subjectCode}</p>
        <ol>{draftState.review.draft.items.map(row => <li key={row.sequence}>{row.sequence} · {row.title} · {duration(row.durationSeconds)}</li>)}</ol>
        <button disabled={disabled || !!draftState.registered} onClick={() => void listAction("register")}>{draftState.attempt ? "같은 목록 등록 재시도" : "검토한 목록 등록"}</button></>}
      {draftState.registered && <p>목록이 등록됐습니다. 아직 학습 계획은 변경되지 않았습니다.</p>}
    </section>}
    {binding && <section aria-label="개인 목록 계획"><h2>개인 목록 계획</h2><button disabled={busy} onClick={() => void refreshSources()}>등록 목록 조회</button>
      {sources.map(source => <label key={source.sourceId}><input type="checkbox" disabled={locked} checked={selected.includes(source.sourceId)} onChange={event => setSelected(old => event.target.checked ? [...old, source.sourceId] : old.filter(id => id !== source.sourceId))} />{source.title} · {source.subjectCode} · 버전 {source.versionNumber}</label>)}
      <section aria-label="학습 후보"><h3>학습 후보 검색·선택</h3><label>후보 검색어 <input value={candidateQuery} onChange={event => setCandidateQuery(event.target.value)} /></label>
        <button disabled={locked} onClick={() => void queryCandidates(false)}>후보 조회</button><button disabled={locked} onClick={() => void queryCandidates(true)}>후보 추천</button>
        <p>공통 후보 추천은 접근 가능한 공개 강좌와 개인 목록의 선택 안내입니다. 일정 가능성을 보장하지 않으며 기존 데모 추천과 별개입니다.</p>
        {candidates.map(candidate => <div key={keyOf(candidate.selection)}><label><input type="checkbox" disabled={locked}
          checked={chosenCandidates.some(entry => keyOf(entry.selection) === keyOf(candidate.selection))} onChange={event => setChosenCandidates(old => event.target.checked ? [...old, candidate] : old.filter(entry => keyOf(entry.selection) !== keyOf(candidate.selection)))} />
          {candidate.title} · {candidate.subjectCode} · {candidate.selection.kind === "catalog" ? "공개 강좌" : "개인 목록"} · {candidate.providerName ?? (candidate.selection.kind === "catalog" ? "제공처 정보 없음" : "직접 입력")} · {candidate.itemCount}개 · {duration(candidate.totalDurationSeconds)}</label>
          {candidate.reason && <p>{candidate.reason}</p>}<button disabled={locked} onClick={() => void inspectCandidate(candidate.selection)}>후보 내용 확인</button></div>)}
        {candidateDetail && <div><h4>{candidateDetail.title} · {candidateDetail.source.providerName ?? "직접 입력"}</h4><ol>{candidateDetail.items.map(item => <li key={item.itemId}>{item.title} · {duration(item.durationSeconds)}</li>)}</ol></div>}
        {!!chosenCandidates.length && <p>선택한 후보: {chosenCandidates.map(candidate => `${candidate.title} (${candidate.providerName ?? "직접 입력"} · ${candidate.selection.kind === "catalog" ? "공개" : "개인"})`).join(" · ")}</p>}
      </section>
      <label>시작일 (선택) <input type="date" value={start} onChange={e => setStart(e.target.value)} /></label>
      <label>마감일 <input type="date" value={deadline} onChange={e => setDeadline(e.target.value)} /></label>
      <label>평소 하루 총시간(초) <input type="number" min="0" value={available} onChange={e => setAvailable(e.target.value)} /></label>
      <p>날짜 예외를 지정하면 기존 예외 목록 전체를 입력한 예외로 교체합니다. 입력하지 않으면 재편성 시 기존 예외를 유지합니다.</p>
      <label>예외 날짜 <input type="date" value={overrideDate} onChange={e => setOverrideDate(e.target.value)} /></label>
      <label>예외 총시간(초) <input type="number" min="0" value={overrideSeconds} onChange={e => setOverrideSeconds(e.target.value)} /></label>
      <button disabled={!overrideDate || overrideSeconds === ""} onClick={() => { setExtraOverrides(old => [...old, { date: overrideDate, totalSeconds: Number(overrideSeconds) }]); setOverrideDate(""); setOverrideSeconds(""); }}>날짜 예외 추가</button>
      <ul>{extraOverrides.map((day, index) => <li key={index}>{day.date} · {duration(day.totalSeconds)} <button onClick={() => setExtraOverrides(old => old.filter((_, i) => i !== index))}>예외 삭제</button></li>)}</ul>
      <button disabled={locked || !selections().length || !deadline || available === ""} onClick={() => void propose("create")}>계획 생성 제안</button>
      <button disabled={busy} onClick={() => void refreshPlan()}>현재 계획 조회</button>
      {plan && <><p>서버 계획 버전 {plan.version.versionNumber}</p><p>오늘 총한도 {duration(plan.learningView.today.totalSeconds)} · 실제 사용 {duration(plan.learningView.today.spentSeconds)} · 남은 시간 {duration(plan.learningView.today.remainingSeconds)}</p>
        <h3>오늘 예정</h3><ul>{plan.learningView.today.assignments.map(row => <li key={row.segmentKey}>{row.lessonTitle ?? "항목 제목 정보 없음"} · 예정 {duration(row.durationSeconds)} · 실제 미수강 {duration(row.remainingSeconds)}</li>)}</ul>
        <h3>전체 예정 일정</h3><ul>{plan.version.candidate.assignments.map(row => <li key={row.segmentKey}>{row.date} · {itemTitle(plan.version.candidate, row.itemKey)} · 예정 {duration(row.startOffsetSeconds)} ~ {duration(row.endOffsetSeconds)}</li>)}</ul>
        <h3>등록 목록과 선택 링크</h3><ul>{(plan.version.candidate.sourceSnapshots ?? []).map(source => <li key={source.versionId}>{source.title} · {source.source.providerName ?? "직접 입력"}
          <ul>{source.items.map(item => { const url = item.source.url ?? source.source.url; let safe = "";
            try { const parsed = new URL(url ?? ""); if (parsed.protocol === "https:" || parsed.protocol === "http:") safe = parsed.href; } catch { /* 링크가 없으면 수동 기록을 사용한다. */ }
            return <li key={item.itemId}>{item.title} {safe ? <a href={safe} target="_blank" rel="noopener noreferrer">학습 자료 열기</a> : <span>링크 없음 · 수동 기록 가능</span>}</li>; })}</ul></li>)}</ul>
        <ul>{plan.version.candidate.catalogSnapshot.map(entry => <li key={entry.catalog.course.id}>{entry.catalog.course.title} · {entry.catalog.course.provider?.name ?? "제공처 정보 없음"}</li>)}</ul>
        <label>이동할 예정 구간 <select value={segment} onChange={e => setSegment(e.target.value)}><option value="">구간 선택</option>{plan.version.candidate.assignments.map(row => <option key={row.segmentKey} value={row.segmentKey}>{row.date} · {itemTitle(plan.version.candidate, row.itemKey)}</option>)}</select></label>
        <label>이동 날짜 <input type="date" value={moveDate} onChange={e => setMoveDate(e.target.value)} /></label><label>날짜 내 순서 <input type="number" min="0" value={order} onChange={e => setOrder(e.target.value)} /></label>
        <button disabled={locked || !segment || !moveDate || order === ""} onClick={() => void propose("adjust")}>부분 이동 제안</button>
        <label>재편성 시작일 (선택) <input type="date" value={fromDate} onChange={e => setFromDate(e.target.value)} /></label>
        <label>오늘 시간 <select value={todayMode} onChange={e => setTodayMode(e.target.value)}><option value="">변경 없음</option><option value="total">오늘 총시간</option><option value="additional">지금부터 추가시간</option></select></label>
        <label>오늘 시간(초) <input type="number" min="0" value={todaySeconds} onChange={e => setTodaySeconds(e.target.value)} /></label>
        <label><input type="checkbox" checked={removeAll} onChange={e => setRemoveAll(e.target.checked)} />모든 목록을 명시적으로 제외</label>
        <label><input type="checkbox" checked={useSelection} disabled={removeAll} onChange={e => setUseSelection(e.target.checked)} />선택한 후보를 전체 구성으로 적용</label>
        <button disabled={locked} onClick={() => void propose("rebalance")}>전체 재편성 제안</button>
        <LearningRecorder key={studentId} view={plan.learningView} disabled={locked} recorded={recorded}
          onProgress={input => void record({ kind: "progress", payload: { ...input, idempotencyKey: crypto.randomUUID() } })}
          onFeedback={input => void record({ kind: "feedback", payload: { ...input, idempotencyKey: crypto.randomUUID() } })} />
      </>}
      {attempt && <><p>{recordRejected ? "서버가 기록을 거절했습니다. 같은 내용으로 재시도하거나 새 기록으로 수정할 수 있습니다." : "기록 결과가 불명확합니다. 같은 내용과 키로 재시도하세요."}</p>
        {recordNeedsRefresh && <p>다른 기록으로 현재 진도가 바뀌었습니다. 먼저 현재 계획을 다시 조회해주세요.</p>}
        <button disabled={busy} onClick={() => void record(attempt)}>같은 기록 재시도</button>
        {recordRejected && <button disabled={busy || recordNeedsRefresh} onClick={() => { setAttempt(null); setRecordRejected(false); setError(""); setResult("거절된 기록을 종료했습니다. 수정 후 저장하면 새 키의 별도 기록입니다."); }}>거절된 기록을 종료하고 새 기록으로 수정</button>}</>}
      {otherProposals.map((entry, index) => <section key={entry.proposal.proposalId} aria-label="다른 변경안">
        <p>다른 변경안 {index + 1} · 기한 {entry.candidate.conditions.deadlineDate} · 예정 구간 {entry.candidate.assignments.length}개</p>
        <button disabled={busy || !!attempt || confirmPending || (!!plan && !planFresh)} onClick={() => {
          setOtherProposals(current => [...current.filter(card => card.proposal.proposalId !== entry.proposal.proposalId), ...(proposal ? [proposal] : [])]);
          setProposal(entry); const expected = entry.proposal.expectedBasis; const current = plan?.basis;
          setStale(current ? expected.planId !== current.planId || expected.currentVersionId !== current.currentVersionId || expected.planRevision !== current.planRevision || expected.completionRevision !== current.completionRevision : expected.planId !== null);
        }}>이 변경안 검토</button></section>)}
      {proposal && <section aria-label="계획 변경안"><h3>계획 변경안 · 확인 대기</h3><p>현재 계획은 확인 전 변경되지 않습니다.</p>
        {plan ? <p>현재 기한 {plan.version.candidate.conditions.deadlineDate} · 하루 총시간 {duration(plan.version.candidate.conditions.availableSecondsPerDay)}</p> : <p>현재 등록된 개인 계획 없음</p>}
        <p>기한 {proposal.candidate.conditions.deadlineDate} · 하루 총시간 {duration(proposal.candidate.conditions.availableSecondsPerDay)}</p>
        <ul>{proposal.candidate.assignments.map(row => <li key={row.segmentKey}>{row.date} · {itemTitle(proposal.candidate, row.itemKey)} · {duration(row.startOffsetSeconds)} ~ {duration(row.endOffsetSeconds)}</li>)}</ul>
        {plan && <p>오늘 총한도: 현재 {duration(plan.learningView.today.totalSeconds)} → 변경 후 {(() => {
          const day = proposal.candidate.normalizedDays.find(entry => entry.date === plan.learningView.todayDate);
          return day ? duration(day.capacitySeconds) : "계획 기간 밖";
        })()}</p>}
        <p>영향 날짜: {proposal.diff.affectedDates?.join(" · ") || "없음"} · 변경된 예정 구간 {proposal.diff.changedSegmentKeys?.length ?? 0}개</p>
        <p>추가 목록: {[...(proposal.diff.addedSourceIds ?? []).map(id => proposal.candidate.sourceSnapshots?.find(source => source.sourceId === id)?.title ?? "제목 정보 없음"), ...(proposal.diff.addedCourseIds ?? []).map(id => proposal.candidate.catalogSnapshot.find(entry => entry.catalog.course.id === id)?.catalog.course.title ?? "제목 정보 없음")].join(" · ") || "없음"}</p>
        <p>제외 목록: {[...(proposal.diff.removedSourceIds ?? []).map(id => plan?.version.candidate.sourceSnapshots?.find(source => source.sourceId === id)?.title ?? "제목 정보 없음"), ...(proposal.diff.removedCourseIds ?? []).map(id => plan?.version.candidate.catalogSnapshot.find(entry => entry.catalog.course.id === id)?.catalog.course.title ?? "제목 정보 없음")].join(" · ") || "없음"}</p>
        {proposal.diff.noChange && <p>서버가 계산한 조건과 예정 일정이 현재와 같습니다.</p>}
        {proposal.warnings.map((warning, index) => { const message = typeof warning === "string" ? warning : warning.message; return message ? <p key={index}>{message}</p> : null; })}
        {stale && <p>변경안이 오래됐습니다. 현재 계획을 조회하고 새 제안을 요청해주세요.</p>}
        <button disabled={busy || !!attempt || stale || (!!plan && !planFresh)} onClick={() => void confirm()}>{confirmPending ? "같은 변경안 확정 재시도" : "변경안을 확인하고 적용"}</button></section>}
    </section>}
  </main>;
}
