import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { chatRequest, ChatApiError, type StudentBinding, type StudentTarget, type LearningView, type ProgressInput, type FeedbackInput } from "../llm-chat/llm-chat.api";
import { LearningRecorder } from "../llm-chat/LearningRecorder";
import { recordRejection } from "../llm-chat/record-errors";
import { duration } from "../llm-chat/PlanPreview";
import { allocationChanges } from "./allocation-changes";
import { LearningListController } from "./controller";
import { learningListApi } from "./api";
import { addRow, updateRow, removeRow, issuesByField } from "./draft";
import type { RestoredDuplicate, SourceDraft, SourceItemDraft, UserSource } from "./types";
import { sendSourceChat, recentConsultationMessages, repeatsConsultationQuestion, selectableComparison, readStudyFacts, SourceChatError, type StudyFacts, type ConsultationConditions, type SourceChatConsultation, type SourceChatMessage, type SourceDraftCard } from "./source-chat";
import { restWeekdaysLabel, SourceConsultationDetails } from "./SourceConsultationDetails";
import { DuplicateReview } from "./DuplicateReview";
import { SourceHideControls } from "./SourceHideControls";
import { publicSourceUrlIssues } from "../../../apps/api/src/learning-source/learning-source.public-url";
import type { LearningSourceMetadataSnapshot } from "../../../apps/api/src/learning-source/learning-source.types";
import { useSourceAccess, type AccessTarget } from "./useSourceAccess";
import { confirmationReplayNotice, isConfirmationReplay } from "../llm-chat/confirm-receipt";
import { readConsultationHandle, writeConsultationHandle, type ConsultationDelivery } from "./consultation-session";

type Basis = { planId: string | null; currentVersionId: string | null; planRevision: number; completionRevision: number; sourceHash: string };
type Assignment = { itemKey: string; segmentKey: string; date: string; order: number; durationSeconds: number; startOffsetSeconds: number; endOffsetSeconds: number };
type Selection = { kind: "user"; sourceId: string; versionId: string } | { kind: "catalog"; subjectCode: string; courseId: string };
type SourceCandidate = { selection: Selection; title: string; subjectCode: string; visibility: "public" | "private"; providerName: string | null; itemCount: number; totalDurationSeconds: number; reason?: string };
type CandidateDetail = Pick<UserSource, "title" | "source" | "items">;
type Candidate = { format?: "sources-v1"; sourceSnapshots?: LearningSourceMetadataSnapshot[]; catalogSnapshot: Array<{ subjectCode: string; catalog: { course: { id: string; title: string; provider?: { id: string; name: string } }; lessons: Array<{ id: string; title: string }> } }>;
  items: Array<{ itemKey: string; courseId: string; lessonId: string; durationSeconds: number; reference?: { itemId: string; sourceId: string; versionId: string } }>; assignments: Assignment[];
  normalizedDays: Array<{ date: string; capacitySeconds: number }>;
  conditions: ConsultationConditions & { deadlineDate: string; dateOverrides: NonNullable<ConsultationConditions["dateOverrides"]> } };
type Snapshot = { plan: { studentId: string }; basis: Basis; version: { candidate: Candidate; versionNumber: number }; learningView: LearningView };
type Proposal = { kind: "proposed"; proposal: { proposalId: string; studentId?: string; expectedBasis: Basis }; candidate: Candidate;
  diff: { affectedDates?: string[]; changedSegmentKeys?: string[]; addedSourceIds?: string[]; removedSourceIds?: string[]; addedCourseIds?: string[]; removedCourseIds?: string[]; noChange?: boolean };
  warnings: Array<string | { message?: string }> };
type NotPlannable = { kind: string; code?: string; message?: string; shortageSeconds?: number;
  alternatives?: Array<{ kind: string; deadlineDate?: string; additionalCapacitySecondsLowerBound?: number }> };
type Attempt = { kind: "progress" | "feedback"; payload: (ProgressInput | FeedbackInput) & { idempotencyKey: string } };
const api = "/api/source-learning-plans";
const numeric = (value: string): number | undefined => value === "" ? undefined : Number(value);
const offsetLabel = (seconds: number) => `${Math.floor(seconds / 60)}분 ${String(seconds % 60).padStart(2, "0")}초`;
function itemTitle(candidate: Candidate, key: string) {
  const item = candidate.items.find(entry => entry.itemKey === key); const ref = item?.reference;
  return (candidate.sourceSnapshots ?? []).find(source => source.sourceId === ref?.sourceId && source.versionId === ref.versionId)?.items.find(entry => entry.itemId === ref?.itemId)?.title
    ?? candidate.catalogSnapshot.find(entry => entry.catalog.course.id === item?.courseId)?.catalog.lessons.find(entry => entry.id === item?.lessonId)?.title ?? "항목 제목 정보 없음";
}
type DraftCard = SourceDraftCard;
type Message = SourceChatMessage & { displayContent?: string; independentAnswer?: string; studyFacts?: StudyFacts; invalidStudyFacts?: boolean };
type SourceChat = { message: SourceChatMessage; proposalCards: Proposal[]; sourceDraftCards: DraftCard[];
  toolResults: Array<{ message?: string;tool?:string;kind?:string;code?:string;delayMinutes?:number }>; consultation?: SourceChatConsultation; studyFacts?: unknown; todayTimePresentation?: unknown };

function presentationContent(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("content" in value)) return undefined;
  return typeof value.content === "string" && value.content.trim() ? value.content : undefined;
}

function answerMessage(data: SourceChat): Message {
  const facts = readStudyFacts(data.studyFacts);
  const invalidCapacity = !!data.studyFacts && typeof data.studyFacts === "object" && "kind" in data.studyFacts && data.studyFacts.kind === "capacity" && !facts;
  const displayContent = presentationContent(data.todayTimePresentation);
  const presentation = data.todayTimePresentation;
  const independentAnswer = displayContent && presentation && typeof presentation === "object" && "independentAnswer" in presentation &&
    typeof presentation.independentAnswer === "string" ? presentation.independentAnswer.trim() : undefined;
  return { role: data.message.role, content: data.message.content, ...(displayContent ? { displayContent } : {}),
    ...(independentAnswer ? { independentAnswer } : {}), ...(facts ? { studyFacts: facts } : invalidCapacity ? { invalidStudyFacts: true } : {}) };
}
function exactDuration(seconds: number) {
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60), remainder = seconds % 60;
  return [hours && `${hours}시간`, minutes && `${minutes}분`, remainder && `${remainder}초`].filter(Boolean).join(" ") || "0분";
}
function StudyFactsDetails({ facts }: { facts: StudyFacts }) {
  return <details aria-label="서버 계산 근거"><summary>서버 계산 근거 보기</summary>
    <p>총 가용 시간 부족</p><dl>
      <dt>남은 강의 분량</dt><dd>{exactDuration(facts.remainingSeconds)}</dd><dt>기간 내 가용 시간</dt><dd>{exactDuration(facts.availableSeconds)}</dd>
      <dt>최소 추가 시간 하한</dt><dd>{exactDuration(facts.minimumAdditionalSeconds)}</dd>
      {facts.deadlineAlternative && <><dt>서버가 확인한 기한 대안</dt><dd>{facts.deadlineAlternative}</dd></>}</dl>
  </details>;
}

function confirmationDateLabel(date: string, choices: string[]) {
  const [year, month, day] = date.split("-");
  const yearNeeded = choices.some(choice => choice.slice(0, 4) !== year);
  return (yearNeeded ? year + "년 " : "") + Number(month) + "월 " + Number(day) + "일";
}

function ChatHistory({ messages, historyStart, pocket }: { messages: Message[]; historyStart: number; pocket?: boolean }) {
  return messages.map(({ role, content, displayContent, independentAnswer, studyFacts, invalidStudyFacts }, index) => <Fragment key={index}>
    <p className={pocket ? role === "user" ? "user" : "teacher" : undefined}>
      {!pocket && <strong>{role === "user" ? "나" : "담임"} · </strong>}
      {displayContent ?? content}
    </p>
    {independentAnswer && <p className={pocket ? "teacher" : undefined}><strong>별도 질문 답변</strong> · {independentAnswer}</p>}
    {studyFacts && <StudyFactsDetails facts={studyFacts} />}{invalidStudyFacts && <p role="alert">서버의 수치 상세 형식을 확인하지 못했습니다.</p>}
  </Fragment>);
}
const keyOf = (selection: Selection) => JSON.stringify(selection.kind === "user" ? ["user", selection.sourceId, selection.versionId] : ["catalog", selection.subjectCode, selection.courseId]);
function planSources(candidate: Candidate) {
  return [...(candidate.sourceSnapshots ?? []).map(source => ({ title: source.title, descriptor: `${source.subjectCode} · 버전 ${source.versionNumber}`, count: source.items.length,
    selection: { kind: "user", sourceId: source.sourceId, versionId: source.versionId } satisfies Selection })),
  ...candidate.catalogSnapshot.map(({ subjectCode, catalog }) => ({ title: catalog.course.title, descriptor: `${subjectCode} · ${catalog.course.provider?.name ?? "공개 강좌"}`, count: catalog.lessons.length,
    selection: { kind: "catalog", subjectCode, courseId: catalog.course.id } satisfies Selection }))];
}
function proposalMatches(current: Basis, expected: Basis) {
  return current.planId === expected.planId && current.currentVersionId === expected.currentVersionId && current.planRevision === expected.planRevision &&
    current.completionRevision === expected.completionRevision;
}
function describePlanFailure(outcome: NotPlannable) {
  const explanation = outcome.code === "INSUFFICIENT_CAPACITY" ? "현재 공부 시간과 기한으로는 남은 강의를 배정할 수 없어요."
    : outcome.code === "SEARCH_LIMIT" ? "현재 조건으로 가능한 일정을 찾아내지 못했어요. 시간이나 기한을 확인한 뒤 다시 요청해주세요."
    : outcome.message ?? "계획에 필요한 조건을 확인하고 다시 요청해주세요.";
  const alternatives = outcome.alternatives?.map(item => item.kind === "extend-deadline" && item.deadlineDate ? `기한 연장 대안 ${item.deadlineDate}`
    : item.kind === "increase-time" && typeof item.additionalCapacitySecondsLowerBound === "number" ? `필요한 추가 시간은 최소 ${duration(item.additionalCapacitySecondsLowerBound)}입니다.` : "").filter(Boolean) ?? [];
  return [explanation, ...alternatives].join(" ");
}
function PlanChangeSummary({ card, before, comparable }: { card: Proposal; before: Snapshot | null; comparable: boolean }) {
  const next = card.candidate;
  const previous = comparable ? before?.version.candidate : undefined;
  const outgoing = previous ? planSources(previous) : [];
  const incoming = planSources(next);
  const outgoingIds = new Set(outgoing.map(source => keyOf(source.selection)));
  const incomingIds = new Set(incoming.map(source => keyOf(source.selection)));
  const added = incoming.filter(source => !outgoingIds.has(keyOf(source.selection)));
  const removed = outgoing.filter(source => !incomingIds.has(keyOf(source.selection)));
  const changes = previous ? allocationChanges([...new Set([...previous.items, ...next.items].map(item => item.itemKey))], previous.assignments, next.assignments) : [];
  const priorToday = previous && before?.learningView.today;
  const todayDate = before?.learningView.todayDate;
  const newToday = todayDate && next.normalizedDays.find(day => day.date === todayDate);
  const priorOverrides = new Map(previous?.conditions.dateOverrides?.map(day => [day.date, day.totalSeconds]));
  const nextOverrides = new Map(next.conditions.dateOverrides?.map(day => [day.date, day.totalSeconds]));
  const changedOverrides = previous ? [...new Set([...priorOverrides.keys(), ...nextOverrides.keys()])].filter(date => priorOverrides.get(date) !== nextOverrides.get(date)).sort() : [];
  const label = (seconds: number | undefined) => seconds === undefined ? "평소 한도 사용" : duration(seconds);
  return <>
    {!previous && <p>제안 기간 {next.conditions.startDate} ~ {next.conditions.deadlineDate} · 평소 하루 {duration(next.conditions.availableSecondsPerDay)} · 목록 {incoming.length}개, 강의 {next.items.length}개</p>}
    {previous && <>
      {(added.length > 0 || removed.length > 0) ? <ul>
        {added.map(source => <li key={keyOf(source.selection)}>추가 {source.title} · {source.count}강</li>)}
        {removed.map(source => <li key={keyOf(source.selection)}>계획에서 제외 {source.title} · {source.count}강</li>)}
      </ul> : <p>계획에 포함된 목록은 그대로입니다.</p>}
      {previous.conditions.startDate !== next.conditions.startDate && <p>계획 시작일 {previous.conditions.startDate} → {next.conditions.startDate}</p>}
      <p>{previous.conditions.deadlineDate === next.conditions.deadlineDate ? `기한 ${next.conditions.deadlineDate} 유지` : `기한 ${previous.conditions.deadlineDate} → ${next.conditions.deadlineDate}`}</p>
      <p>{previous.conditions.availableSecondsPerDay === next.conditions.availableSecondsPerDay ? `평소 하루 한도 ${duration(next.conditions.availableSecondsPerDay)} 유지`
        : `평소 하루 한도 ${duration(previous.conditions.availableSecondsPerDay)} → ${duration(next.conditions.availableSecondsPerDay)}`}</p>
      {priorToday && <p>{newToday && newToday.capacitySeconds === priorToday.totalSeconds ? `오늘 총한도 ${duration(priorToday.totalSeconds)} 유지`
        : `오늘 총한도: 현재 ${duration(priorToday.totalSeconds)} → 변경 후 ${newToday ? duration(newToday.capacitySeconds) : "계획 기간 밖"}`}</p>}
      <p>등록 목록과 실제 수강·완료·피드백 기록은 유지됩니다.</p>
    </>}
    {(next.conditions.restWeekdays !== undefined || !!previous?.conditions.restWeekdays?.length) &&
      <p>변경안의 매주 쉬는 요일 · {restWeekdaysLabel(next.conditions.restWeekdays)}</p>}
    {(next.conditions.maxItemsPerDay !== undefined || previous?.conditions.maxItemsPerDay !== undefined) &&
      <p>변경안의 하루 최대 강의 수 · {next.conditions.maxItemsPerDay === undefined ? "상한 없음" : `${next.conditions.maxItemsPerDay}강 · 이어보기 포함`}</p>}
    {before && !previous && <p>현재 계획을 다시 조회하면 변경 전후를 비교할 수 있습니다.</p>}
    <details><summary>날짜별 변경 상세{previous && changes.length > 0 ? ` ${changes.length}건` : ""}</summary>
      {changedOverrides.length > 0 && <ul>{changedOverrides.map(date => <li key={date}>{date} 한도 예외 · {label(priorOverrides.get(date))} → {label(nextOverrides.get(date))}</li>)}</ul>}
      {previous ? changes.length > 0 ? <ul>{changes.map(row => <li key={JSON.stringify([row.date, row.itemKey])}>
        {row.date} · {itemTitle(row.before ? previous : next, row.itemKey)} · {duration(row.before)} → {duration(row.after)}
      </li>)}</ul> : <p>날짜별 배정 시간은 그대로입니다.</p>
        : next.assignments.length > 0 ? <ul>{next.assignments.map(row => <li key={row.segmentKey}>
          {row.date} · {itemTitle(next, row.itemKey)} · {duration(row.startOffsetSeconds)} ~ {duration(row.endOffsetSeconds)}
        </li>)}</ul> : <p>배정된 일정이 없습니다.</p>}
    </details>
    {card.warnings.map((warning, index) => { const message = typeof warning === "string" ? warning : warning.message; return message ? <p key={index}>{message}</p> : null; })}
  </>;
}

