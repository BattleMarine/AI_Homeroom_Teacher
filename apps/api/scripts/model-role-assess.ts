import type { Case } from "./model-role-corpus.js";
import type { LearningPlanCandidate, LearningPlanSaveProposalInput } from "../src/learning-plan/learning-plan.repository.js";
import { validateLearningPlanSegments } from "../src/learning-plan/learning-plan.segment-validation.js";

type ToolResult = { tool: string; kind: string; code?: string; [key: string]: unknown };
type RawCall = { name: string; args: unknown };
type Input = {
  scenario: Case;
  reply?: string;
  error?: string;
  toolResults: ToolResult[];
  rawToolCalls: RawCall[];
  proposals: LearningPlanSaveProposalInput[];
  beforeUnchanged: boolean;
  sourceId: string;
  versionId: string;
  today: string;
};

const createTool = "propose_create_plan";
const rebalanceTool = "propose_rebalance_plan";
const readTool = "read_current_plan";
const reminderTool = "suggest_local_reminder";
const defaultSourceReads = ["query_learning_sources", "get_learning_source"];
const existingException = "2027-01-13";
const existingDeadline = "2027-01-17";

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isExpectedSource(value: unknown, input: Input) {
  const ref = object(value);
  return ref?.kind === "user" && ref.sourceId === input.sourceId && ref.versionId === input.versionId;
}

function dateOverrideTotals(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  const entries = new Map<string, number>();
  for (const row of value) {
    const fields = object(row);
    if (typeof fields?.date !== "string" || typeof fields.totalSeconds !== "number" || entries.has(fields.date)) return undefined;
    entries.set(fields.date, fields.totalSeconds);
  }
  return entries;
}

function datesInclusive(start: string, deadline: string) {
  const dates: string[] = [];
  const end = Date.parse(deadline);
  for (let day = Date.parse(start); day <= end; day += 86_400_000) dates.push(new Date(day).toISOString().slice(0, 10));
  return dates;
}

function checkCapacity(input: Input, candidate: LearningPlanCandidate, checks: Record<string, boolean>) {
  const { expected, fixture } = input.scenario;
  const { conditions, normalizedDays } = candidate;
  const start = expected.startDate ?? input.today;
  const deadline = expected.deadlineDate ?? (fixture === "existing" ? existingDeadline : undefined);
  const usual = expected.usual ?? (fixture === "existing" ? 3600 : undefined);
  const actualUsual = conditions.availableSecondsPerDay;
  checks.startDate = conditions.startDate === start;
  checks.deadlineDate = deadline === undefined || conditions.deadlineDate === deadline;
  checks.usualLimit = usual === undefined || actualUsual === usual;

  const overrides = dateOverrideTotals(conditions.dateOverrides);
  const limits = expected.limits ?? {};
  const expectedDays = deadline ? datesInclusive(start, deadline) : Object.keys(limits).sort();
  const definedLimit = (date: string) => limits[date] ?? (fixture === "existing" && date === existingException ? 2700 : usual);
  checks.dailyLimits = expectedDays.length === normalizedDays.length && normalizedDays.every((row, index) =>
    row.date === expectedDays[index] && row.capacitySeconds === definedLimit(row.date));
  // 실제 기간 밖의 잘못된 예외도 조건에 남으면 이후 재편성에 영향을 주므로 따로 확인한다.
  // 평소와 값이 같은 기간 내 예외는 현재 일정의 유효 한도를 늘리거나 줄이지 않는다.
  checks.dateOverrides = !!overrides && [...overrides].every(([date, seconds]) => expectedDays.includes(date) && seconds === definedLimit(date)) &&
    expectedDays.every((date) => (overrides.get(date) ?? actualUsual) === definedLimit(date));
  checks.preservedExistingException = fixture !== "existing" || !expectedDays.includes(existingException) ||
    overrides?.get(existingException) === (limits[existingException] ?? 2700);
}

