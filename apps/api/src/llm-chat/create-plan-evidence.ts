import { validPlanDate } from "../learning-plan/learning-plan.calendar.js";

type EvidenceMessage = { role: "user" | "assistant"; content: string };
type CreatePlanEvidenceInput = {
  deadlineDate?: unknown;
  availableSecondsPerDay?: unknown;
  deadlineEvidence?: unknown;
  dailyTimeEvidence?: unknown;
};

const attachment = "\n\n첨부한 내 등록 목록:";
const dateTokens = new RegExp(String.raw`(?<!\d)(?:${[
  String.raw`(?<period>[1-9]\d{0,2})\s*(?<unit>일|주)(?=\s*(?:안에|이내))`,
  String.raw`(?<yearEnd>(?:(?<endRelativeYear>올해|내년|내후년)\s*(?:연말|말(?:일)?)|연말))`,
  String.raw`(?<firstYear>올해|내년|내후년|새해)\s*첫\s*날`,
  String.raw`(?<monthEnd>(?:이번\s*달|(?:(?:(?<endYear>\d{4})\s*년|(?<endMonthRelativeYear>올해|내년|내후년))\s*)?(?<endMonth>\d{1,2})\s*월)\s*말(?:일)?)`,
  String.raw`(?<fullYear>\d{4})\s*[-./]\s*(?<fullMonth>\d{1,2})\s*[-./]\s*(?<fullDay>\d{1,2})`,
  String.raw`(?=(?:(?:(?:\d{4}|\d{2})\s*년|올해|내년|내후년)\s*)?\d{1,2}\s*월|\d{1,2}\s*일)(?:(?:(?<year>\d{4}|\d{2})\s*년|(?<relativeYear>올해|내년|내후년))\s*)?(?:(?<month>\d{1,2})\s*월\s*)?(?<day>\d{1,2})(?:\s*일(?![정반])|(?!\d)(?=\s*(?:$|[.!?,]|까지|안에|이내)))`,
  String.raw`(?<shortMonth>\d{1,2})\s*[./]\s*(?<shortDay>\d{1,2})(?![\d./])`,
  String.raw`(?<week>이번|다음|다다음)\s*(?:주\s*)?(?<weekday>[월화수목금토일])요일`,
  String.raw`오늘|내일|모레`,
].join("|")})`, "gu");
const dayMarkers = /^\s*(?:[월화수목금토일]요일\s*)?/u;
const startMarker = /^(?:부터|(?:에\s*)?시작)/u;
const deadlineMarker = /^(?:까지|이내|안에|(?:에\s*)?(?:하루에\s*)?(?:끝내|마치|완료|완강))/u;
const deadlineLabel = /(?:마감(?:일| 날짜)?|기한|목표일|완료일)\s*(?:은|는|이|가|을|를|로|:)?\s*$/u;
const deadlineQuestion = /언제까지|마감(?:일| 날짜)?|기한|목표일|완료일/u;
const shortAnswerLead = /^\s*(?:(?:아(?:\s*맞다)?|아니(?:요)?|맞다|그럼|그러면|정정(?:할게(?:요)?)?)\s*[,，.!]?\s*)?$/u;
const dateCorrectionLead = /^\s*(?:(?:제가|내가)\s+)?(?:날짜|마감일|기한|일자)\s*(?:를|을|가|이)?\s*(?:잘못\s*(?:봤|읽었|적었|말했|알았)|착각했|틀렸)(?:다|어(?:요)?|습니다|네요)\s*[,，.!。]\s*$/u;
const shortAnswerTail = /^\s*(?:(?:으?로(?:\s*(?:해|정해|바꿔|잡아)\s*(?:줘(?:요)?|주세요))?)|(?:이야|이요|예요|이에요|입니다|요))?\s*[.!。]*$/u;
const sameMonthReference = /(?<![\p{L}\p{N}])(?:같은\s*달|그\s*달)\s*(?:의|은|는|에(?:는|도)?)?\s*$/u;
const unspecifiedMonthReference = /(?<![\p{L}\p{N}])(?:다른|어느|몇|다음|지난)\s*(?:달|월)\s*(?:의|은|는|에(?:는|도)?)?\s*$/u;
const rejectedMonthReference = /(?<![\p{L}\p{N}])(?:같은\s*달|그\s*달)\s*(?:이|은|는)?\s*(?:말고|아니라|아니고|아닌)\s*$/u;
const dailyContext = /하루|매일|일일|날마다|평일(?:마다|에는)?|[한1]\s*날|그날/u;
const availableTime = /(?:공부|학습|수강)(?:할|하는|\s*가능)?\s*시간|가능\s*시간|시간\s*(?:한도|총량)/u;
const durationTokens = /(?<![\d.])((?:(?:\d+(?:\.\d+)?|한|두|세|네)\s*시간(?:\s*반)?(?:\s*\d+\s*분)?)|(?:\d+(?:\.\d+)?)\s*(?:분|초))/gu;
const rejectedValue = /^\s*(?:(?:은|는|이|가|을|를|으)로?\s*)?(?:말고|아니라|아닌)/u;
const latestUserTurn = Symbol("latest-user-turn");