export type SourcePlansIntegration = { binding: { studentId: string; bindingToken: string }; request: typeof chatRequest;
  sendChat: typeof sendSourceChat; querySources: typeof learningListApi.query; queryVersion: typeof learningListApi.queryVersion; onLockChange?: (locked: boolean) => void;
  hideSource?: typeof learningListApi.hide; hiddenSourceId?: string | null; sourceListBusy?: boolean; restoredDuplicate?: RestoredDuplicate | null;
  reuseSource?: { source: UserSource; nonce: number } | null; consult?: {source: UserSource} | null; boardHost?: HTMLElement | null; reminderCard?:(minutes:number)=>ReactNode;
  detectPosition?: () => Promise<number>;
  pocket?: { screen: "board" | "chat" | "sources" | "outline" | "record"; setScreen: (screen: "board" | "chat" | "sources" | "outline" | "record") => void; fold: () => void; setRemaining: (count: number | null) => void };
  chatDraftStore?: { open(): Promise<string>; set(text: string): Promise<void>; flush(): Promise<void> };
  onDraftFlushChange?: (flush: (() => Promise<void>) | null) => void };
export function SourcePlans({ integration }: { integration?: SourcePlansIntegration } = {}) {
  const requestApi = integration?.request ?? chatRequest;
  const sendChat = integration?.sendChat ?? sendSourceChat;
  const [reminderMinutes,setReminderMinutes]=useState<number|null>(null);
  const list = useRef(new LearningListController()).current;
  const [students, setStudents] = useState<StudentTarget[]>([]); const [studentId, setStudentId] = useState(integration?.binding.studentId ?? "");
  const [binding, setBinding] = useState<StudentBinding | null>(integration ? { ...integration.binding, expiresAt: "" } : null); const [sources, setSources] = useState<UserSource[]>([]);
  const [revision, setRevision] = useState(0); const redraw = () => setRevision(value => value + 1);
  const [plan, setPlan] = useState<Snapshot | null>(null); const [proposal, setProposal] = useState<Proposal | null>(null);
  const accessTargets: AccessTarget[] = plan ? [
    ...(plan.version.candidate.sourceSnapshots ?? []).map(source => ({ kind: "user" as const, sourceId: source.sourceId, versionId: source.versionId, itemIds: source.items.map(item => item.itemId) })),
    ...plan.version.candidate.catalogSnapshot.map(({ catalog }) => ({ kind: "catalog" as const, courseId: catalog.course.id, itemIds: catalog.lessons.map(item => item.id) })),
  ] : [];
  const access = useSourceAccess(binding, accessTargets, requestApi);
  function safeSourceLink(candidate: Candidate, key: string): string | null {
    const item = candidate.items.find(entry => entry.itemKey === key); if (!item) return null;
    const ref = item.reference;
    if (ref) { const target = accessTargets.find(entry => entry.kind === "user" && entry.sourceId === ref.sourceId && entry.versionId === ref.versionId);
      return target ? access.link(target, ref.itemId) : null; }
    const target = accessTargets.find(entry => entry.kind === "catalog" && entry.courseId === item.courseId);
    return target ? access.link(target, item.lessonId) : null;
  }
  const [otherProposals, setOtherProposals] = useState<Proposal[]>([]);
  const [planFresh, setPlanFresh] = useState(false); const [stale, setStale] = useState(false);
  const [result, setResult] = useState(""); const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState<Attempt | null>(null); const [confirmPending, setConfirmPending] = useState(false);
  const [recordRejected, setRecordRejected] = useState(false);
  const [recordNeedsRefresh, setRecordNeedsRefresh] = useState(false);
  const [recorded, setRecorded] = useState({ progress: 0, feedback: 0 });
  const [completedFeedbackKey, setCompletedFeedbackKey] = useState("");
  const [reviewChoice, setReviewChoice] = useState("");
  const [selected, setSelected] = useState<string[]>([]); const [start, setStart] = useState(""); const [deadline, setDeadline] = useState("");
  const [candidates, setCandidates] = useState<SourceCandidate[]>([]); const [chosenCandidates, setChosenCandidates] = useState<SourceCandidate[]>([]);
  const [candidateQuery, setCandidateQuery] = useState(""); const [candidateDetail, setCandidateDetail] = useState<CandidateDetail | null>(null);
  const [useSelection, setUseSelection] = useState(false); const [messages, setMessages] = useState<Message[]>([]);
  const [pendingMessage, setPendingMessage] = useState<Message | null>(null);
  const [consultation, setConsultation] = useState<SourceChatConsultation | null>(null);
  const [consultationHandle, setConsultationHandle] = useState<{ id: string; revision: number } | null>(null);
  const [consultationLoading, setConsultationLoading] = useState(false);
  const [consultationExpired, setConsultationExpired] = useState(false);
  const [chatHistoryStart, setChatHistoryStart] = useState(0);
  const chatScope = useRef(0);
  const delivery = useRef<(ConsultationDelivery & { text?: string }) | null>(null);
  const statusReading = useRef(false);
  const [showDelivery, setShowDelivery] = useState(false);
  const [confirmationClock, setConfirmationClock] = useState(Date.now());
  const answering = useRef(false);
  useEffect(() => {
    const expiry = consultation?.confirmation?.expiresAt;
    if (!expiry || !Number.isFinite(Date.parse(expiry))) return;
    setConfirmationClock(Date.now());
    const timer = setTimeout(() => setConfirmationClock(Date.now()), Math.min(2147483647, Math.max(0, Date.parse(expiry) - Date.now()) + 1));
    return () => clearTimeout(timer);
  }, [consultation?.confirmation?.expiresAt]);
  const [chatDraft, setChatDraft] = useState(""); const [draftCards, setDraftCards] = useState<DraftCard[]>([]); const [draftContext, setDraftContext] = useState<SourceDraft | null>(null);
  const liveDraft = useRef("");
  const [draftReady, setDraftReady] = useState(!integration?.chatDraftStore);
  const [draftStorageError, setDraftStorageError] = useState(false);
  const [available, setAvailable] = useState(""); const [overrideDate, setOverrideDate] = useState(""); const [overrideSeconds, setOverrideSeconds] = useState("");
  const [extraOverrides, setExtraOverrides] = useState<Array<{ date: string; totalSeconds: number }>>([]);
  const [segment, setSegment] = useState(""); const [moveDate, setMoveDate] = useState(""); const [order, setOrder] = useState("");
  const [fromDate, setFromDate] = useState(""); const [todayMode, setTodayMode] = useState(""); const [todaySeconds, setTodaySeconds] = useState("");
  const [removeAll, setRemoveAll] = useState(false);
  const abort = useRef<AbortController | null>(null); const generation = useRef(0);
  const composer = useRef<HTMLTextAreaElement>(null);
  const chatScroll = useRef<HTMLDivElement>(null);
  const chatWaiting = useRef<HTMLParagraphElement>(null);
  const recordArea = useRef<HTMLDivElement>(null);
  const todayBoardRef = useRef<HTMLElement>(null);
  const nextStudyRef = useRef<HTMLElement>(null);
  const [focusAfterRefresh, setFocusAfterRefresh] = useState(false);
  const planToolsSummary = useRef<HTMLElement>(null);
  const [planToolsOpen, setPlanToolsOpen] = useState(false);
  const lastToken = useRef(integration?.binding.bindingToken);
  const [boardItem,setBoardItem] = useState({key:"", selection:0});
  const [attachment, setAttachment] = useState<UserSource | null>(null);
  const hiddenSources = useRef(new Set<string>());
  const sourceRefresh = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const store = integration?.chatDraftStore;
    if (!store) return;
    let active = true;
    void store.open().then(text => { if (active) { liveDraft.current = text; setChatDraft(text); setDraftReady(true); } }, () => {
      if (active) { setDraftStorageError(true); setDraftReady(true); }
    });
    integration?.onDraftFlushChange?.(() => store.flush());
    return () => { active = false; integration?.onDraftFlushChange?.(null); };
  }, [integration?.chatDraftStore]);
  function changeChatDraft(text: string) {
    liveDraft.current = text;
    setChatDraft(text);
    void integration?.chatDraftStore?.set(text).then(() => setDraftStorageError(false), () => setDraftStorageError(true));
  }
  async function restoreConsultation(source: UserSource, currentBinding: StudentBinding, scope: number, knownId?: string) {
    let selectedId = knownId;
    try {
      const persisted = await readConsultationHandle();
      const saved = !knownId || persisted?.id === knownId ? persisted :
        { studentId: currentBinding.studentId, sourceId: source.sourceId, versionId: source.versionId, id: knownId };
      if (scope !== chatScope.current) return;
      if (!saved || saved.studentId !== currentBinding.studentId || saved.sourceId !== source.sourceId || saved.versionId !== source.versionId) {
        const id = crypto.randomUUID();
        await writeConsultationHandle({ studentId: currentBinding.studentId, sourceId: source.sourceId, versionId: source.versionId, id });
        if (scope !== chatScope.current) return;
        setConsultationHandle({ id, revision: 0 }); setConsultationLoading(false); return;
      }
      selectedId = saved.id;
      if (saved.delivery) { delivery.current = saved.delivery; setShowDelivery(true); }
      const selection = { kind: "user" as const, sourceId: source.sourceId, versionId: source.versionId };
      const data = await requestApi<{ consultation: SourceChatConsultation }>(`${api}/consultations/resume`, new AbortController().signal,
        { bindingToken: currentBinding.bindingToken, selection, id: saved.id });
      if (scope !== chatScope.current) return;
      if (!data.consultation || data.consultation.id !== saved.id || !Number.isInteger(data.consultation.revision)) throw new Error("상담 복구 응답을 확인하지 못했습니다.");
      setConsultation(data.consultation); setConsultationHandle({ id: saved.id, revision: data.consultation.revision }); setConsultationLoading(false);
    } catch (failure) {
      if (scope !== chatScope.current) return;
      if (failure instanceof ChatApiError && failure.status === 404 && selectedId) {
        setConsultation(null); setConsultationHandle({ id: selectedId, revision: 0 }); setConsultationLoading(false); return;
      }
      setConsultationLoading(false); setError("상담 내용을 복구하지 못했습니다. 새 대화를 시작하거나 다시 연결해주세요.");
    }
  }
  useEffect(() => {
    if (!binding) return;
    const scope = chatScope.current;
    const controller = new AbortController();
    setConsultationLoading(true);
    void readConsultationHandle().then(async saved => {
      if (!saved || saved.studentId !== binding.studentId || scope !== chatScope.current || controller.signal.aborted) return;
      const data = await (integration?.querySources ?? learningListApi.query)(binding.bindingToken, controller.signal);
      if (!data.sources.some(item => item.ownerStudentId === binding.studentId && item.sourceId === saved.sourceId)) return;
      const { source } = await (integration?.queryVersion ?? learningListApi.queryVersion)(binding.bindingToken, saved.sourceId, saved.versionId, controller.signal);
      if (source.ownerStudentId !== binding.studentId || source.sourceId !== saved.sourceId || source.versionId !== saved.versionId) throw new Error("목록 버전이 일치하지 않습니다.");
      if (!source || scope !== chatScope.current || controller.signal.aborted) return;
      setAttachment(source);
      await restoreConsultation(source, binding, scope, saved.id);
    }).catch(() => { if (scope === chatScope.current && !controller.signal.aborted) setError("상담 내용을 복구하지 못했습니다. 다시 연결해주세요."); })
      .finally(() => { if (scope === chatScope.current && !controller.signal.aborted) setConsultationLoading(false); });
    return () => controller.abort();
  }, [binding?.studentId]);
  function changeAttachment(source: UserSource | null) {
    if (source?.sourceId === attachment?.sourceId && source?.versionId === attachment?.versionId) return;
    if (source?.sourceId !== attachment?.sourceId || source?.versionId !== attachment?.versionId) {
      chatScope.current++;
      delivery.current = null; setShowDelivery(false);
      setConsultation(null); setConsultationHandle(null); setConsultationLoading(!!source);
      setConsultationExpired(false);
      setChatHistoryStart(messages.length);
      setPendingMessage(null);
      setDraftContext(null);
      setResult("");
      if (consultationExpired) setError("");
    }
    setAttachment(source);
    if (source && binding) void restoreConsultation(source, binding, chatScope.current);
    else void writeConsultationHandle(null).catch(() => setError("상담 연결을 정리하지 못했습니다."));
  }
  function clearChat(keepInput = false) {
    chatScope.current++;
    delivery.current = null; setShowDelivery(false);
    setConsultation(null); setConsultationHandle(null); setConsultationLoading(false); setChatHistoryStart(0); setConsultationExpired(false);
    void writeConsultationHandle(null).catch(() => setError("상담 연결을 정리하지 못했습니다."));
    setMessages([]); setPendingMessage(null); setAttachment(null);
    setDraftCards([]); setDraftContext(null); setReminderMinutes(null);
    if (keepInput) { setError(""); setResult(""); }
    else changeChatDraft("");
  }
  useEffect(() => { if (integration?.restoredDuplicate) applyRestored(integration.restoredDuplicate); }, [integration?.restoredDuplicate, studentId]);
  useEffect(() => {
    const incoming = integration?.consult?.source;
    if (incoming && incoming.ownerStudentId === studentId && !hiddenSources.current.has(incoming.sourceId)) {
      changeAttachment(incoming); setDraftContext(null); composer.current?.focus();
    }
  }, [integration?.consult, studentId]);
  useEffect(() => { if (integration?.hiddenSourceId) excludeHiddenSource(integration.hiddenSourceId); }, [integration?.hiddenSourceId]);
  const draftState = list.getState(); void revision;
  useEffect(() => { const controller = new AbortController(); if (!integration) void chatRequest<{ students: StudentTarget[] }>("/api/llm-chat/students", controller.signal)
    .then(data => setStudents(data.students)).catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "학생 조회 실패"); });
    return () => { generation.current++; controller.abort(); abort.current?.abort(); abort.current = null; list.selectStudent(null); }; }, [list]);
  useEffect(() => { if (integration) void refreshPlan(); }, []);
  useEffect(() => { if (integration && lastToken.current !== integration.binding.bindingToken) {
    lastToken.current = integration.binding.bindingToken;
    const renewed = { ...integration.binding, expiresAt: "" };
    setBinding(renewed); setPlanFresh(false); void refreshPlan(renewed);
  } }, [integration?.binding.bindingToken]);
  useEffect(() => { if (proposal || otherProposals.length) setPlanToolsOpen(true); }, [proposal, otherProposals]);
  useEffect(() => { if (focusAfterRefresh) { focusToday(); setFocusAfterRefresh(false); } }, [plan, focusAfterRefresh]);
  useEffect(() => { const source = integration?.reuseSource?.source; if (!source || source.ownerStudentId !== studentId) return;
    if (hiddenSources.current.has(source.sourceId)) return;
    setPlanToolsOpen(true);
    setSources(current => [...current.filter(item => item.sourceId !== source.sourceId || item.versionId !== source.versionId), source]);
    const identity = keyOf({ kind: "user", sourceId: source.sourceId, versionId: source.versionId });
    setSelected(current => current.includes(identity) ? current : [...current, identity]);
    setResult("확인한 기존 원본을 계획 선택에 표시했습니다. 계획은 아직 바뀌지 않았습니다.");
  }, [integration?.reuseSource]);
  useEffect(() => { integration?.onLockChange?.(busy || !!attempt || confirmPending || !!pendingMessage); return () => integration?.onLockChange?.(false); }, [busy, attempt, confirmPending, pendingMessage]);
  async function run<T>(action: (signal: AbortSignal) => Promise<T>, success: (data: T) => void, onFailure?: (failure: unknown) => void) {
    if (abort.current) return;
    const controller = new AbortController(); abort.current = controller; const epoch = generation.current; setBusy(true); setError("");
    try { const data = await action(controller.signal); if (epoch === generation.current && !controller.signal.aborted) success(data); }
    catch (failure) { if (epoch === generation.current && !controller.signal.aborted) {
      if (failure instanceof ChatApiError && failure.code === "STUDENT_BINDING_INVALID") {
        setPlanFresh(false); setError("학생 연결이 만료됐습니다. 같은 학생 다시 연결을 눌러주세요.");
      } else setError(failure instanceof Error ? failure.message : "서버 요청에 실패했습니다.");
      onFailure?.(failure);
    } }
    finally { if (epoch === generation.current && abort.current === controller) { abort.current = null; setBusy(false); } }
  }
  async function selectStudent(id: string) {
    generation.current++; abort.current?.abort(); abort.current = null; list.selectStudent(null); setBusy(false);
    hiddenSources.current.clear(); clearChat();
    setStudentId(id); setBinding(null); setSources([]); setPlan(null); setPlanFresh(false); setStale(false); setProposal(null); setOtherProposals([]); setResult(""); setError(""); setAttempt(null); setRecordRejected(false); setRecordNeedsRefresh(false); setConfirmPending(false); setSelected([]); redraw();
    setStart(""); setDeadline(""); setAvailable(""); setOverrideDate(""); setOverrideSeconds(""); setExtraOverrides([]); setSegment(""); setMoveDate(""); setOrder(""); setFromDate(""); setTodayMode(""); setTodaySeconds(""); setRemoveAll(false); setRecorded({ progress: 0, feedback: 0 }); setCompletedFeedbackKey(""); setReviewChoice("");
    setCandidates([]); setChosenCandidates([]); setCandidateQuery(""); setCandidateDetail(null); setUseSelection(false);
    if (!id) return;
    await run(signal => requestApi<StudentBinding>("/api/llm-chat/bind", signal, { studentId: id }), data => {
      if (data.studentId !== id) { setError("학생 연결이 일치하지 않습니다."); return; }
      setBinding(data); list.selectStudent(data); redraw();
    });
  }
  async function rebind() { if (!studentId) return; await run(signal => requestApi<StudentBinding>("/api/llm-chat/bind", signal, { studentId }), data => {
    if (data.studentId !== studentId) { setError("학생 연결이 일치하지 않습니다."); return; } setBinding(data); list.selectStudent(data); redraw();
  }); }
  function replaceSources(data: { sources: UserSource[] }) {
    if (data.sources.some(source => source.ownerStudentId !== studentId)) throw new Error("학생의 목록 응답이 일치하지 않습니다.");
    if (data.sources.some(source => hiddenSources.current.has(source.sourceId))) throw new Error("숨긴 목록이 조회 결과에 남아 있습니다. 목록을 다시 조회해주세요.");
    setSources(data.sources);
  }
  function applyRestored({ source, sources: latest }: RestoredDuplicate) {
    if (source.ownerStudentId !== studentId) return;
    hiddenSources.current.delete(source.sourceId);
    setSources(latest.filter(item => item.ownerStudentId === studentId && !hiddenSources.current.has(item.sourceId)));
  }
  function excludeHiddenSource(sourceId: string) {
    hiddenSources.current.add(sourceId);
    setSources(current => current.filter(source => source.sourceId !== sourceId));
    setSelected(current => current.filter(identity => sources.some(source => source.sourceId !== sourceId &&
      identity === keyOf({ kind: "user", sourceId: source.sourceId, versionId: source.versionId }))));
    const keep = (entry: SourceCandidate) => entry.selection.kind !== "user" || entry.selection.sourceId !== sourceId;
    setCandidates(current => current.filter(keep)); setChosenCandidates(current => current.filter(keep)); setCandidateDetail(null);
    if (attachment?.sourceId === sourceId) changeAttachment(null);
  }
  async function refreshSources() { if (!binding) return; await run(signal => (integration?.querySources ?? learningListApi.query)(binding.bindingToken, signal), replaceSources); }
  async function hideSource(source: UserSource) {
    if (!binding || busy || !!attempt || confirmPending || integration?.sourceListBusy || source.ownerStudentId !== studentId || hiddenSources.current.has(source.sourceId)) return;
    const query = integration?.querySources ?? learningListApi.query;
    const hide = integration?.hideSource ?? learningListApi.hide;
    const epoch = generation.current; let saved = false;
    setResult("");
    await run(async signal => {
      await hide(binding.bindingToken, source.sourceId, signal);
      if (generation.current !== epoch || signal.aborted) throw new Error("학생 연결이 변경되었습니다.");
      saved = true; excludeHiddenSource(source.sourceId);
      return query(binding.bindingToken, signal);
    }, data => { replaceSources(data); setResult(`${source.title} 목록을 숨겼습니다. 현재 계획과 수강 기록은 유지됐습니다.`); },
    () => { if (saved) setError("목록은 숨겼지만 새 목록을 불러오지 못했습니다. 등록 목록을 다시 조회해주세요."); });
    if (saved && generation.current === epoch) requestAnimationFrame(() => sourceRefresh.current?.focus());
  }
  async function refreshPlan(target = binding, onLoaded?: () => void) { if (!target) return; await run(async signal => {
    try { return await requestApi<Snapshot>(api + "/current", signal, { bindingToken: target.bindingToken }); }
    catch (failure) { if (failure instanceof ChatApiError && failure.status === 404 && failure.code === "LEARNING_PLAN_NOT_FOUND") return null; throw failure; }
  }, data => { if (data && data.plan.studentId !== studentId) { setError("학생의 계획이 일치하지 않습니다."); setPlanFresh(false); return; }
    if (proposal && !confirmPending) { const expected = proposal.proposal.expectedBasis;
      const current = data?.basis; if (current ? expected.planId !== current.planId || expected.currentVersionId !== current.currentVersionId ||
        expected.planRevision !== current.planRevision || expected.completionRevision !== current.completionRevision : expected.planId !== null) setStale(true); }
    setPlan(data); setPlanFresh(true); if (data) { setRecordNeedsRefresh(false); onLoaded?.(); } }, () => setPlanFresh(false)); }
  function updateDraft(value: Parameters<LearningListController["setDraft"]>[0]) { if (list.setDraft(value) && draftContext) setDraftContext({ ...value, orderConfirmed: false }); redraw(); }
  async function listAction(kind: "review" | "register", metadataOnly = false) { if (busy) return; setBusy(true); try { if (kind === "review") await list.review({ metadataOnly }); else await list.register(); } finally { setBusy(false); redraw(); } }
  function selections(): Selection[] { const chosen: Selection[] = sources.filter(source => selected.includes(keyOf({ kind: "user", sourceId: source.sourceId, versionId: source.versionId }))).map(source => ({ kind: "user", sourceId: source.sourceId, versionId: source.versionId }));
    for (const candidate of chosenCandidates) if (!chosen.some(selection => keyOf(selection) === keyOf(candidate.selection))) chosen.push(candidate.selection);
    return chosen.filter(selection => selection.kind !== "user" || !hiddenSources.current.has(selection.sourceId)); }
  function combinedSelections(): Selection[] {
    const existing: Selection[] = plan ? [ ...(plan.version.candidate.sourceSnapshots ?? []).map(source => ({ kind: "user" as const, sourceId: source.sourceId, versionId: source.versionId })),
      ...plan.version.candidate.catalogSnapshot.map(entry => ({ kind: "catalog" as const, subjectCode: entry.subjectCode, courseId: entry.catalog.course.id })) ] : [];
    const merged = [...existing]; for (const choice of selections()) if (!merged.some(entry => keyOf(entry) === keyOf(choice))) merged.push(choice);
    return merged;
  }
  async function queryCandidates(recommend: boolean) { if (!binding) return;
    if (publicSourceUrlIssues({ query: candidateQuery }).length) { setError("검증되지 않은 링크가 있어 검색하지 않았습니다. 입력은 유지됩니다."); return; }
    await run(signal => requestApi<{ candidates: SourceCandidate[]; placementComputed?: false }>(`/api/learning-sources/candidates/${recommend ? "recommend" : "query"}`, signal,
      { bindingToken: binding.bindingToken, ...(candidateQuery.trim() ? { query: candidateQuery.trim() } : {}) }), data => { setCandidates(data.candidates.filter(candidate => candidate.selection.kind !== "user" || !hiddenSources.current.has(candidate.selection.sourceId))); setCandidateDetail(null); }); }
  async function inspectCandidate(selection: Selection) { if (!binding) return;
    if (integration && selection.kind === "user") { await run(signal => integration.queryVersion(binding.bindingToken, selection.sourceId, selection.versionId, signal), data => {
      if (data.source.ownerStudentId !== studentId || data.source.sourceId !== selection.sourceId || data.source.versionId !== selection.versionId) { setError("학생의 원본·버전 응답이 일치하지 않습니다."); return; }
      setCandidateDetail(data.source);
    }); return; }
    await run(signal => requestApi<{ source: CandidateDetail }>("/api/learning-sources/candidates/get", signal,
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
  function rememberDelivery(student: string, source: UserSource, id: string, pending: ConsultationDelivery | null) {
    return writeConsultationHandle({ studentId: student, sourceId: source.sourceId, versionId: source.versionId, id,
      ...(pending && { delivery: { requestId: pending.requestId, revision: pending.revision } }) });
  }
  async function checkDelivery(source = attachment, current = binding, handle = consultationHandle) {
    const pending = delivery.current;
    if (!pending || !source || !current || !handle || statusReading.current) return;
    const scope = chatScope.current;
    statusReading.current = true;
    setConsultationLoading(true);
    try {
      const recovered = await requestApi<SourceChat & { status: string }>(`${api}/consultations/request-status`, AbortSignal.timeout(15_000), {
        bindingToken: current.bindingToken, id: handle.id, selection: { kind: "user", sourceId: source.sourceId, versionId: source.versionId },
        revision: pending.revision, requestId: pending.requestId,
      });
      if (scope !== chatScope.current || delivery.current?.requestId !== pending.requestId) return;
      if (recovered.message?.role !== "assistant" || !Array.isArray(recovered.proposalCards) ||
        recovered.proposalCards.some(card => card.proposal.studentId && card.proposal.studentId !== current.studentId) ||
        recovered.consultation && (recovered.consultation.id !== handle.id || !Number.isInteger(recovered.consultation.revision))) {
        throw new Error("요청 상태를 확인하지 못했습니다.");
      }
      if (recovered.status === "unknown" || recovered.status === "processing") {
        setError(recovered.message.content); return;
      }
      if (!["processed", "pending", "expired", "confirmed", "invalidated"].includes(recovered.status)) throw new Error("요청 상태를 확인하지 못했습니다.");
      if (recovered.consultation && recovered.consultation.revision >= handle.revision) {
        setConsultation(recovered.consultation); setConsultationHandle({ id: handle.id, revision: recovered.consultation.revision });
      }
      if (pending.text) {
        const sent = pending.text;
        setMessages(previous => [...previous, { role: "user", content: sent }, answerMessage(recovered)]);
        if (liveDraft.current.trim() === sent) changeChatDraft("");
      }
      delivery.current = null; setShowDelivery(false); setError(""); setResult(pending.text && (readStudyFacts(recovered.studyFacts) || presentationContent(recovered.todayTimePresentation)) ? "" : presentationContent(recovered.todayTimePresentation) ?? recovered.message.content);
      receiveProposals(recovered.proposalCards);
      await rememberDelivery(current.studentId, source, handle.id, null);
    } catch {
      if (scope === chatScope.current) setError("요청 상태를 읽지 못했습니다. 입력을 보관했어요. 상태를 다시 확인해주세요.");
    } finally {
      statusReading.current = false;
      if (scope === chatScope.current) setConsultationLoading(false);
    }
  }
  async function sendMessage() { if (!binding || !chatDraft.trim() || abort.current || attempt || confirmPending || consultationExpired || consultationLoading || (attachment && !consultationHandle) || integration?.sourceListBusy) return;
    if (delivery.current) { await checkDelivery(); return; }
    const visibleAttachment = attachment && !hiddenSources.current.has(attachment.sourceId) ? attachment : null;
    const outgoing: Message = { role: "user", content: chatDraft.trim() };
    const next = [...messages, outgoing];
    const scopedMessages = next.slice(chatHistoryStart).map(({ role, content }) => ({ role, content }));
    const transportMessages = visibleAttachment ? recentConsultationMessages(scopedMessages) : scopedMessages;
    const scope = chatScope.current;
    setReminderMinutes(null);
    if (publicSourceUrlIssues({ messages: transportMessages, ...(draftContext ? { draftContext } : {}) }).length) { setError("대화 또는 초안에 전송할 수 없는 링크가 있습니다. 입력은 유지됩니다."); return; }
    setResult("");
    // 응답 전에는 표시만 추가한다. 실패하면 입력을 유지하고, 재시도에는 성공한 대화만 포함한다.
    if (integration?.pocket) setPendingMessage(outgoing);
    const handle = consultationHandle;
    const requestId = visibleAttachment && handle ? crypto.randomUUID() : undefined;
    await run(async signal => {
      if (visibleAttachment && handle && requestId) {
        const pending = { requestId, revision: handle.revision, text: outgoing.content };
        await rememberDelivery(binding.studentId, visibleAttachment, handle.id, pending);
        if (scope !== chatScope.current || signal.aborted) throw new DOMException("상담 연결이 바뀌었습니다.", "AbortError");
        delivery.current = pending;
      }
      return sendChat<SourceChat>({ bindingToken: binding.bindingToken, messages: transportMessages,
      ...(draftContext ? { draftContext } : {}),
      ...(visibleAttachment && { consultation: {
        selection: { kind: "user", sourceId: visibleAttachment.sourceId, versionId: visibleAttachment.versionId },
        id: consultationHandle!.id, revision: consultationHandle!.revision, requestId,
      } }),
      }, signal);
    }, data => {
      if (scope !== chatScope.current) return;
      setPendingMessage(null);
      if (data.message?.role !== "assistant" || !Array.isArray(data.sourceDraftCards) || !Array.isArray(data.proposalCards) ||
        data.proposalCards.some(card => card.proposal.studentId && card.proposal.studentId !== studentId)) {
        setShowDelivery(!!delivery.current); setError("대화 응답을 확인하지 못했습니다. 입력은 유지됩니다."); return;
      }
      if (visibleAttachment) {
        if (!data.consultation || data.consultation.id !== consultationHandle?.id || !Number.isInteger(data.consultation.revision)) {
          setShowDelivery(!!delivery.current); setError("상담 응답을 확인하지 못했습니다. 입력은 유지됩니다."); return;
        }
        setConsultation(data.consultation); setConsultationHandle({ id: data.consultation.id, revision: data.consultation.revision });
        delivery.current = null; setShowDelivery(false);
        void rememberDelivery(binding.studentId, visibleAttachment, data.consultation.id, null).catch(() => setDraftStorageError(true));
      }
      setMessages([...next, answerMessage(data)]);
      changeChatDraft(""); receiveDrafts(data.sourceDraftCards); receiveProposals(data.proposalCards);
      const delay=data.toolResults?.find(r=>r.tool==="suggest_local_reminder"&&r.kind==="local-reminder")?.delayMinutes;
      if(typeof delay==="number"&&Number.isInteger(delay)&&delay>=1&&delay<=1440)setReminderMinutes(delay);
      const facts = readStudyFacts(data.studyFacts);
      const shown = presentationContent(data.todayTimePresentation);
      const notice = [...new Set(data.toolResults?.filter(entry => !(facts && entry.kind === "not-plannable" && entry.code === facts.reason) &&
        !(shown && entry.tool === "propose_rebalance_plan" && entry.kind === "proposed"))
        .map(entry => entry.message?.trim()).filter((message): message is string => !!message) ?? [])]
        .filter(message => !data.message.content.includes(message) && !(data.consultation?.question
          && repeatsConsultationQuestion(message, data.consultation.question))).join(" ");
      if (notice) setResult(notice);
    }, failure => {
      if (scope !== chatScope.current) return;
      setPendingMessage(null);
      if (visibleAttachment && handle && delivery.current && (!(failure instanceof SourceChatError) || !failure.code ||
        failure.code === "LEARNING_SOURCE_INTERNAL_ERROR")) {
        setShowDelivery(true); void checkDelivery(visibleAttachment, binding, handle); return;
      }
      if (visibleAttachment && handle && delivery.current) {
        delivery.current = null; setShowDelivery(false);
        void rememberDelivery(binding.studentId, visibleAttachment, handle.id, null).catch(() => setDraftStorageError(true));
      }
      if (failure instanceof SourceChatError && failure.code === "CONSULTATION_STALE" && visibleAttachment && consultationHandle) {
        setConsultationLoading(true);
        setError("다른 요청으로 상담이 바뀌었습니다. 최신 조건을 다시 읽고 메시지를 확인한 뒤 직접 다시 보내주세요.");
        void restoreConsultation(visibleAttachment, binding, scope, consultationHandle.id);
        return;
      }
      if (failure instanceof SourceChatError && failure.code === "CONSULTATION_EXPIRED") {
        setConsultationExpired(true);
        setError("상담이 만료됐습니다. 새 대화를 시작하고 목록을 다시 첨부해주세요. 입력한 메시지는 유지됩니다.");
        return;
      }
      const failureMessage = (failure instanceof Error ? failure.message : "대화 요청에 실패했습니다.") + " 다시 보내면 제공사 요청 비용이 추가될 수 있습니다.";
      if (!(failure instanceof SourceChatError) || !failure.cards) { setError(failureMessage); return; }
      receiveDrafts(failure.cards.sourceDraftCards);
      const cards = failure.cards.proposalCards as Proposal[]; receiveProposals(cards);
      const guidance = [...new Set(failure.cards.toolResults.map(entry => entry.message?.trim()))]
        .filter(message => message && !failureMessage.includes(message)).join(" ");
      setError([failureMessage, guidance,
        cards.length || failure.cards.sourceDraftCards.length ? "서버에서 반환한 변경안 또는 초안이 있습니다. 직접 검토해주세요." : ""].filter(Boolean).join(" "));
    }); }
  async function answerConfirmation(answer: { kind: "accept"; date: string } | { kind: "revise" }) {
    const confirmation = consultation?.confirmation;
    if (!binding || !attachment || !consultationHandle || !confirmation || answering.current || abort.current || attempt || confirmPending || consultationLoading || consultationExpired || integration?.sourceListBusy || hiddenSources.current.has(attachment.sourceId) || consultation.id !== consultationHandle.id || consultation.revision !== consultationHandle.revision || !Number.isFinite(Date.parse(confirmation.expiresAt)) || Date.parse(confirmation.expiresAt) <= Date.now() || (answer.kind === "accept" && !confirmation.dates.includes(answer.date))) return;
    const scope = chatScope.current;
    const handle = consultationHandle;
    const selection = { kind: "user" as const, sourceId: attachment.sourceId, versionId: attachment.versionId };
    answering.current = true;
    try {
      await run(signal => requestApi<SourceChat>(api + "/consultations/answer", signal, {
        bindingToken: binding.bindingToken, id: handle.id, selection, revision: handle.revision, questionId: confirmation.id, answer,
      }), data => {
        if (scope !== chatScope.current) return;
        if (data.message?.role !== "assistant" || !Array.isArray(data.sourceDraftCards) || !Array.isArray(data.proposalCards) || data.proposalCards.some(card => card.proposal.studentId && card.proposal.studentId !== studentId) || !data.consultation || data.consultation.id !== handle.id || !Number.isInteger(data.consultation.revision) || data.consultation.revision <= handle.revision) {
          setError("확인 결과를 읽지 못했습니다. 상담을 다시 연결해주세요."); return;
        }
        const label = answer.kind === "accept" ? `네, ${confirmationDateLabel(answer.date, confirmation.dates)}로 할게요.` : "다른 날짜로 정할게요.";
        setMessages(current => [...current, { role: "user", content: label }, answerMessage(data)]);
        setConsultation(data.consultation); setConsultationHandle({ id: handle.id, revision: data.consultation.revision });
        receiveDrafts(data.sourceDraftCards); receiveProposals(data.proposalCards); setResult("");
      }, failure => {
        if (scope !== chatScope.current) return;
        if (failure instanceof ChatApiError && (failure.code === "CONSULTATION_STALE" || failure.code === "CONSULTATION_EXPIRED" || failure.code === "CONSULTATION_QUESTION_STALE")) {
          setConsultationLoading(true);
          setError("확인 질문이 바뀌었거나 만료됐습니다. 최신 상담을 다시 확인해주세요.");
          void restoreConsultation(attachment, binding, scope, handle.id);
        }
      });
    } finally { answering.current = false; }
  }
  function confirmationButtons(locked: boolean) {
    const pending = consultation?.confirmation;
    if (!pending || pending.field !== "deadlineDate" || !consultation?.question || !attachment || !consultationHandle || consultation.id !== consultationHandle.id || consultation.revision !== consultationHandle.revision || !Number.isFinite(Date.parse(pending.expiresAt)) || Date.parse(pending.expiresAt) <= confirmationClock) return null;
    return <div aria-label="날짜 확인 답변">
      {pending.dates.map(date => <button type="button" key={date} disabled={locked} onClick={() => void answerConfirmation({ kind: "accept", date })}>네, {confirmationDateLabel(date, pending.dates)}로</button>)}
      <button type="button" disabled={locked} onClick={() => void answerConfirmation({ kind: "revise" })}>다른 날짜로</button>
    </div>;
  }
  async function selectComparisonOption(optionId: string) {
    if (!consultation || !binding || !attachment || !consultationHandle || answering.current || abort.current || attempt || confirmPending ||
      consultationLoading || consultationExpired || delivery.current || integration?.sourceListBusy || hiddenSources.current.has(attachment.sourceId) ||
      attachment.ownerStudentId !== binding.studentId || consultation.id !== consultationHandle.id || consultation.revision !== consultationHandle.revision) return;
    const comparison = selectableComparison(consultation);
    if (!comparison?.optionIds.includes(optionId) || comparison.selectedOptionId === optionId) return;
    const scope = chatScope.current;
    const handle = consultationHandle;
    const source = attachment;
    const currentBinding = binding;
    const selection = { kind: "user" as const, sourceId: source.sourceId, versionId: source.versionId };
    function reload(message: string) {
      setConsultation(previous => previous && { ...previous, comparison: undefined });
      setConsultationLoading(true); setError(message);
      void restoreConsultation(source, currentBinding, scope, handle.id);
    }
    answering.current = true;
    setResult("");
    try {
      await run(signal => requestApi<{ consultation: SourceChatConsultation; stateChanged: false }>(api + "/consultations/select-option", signal, {
        bindingToken: binding.bindingToken, id: handle.id, selection, revision: handle.revision, comparisonId: comparison.id, optionId,
      }), data => {
        if (scope !== chatScope.current) return;
        const next = data.consultation;
        if (data.stateChanged !== false || next?.id !== handle.id || !Number.isInteger(next.revision) || next.revision <= handle.revision ||
          next.comparison?.id !== comparison.id || next.comparison.selectedOptionId !== optionId || !selectableComparison(next)) {
          reload("선택 결과를 확인하지 못했습니다. 최신 상담을 다시 읽을게요."); return;
        }
        setConsultation(next); setConsultationHandle({ id: handle.id, revision: next.revision });
        setResult("선택한 안을 상담 조건에 반영했습니다.");
      }, failure => {
        if (scope !== chatScope.current) return;
        if (failure instanceof ChatApiError && ["CONSULTATION_STALE", "CONSULTATION_EXPIRED", "CONSULTATION_COMPARISON_STALE"].includes(failure.code)) {
          reload("비교가 바뀌었거나 만료됐습니다. 최신 상담을 다시 확인해주세요.");
        }
      });
    } finally { answering.current = false; }
  }
  function consultationDetails(locked: boolean, compact = false) {
    if (!consultation) return null;
    const selectionAvailable = attachment && binding && attachment.ownerStudentId === binding.studentId && !hiddenSources.current.has(attachment.sourceId) &&
      consultation.id === consultationHandle?.id && consultation.revision === consultationHandle.revision;
    return <SourceConsultationDetails consultation={consultation}
      answer={consultation.confirmation ? consultation.question ?? "" : messages.at(-1)?.displayContent ?? messages.at(-1)?.content ?? ""} compact={compact}
      onSelectOption={selectionAvailable ? optionId => void selectComparisonOption(optionId) : undefined}
      selectionDisabled={locked || consultationLoading || consultationExpired || showDelivery || !!pendingMessage} />;
  }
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
        ...(overrides.length ? { dateOverrides: overrides } : {}), ...(todayMode && todaySeconds !== "" ? { todayTime: { mode: todayMode, seconds: Number(todaySeconds) } } : {}), ...(integration ? { sourceSelections: combinedSelections() } : removeAll ? { sourceSelections: [] } : useSelection ? { sourceSelections: selections() } : {}) };
    await run(signal => requestApi<Proposal | NotPlannable>(api + "/proposals/" + kind, signal, { bindingToken: binding.bindingToken, ...data }), response => {
      if (response.kind === "proposed" && "proposal" in response) { receiveProposals([response]); setResult(""); }
      else setResult(describePlanFailure(response));
    });
  }
  async function proposeRemoval(selection: Selection) {
    if (!binding || !plan || !planFresh || busy || attempt || confirmPending || integration?.sourceListBusy ||
      !planSources(plan.version.candidate).some(source => keyOf(source.selection) === keyOf(selection))) return;
    setResult("");
    await run(signal => requestApi<Proposal | NotPlannable>(api + "/proposals/remove-source", signal, {
      bindingToken: binding.bindingToken, expectedBasis: plan.basis, selection,
    }), outcome => {
      if (outcome.kind !== "proposed" || !("proposal" in outcome)) { setError(describePlanFailure(outcome)); return; }
      receiveProposals([outcome]);
      setResult("계획에서 빼는 변경안이 준비됐습니다. 확인하기 전까지 현재 계획은 유지됩니다.");
      integration?.pocket?.setScreen("chat");
    }, failure => {
      if (failure instanceof ChatApiError && failure.status === 409) {
        setPlanFresh(false); setError("현재 계획이 바뀌었어요. 계획을 다시 조회한 뒤 제외할 목록을 선택해주세요.");
      }
    });
  }
  async function confirm() { if (!binding || !proposal || attempt || abort.current || stale || (integration && !planFresh && !confirmPending)) return; const retrying = confirmPending; setConfirmPending(true); let saved = false;
    await run(signal => requestApi(api + "/proposals/" + encodeURIComponent(proposal.proposal.proposalId) + "/confirm", signal,
      { bindingToken: binding.bindingToken, expectedBasis: proposal.proposal.expectedBasis }), data => { if (integration && (typeof data !== "object" || !data || typeof (data as { replayed?: unknown }).replayed !== "boolean")) { setError("확정 결과를 확인하지 못했습니다. 같은 변경안으로 재시도하거나 현재 계획을 조회해주세요."); return; }
        if (integration) { const consumed = new Set<string>([
          ...(proposal.candidate.sourceSnapshots ?? []).map(source => keyOf({ kind: "user", sourceId: source.sourceId, versionId: source.versionId })),
          ...proposal.candidate.catalogSnapshot.map(entry => keyOf({ kind: "catalog", subjectCode: entry.subjectCode, courseId: entry.catalog.course.id })) ]);
          setSelected(current => current.filter(key => !consumed.has(key))); setChosenCandidates(current => current.filter(entry => !consumed.has(keyOf(entry.selection)))); }
        saved = true; setProposal(null); setConfirmPending(false); setPlanFresh(false); setResult(isConfirmationReplay(data) ? confirmationReplayNotice : "계획이 확정됐습니다. 현재 계획을 다시 조회합니다."); }, failure => {
        if (failure instanceof ChatApiError && failure.status === 409) { setStale(true); setConfirmPending(false); setPlanFresh(false); }
        else if (integration && !retrying && failure instanceof ChatApiError && failure.status >= 400 && failure.status < 500) {
          setConfirmPending(false); setPlanFresh(false); setError("서버가 확정을 거절했습니다. 연결을 확인하고 현재 계획을 다시 조회해주세요.");
        }
      }); if (saved) await refreshPlan(binding, integration?.pocket ? () => integration.pocket!.setScreen("board") : integration?.boardHost ? () => setFocusAfterRefresh(true) : undefined); }
  async function record(next: Attempt) { if (!binding || abort.current || (attempt && attempt.payload.idempotencyKey !== next.payload.idempotencyKey)) return;
    if (publicSourceUrlIssues(next.payload).length) { setError("기록에 전송할 수 없는 링크가 있습니다. 입력은 유지됩니다."); return; }
    setAttempt(next); setRecordRejected(false); let saved = false;
    await run(signal => requestApi<{ replayed: boolean; progress?: unknown; completion?: unknown }>(api + "/" + next.kind, signal, { bindingToken: binding.bindingToken, ...next.payload }), data => {
      if (typeof data.replayed !== "boolean" || (next.kind === "progress" ? !data.progress : !data.completion)) { setError("기록 결과를 확인하지 못했습니다. 같은 기록으로 재시도해주세요."); return; }
      saved = true; setAttempt(null); if (proposal) setStale(true); setPlanFresh(false); setRecorded(old => ({ ...old, [next.kind]: old[next.kind] + 1 }));
      if (next.kind === "progress") { const progress = next.payload as ProgressInput; const item = plan?.learningView.items.find(entry => entry.itemKey === progress.itemKey);
        if (item && !item.completed && progress.positionSeconds === item.durationSeconds) setCompletedFeedbackKey(item.itemKey); }
      else if (next.payload.itemKey === completedFeedbackKey) setCompletedFeedbackKey("");
      setResult("기록을 저장했습니다. 현재 계획을 다시 조회합니다.");
    }, failure => { const classification = recordRejection(failure, next.kind); setRecordRejected(classification.rejected);
      if (classification.needsRefresh) { setRecordNeedsRefresh(true); setPlanFresh(false); } }); if (saved) await refreshPlan(); }
  const fields = draftState ? issuesByField(draftState.issues) : null;
  const disabled = busy || !binding; const locked = disabled || !!attempt || confirmPending || !!integration?.sourceListBusy || (integration ? !planFresh : (!!plan && !planFresh));
  // 지난 예정과 실제 위치만 대조한다. 이 목록은 오늘의 배정이나 완료 기록이 아니다.
  const pastDue = new Set(plan?.learningView.assignments.filter(row =>
    row.date < plan.learningView.todayDate && row.remainingSeconds > 0).map(row => row.itemKey));
  const unfinished = plan?.learningView.items.filter(item => pastDue.has(item.itemKey) && !item.completed && item.remainingSeconds > 0) ?? [];
  const todayAssignments = plan?.learningView.today.assignments ?? [];
  const nextSegment = todayAssignments.find(row => row.remainingSeconds > 0);
  const nextItem = plan?.learningView.items.find(item => item.itemKey === nextSegment?.itemKey);
  const nextTodayRemaining = nextSegment ? todayAssignments.filter(row => row.itemKey === nextSegment.itemKey)
    .reduce((sum, row) => sum + row.remainingSeconds, 0) : 0;
  useEffect(() => { integration?.pocket?.setRemaining(planFresh && plan ? new Set(todayAssignments.filter(row => row.remainingSeconds > 0).map(row => row.itemKey)).size : null); }, [plan, planFresh]);
  useEffect(() => { if (integration?.pocket?.screen === "chat") requestAnimationFrame(() => composer.current?.focus()); }, [integration?.pocket?.screen]);
  useEffect(() => {
    const viewport = chatScroll.current;
    if (!viewport) return;
    const waiting = chatWaiting.current;
    viewport.scrollTop = waiting
      ? waiting.offsetTop + waiting.offsetHeight - viewport.clientHeight
      : viewport.scrollHeight;
  }, [integration?.pocket?.screen, messages, pendingMessage, error, result]);
  const nextLink = plan && nextSegment ? safeSourceLink(plan.version.candidate, nextSegment.itemKey) : null;
  function focusToday() { requestAnimationFrame(() => (nextStudyRef.current ?? todayBoardRef.current)?.focus()); }
  function openRecord(key: string) {
    setPlanToolsOpen(true); setBoardItem(old => ({ key, selection: old.selection + 1 }));
    integration?.pocket?.setScreen("record");
    requestAnimationFrame(() => recordArea.current?.focus());
  }
  const currentPlanSources = plan ? planSources(plan.version.candidate) : [];
  const removeTools = currentPlanSources.length > 0 && <details><summary>현재 계획에 포함된 목록</summary>
    <p>일정에서만 뺄 목록을 골라 변경안을 확인하세요. 내 등록 목록과 수강 기록은 유지됩니다.</p>
    <ul>{currentPlanSources.map(source => <li key={keyOf(source.selection)}>{source.title} · {source.descriptor} · {source.count}강{" "}
      <button disabled={locked || !planFresh} onClick={() => void proposeRemoval(source.selection)}>계획에서 빼기 제안</button>
    </li>)}</ul>
  </details>;
  if (integration?.pocket) {
    const pocket = integration.pocket;
    const chatLocked = busy || !binding || !!attempt || confirmPending || consultationLoading || (!!attachment && !consultationHandle) || !!integration.sourceListBusy;
    const incompleteCount = new Set(todayAssignments.filter(row => row.remainingSeconds > 0).map(row => row.itemKey)).size;
    const allCount = new Set(todayAssignments.map(row => row.itemKey)).size;
    const finishedCount = Math.max(0, allCount - incompleteCount);
    return <>
      {pocket.screen === "board" ? <section id="board" className="screen" aria-label="오늘 학습 보드">
        <h2>오늘의 학습</h2>
        {!planFresh && <p role="status">{plan ? "마지막 조회 결과입니다." : busy ? "오늘 계획을 읽고 있습니다." : "오늘 계획을 확인하지 못했습니다."} <button disabled={busy} onClick={() => void refreshPlan()}>보드 다시 조회</button></p>}
        {error && <p role="alert">{error}</p>}
        {plan && <><div className="summary"><div><b>오늘 강의 <em>{incompleteCount}</em>개 남음</b><small>{allCount}개 중 {finishedCount}개 완료</small></div><div className="meter"><i style={{width: allCount ? `${finishedCount / allCount * 100}%` : "0%"}} /></div></div>
          {nextSegment && <><div className="label">이어 들을 강의</div><article className="card"><div className="thumb"><img src="/pocket-art/graph.svg" alt="" /></div><div><small>{nextSegment.courseTitle ?? "강좌 정보 없음"} · 진행 중</small><b>{nextSegment.lessonTitle ?? "강의 제목 정보 없음"}</b></div></article>
            <div className="goal"><div><small>{nextItem?.startPoint ? "계획에 쓰는 위치" : "실제 수강 위치"}</small><b>{nextItem ? offsetLabel(nextItem.positionSeconds) : "미확인"}</b></div><span>→</span><div><small>오늘 예정 목표 지점</small><b>{offsetLabel(Math.max(...todayAssignments.filter(row => row.itemKey === nextSegment.itemKey).map(row => row.endOffsetSeconds)))}</b></div></div>{nextItem?.startPoint && <p>이어 듣기 기준 {offsetLabel(nextItem.startPoint.positionSeconds)} · 실제 기록 위치 {offsetLabel(nextItem.actualPositionSeconds ?? 0)}</p>}<p>이 강의의 오늘 남은 분량 {duration(nextTodayRemaining)}</p>
            {nextLink ? <a className="primary pocket-link" href={nextLink} target="_blank" rel="noopener noreferrer" onClick={pocket.fold}>▶　강의 이어 듣기</a> : <p>링크 없음 · 강의를 직접 열어주세요.</p>}</>}
          {!nextSegment && <p>오늘 남은 예정 강의가 없습니다.</p>}
          {plan.learningView.items.filter(item => !item.completed && item.startPoint?.mode === "resume" && item.startPoint.positionSeconds === item.durationSeconds && (item.actualPositionSeconds ?? 0) < item.durationSeconds).map(item => <div className="pocket-card" key={item.itemKey}><p>{item.lessonTitle ?? "강의 제목 정보 없음"} · 제공처 기준 위치는 강의 끝입니다. 실제 완료 기록은 없습니다.</p><button disabled={locked} onClick={() => openRecord(item.itemKey)}>들은 분량 기록</button></div>)}</>}
        {planFresh && !plan && <p>아직 계획이 없습니다. 목록을 등록하고 담임과 상담하세요.</p>}
        <div className="label">담임에게 빠른 요청</div><button id="quick" className="chip" disabled={chatLocked || !draftReady} onClick={() => { if (!chatDraft.trim()) changeChatDraft("오늘은 시간이 부족해요."); pocket.setScreen("chat"); }}>◷　오늘 시간이 부족해요　›</button>
        <button id="talk" className="secondary" onClick={() => pocket.setScreen("chat")}>담임과 대화하기　↗</button>
        {nextSegment && <button className="secondary" disabled={locked} onClick={() => openRecord(nextSegment.itemKey)}>들은 분량 기록</button>}
        {plan && <p className="board-totals">오늘 전체 배정 잔여 {typeof plan.learningView.today.remainingScheduledSeconds === "number" ? duration(plan.learningView.today.remainingScheduledSeconds) : "조회값 없음"} · 가용 잔여 시간 {duration(plan.learningView.today.remainingSeconds)}</p>}
        {removeTools}
        <button className="secondary" onClick={() => pocket.setScreen("sources")}>내 목록</button>
        <button className="secondary" onClick={() => pocket.setScreen("outline")}>MOCA 목차 보기</button>
      </section> : pocket.screen === "chat" ? <section id="chat" className="screen" aria-label="담임과 대화">
        <header className="chat-heading">
          <h2>담임과 대화</h2>
          <button className="back" disabled={chatLocked || !draftReady || (!messages.length && !draftCards.length && !attachment && !chatDraft)} onClick={() => {
            clearChat(consultationExpired);
            setProposal(null); setOtherProposals([]); setStale(false); setResult(""); setError("");
            composer.current?.focus();
          }}>새 대화</button>
        </header>
        <div className="chat-scroll" ref={chatScroll} tabIndex={0} aria-label="대화 내용">
        {nextSegment && <div className="context">{nextSegment.courseTitle ?? "강좌 정보 없음"} · {nextSegment.lessonTitle ?? "강의 제목 정보 없음"} / 이 강의의 오늘 남은 분량 {duration(nextTodayRemaining)}</div>}
        {attachment && <p>첨부된 목록: {attachment.title} · 버전 {attachment.versionNumber} <button disabled={chatLocked} onClick={() => changeAttachment(null)}>첨부 해제</button></p>}
        <div id="log" role="log" aria-label="담임 대화">
          <ChatHistory messages={pendingMessage ? [...messages, pendingMessage] : messages} historyStart={chatHistoryStart} pocket />
          {consultation?.confirmation && consultation.question && !repeatsConsultationQuestion(messages.slice(chatHistoryStart).at(-1)?.displayContent ?? messages.slice(chatHistoryStart).at(-1)?.content ?? "", consultation.question) && <p className="teacher">{consultation.question}</p>}
          {confirmationButtons(chatLocked || consultationExpired || !!pendingMessage)}
        </div>
        {consultationDetails(chatLocked, true)}
        {consultationLoading && <p role="status">상담 조건을 불러오고 있어요.</p>}
        {pendingMessage && <p className="chat-waiting" ref={chatWaiting} role="status">답변을 기다리고 있어요.</p>}
        {error && <p role="alert">{error}</p>}{result && <p role="status">{result}</p>}
        {showDelivery && <button type="button" disabled={consultationLoading} onClick={() => void checkDelivery()}>전송 상태 확인</button>}
        {otherProposals.map((entry, index) => <div className="pocket-card" key={entry.proposal.proposalId}><p>다른 변경안 {index + 1} · 기한 {entry.candidate.conditions.deadlineDate}</p><button disabled={chatLocked || !planFresh} onClick={() => {
          setOtherProposals(current => [...current.filter(card => card.proposal.proposalId !== entry.proposal.proposalId), ...(proposal ? [proposal] : [])]);
          setProposal(entry); const expected = entry.proposal.expectedBasis; const current = plan?.basis;
          setStale(current ? expected.planId !== current.planId || expected.currentVersionId !== current.currentVersionId || expected.planRevision !== current.planRevision || expected.completionRevision !== current.completionRevision : expected.planId !== null);
        }}>이 변경안 검토</button></div>)}
        {proposal && <div className="offer" aria-label="계획 변경안"><small>확인 전 · 일정 제안</small><b>계획 변경안</b>
          <PlanChangeSummary card={proposal} before={plan} comparable={!!plan && planFresh && !stale && proposalMatches(plan.basis, proposal.proposal.expectedBasis)} />
          {stale && <p>변경안이 오래됐습니다. 현재 계획을 다시 조회하고 새 제안을 요청해주세요.</p>}
          <button id="apply" className="primary" disabled={busy || !!attempt || stale || (!planFresh && !confirmPending)} onClick={() => void confirm()}>{confirmPending ? "같은 변경안 확정 재시도" : "이대로 적용"}</button>
          <button id="reject" className="back" disabled={busy || !!attempt || confirmPending} onClick={() => { setProposal(null); setStale(false); setResult("이 변경안은 적용하지 않았습니다. 기존 계획과 진도를 유지합니다."); pocket.setScreen("board"); }}>기존 계획 유지</button></div>}
        {reminderMinutes !== null && integration.reminderCard?.(reminderMinutes)}
        {!draftReady && <p role="status">같은 학생의 대화 입력을 확인하고 있습니다.</p>}{draftStorageError && <p role="alert">대화 입력을 보관하지 못했습니다.</p>}
        </div>
        <form onSubmit={event => { event.preventDefault(); if (!chatLocked && draftReady) void sendMessage(); }}>
          <label htmlFor="msg">담임에게 할 말</label>
          <div className="compose">
            <textarea id="msg" ref={composer} rows={2} value={pendingMessage ? "" : chatDraft} maxLength={4000}
              disabled={!draftReady} readOnly={chatLocked} onChange={event => changeChatDraft(event.target.value)}
              onKeyDown={event => {
                if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                event.preventDefault();
                if (!event.repeat && !chatLocked && draftReady) event.currentTarget.form?.requestSubmit();
              }}
              placeholder="오늘 가능한 시간을 알려줘요" />
            <button aria-label="메시지 보내기" disabled={chatLocked || !draftReady || !chatDraft.trim() || consultationExpired}>↑</button>
          </div>
        </form>
      </section> : pocket.screen === "record" && plan ? <section className="screen" aria-label="학습 기록"><h2>들은 분량 기록</h2><div className="pocket-card" ref={recordArea} tabIndex={-1}>
        <LearningRecorder key={studentId + ":" + boardItem.selection} initialItemKey={boardItem.key} view={plan.learningView} disabled={locked} recorded={recorded}
          completedItemKey={planFresh ? completedFeedbackKey : ""} onSkipFeedback={() => setCompletedFeedbackKey("")} detectPosition={integration.detectPosition}
          onProgress={input => void record({ kind: "progress", payload: { ...input, idempotencyKey: crypto.randomUUID() } })}
          onFeedback={input => void record({ kind: "feedback", payload: { ...input, idempotencyKey: crypto.randomUUID() } })} />
        {error && <p role="alert">{error}</p>}{result && <p role="status">{result}</p>}
        {attempt && <><p>{recordRejected ? "서버가 기록을 거절했습니다." : "기록 결과가 불명확합니다. 같은 내용으로 재시도하세요."}</p><button disabled={busy} onClick={() => void record(attempt)}>같은 기록 재시도</button>{recordNeedsRefresh && <button disabled={busy} onClick={() => void refreshPlan()}>현재 계획 다시 조회</button>}{recordRejected && <button disabled={busy || recordNeedsRefresh} onClick={() => { setAttempt(null); setRecordRejected(false); setError(""); }}>거절된 기록을 종료하고 새 기록으로 수정</button>}</>}
      </div></section> : null}
    </>;
  }
  const todayBoard = <section ref={todayBoardRef} tabIndex={-1} aria-label="오늘 학습 보드"><h2>오늘 학습</h2>
    {!planFresh && <p>{plan ? "마지막 조회 결과입니다." : busy ? "오늘 계획을 읽고 있습니다." : "오늘 계획을 확인하지 못했습니다."} <button disabled={busy} onClick={()=>void refreshPlan()}>보드 다시 조회</button></p>}
    {integration?.boardHost && nextSegment && <article ref={nextStudyRef} tabIndex={-1} className="next-study" aria-label="오늘 이어 듣기">
      <small>{nextSegment.courseTitle ?? "오늘의 강의"}</small><h3>{nextSegment.lessonTitle ?? "강의 제목 정보 없음"}</h3>
      <p>이 강의의 오늘 남은 분량 {duration(nextTodayRemaining)} · {nextItem ? (nextItem.startPoint
        ? `계획에 쓰는 위치 ${offsetLabel(nextItem.positionSeconds)} · 실제 기록 위치 ${offsetLabel(nextItem.actualPositionSeconds ?? 0)} · 이어 듣기 기준 ${offsetLabel(nextItem.startPoint.positionSeconds)}`
        : `실제 수강 위치 ${offsetLabel(nextItem.positionSeconds)}`) : "수강 위치 미확인"}</p>
      {nextLink ? <a href={nextLink} target="_blank" rel="noopener noreferrer">이어 들을 강의 열기</a> : <span>링크 없음 · 직접 열어주세요.</span>}{" "}
      <button disabled={locked} onClick={()=>openRecord(nextSegment.itemKey)}>들은 분량 기록</button>{" "}
      <button disabled={locked} onClick={()=>composer.current?.focus()}>담임에게 말하기</button>{" "}
      <button disabled={locked || !draftReady} onClick={() => { if (!chatDraft.trim()) changeChatDraft("오늘은 시간이 부족해요."); composer.current?.focus(); }}>오늘은 시간이 부족해</button>
    </article>}
    {plan ? <><p>{plan.learningView.todayDate} · 오늘 총한도 {duration(plan.learningView.today.totalSeconds)} · 실제 사용 {duration(plan.learningView.today.spentSeconds)} · 오늘 가용 잔여 시간 {duration(plan.learningView.today.remainingSeconds)} · 오늘 전체 배정 잔여 {typeof plan.learningView.today.remainingScheduledSeconds === "number" ? duration(plan.learningView.today.remainingScheduledSeconds) : "조회값 없음"}</p>
      {unfinished.length > 0 && <section aria-label="지난 수업 이어보기"><h3>지난 수업에서 이어갈 수 있어요</h3>
        <p>기록한 진도는 그대로입니다. 오늘 분량을 바꾸려면 담임과 일정을 조율하세요.</p>
        <ul>{unfinished.map(item => { const link = safeSourceLink(plan.version.candidate,item.itemKey);
          return <li key={item.itemKey}>{item.courseTitle} · {item.lessonTitle} · 원본 {duration(item.durationSeconds)} · 계획 위치 {duration(item.positionSeconds)} · 실제 기록 위치 {duration(item.actualPositionSeconds ?? (item.startPoint ? 0 : item.positionSeconds))} · 계획 잔여 {duration(item.remainingSeconds)}{" "}
            {link && <a href={link} target="_blank" rel="noopener noreferrer">강의 열기</a>}
            <button disabled={locked} onClick={()=>openRecord(item.itemKey)}>이 강의 진도 기록하기</button></li>;
        })}</ul></section>}
      <h3>오늘 예정</h3>{!plan.learningView.today.assignments.length && <p>오늘 예정된 강의가 없습니다.</p>}
      <ul>{plan.learningView.today.assignments.map(row => {
        const link = safeSourceLink(plan.version.candidate,row.itemKey);
        return <li key={row.segmentKey}>{row.courseTitle ?? "강좌 정보 없음"} · {row.lessonTitle ?? "강의 제목 정보 없음"} · 예정 {duration(row.durationSeconds)} · 실제 미수강 {duration(row.remainingSeconds)}{" "}
          {link ? <a href={link} target="_blank" rel="noopener noreferrer">오늘 강의 열기</a> : <span>링크 없음 · 수동 기록 가능</span>}{" "}
          <button disabled={locked} onClick={()=>openRecord(row.itemKey)}>진도 기록하기</button></li>;
      })}</ul>
      {!!plan.learningView.reviewSuggestions?.length && <section aria-label="기존 구간 복습 제안"><h3>기존 강의 구간 복습</h3><p>복습을 선택해도 완료 기록과 일정은 바뀌지 않습니다.</p>
        <ul>{plan.learningView.reviewSuggestions.map((suggestion, index) => { const item = plan.learningView.items.find(entry => entry.itemKey === suggestion.itemKey && entry.completed);
          if (!item || !Number.isSafeInteger(suggestion.startOffsetSeconds) || !Number.isSafeInteger(suggestion.endOffsetSeconds) || suggestion.startOffsetSeconds < 0 || suggestion.endOffsetSeconds > item.durationSeconds || suggestion.startOffsetSeconds >= suggestion.endOffsetSeconds) return null;
          const choice = JSON.stringify([suggestion.itemKey, suggestion.startOffsetSeconds, suggestion.endOffsetSeconds]); const link = safeSourceLink(plan.version.candidate, item.itemKey);
          return <li key={choice + index}>{item.lessonTitle ?? "강의 제목 정보 없음"} · {offsetLabel(suggestion.startOffsetSeconds)} ~ {offsetLabel(suggestion.endOffsetSeconds)} <button onClick={() => setReviewChoice(choice)}>이 구간 복습 선택</button>
            {reviewChoice === choice && <span> 선택됨 · 영상에서 해당 구간을 직접 찾아주세요. {link ? <a href={link} target="_blank" rel="noopener noreferrer">복습 강의 열기</a> : "링크 없음 · 직접 열어주세요."}</span>}</li>;
        })}</ul></section>}
      </> : planFresh && <><p>아직 계획이 없습니다. 개인 목록을 등록하고 담임과 상담하세요.</p>
        {integration && <button onClick={() => { setPlanToolsOpen(true); planToolsSummary.current?.focus(); }}>학습 계획 만들기</button>}</>}
      <button disabled={locked} onClick={()=>composer.current?.focus()}>담임과 일정 조율</button>
    </section>;
  return <main className="llm-chat"><header><h1>직접 목록과 학습 계획</h1>{!integration && <a href="/">학습 여정으로</a>}</header>
    {integration?.boardHost && createPortal(todayBoard,integration.boardHost)}
    <p>목록 등록과 계획 제안·확정은 별도입니다. 자동 시청 추적 없이 직접 기록합니다.</p>
    {!integration && <><label>학습할 학생 <select value={studentId} disabled={busy || !!attempt || confirmPending || !!draftState?.attempt} onChange={event => void selectStudent(event.target.value)}>
      <option value="">학생 선택</option>{students.map(student => <option key={student.studentId} value={student.studentId}>{student.studentId}</option>)}</select></label>
    {studentId && <button disabled={busy} onClick={() => void rebind()}>같은 학생 다시 연결</button>}</>}
    {error && <p role="alert">{error} 마지막 정상 상태를 유지합니다.</p>}{result && <p role="status">{result}</p>}
    {showDelivery && <button type="button" disabled={consultationLoading} onClick={() => void checkDelivery()}>전송 상태 확인</button>}
    {binding && <section aria-label="학습 목록 대화"><h2>담임과 학습 목록 대화</h2>
      <p>대화 초안은 아직 등록되거나 계획에 적용되지 않습니다. 내용을 확인하고 직접 순서를 확인해주세요.</p>
      <div role="log" aria-label="학습 목록 대화 내용"><ChatHistory messages={messages} historyStart={chatHistoryStart} />
        {consultation?.confirmation && consultation.question && !repeatsConsultationQuestion(messages.slice(chatHistoryStart).at(-1)?.displayContent ?? messages.slice(chatHistoryStart).at(-1)?.content ?? "", consultation.question) && <p>{consultation.question}</p>}
        {confirmationButtons(locked || consultationExpired || !!pendingMessage)}</div>
      {consultationDetails(locked)}
      {consultationLoading && <p role="status">상담 조건을 불러오고 있어요.</p>}
      {reminderMinutes!==null && integration?.reminderCard?.(reminderMinutes)}
      <button disabled={locked || !draftReady || (!messages.length && !draftCards.length && !attachment && !chatDraft)} onClick={() => clearChat(consultationExpired)}>새 대화</button>
      {attachment && <p>첨부된 목록: {attachment.title} · 버전 {attachment.versionNumber} · {attachment.items.length}강 <button disabled={locked} onClick={() => changeAttachment(null)}>첨부 해제</button></p>}
      {!draftReady && <p role="status">같은 학생의 대화 입력을 확인하고 있습니다.</p>}
      {draftStorageError && <p role="alert">대화 입력을 이 브라우저 세션에 보관하지 못했습니다. 패널을 닫으면 사라질 수 있습니다.</p>}
      <label>대화 메시지 <textarea ref={composer} value={chatDraft} maxLength={4000} disabled={locked || !draftReady} onChange={event => changeChatDraft(event.target.value)} /></label>
      <button disabled={locked || consultationLoading || (!!attachment && !consultationHandle) || !chatDraft.trim() || consultationExpired} onClick={() => void sendMessage()}>대화 보내기</button>
      {draftCards.map((card, index) => <section key={index} aria-label="대화 목록 초안"><h3>검토가 필요한 목록 초안</h3>
        <p>{typeof card.draft.title === "string" ? card.draft.title : "목록 제목 미입력"} · 순서 확인 필요</p>
        <ul>{card.draft.items?.map((item, i) => <li key={i}>{typeof item.title === "string" ? item.title : "제목 미입력"} · {typeof item.durationSeconds === "number" ? duration(item.durationSeconds) : "시간 미입력"}</li>)}</ul>
        {card.issues.map((issue, i) => <p key={i}>{issue.rowIndex === undefined ? "목록" : `항목 ${issue.rowIndex + 1}`} · {issue.message}</p>)}
        {!integration && <button disabled={locked || !!draftState?.attempt} onClick={() => useDraft(card)}>초안을 입력란에서 정정하기</button>}</section>)}
    </section>}
    {!integration && draftState && <section aria-label="직접 목록 입력"><h2>직접 목록 입력</h2>
      <p>제공처 ID와 외부 ID는 선택 입력이며, 입력만으로 해당 제공처의 진위가 검증되지는 않습니다.</p>
      <label>목록 제목 <input value={String(draftState.draft.title ?? "")} disabled={disabled || !!draftState.attempt} onChange={e => updateDraft({ ...draftState.draft, title: e.target.value })} /></label>
      <label>과목 또는 분류 <input value={String(draftState.draft.subjectCode ?? "")} disabled={disabled || !!draftState.attempt} onChange={e => updateDraft({ ...draftState.draft, subjectCode: e.target.value })} /></label>
      <label>목록 출처 이름 (선택) <input value={String(draftState.draft.source?.providerName ?? "")} disabled={disabled || !!draftState.attempt}
        onChange={e => updateDraft({ ...draftState.draft, source: { ...draftState.draft.source, providerName: e.target.value } })} /></label>
      <label>목록 제공처 ID (선택) <input value={String(draftState.draft.source?.providerId ?? "")} disabled={disabled || !!draftState.attempt}
        onChange={e => updateDraft({ ...draftState.draft, source: { ...draftState.draft.source, providerId: e.target.value } })} /></label>
      <label>목록 외부 ID (선택) <input value={String(draftState.draft.source?.externalId ?? "")} disabled={disabled || !!draftState.attempt}
        onChange={e => updateDraft({ ...draftState.draft, source: { ...draftState.draft.source, externalId: e.target.value } })} /></label>
      <label>목록 링크 (선택) <input value={String(draftState.draft.source?.url ?? "")} disabled={disabled || !!draftState.attempt}
        onChange={e => updateDraft({ ...draftState.draft, source: { ...draftState.draft.source, url: e.target.value } })} /></label>
      {draftState.draft.items?.map((row, index) => <fieldset key={index} disabled={disabled || !!draftState.attempt}><legend>항목 {index + 1}</legend>
        {([ ["title", "강의 제목"], ["sequence", "명시 순서"], ["durationSeconds", "소요 시간(초)"] ] as const).map(([key, label]) => <label key={key}>{label} <input type={key === "title" ? "text" : "number"} value={String(row[key] ?? "")}
          onChange={event => { const value = key === "title" ? event.target.value : numeric(event.target.value); updateDraft(updateRow(draftState.draft, index, { ...row, [key]: value } as SourceItemDraft)); }} /></label>)}
        <label>강의 링크 (선택) <input value={String(row.source?.url ?? "")} onChange={event => updateDraft(updateRow(draftState.draft, index, { ...row, source: { ...row.source, url: event.target.value } }))} /></label>
        <label>강의 제공처 ID (선택) <input value={String(row.source?.providerId ?? "")} onChange={event => updateDraft(updateRow(draftState.draft, index, { ...row, source: { ...row.source, providerId: event.target.value } }))} /></label>
        <label>강의 외부 ID (선택) <input value={String(row.source?.externalId ?? "")} onChange={event => updateDraft(updateRow(draftState.draft, index, { ...row, source: { ...row.source, externalId: event.target.value } }))} /></label>
        {Object.values(fields?.rows[index] ?? {}).flat().map((issue, i) => <p role="alert" key={i}>{issue.message}</p>)}
        <button onClick={() => updateDraft(removeRow(draftState.draft, index))}>항목 삭제</button></fieldset>)}
      <button disabled={disabled || !!draftState.attempt} onClick={() => updateDraft(addRow(draftState.draft))}>항목 추가</button>
      <label><input type="checkbox" checked={draftState.draft.orderConfirmed === true} disabled={disabled || !!draftState.attempt} onChange={event => updateDraft({ ...draftState.draft, orderConfirmed: event.target.checked })} />명시된 학습 순서를 확인했습니다</label>
      {Object.values(fields?.list ?? {}).flat().map((issue, i) => <p role="alert" key={i}>{issue.message}</p>)}
      {draftState.error && <p role="alert">{draftState.error}</p>}
      <button disabled={disabled} onClick={() => void listAction("review")}>목록 검토</button>
      {!draftState.attempt && <button disabled={disabled} onClick={() => void listAction("review", true)}>주소 제외하고 메타데이터만 검토</button>}
      {draftState.review && <><h3>검토한 목록</h3><p>{draftState.review.draft.title} · {draftState.review.draft.subjectCode}</p>
        {draftState.metadataOnlyReview && <p>주소를 제외한 검토 사본입니다. 원래 입력은 유지되며 이 사본의 등록 요청에는 주소가 없습니다.</p>}
        <ol>{draftState.review.draft.items.map(row => <li key={row.sequence}>{row.sequence} · {row.title} · {duration(row.durationSeconds)}</li>)}</ol>
        {binding && <DuplicateReview state={draftState} binding={binding} queryVersion={learningListApi.queryVersion} controller={list} redraw={redraw} onRestored={applyRestored}
          onUse={source => {
            if (!list.cancelReview()) return; setSources(current => [...current.filter(item => item.sourceId !== source.sourceId || item.versionId !== source.versionId), source]);
            const identity = keyOf({ kind: "user", sourceId: source.sourceId, versionId: source.versionId }); setSelected(current => current.includes(identity) ? current : [...current, identity]);
            setResult("확인한 기존 원본을 계획 선택에 표시했습니다. 계획은 아직 바뀌지 않았습니다."); redraw(); }} />}
        <button disabled={disabled || !!draftState.registered || draftState.needsDuplicateReconfirmation || (!draftState.attempt && draftState.review.duplicates.matches.length > 0 && !draftState.duplicateAccepted)} onClick={() => void listAction("register")}>{draftState.attempt ? "같은 목록 등록 재시도" : "검토한 목록 등록"}</button></>}
      {draftState.registered && <p>목록이 등록됐습니다. 아직 학습 계획은 변경되지 않았습니다.</p>}
    </section>}
    {binding && <details open={!integration || planToolsOpen} onToggle={event => { if (integration) setPlanToolsOpen(event.currentTarget.open); }}><summary ref={planToolsSummary}>계획 도구·수동 학습 기록</summary><section aria-label="개인 목록 계획"><h2>개인 목록 계획</h2><button ref={sourceRefresh} disabled={busy} onClick={() => void refreshSources()}>등록 목록 조회</button>
      {sources.map(source => { const identity = keyOf({ kind: "user", sourceId: source.sourceId, versionId: source.versionId }); return <article key={identity}>
        <label><input type="checkbox" disabled={locked} checked={selected.includes(identity)} onChange={event => setSelected(old => event.target.checked ? [...old, identity] : old.filter(id => id !== identity))} />{source.title} · {source.subjectCode} · 버전 {source.versionNumber}</label>{" "}
        {integration && <><small> 원본 {source.sourceId} · 버전 ID {source.versionId}</small> <button disabled={locked} onClick={() => void inspectCandidate({ kind: "user", sourceId: source.sourceId, versionId: source.versionId })}>등록 목록 상세</button>{" "}</>}
        <SourceHideControls source={source} disabled={disabled || !!attempt || confirmPending || !!draftState?.attempt} onHide={() => void hideSource(source)} />
      </article>; })}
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
      <button disabled={locked || (!!integration && !!plan) || !selections().length || !deadline || available === ""} onClick={() => void propose("create")}>계획 생성 제안</button>
      <button disabled={busy} onClick={() => void refreshPlan()}>현재 계획 조회</button>
      {plan && <><p>서버 계획 버전 {plan.version.versionNumber}</p>{!integration?.boardHost && todayBoard}
        {access.hasError && <p role="alert">일부 학습 링크를 불러오지 못했습니다. 계획과 수동 기록은 계속 사용할 수 있습니다. <button onClick={access.retry}>링크 다시 조회</button></p>}
        <h3>전체 예정 일정</h3><ul>{plan.version.candidate.assignments.map(row => <li key={row.segmentKey}>{row.date} · {itemTitle(plan.version.candidate, row.itemKey)} · 예정 {duration(row.startOffsetSeconds)} ~ {duration(row.endOffsetSeconds)}</li>)}</ul>
        {removeTools}
        <h3>현재 계획의 학습 링크</h3><ul>{(plan.version.candidate.sourceSnapshots ?? []).map(source => <li key={source.versionId}>{source.title} · {source.source.providerName ?? "직접 입력"}
          <ul>{source.items.map(item => { const target = accessTargets.find(entry => entry.kind === "user" && entry.sourceId === source.sourceId && entry.versionId === source.versionId); const safe = target ? access.link(target, item.itemId) : null;
            return <li key={item.itemId}>{item.title} {safe ? <a href={safe} target="_blank" rel="noopener noreferrer">학습 자료 열기</a> : <span>링크 없음 · 수동 기록 가능</span>}</li>; })}</ul></li>)}</ul>
        <ul>{plan.version.candidate.catalogSnapshot.map(entry => <li key={entry.catalog.course.id}>{entry.catalog.course.title} · {entry.catalog.course.provider?.name ?? "제공처 정보 없음"}</li>)}</ul>
        <label>이동할 예정 구간 <select value={segment} onChange={e => setSegment(e.target.value)}><option value="">구간 선택</option>{plan.version.candidate.assignments.map(row => <option key={row.segmentKey} value={row.segmentKey}>{row.date} · {itemTitle(plan.version.candidate, row.itemKey)}</option>)}</select></label>
        <label>이동 날짜 <input type="date" value={moveDate} onChange={e => setMoveDate(e.target.value)} /></label><label>날짜 내 순서 <input type="number" min="0" value={order} onChange={e => setOrder(e.target.value)} /></label>
        <button disabled={locked || !segment || !moveDate || order === ""} onClick={() => void propose("adjust")}>부분 이동 제안</button>
        <label>재편성 시작일 (선택) <input type="date" value={fromDate} onChange={e => setFromDate(e.target.value)} /></label>
        <label>오늘 시간 <select value={todayMode} onChange={e => setTodayMode(e.target.value)}><option value="">변경 없음</option><option value="total">오늘 총시간</option><option value="additional">지금부터 추가시간</option></select></label>
        <label>오늘 시간(초) <input type="number" min="0" value={todaySeconds} onChange={e => setTodaySeconds(e.target.value)} /></label>
        {integration ? <p>재편성은 현재 목록과 새로 선택한 목록의 합집합을 사용합니다.</p> : <><label><input type="checkbox" checked={removeAll} onChange={e => setRemoveAll(e.target.checked)} />모든 목록을 명시적으로 제외</label>
        <label><input type="checkbox" checked={useSelection} disabled={removeAll} onChange={e => setUseSelection(e.target.checked)} />선택한 후보를 전체 구성으로 적용</label></>}
        <button disabled={locked} onClick={() => void propose("rebalance")}>전체 재편성 제안</button>
        <div ref={recordArea} tabIndex={-1} aria-label="수동 학습 기록"><LearningRecorder key={studentId+":"+boardItem.selection} initialItemKey={boardItem.key} view={plan.learningView} disabled={locked} recorded={recorded}
          completedItemKey={planFresh ? completedFeedbackKey : ""} onSkipFeedback={() => setCompletedFeedbackKey("")} detectPosition={integration?.detectPosition}
          onProgress={input => void record({ kind: "progress", payload: { ...input, idempotencyKey: crypto.randomUUID() } })}
          onFeedback={input => void record({ kind: "feedback", payload: { ...input, idempotencyKey: crypto.randomUUID() } })} /></div>
      </>}
      {attempt && <><p>{recordRejected ? "서버가 기록을 거절했습니다. 같은 내용으로 재시도하거나 새 기록으로 수정할 수 있습니다." : "기록 결과가 불명확합니다. 같은 내용과 키로 재시도하세요."}</p>
        {recordNeedsRefresh && <p>다른 기록으로 현재 진도가 바뀌었습니다. 먼저 현재 계획을 다시 조회해주세요.</p>}
        <button disabled={busy} onClick={() => void record(attempt)}>같은 기록 재시도</button>
        {recordRejected && <button disabled={busy || recordNeedsRefresh} onClick={() => { setAttempt(null); setRecordRejected(false); setError(""); setResult("거절된 기록을 종료했습니다. 수정 후 저장하면 새 키의 별도 기록입니다."); }}>거절된 기록을 종료하고 새 기록으로 수정</button>}</>}
      {otherProposals.map((entry, index) => <section key={entry.proposal.proposalId} aria-label="다른 변경안">
        <p>다른 변경안 {index + 1} · 기한 {entry.candidate.conditions.deadlineDate} · 예정 구간 {entry.candidate.assignments.length}개</p>
        <button disabled={busy || !!attempt || confirmPending || (integration ? !planFresh : (!!plan && !planFresh))} onClick={() => {
          if (integration && !planFresh) return;
          setOtherProposals(current => [...current.filter(card => card.proposal.proposalId !== entry.proposal.proposalId), ...(proposal ? [proposal] : [])]);
          setProposal(entry); const expected = entry.proposal.expectedBasis; const current = plan?.basis;
          setStale(current ? expected.planId !== current.planId || expected.currentVersionId !== current.currentVersionId || expected.planRevision !== current.planRevision || expected.completionRevision !== current.completionRevision : expected.planId !== null);
        }}>이 변경안 검토</button></section>)}
      {proposal && <section aria-label="계획 변경안"><h3>계획 변경안 · 확인 대기</h3><p>현재 계획은 확인 전 변경되지 않습니다.</p>
        <PlanChangeSummary card={proposal} before={plan} comparable={!!plan && planFresh && !stale && proposalMatches(plan.basis, proposal.proposal.expectedBasis)} />
        {stale && <p>변경안이 오래됐습니다. 현재 계획을 조회하고 새 제안을 요청해주세요.</p>}
        <button disabled={busy || !!attempt || stale || (integration ? !planFresh && !confirmPending : (!!plan && !planFresh))} onClick={() => void confirm()}>{confirmPending ? "같은 변경안 확정 재시도" : "변경안을 확인하고 적용"}</button>
        <button disabled={busy || !!attempt || confirmPending} onClick={() => {setProposal(null);setStale(false);setResult("이 변경안은 적용하지 않았습니다. 기존 계획과 진도를 유지합니다."); if (integration?.boardHost) focusToday();}}>이번 변경안 적용하지 않기</button></section>}
    </section></details>}
  </main>;
}