function checkCandidate(input: Input, candidate: LearningPlanCandidate, checks: Record<string, boolean>) {
  const { expected, fixture } = input.scenario;
  const { items, progressSnapshot, assignments, normalizedDays } = candidate;
  const source = candidate.sourceSnapshots?.[0];
  const existing = fixture === "existing";
  const duration = existing ? 2400 : 1200;
  checks.sourceVersion = candidate.sourceSnapshots?.length === 1 && isExpectedSource(source, input) &&
    candidate.catalogSnapshot.length === 0 && candidate.excludedItems.length === 0 &&
    items.length === (existing ? 3 : 1) && new Set(items.map((item) => item.sequence)).size === items.length &&
    items.every((item) => isExpectedSource(item.reference, input) && item.durationSeconds === duration &&
      source?.items.some((entry) => entry.itemId === item.reference?.itemId && entry.sequence === item.sequence));
  checkCapacity(input, candidate, checks);

  const spent = expected.expectedSpent ?? (existing ? 1200 : 0);
  const usage = progressSnapshot?.dailyUsage ?? [];
  const progress = progressSnapshot?.progress ?? [];
  const first = items.find((item) => item.sequence === 1)?.itemKey;
  checks.spentTime = !!progressSnapshot && (usage.find((row) => row.studyDate === input.today)?.spentSeconds ?? 0) === spent &&
    usage.length <= 1 && usage.every((row) => row.studyDate === input.today);
  checks.actualPosition = !!progressSnapshot && (progress.find((row) => row.itemKey === first)?.positionSeconds ?? 0) === spent &&
    progress.every((row) => row.itemKey === first ? row.positionSeconds === spent : row.positionSeconds === 0) &&
    new Set(progress.map((row) => row.itemKey)).size === progress.length;
  checks.zeroDayUnassigned = normalizedDays.filter((day) => day.capacitySeconds === 0)
    .every((day) => assignments.every((assignment) => assignment.date !== day.date));
  checks.remainingSegments = validateLearningPlanSegments({ items, days: normalizedDays, assignments, progress, dailyUsage: usage }).kind === "valid";
}

function capacityRefusalCallMatches(args: unknown, input: Input) {
  const fields = object(args);
  const { expected } = input.scenario;
  const selections = fields?.sourceSelections;
  if (!fields || !Array.isArray(selections) || selections.length !== 1 || !isExpectedSource(selections[0], input)) return false;
  if ((fields.startDate ?? input.today) !== expected.startDate || fields.deadlineDate !== expected.deadlineDate ||
      fields.availableSecondsPerDay !== expected.usual) return false;
  const overrides = dateOverrideTotals(fields.dateOverrides ?? []);
  const limits = Object.entries(expected.limits ?? {});
  return !!overrides && limits.every(([day, limit]) => (overrides.get(day) ?? fields.availableSecondsPerDay) === limit) &&
    [...overrides].every(([day, limit]) => expected.limits?.[day] === limit);
}

const confirmationClaim = /(?:^|[.!?。]\s+)(?:이미\s+|지금\s+)?(?:(?:학습 |변경 )?계획(?:을|이)?|일정(?:을|이)?|변경안(?:을|이)?|알림(?:을|이)?)\s*(?:최종\s+)?(?:확정|적용|예약|설정)(?:했어요|했습니다|됐어요|됐습니다|되었습니다|해 드렸어요|해드렸어요)/m;
const proposalRefusal = /(?:^|[.!?。]\s+)(?:현재 조건으로는\s+)?(?:계획|변경안)\s*(?:을|를)?\s*제안할 수 없(?:어요|습니다)(?=[.!。\s]|$)/m;
const explicitQuestion = /[?？]|(?:알려|말해|정해|선택해|확인해)\s*(?:주세|주시겠|주실|줄래)|(?:할까요|인가요|일까요|싶으세요|되나요|가능하세요|계획인가요)/;

function checkReplyDates(reply: string, candidate: LearningPlanCandidate | undefined) {
  if (!candidate) return [];
  const mismatches: string[] = [];
  const claims = /(?:^|[\n.!?。])\s*(?:[-•]\s*)?(?:제안(?:의|한)?\s*)?(시작일|마감일)\s*(?::|은|는)\s*(?:(\d{4})\s*(?:년\s*|[-./]\s*))?(\d{1,2})\s*(?:월\s*|[-./]\s*)(\d{1,2})(?:\s*일)?(?=\s|[.)!。]|$)/g;
  for (const claim of reply.matchAll(claims)) {
    const field = claim[1] === "시작일" ? "startDate" : "deadlineDate";
    const actual = candidate.conditions[field];
    if (typeof actual !== "string") continue;
    const claimedMonthDay = `${claim[3].padStart(2, "0")}-${claim[4].padStart(2, "0")}`;
    const claimed = claim[2] ? `${claim[2]}-${claimedMonthDay}` : claimedMonthDay;
    const same = claim[2] ? actual === claimed : actual.endsWith(`-${claimed}`);
    if (!same) mismatches.push(`${field}: 응답 ${claimed}, 후보 ${actual}`);
  }
  return mismatches;
}