function studentText(message: EvidenceMessage) {
  return message.content.split(attachment, 1)[0];
}

function proofOf(quote: unknown, messages: readonly EvidenceMessage[],
  isSupported: (text: string, index: number, from: number, to: number) => boolean) {
  if (quote === latestUserTurn) {
    const index = messages.length - 1;
    const latest = messages[index];
    if (latest?.role !== "user") return false;
    const text = studentText(latest);
    return isSupported(text, index, 0, text.length);
  }
  if (typeof quote !== "string" || !quote.trim() || quote.trim().length > 160) return false;
  const evidence = quote.trim();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "user") continue;
    const text = studentText(message);
    for (let at = text.indexOf(evidence); at !== -1; at = text.indexOf(evidence, at + evidence.length)) {
      if (isSupported(text, index, at, at + evidence.length)) return true;
    }
  }
  return false;
}

function nextDate(date: string, days: number) {
  return new Date(Date.parse(date + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10);
}

function yearOf(today: string, relativeYear: string) {
  const offset = relativeYear === "내후년" ? 2 : relativeYear === "내년" || relativeYear === "새해" ? 1 : 0;
  return String(Number(today.slice(0, 4)) + offset).padStart(4, "0");
}

function weekStart(today: string, week: string) {
  const weekday = (new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7;
  const offset = ["이번", "다음", "다다음"].indexOf(week) * 7;
  return nextDate(today, offset - weekday);
}

function dateFor(token: RegExpMatchArray, base: string, today: string, periodStart = today) {
  const parts = token.groups!;
  if (parts.period) return nextDate(periodStart, Number(parts.period) * (parts.unit === "주" ? 7 : 1));
  if (token[0] === "오늘" || token[0] === "내일" || token[0] === "모레") {
    return nextDate(today, token[0] === "오늘" ? 0 : token[0] === "내일" ? 1 : 2);
  }
  if (parts.yearEnd) return yearOf(today, parts.endRelativeYear ?? "올해") + "-12-31";
  if (parts.firstYear) return yearOf(today, parts.firstYear) + "-01-01";
  if (parts.monthEnd) {
    const year = parts.endMonthRelativeYear ? yearOf(today, parts.endMonthRelativeYear) : parts.endYear ?? base.slice(0, 4);
    const first = parts.endMonth
      ? year + "-" + parts.endMonth.padStart(2, "0") + "-01"
      : today.slice(0, 7) + "-01";
    if (!validPlanDate(first)) return first;
    const date = new Date(first + "T00:00:00Z");
    date.setUTCMonth(date.getUTCMonth() + 1, 0);
    return date.toISOString().slice(0, 10);
  }
  if (parts.week) {
    const weekday = "월화수목금토일".indexOf(parts.weekday);
    return nextDate(weekStart(today, parts.week), weekday);
  }
  const yearPart = parts.relativeYear ? yearOf(today, parts.relativeYear) : parts.fullYear ?? parts.year ?? base.slice(0, 4);
  const year = yearPart.length === 2 ? `20${yearPart}` : yearPart;
  const month = parts.fullMonth ?? parts.month ?? parts.shortMonth ?? base.slice(5, 7);
  const day = parts.fullDay ?? parts.day ?? parts.shortDay;
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

function mentionsMonth(token: RegExpMatchArray) {
  return Boolean(token.groups?.fullMonth || token.groups?.month || token.groups?.shortMonth || token.groups?.endMonth ||
    token.groups?.yearEnd || token.groups?.firstYear);
}

function* datedTokens(text: string, today: string, base: string, answerMonth?: string) {
  let prior: { date: string; end: number } | undefined;
  let explicitMonth = false;
  for (const token of text.matchAll(dateTokens)) {
    const start = token.index!;
    const end = start + token[0].length;
    const head = text.slice(0, start);
    const contextualMonth = sameMonthReference.test(head);
    const contextualDay = contextualMonth && token.groups?.unit === "일" ? token.groups.period : undefined;
    const partial = Boolean(token.groups?.day) && !mentionsMonth(token) || contextualDay !== undefined;
    // ‘같은 달’과 ‘그달’의 연월은 현재 확인 요청의 신뢰된 기준에만 결속한다.
    if (partial && (contextualMonth && !answerMonth || unspecifiedMonthReference.test(head))) continue;
    const periodStart = prior && /^\s*부터\s*$/u.test(text.slice(prior.end, start)) ? prior.date : today;
    const anchor = partial && answerMonth && (contextualMonth || !explicitMonth) ? answerMonth + "-01" : base;
    const date = contextualDay ? anchor.slice(0, 7) + "-" + contextualDay.padStart(2, "0") : dateFor(token, anchor, today, periodStart);
    if (validPlanDate(date)) {
      prior = { date, end };
      if (mentionsMonth(token)) {
        base = date;
        explicitMonth = true;
      }
    }
    yield { date, start, end, partial, period: Boolean(token.groups?.period) && contextualDay === undefined };
  }
}

function isShortAnswerLead(head: string) {
  const lead = head.replace(sameMonthReference, "").replace(rejectedMonthReference, "");
  return shortAnswerLead.test(lead) || dateCorrectionLead.test(lead);
}

function hasDeadlineRole(text: string, start: number, end: number, shortAnswer: boolean) {
  const head = text.slice(0, start);
  const tail = text.slice(end).replace(dayMarkers, "");
  if (startMarker.test(tail) || rejectedValue.test(tail.replace(/^까지/u, ""))) return false;
  return deadlineMarker.test(tail) || deadlineLabel.test(head) ||
    shortAnswer && isShortAnswerLead(head) && shortAnswerTail.test(tail);
}

function isOnlyDeadlineReply(text: string, start: number, end: number) {
  const tail = text.slice(end).replace(dayMarkers, "").replace(/^까지(?:로)?\s*/u, "");
  return isShortAnswerLead(text.slice(0, start)) && shortAnswerTail.test(tail);
}

function explicitBase(messages: readonly EvidenceMessage[], before: number, today: string) {
  let base = today;
  for (const message of messages.slice(0, before)) {
    if (message.role !== "user") continue;
    for (const token of studentText(message).matchAll(dateTokens)) {
      const date = dateFor(token, base, today);
      if (mentionsMonth(token) && validPlanDate(date)) base = date;
    }
  }
  return base;
}

function validDeadline(value: unknown, evidence: unknown, messages: readonly EvidenceMessage[], today: string) {
  if (typeof value !== "string" || !validPlanDate(value)) return false;
  return proofOf(evidence, messages, (text, index, from, to) => {
    const base = explicitBase(messages, index, today);
    const previous = messages[index - 1];
    const answeredDeadlineQuestion = previous?.role === "assistant" && deadlineQuestion.test(previous.content);
    for (const { date, start, end } of datedTokens(text, today, base)) {
      if (start >= from && end <= to && value === date && hasDeadlineRole(text, start, end, answeredDeadlineQuestion)) return true;
    }
    return false;
  });
}

function secondsOf(token: string) {
  const hours = /(?:(\d+(?:\.\d+)?)|(한|두|세|네))\s*시간/u.exec(token);
  const minutes = /(\d+(?:\.\d+)?)\s*분/u.exec(token);
  const seconds = /(\d+(?:\.\d+)?)\s*초/u.exec(token);
  const spokenHours = hours?.[2] ? ["한", "두", "세", "네"].indexOf(hours[2]) + 1 : 0;
  return (Number(hours?.[1] ?? spokenHours) + (hours && /시간\s*반/u.test(token) ? 0.5 : 0)) * 3600
    + Number(minutes?.[1] ?? 0) * 60 + Number(seconds?.[1] ?? 0);
}

function usableDuration(text: string, token: RegExpMatchArray) {
  const start = token.index!;
  const tail = text.slice(start + token[0].length);
  return !/(?:[-−]|마이너스|음수)\s*$/u.test(text.slice(0, start)) &&
    !/^\s*(?:뒤|후|전|마다)/u.test(tail) && !rejectedValue.test(tail);
}

function validDailyTime(value: unknown, evidence: unknown, messages: readonly EvidenceMessage[]) {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 86_400) return false;
  return proofOf(evidence, messages, (text, index, from, to) => {
    const previous = messages[index - 1];
    const askedForDailyTime = previous?.role === "assistant" && dailyContext.test(previous.content);
    for (const token of text.matchAll(durationTokens)) {
      const start = token.index!;
      const end = start + token[0].length;
      if (start < from || end > to || secondsOf(token[0]) !== value || !usableDuration(text, token)) continue;
      const prefix = text.slice(0, start).split(/[,.!?。\n]/u).at(-1) ?? "";
      const suffix = text.slice(end).split(/[,.!?。\n]/u)[0];
      if (dailyContext.test(prefix) || availableTime.test(prefix) || dailyContext.test(suffix)
        || (askedForDailyTime && !prefix.trim() && /^\s*(?:씩|으로|이요|요)?\s*[.!?]*$/u.test(suffix))) return true;
    }
    return false;
  });
}

/** 정확한 학생 인용과 정규화 값만 대조한다. 자연어 의도와 최신 조건 선택은 모델이 담당한다. */
export function missingCreatePlanEvidence(input: CreatePlanEvidenceInput, messages: readonly EvidenceMessage[], today: string) {
  const missing: Array<"deadlineDate" | "availableSecondsPerDay"> = [];
  if (!validPlanDate(today) || !validDeadline(input.deadlineDate, input.deadlineEvidence, messages, today)) missing.push("deadlineDate");
  if (!validDailyTime(input.availableSecondsPerDay, input.dailyTimeEvidence, messages)) missing.push("availableSecondsPerDay");
  return missing;
}

/** 상담 조건은 클라이언트 인용 대신 서버가 확인한 최신 학생 턴에서 검증한다. */
export function supportsConsultationTime(seconds: number, latest: string) {
  return validDailyTime(seconds, latestUserTurn, [{ role: "user", content: latest }]);
}

export function supportsConsultationDeadline(date: string, latest: string, today: string, awaitingDeadline = false, baseMonth?: string) {
  return validPlanDate(date) &&
    deadlineTokens(latest, today, awaitingDeadline, baseMonth, true).some(token => token.date === date);
}

/** 월과 일이 명시된 날짜 영역을 보존해 기간 표현과 겹치지 않게 한다. */
export function protectCalendarDateSpans(text: string) {
  return text.replace(dateTokens, (...args: unknown[]) => {
    const matched = args[0] as string;
    const start = args.at(-3) as number;
    const parts = args.at(-1) as Record<string, string | undefined>;
    const contextualDay = (parts.day || parts.unit === "일") && sameMonthReference.test(text.slice(0, start));
    return parts.fullMonth || parts.month || parts.shortMonth || contextualDay ? " ".repeat(matched.length) : matched;
  });
}

export function consultationDateValues(latest: string, today: string) {
  return [...datedTokens(latest, today, today)]
    .filter(({ date, end, partial, period }) => validPlanDate(date) && !period &&
      !(partial && /^\s*(?:뒤|후|동안|말고|이내|안에)/u.test(latest.slice(end))))
    .map(token => token.date);
}

function deadlineTokens(latest: string, today: string, awaitingDeadline: boolean, baseMonth: string | undefined,
  includePeriods: boolean, replyOnly = false) {
  if (!validPlanDate(today)) return [];
  const answerMonth = awaitingDeadline && baseMonth && validPlanDate(baseMonth + "-01") ? baseMonth : undefined;
  return [...datedTokens(latest, today, today, answerMonth)].filter(({ start, end, partial, period }) => {
    if (!includePeriods && period) return false;
    const canAnswer = awaitingDeadline && (!partial || !!answerMonth);
    return replyOnly ? canAnswer && isOnlyDeadlineReply(latest, start, end) : hasDeadlineRole(latest, start, end, canAnswer);
  });
}

function deadlineFacts(tokens: ReturnType<typeof deadlineTokens>, today: string) {
  return [...new Set(tokens.map(token => token.date))]
    .map(date => ({
      date,
      status: !validPlanDate(date) ? "invalid" as const : date < today ? "past" as const : "valid" as const,
      baseMonth: validPlanDate(date.slice(0, 7) + "-01") ? date.slice(0, 7) : undefined,
    }));
}

/** 사용자가 실제로 마감으로 말한 날짜를 확인한다. 유효하지 않거나 지난 날짜도 정정 근거로만 돌려준다. */
export function consultationDeadlineEvidence(latest: string, today: string, awaitingDeadline = false, baseMonth?: string) {
  return deadlineFacts(deadlineTokens(latest, today, awaitingDeadline, baseMonth, false), today);
}

/** 별도 의도가 없는 대기 질문의 날짜 답변만 직접 이어갈 수 있다. */
export function consultationDeadlineReply(latest: string, today: string, baseMonth?: string) {
  return deadlineFacts(deadlineTokens(latest, today, true, baseMonth, false, true), today);
}

/** 최신 발화에 근거한 날짜만 추출하고 거부·시작일 표현은 제외한다. */
export function explicitConsultationDeadlines(latest: string, today: string, awaitingDeadline = false, baseMonth?: string) {
  return consultationDeadlineEvidence(latest, today, awaitingDeadline, baseMonth)
    .filter(({ status }) => status !== "invalid")
    .map(({ date }) => date);
}

/** 명시한 달력 범위만 추출한다. 적용 범위와 시간은 호출자가 별도 검증한다. */
export function consultationDateRanges(latest: string, today: string) {
  if (!validPlanDate(today)) return [];
  const ranges = new Map<string, { startDate: string; endDate: string }>();
  function add(startDate: string, endDate: string) {
    if (validPlanDate(startDate) && validPlanDate(endDate) && startDate <= endDate) {
      ranges.set(startDate + ":" + endDate, { startDate, endDate });
    }
  }
  for (const [, week] of latest.matchAll(/(이번|다음|다다음)\s*주(?!\s*(?:[월화수목금토일]요일|말|중|간|차))/gu)) {
    const start = weekStart(today, week);
    add(start, nextDate(start, 6));
  }
  const dates = [...datedTokens(latest, today, today)];
  for (let index = 1; index < dates.length; index++) {
    const from = dates[index - 1];
    const to = dates[index];
    if (from.period || to.period) continue;
    const connector = latest.slice(from.end, to.start).trim();
    if (/^(?:~|～|–|—|-)$/u.test(connector) ||
      /^(?:부터|에서)$/u.test(connector) && /^\s*까지/u.test(latest.slice(to.end))) {
      add(from.date, to.date);
    }
  }
  return [...ranges.values()];
}

export function consultationDurationValues(text: string) {
  return [...text.matchAll(durationTokens)]
    .filter(token => usableDuration(text, token))
    .map(token => secondsOf(token[0]));
}
