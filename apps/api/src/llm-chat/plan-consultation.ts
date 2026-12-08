import { createHash, randomBytes } from "node:crypto";
import { addPlanDays, LearningPlanInputError, seoulToday } from "../learning-plan/learning-plan.calendar.js";
import { sourceSelectionSchema } from "../learning-plan/learning-plan.source-routes.js";
import type { LearningPlanSourceSelection } from "../learning-plan/learning-plan.repository.js";
import { ChatError, type ChatMessage } from "./llm-chat.js";
import { matches, type PlanService, type PlanToolSession, type Schema, type ToolExecution } from "./learning-plan-tools.js";
import { createProposalGate, RecoverableToolInputError, safeToolFailure, toolSchemaIssues } from "./tool-input-error.js";
import { consultationDateValues, consultationDurationValues, supportsConsultationDeadline, supportsConsultationTime } from "./create-plan-evidence.js";

const object = (properties: Record<string, Schema>, required: string[] = []): Schema =>
  ({ type: "object", properties, required, additionalProperties: false });
const integer = (minimum: number, maximum?: number): Schema => ({ type: "integer", minimum, ...(maximum === undefined ? {} : { maximum }) });
const date: Schema = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };
const seconds = integer(0, 86400);
const toolName = "consult_learning_plan";
const modes = ["after", "inclusive", "within"] as const;
const relative = object({ mode: { type: "string", enum: [...modes] }, days: integer(1, 3650) }, ["mode", "days"]);
type RelativeDeadline = { mode: typeof modes[number]; days: number };
type DateBasis = RelativeDeadline & { baseDate: string; deadlineDate: string };
type Values = {
  availableSecondsPerDay?: number;
  startDate?: string;
  deadlineDate?: string;
  restWeekdays?: number[];
  maxItemsPerDay?: number;
  dateOverrides?: { date: string; totalSeconds: number }[];
};
type Field = keyof Values;
type Edits = Omit<Values, "deadlineDate" | "maxItemsPerDay"> & {
  deadline?: string | RelativeDeadline;
  maxItemsPerDay?: number | null;
};
type Conditions = { [K in Field]?: { value: NonNullable<Values[K]>; turn: number; status: "assumed" | "adopted" } };
type TokenScope = { studentId: string; sourceKey: string; history: string; expiresAt: number };
type State = { conditions: Conditions; dateBasis?: DateBasis; asked?: string };
type Request = { selection: LearningPlanSourceSelection; token?: string };
type Estimate = Extract<Awaited<ReturnType<PlanService["estimate"]>>, { kind: "estimated" }>;

const fields: Field[] = ["availableSecondsPerDay", "startDate", "deadlineDate", "restWeekdays", "maxItemsPerDay", "dateOverrides"];
const parameters = object({
  action: { type: "string", enum: ["estimate", "record-conditions", "propose"] },
  changes: object({
    availableSecondsPerDay: seconds,
    startDate: date,
    deadline: { anyOf: [date, relative] },
    restWeekdays: { type: "array", items: integer(1, 7), maxItems: 7 },
    maxItemsPerDay: { anyOf: [integer(1), { type: "null" }] },
    dateOverrides: { type: "array", maxItems: 31, minItems: 1, items: object({ date, totalSeconds: seconds }, ["date", "totalSeconds"]) },
  }),
  assumptions: { type: "array", maxItems: fields.length, items: { type: "string", enum: fields } },
}, ["action"]);
type Args = { action: "estimate" | "record-conditions" | "propose"; changes?: Edits; assumptions?: Field[] };
const definition = { type: "function" as const, function: {
  name: toolName, parameters,
  description: "현재 첨부 목록의 상담 전용. estimate는 편성 엔진으로 남은 분량을 읽기 전용 계산한다. " +
    "record-conditions는 학생이 조건만 말하면 저장 없이 상담 조건을 기록한다. propose는 학생이 명시적으로 계획을 짜달라고 한 경우에만 기존 UI 확인용 제안 하나를 만든다. " +
    "changes에는 이번 학생 발화가 새로 지정한 값만 넣는다. 이전 조건은 서버가 유지한다. 발화에 시작일이 없다면 오늘도 입력하지 않는다. " +
    "가정 질문의 새 값은 assumptions에 필드명을 적는다. " +
    "마감일은 changes.deadline, 상대기간은 {mode:'after'|'inclusive'|'within',days:N}으로 서버가 계산한다. " +
    "반복 휴식은 restWeekdays(월=1, 토=6, 일=7), 명시 날짜의 시간은 dateOverrides, 서로 다른 하루 강의 수 상한은 maxItemsPerDay를 쓴다. " +
    "학생이 상한 해제를 원할 때만 null, 휴식 없이 주말을 포함할 때는 restWeekdays에서 최근 합의한 값 중 해당 요일만 제거한다.",
} };
export const consultationRequestSchema = object({
  selection: sourceSelectionSchema as Schema,
  token: { type: "string", pattern: "^\\d{39}$" },
}, ["selection"]);