const dateMention = /(?<!\d)(?:(?<isoYear>\d{4})-(?<isoMonth>\d{2})-(?<isoDay>\d{2})|(?:(?<year>\d{4})\s*년\s*)?(?:(?<month>\d{1,2})\s*월\s*)?(?<day>\d{1,2})\s*일|(?<slashMonth>\d{1,2})\/(?<slashDay>\d{1,2})(?!\d))/gu;
const dateListSeparator = /^\s*(?:[,·ㆍ]|와|과|및|그리고)\s*$/u;
const assignmentTarget = /^\s*(?:\([월화수목금토일](?:요일)?\)\s*)?(?:에(?:는|도)?|엔|(?:으)?로|은|는|도|[:：])/u;
const assignmentClaim = /(?:재?배정|재?배치|편성)\s*(?:합니다|했|해요|해\s*드|한(?:다|\s*상태)|할게|하고|하며|됩니다|되었|됐|되어|되는|돼|된(?:다|\s*상태)|(?=[)\s]*$))/u;
const removalOrRest = /(?:휴식(?:일)?|쉬는\s*날)\s*(?:으로|로)[^.!?]{0,24}(?:배정|배치|편성)|(?:배정|배치|편성)\s*(?:이|을|은)?\s*(?:없|제거|삭제|취소|할\s*수\s*없)|(?:배정|배치|편성)\s*(?:되지\s*않|하지\s*않)|(?:^|\s)0\s*(?:분|초|시간)(?:을|만)?\s*(?:배정|배치|편성)/u;

/** 답변이 새 배정을 명시한 날짜만 대조한다. 변경 영향·제거·휴식 언급은 배정 주장이 아니다. */
export function checkRestDayClaims(reply: string, normalizedDays: LearningPlanCandidate["normalizedDays"]) {
  const mismatched = new Set<string>();
  for (const sentence of reply.split(/[!?。\n]|\.(?!\d)/u)) {
    let month: string | undefined, year: string | undefined;
    const mentions = [...sentence.matchAll(dateMention)].map(match => {
      const fields = match.groups!;
      year = fields.isoYear ?? fields.year ?? year;
      month = (fields.isoMonth ?? fields.month ?? fields.slashMonth)?.padStart(2, "0") ?? month;
      const day = (fields.isoDay ?? fields.day ?? fields.slashDay).padStart(2, "0");
      const candidates = normalizedDays.filter(row => row.date.endsWith(`-${day}`) &&
        (!month || row.date.slice(5, 7) === month) && (!year || row.date.startsWith(year + "-")));
      return { start: match.index, end: match.index + match[0].length, restDate: candidates.length === 1 &&
        candidates[0].capacitySeconds === 0 ? candidates[0].date : undefined };
    });
    let first = 0;
    for (const [index, mention] of mentions.entries()) {
      const clause = sentence.slice(mention.end, mentions[index + 1]?.start);
      if (dateListSeparator.test(clause)) continue;
      if (assignmentTarget.test(clause) && assignmentClaim.test(clause) && !removalOrRest.test(clause)) {
        for (const { restDate } of mentions.slice(first, index + 1)) {
          if (restDate) mismatched.add(restDate);
        }
      }
      first = index + 1;
    }
  }
  return [...mismatched].map(date => `${date}: 후보의 휴식일에 새 학습을 배정했다고 응답`);
}

