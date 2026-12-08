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
  String.raw`(?<fullYear>\d{4})\s*[-./]\s*(?<fullMonth>\d{1,2})\s*[-./]\s*(?<fullDay>\d{1,2})`,
  String.raw`(?:(?<year>\d{4})\s*년\s*)?(?:(?<month>\d{1,2})\s*월\s*)?(?<day>\d{1,2})\s*일(?![정반])`,
  String.raw`(?<shortMonth>\d{1,2})\s*[./]\s*(?<shortDay>\d{1,2})(?![\d./])`,
  String.raw`(?<week>이번|다음|다다음)\s*주\s*(?<weekday>[월화수목금토일])요일`,
  String.raw`(?<monthEnd>이번\s*달\s*말(?:일)?)|오늘|내일|모레`,
].join("|")})`, "gu");
const dayMarkers = /^\s*(?:[월화수목금토일]요일\s*)?/u;
const startMarker = /^(?:부터|(?:에\s*)?시작)/u;
const deadlineMarker = /^(?:까지|이내|안에|(?:에\s*)?(?:하루에\s*)?(?:끝내|마치|완료|완강))/u;
const deadlineLabel = /(?:마감(?:일| 날짜)?|기한|목표일|완료일)\s*(?:은|는|이|가|을|를|로|:)?\s*$/u;
const deadlineQuestion = /언제까지|마감(?:일| 날짜)?|기한|목표일|완료일/u;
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

function dateFor(token: RegExpMatchArray, base: string, today: string, periodStart = today) {
  const parts = token.groups!;
  if (parts.period) return nextDate(periodStart, Number(parts.period) * (parts.unit === "주" ? 7 : 1));
  if (token[0] === "오늘" || token[0] === "내일" || token[0] === "모레") {
    return nextDate(today, token[0] === "오늘" ? 0 : token[0] === "내일" ? 1 : 2);
  }
  if (parts.monthEnd) {
    const date = new Date(today + "T00:00:00Z");
    date.setUTCMonth(date.getUTCMonth() + 1, 0);
    return date.toISOString().slice(0, 10);
  }
  if (parts.week) {
    const week = ["이번", "다음", "다다음"].indexOf(parts.week);
    const weekday = "월화수목금토일".indexOf(parts.weekday);
    const todayWeekday = (new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7;
    return nextDate(today, week * 7 + weekday - todayWeekday);
  }
  const year = parts.fullYear ?? parts.year ?? base.slice(0, 4);
  const month = parts.fullMonth ?? parts.month ?? parts.shortMonth ?? base.slice(5, 7);
  const day = parts.fullDay ?? parts.day ?? parts.shortDay;
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

function mentionsMonth(token: RegExpMatchArray) {
  return Boolean(token.groups?.fullMonth || token.groups?.month || token.groups?.shortMonth);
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
    let base = explicitBase(messages, index, today);
    let previousDate: { date: string; end: number } | undefined;
    const previous = messages[index - 1];
    const answeredDeadlineQuestion = previous?.role === "assistant" && deadlineQuestion.test(previous.content);
    for (const token of text.matchAll(dateTokens)) {
      const start = token.index!;
      const end = start + token[0].length;
      const periodStart = previousDate && /^\s*부터\s*$/u.test(text.slice(previousDate.end, start)) ? previousDate.date : today;
      const date = dateFor(token, base, today, periodStart);
      if (validPlanDate(date)) {
        previousDate = { date, end };
        if (mentionsMonth(token)) base = date;
      }
      if (start < from || end > to || value !== date) continue;
      const tail = text.slice(end).replace(dayMarkers, "");
      if (startMarker.test(tail) || rejectedValue.test(tail.replace(/^까지/u, ""))) continue;
      if (deadlineMarker.test(tail) || deadlineLabel.test(text.slice(0, start))
        || (answeredDeadlineQuestion && !text.slice(0, start).trim() && /^[\s.!?요]*$/u.test(tail))) return true;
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

function validDailyTime(value: unknown, evidence: unknown, messages: readonly EvidenceMessage[]) {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 86_400) return false;
  return proofOf(evidence, messages, (text, index, from, to) => {
    const previous = messages[index - 1];
    const askedForDailyTime = previous?.role === "assistant" && dailyContext.test(previous.content);
    for (const token of text.matchAll(durationTokens)) {
      const start = token.index!;
      const end = start + token[0].length;
      if (start < from || end > to || secondsOf(token[0]) !== value) continue;
      const prefix = text.slice(0, start).split(/[,.!?。\n]/u).at(-1) ?? "";
      const suffix = text.slice(end).split(/[,.!?。\n]/u)[0];
      if (/^\s*(?:뒤|후|전|마다)/u.test(suffix) || rejectedValue.test(suffix)) continue;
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

export function supportsConsultationDeadline(date: string, latest: string, today: string) {
  return validDeadline(date, latestUserTurn, [{ role: "user", content: latest }], today);
}

export function consultationDateValues(latest: string, today: string) {
  const dates: string[] = [];
  let base = today;
  for (const token of latest.matchAll(dateTokens)) {
    if (token.groups?.period || /^\s*(?:뒤|후|동안|말고|이내|안에)/u.test(latest.slice(token.index! + token[0].length))) continue;
    const date = dateFor(token, base, today);
    if (!validPlanDate(date)) continue;
    dates.push(date);
    if (mentionsMonth(token)) base = date;
  }
  return dates;
}

export function consultationDurationValues(text: string) {
  return [...text.matchAll(durationTokens)]
    .filter(token => !rejectedValue.test(text.slice(token.index! + token[0].length)))
    .map(token => secondsOf(token[0]));
}