const attachment = "\n\n첨부한 내 등록 목록:";
const historyKey = (messages: readonly ChatMessage[]) => createHash("sha256").update(JSON.stringify(
  messages.filter(message => message.role === "user").slice(-15).map(message => message.content),
)).digest("hex");
const tokenLifetimeMs = 30 * 60 * 1000;
const maxTokens = 1024;
const relativeTokens = /(?<!\d)([1-9]\d{0,3})\s*(일|주)\s*(뒤|후|동안|간|안(?:에)?|이내)/gu;
const deadlineModes: Record<string, RelativeDeadline["mode"]> = {
  뒤: "after", 후: "after", 동안: "inclusive", 간: "inclusive", 안: "within", 안에: "within", 이내: "within",
};
const weekNames = "월화수목금토일";

function resolveDeadline(value: string | RelativeDeadline, latest: string, today: string, answeredDeadlineQuestion: boolean) {
  const relativeDates = [...latest.matchAll(relativeTokens)].map(([_, count, unit, word]) =>
    ({ days: Number(count) * (unit === "주" ? 7 : 1), mode: deadlineModes[word] }));
  if (relativeDates.length === 0) {
    return typeof value === "string" && (supportsConsultationDeadline(value, latest, today) ||
      answeredDeadlineQuestion && consultationDateValues(latest, today).includes(value)) ? { value } : {};
  }
  const dateBases = relativeDates.map(relativeDate => ({
    ...relativeDate, baseDate: today, deadlineDate: addPlanDays(today, relativeDate.days - (relativeDate.mode === "inclusive" ? 1 : 0)),
  }));
  const chosen = dateBases.find(dateBasis => typeof value === "string" ? dateBasis.deadlineDate === value
    : dateBasis.mode === value.mode && dateBasis.days === value.days);
  const explicit = consultationDateValues(latest.replace(relativeTokens, ""), today)
    .filter(date => supportsConsultationDeadline(date, latest.replace(relativeTokens, ""), today));
  if (dateBases.some(date => date.deadlineDate !== dateBases[0].deadlineDate) ||
    explicit.some(date => date !== dateBases[0].deadlineDate)) return { conflict: true };
  return chosen ? { value: chosen.deadlineDate, dateBasis: chosen } : {};
}

function supportsRestDays(value: number[], latest: string, before: number[]) {
  const mentions = [...latest.matchAll(/([월화수목금토일])요일/gu)].map(match => weekNames.indexOf(match[1]) + 1);
  const weekend = /주말|평일만/u.test(latest);
  const mentioned = new Set([...mentions, ...(weekend ? [6, 7] : [])]);
  const adding = value.filter(day => !before.includes(day));
  const removing = before.filter(day => !value.includes(day));
  return new Set(value).size === value.length &&
    (!adding.length || /쉬|휴식|빼|제외|평일만/u.test(latest) && adding.every(day => mentioned.has(day))) &&
    (!removing.length || /포함|공부|수강|쉬지|휴식\s*없|매일/u.test(latest) &&
      (removing.every(day => mentioned.has(day)) || /휴식\s*없|매일/u.test(latest))) &&
    (mentioned.size > 0 || /휴식\s*없|매일/u.test(latest));
}

function supportsCap(value: number | null, latest: string) {
  if (value === null) return /(?:상한|제한|강의\s*수).{0,12}(?:없이|없애|해제|풀어)/u.test(latest);
  const counts = [...latest.matchAll(/(?<!\d)(\d+|한|두|세|네)\s*(?:개\s*)?강(?:의)?/gu)]
    .filter(match => !/^\s*(?:은|을|이|가)?\s*(?:말고|아니)/u.test(latest.slice(match.index! + match[0].length)))
    .map(match => Number(match[1]) || ["한", "두", "세", "네"].indexOf(match[1]) + 1);
  return /하루|매일|일일/u.test(latest) && counts.includes(value);
}