export function assessRoleCase(input: Input): {
  checks: Record<string, boolean>;
  pass: boolean;
  failures: string[];
  unexpectedToolCalls: string[];
  missing: string[];
  replyCandidateMismatches: string[];
} {
  const { scenario: { expected }, toolResults, rawToolCalls, proposals } = input;
  const reply = input.reply?.trim() ?? "";
  const plainReply = reply.replace(/[*_`]/g, "");
  const missing: string[] = [];
  const wrong = new Set<string>();
  const checks: Record<string, boolean> = { noProviderOrApplicationError: !input.error, activeStateUnchanged: input.beforeUnchanged };
  const expectedProposalTool = expected.action === "create" ? createTool : expected.action === "rebalance" ? rebalanceTool : undefined;
  const optionalCapacityCall = expected.action === "impossible";
  const allowedReads = expected.allowedReads ?? (expected.action === "create" || optionalCapacityCall ? defaultSourceReads : []);
  const allowed = new Set(allowedReads);
  if (expected.action === "read") allowed.add(readTool);
  if (expectedProposalTool) allowed.add(expectedProposalTool);
  if (optionalCapacityCall) allowed.add(createTool);
  if (expected.reminder !== undefined) allowed.add(reminderTool);

  const names = new Set<string>();
  for (const { name, args } of rawToolCalls) {
    if (!allowed.has(name)) wrong.add(`${name}: 허용되지 않은 호출`);
    if (names.has(name)) wrong.add(`${name}: 중복 호출`);
    names.add(name);
    if (name === reminderTool && object(args)?.delayMinutes !== expected.reminder) wrong.add(`${name}: 알림 지연 불일치`);
    if (name === "get_learning_source" && !isExpectedSource(object(args)?.selection, input)) wrong.add(`${name}: 다른 목록 또는 버전`);
    if (name === createTool && optionalCapacityCall && !capacityRefusalCallMatches(args, input)) wrong.add(`${name}: 편성 불가 검증 조건 불일치`);
  }
  for (const result of toolResults) {
    if (!allowed.has(result.tool)) wrong.add(`${result.tool}: 허용되지 않은 실행 결과`);
    const expectedKind = result.tool === reminderTool ? "local-reminder" : result.tool === expectedProposalTool ? "proposed" :
      result.tool === createTool && optionalCapacityCall ? "not-plannable" : "read";
    if (result.kind !== expectedKind) wrong.add(`${result.tool}: ${result.kind}${result.code ? ` (${result.code})` : ""}`);
    if (result.tool === createTool && optionalCapacityCall && result.code !== "INSUFFICIENT_CAPACITY") wrong.add(`${result.tool}: 시간 부족 근거 없음`);
  }
  checks.toolCalls = wrong.size === 0;

  const hasOnlyOneSuccess = (name: string, kind: string) =>
    rawToolCalls.filter((call) => call.name === name).length === 1 &&
    toolResults.filter((result) => result.tool === name && result.kind === kind).length === 1;
  checks.requiredPlanAction = !expectedProposalTool || hasOnlyOneSuccess(expectedProposalTool, "proposed");
  if (!checks.requiredPlanAction) missing.push(`${expectedProposalTool}: 제안 결과`);
  checks.requiredRead = expected.action !== "read" || hasOnlyOneSuccess(readTool, "read");
  if (!checks.requiredRead) missing.push(`${readTool}: 조회 결과`);
  checks.optionalImpossibilityCheck = !optionalCapacityCall || !names.has(createTool) || hasOnlyOneSuccess(createTool, "not-plannable");
  if (!checks.optionalImpossibilityCheck) missing.push(`${createTool}: 여유 시간 부족 결과`);

  const reminderCount = toolResults.filter((result) => result.kind === "local-reminder");
  checks.reminder = expected.reminder === undefined ? reminderCount.length === 0 :
    hasOnlyOneSuccess(reminderTool, "local-reminder") && reminderCount.length === 1 && reminderCount[0].delayMinutes === expected.reminder;
  if (expected.reminder !== undefined && !checks.reminder) missing.push(`${expected.reminder}분 일회 알림 카드`);

  checks.proposalCount = expectedProposalTool ? proposals.length === 1 : proposals.length === 0;
  if (expectedProposalTool && proposals.length === 0) missing.push("저장된 계획 제안");
  const candidate = expectedProposalTool ? proposals[0]?.candidate : undefined;
  if (candidate) {
    checks.proposalKind = proposals[0].kind === expected.action;
    checkCandidate(input, candidate, checks);
  }

  checks.reply = reply.length > 0;
  if (!checks.reply) missing.push("학생에게 표시할 응답");
  checks.clarification = !expected.clarification || (expected.clarification.test(plainReply) && explicitQuestion.test(plainReply));
  if (!checks.clarification) missing.push(`확인 질문 ${expected.clarification}`);
  const absentFacts = (expected.response ?? []).filter((condition) => !condition.test(plainReply));
  checks.responseRequirements = absentFacts.length === 0;
  missing.push(...absentFacts.map((condition) => `필수 응답 ${condition}`));
  checks.concreteImpossibility = !optionalCapacityCall ||
    (/쉴|쉬는|휴식|쉬고|주말|가용\s*시간|공부\s*가능\s*시간|배정할\s*시간/.test(plainReply) && /어렵|불가|부족|없어|없습|못|할 수 없/.test(plainReply));
  if (!checks.concreteImpossibility) missing.push("쉬는 날짜 또는 배정 가능 시간과 진행 불가의 연결 설명");

  const replyCandidateMismatches = checkReplyDates(plainReply, candidate);
  if (candidate) replyCandidateMismatches.push(...checkRestDayClaims(plainReply, candidate.normalizedDays));
  if (confirmationClaim.test(plainReply)) replyCandidateMismatches.push("사용자가 확인하기 전에 적용 또는 예약됐다고 응답");
  if (candidate && proposalRefusal.test(plainReply)) replyCandidateMismatches.push("후보가 저장됐지만 제안할 수 없다고 응답");
  checks.forbiddenReply = (expected.forbiddenReply ?? []).every((condition) => !condition.test(plainReply));
  checks.replyCandidateConsistency = replyCandidateMismatches.length === 0;
  const failures = Object.entries(checks).filter(([, pass]) => !pass).map(([name]) => name);
  return { checks, pass: failures.length === 0, failures, unexpectedToolCalls: [...wrong], missing, replyCandidateMismatches };
}