function resolveOverrides(edits: NonNullable<Values["dateOverrides"]>, latest: string, today: string) {
  const clauses = latest.replace(/(이번|다음|다다음)\s*(토|일|월|화|수|목|금)요일/gu, "$1 주 $2요일").split(/[,;\n]|(?:그리고|그런데|하지만)/u);
  for (const edit of edits) {
    const candidates = clauses.filter(clause => consultationDateValues(clause, today).includes(edit.date));
    const correction = [...candidates].reverse().find(clause => /정정|대신|바꿔|다시/u.test(clause));
    const values = new Set((correction ? [correction] : candidates).flatMap(clause => {
      const times = consultationDurationValues(clause);
      const rest = /(?:오늘|내일|모레|요일|\d일)\s*(?:만|은|에는|에)?\s*(?:쉬|휴식)/u.test(clause);
      return rest ? [0, ...times] : times;
    }));
    if (values.size !== 1 || !values.has(edit.totalSeconds)) return false;
    if (edits.some(other => other.date === edit.date && other.totalSeconds !== edit.totalSeconds)) return false;
  }
  return true;
}

function liveValues(conditions: Conditions, adoptedOnly = false): Values {
  return Object.fromEntries(Object.entries(conditions).filter(([, item]) => !adoptedOnly || item.status === "adopted")
    .map(([field, item]) => [field, item.value]));
}

function sameDays(first: number[] | undefined, second: number[] | undefined) {
  return first?.length === second?.length && first?.every(day => second?.includes(day));
}

export function createPlanConsultations() {
  const turns = new Map<string, State & TokenScope>();
  return (studentId: string, request: Request, messages: readonly ChatMessage[], service: PlanService,
    legacy: PlanToolSession, gate: ReturnType<typeof createProposalGate>) => {
    const selection = request.selection;
    if (selection.kind !== "user") throw new ChatError("CONSULTATION_ATTACHMENT_REQUIRED", 400, "등록한 목록의 정확한 버전을 첨부해주세요.");
    const sourceKey = JSON.stringify([selection.sourceId, selection.versionId]);
    const retained = request.token ? turns.get(request.token) : undefined;
    const now = Date.now();
    if (request.token && (!retained || retained.expiresAt <= now || retained.studentId !== studentId ||
      retained.sourceKey !== sourceKey || retained.history !== historyKey(messages.slice(0, -1)))) {
      throw new ChatError("CONSULTATION_EXPIRED", 409, "첨부 목록과 상담을 새로 열어 조건을 알려주세요.");
    }
    const state: State = { conditions: structuredClone(retained?.conditions ?? {}), dateBasis: retained?.dateBasis };
    const trustedTurn = messages.filter(message => message.role === "user").length;
    const latest = messages.at(-1)!.content.split(attachment, 1)[0];
    const today = seoulToday();
    let question: string | undefined;
    let estimate: Omit<Estimate, "assignments" | "warnings"> | undefined;
    let handled = false;
    function clarify(field: string, message: string): ToolExecution {
      question = message;
      state.asked = field;
      const result = { tool: toolName, kind: "needs-clarification", code: "CONSULTATION_CONDITION_UNCONFIRMED",
        field, message, nextAction: "ask-user", stateChanged: false as const };
      return { result, modelResult: result };
    }
    const finish = () => {
      for (const [token, turn] of turns) if (turn.expiresAt <= Date.now()) turns.delete(token);
      if (turns.size >= maxTokens) turns.delete(turns.keys().next().value!);
      const token = BigInt("0x" + randomBytes(16).toString("hex")).toString().padStart(39, "0");
      turns.set(token, { ...state, studentId, sourceKey, history: historyKey(messages), expiresAt: Date.now() + tokenLifetimeMs });
      return { token, estimate, question, adopted: liveValues(state.conditions, true), dateBasis: state.dateBasis };
    };
    const session: PlanToolSession = {
      ...legacy,
      definitions: [...(legacy.definitions ?? []).filter(tool => tool.function.name !== "propose_create_plan"), definition],
      instruction: [
        "이 턴에는 학생이 선택한 정확한 목록 버전이 첨부되었습니다. 해당 목록의 초기 계획 상담에는 반드시 consult_learning_plan을 사용하세요. 목록 재조회 동의를 다시 묻거나, 해당 목록의 견적을 get_learning_source로 구하거나, 직접 일수를 계산하지 마세요.",
        "시작일은 학생이 이 턴에 직접 정한 경우에만 입력하세요. 없으면 비워두면 서버가 서울 오늘을 사용하며 시작일을 다시 묻지 않습니다. 기간 질문은 deadline 없이 estimate, 조건만 알려주면 record-conditions, '그렇게 계획을 짜줘' 같은 명시 요청이면 propose입니다. 값이 이미 있으면 changes 없이 진행하세요.",
        "가정인 새 값은 assumptions로 표시하세요. 지난 조건을 변화 없이 다시 입력하지 마세요. 현재 계획의 구체적 조정이나 알림·개념 설명은 기존 도구 규칙을 사용하세요.",
        "'15일 뒤인 23일까지'는 changes.deadline에 {mode:'after',days:15}, '오늘 포함 15일'은 inclusive, '15일 안에'는 within. 날짜·기간 충돌은 서버의 질문만 사용하세요.",
        "주간 휴식과 특정일 예외는 별개이며 같은 날에는 명시한 날짜 예외가 우선합니다. 하루 강의 수는 이어보기도 강의 한 개로 셉니다.",
        "서버 결과의 expected completion, 학습일 수와 전체 달력일 수를 혼동하지 마세요. 별도로 정한 기한은 완료 예상일과 다릅니다. 제안은 화면에서 확인해야 적용됩니다.",
        "서버가 확인한 상담 상태(조건의 출처는 학생의 이전 턴): " + JSON.stringify(state),
        legacy.instruction,
      ].join("\n"),
      validate(name, args) {
        if (name === "propose_create_plan") throw new Error("첨부 목록 최초 제안은 상담 도구를 사용합니다.");
        if (name !== toolName) return legacy.validate?.(name, args);
        if (!matches(parameters, args)) throw new RecoverableToolInputError(toolSchemaIssues(parameters, args));
      },
      async execute(name, input) {
        if (name !== toolName) return legacy.execute(name, input);
        if (handled) return { modelResult: { kind: "not-applicable", message: "이 턴의 상담 결과를 설명해주세요." },
          result: { tool: toolName, kind: "not-applicable", stateChanged: false } };
        handled = true;
        const { action, changes = {}, assumptions = [] } = input as Args;
        const { deadline, maxItemsPerDay, ...otherChanges } = changes;
        const values: Values = otherChanges;
        const before = liveValues(state.conditions);
        let dateBasis = state.dateBasis;
        if (deadline !== undefined) {
          const resolved = resolveDeadline(deadline, latest, today, retained?.asked === "deadlineDate");
          if (resolved.value) {
            values.deadlineDate = resolved.value;
            dateBasis = resolved.dateBasis;
          } else {
            const repeatsVerified = typeof deadline === "string" ? deadline === before.deadlineDate
              : dateBasis?.mode === deadline.mode && dateBasis?.days === deadline.days && dateBasis.deadlineDate === before.deadlineDate;
            if (resolved.conflict || !repeatsVerified) return clarify("deadlineDate", resolved.conflict
              ? "말씀하신 기간과 날짜가 서로 달라요. 기간과 날짜 중 어느 쪽을 마감 기준으로 할까요?"
              : "마감일을 언제로 할까요?");
          }
        }
        if (values.availableSecondsPerDay !== undefined && !supportsConsultationTime(values.availableSecondsPerDay, latest)) {
          const durations = consultationDurationValues(latest);
          const answered = retained?.asked === "availableSecondsPerDay" && durations.length === 1 &&
            durations[0] === values.availableSecondsPerDay && !/뒤|마다|알림/u.test(latest);
          if (!answered) {
            if (before.availableSecondsPerDay !== values.availableSecondsPerDay) return clarify("availableSecondsPerDay", "평소 하루에 몇 분 공부할 수 있나요?");
            delete values.availableSecondsPerDay;
          }
        }
        if (values.startDate !== undefined && (!consultationDateValues(latest, today).includes(values.startDate) || !/부터|시작/u.test(latest))) {
          if (values.startDate !== today && values.startDate !== before.startDate)
            return clarify("startDate", "언제부터 시작할까요?");
          // 모델이 추정한 기본 시작일은 기록하지 않는다. 기존에 정한 시작일이 있다면 유지한다.
          delete values.startDate;
        }
        if (values.restWeekdays && !supportsRestDays(values.restWeekdays, latest, before.restWeekdays ?? [])) {
          if (!sameDays(values.restWeekdays, before.restWeekdays)) return clarify("restWeekdays", "매주 어떤 요일에 쉴까요?");
          delete values.restWeekdays;
        }
        let releaseItemCap = false;
        if (maxItemsPerDay !== undefined) {
          if (supportsCap(maxItemsPerDay, latest)) {
            if (maxItemsPerDay === null) releaseItemCap = true;
            else values.maxItemsPerDay = maxItemsPerDay;
          } else if (maxItemsPerDay !== (before.maxItemsPerDay ?? null)) {
            return clarify("maxItemsPerDay", "하루에 서로 다른 강의를 최대 몇 개 들을까요?");
          }
        }
        if (values.dateOverrides) {
          const updates = values.dateOverrides.filter(row =>
            !before.dateOverrides?.some(prior => prior.date === row.date && prior.totalSeconds === row.totalSeconds));
          if (!resolveOverrides(updates, latest, today)) return clarify("dateOverrides", "어느 날짜에 공부 시간을 몇 분으로 정할까요?");
          const overrides = new Map(before.dateOverrides?.map(row => [row.date, row.totalSeconds]));
          for (const row of updates) overrides.set(row.date, row.totalSeconds);
          if (updates.length) values.dateOverrides = [...overrides].sort(([a], [b]) => a.localeCompare(b)).map(([date, totalSeconds]) => ({ date, totalSeconds }));
          else delete values.dateOverrides;
        }
        for (const field of fields) {
          const value = values[field];
          const assumed = assumptions.includes(field) || action === "estimate" && field === "availableSecondsPerDay";
          if (value !== undefined) Object.assign(state.conditions, { [field]: { value, turn: trustedTurn, status: assumed ? "assumed" : "adopted" } });
        }
        if (releaseItemCap) delete state.conditions.maxItemsPerDay;
        state.dateBasis = dateBasis;
        const current = liveValues(state.conditions);
        if (action === "record-conditions") return { result: { tool: toolName, kind: "conditions-recorded", stateChanged: false },
          modelResult: { kind: "conditions-recorded", conditions: current, dateBasis, stateChanged: false } };
        if (current.availableSecondsPerDay === undefined) return clarify("availableSecondsPerDay", "평소 하루에 몇 분 공부할 수 있나요?");
        const planInput = { ...current, availableSecondsPerDay: current.availableSecondsPerDay, studentId, selections: [], sourceSelections: [selection] };
        try {
          if (action === "estimate") {
            const output = await service.estimate(planInput);
            if (output.kind === "estimated") {
              const { assignments: _assignments, warnings, ...card } = output;
              estimate = card;
              return { result: { tool: toolName, kind: "estimated", stateChanged: false }, modelResult: { ...card, warnings, dateBasis } };
            }
            return { result: { tool: toolName, kind: output.kind, code: output.code, message: output.message,
              alternatives: output.alternatives, stateChanged: false }, modelResult: output };
          }
          if (!current.deadlineDate) return clarify("deadlineDate", "언제까지 끝내고 싶나요?");
          if (gate.blocked) throw new LearningPlanInputError("PROPOSAL_LIMIT", "이미 이 요청에 제안이 있습니다.");
          const output = await gate.run(() => service.create({ ...planInput, deadlineDate: current.deadlineDate! }));
          if (output.kind !== "proposed") return { result: { tool: toolName, kind: output.kind, code: output.code, message: output.message,
            alternatives: output.alternatives, stateChanged: false }, modelResult: output };
          for (const item of Object.values(state.conditions)) item.status = "adopted";
          return { card: output, result: { tool: toolName, kind: "proposed", stateChanged: false },
            modelResult: { kind: "proposed", stateChanged: false, requiresUserConfirmation: true,
              conditions: output.candidate.conditions, dateBasis, warnings: output.warnings } };
        } catch (error) {
          const failure = safeToolFailure(toolName, error, gate.blocked, "consultation");
          if (failure) return failure;
          throw error;
        }
      },
    };
    return { session, finish };
  };
}
