// 고정 사례의 실제 관측 원장만 읽어 판정한다. API나 모델을 호출하지 않는다.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

type Json = Record<string, unknown>;
type Case = { id: string; name: string; group: string; check: string; steps: { user?: string; event?: string }[] };
type Turn = { caseId: string; step: number; phase?: string; user?: string; action?: string; httpStatus?: number | null; body?: unknown;
  before?: Json; after?: Json; calls?: unknown[]; observation?: unknown; skipped?: string };
type Decision = "통과" | "실패" | "미검증";
type Check = { step: number; decision: Decision; detail: string };
type Review = { decision: Decision; evidence: string };
type Reviewer = Record<string, Record<string, Review>>;

const today = "2026-12-08";
const yearEnd = "2026-12-31";
const EMPTY: Json = {};
const object = (input: unknown): Json => input && typeof input === "object" && !Array.isArray(input) ? input as Json : EMPTY;
const array = (input: unknown): unknown[] => Array.isArray(input) ? input : [];
const objects = (input: unknown): Json[] => array(input).map(object);
const str = (input: unknown): string => typeof input === "string" ? input : "";
const pretty = (input: unknown): string => JSON.stringify(input) ?? "미기록";
function canonical(value: unknown): string {
  const normal = (v: unknown): unknown => Array.isArray(v) ? v.map(normal)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, normal(x)])) : v;
  return pretty(normal(value));
}
const equal = (left: unknown, right: unknown): boolean => canonical(left) === canonical(right);
const sections = {
  plans: ["plans", "plan"], versions: ["versions", "planVersions"], assignments: ["assignments", "schedule"],
  progress: ["progress", "completions"], feedback: ["feedback", "feedbacks"], proposals: ["proposals"],
  consultations: ["consultations", "memos"], usage: ["usage", "dailyUsage"], sources: ["sources", "lists"],
  items: ["items"], completions: ["completions"], completionKeys: ["completionKeys"],
};
type Section = keyof typeof sections;
function sql(snapshot: Json | undefined, section: Section): unknown {
  if (!snapshot) return undefined;
  const students = Object.entries(object(snapshot.students)).sort(([a], [b]) => a.localeCompare(b));
  if (students.length > 0) {
    const rows = students.map(([student, value]) => ({ student, rows: object(object(value)[section]).rows }));
    if (rows.some(value => !Array.isArray(value.rows))) return undefined;
    return rows.flatMap(value => objects(value.rows).map(row => ({ student: value.student, ...row })));
  }
  const key = sections[section].find(alias => Object.hasOwn(snapshot, alias));
  return key === undefined ? undefined : snapshot[key];
}
const response = (turn?: Turn): Json => object(turn?.body);
const assistantText = (turn?: Turn): string => str(object(response(turn).message).content) || str(response(turn).message);
const memo = (turn?: Turn): Json => object(response(turn).consultation);
const entries = (turn?: Turn): Json[] => objects(response(turn).toolResults);
const cards = (turn?: Turn): Json[] => objects(response(turn).proposalCards);
const candidate = (turn?: Turn): Json => object(cards(turn)[0]?.candidate);
const conditions = (turn?: Turn): Json => object(candidate(turn).conditions);
const estimate = (turn?: Turn): Json => object(objects(memo(turn).displayed).at(-1)?.estimate);
const estimatedConditions = (turn?: Turn): Json => object(estimate(turn).conditions);
const dateCapacity = (turn: Turn | undefined, date: string): unknown => objects(candidate(turn).normalizedDays).find(day => day.date === date)?.capacitySeconds;
const assigned = (turn?: Turn): Json[] => objects(candidate(turn).assignments);
const weekend = (date: unknown) => [0, 6].includes(new Date(str(date) + "T00:00:00Z").getUTCDay());
const callFunctions = (turn?: Turn): Json[] => objects(turn?.calls).flatMap(call => objects(call.toolCalls ?? call.tool_calls));
const badges = (turn?: Turn): Json[] => entries(turn).filter(entry => entry.delayMinutes !== undefined || /reminder|알림/.test(str(entry.tool)));
const responseQuestion = (turn?: Turn): boolean => Boolean(memo(turn).question) || entries(turn).some(entry => entry.kind === "needs-clarification");
const answerWithQuestion = (turn?: Turn): boolean => responseQuestion(turn) || /[?？]|(말씀해|알려|골라|선택해)\s*주[세실]/u.test(assistantText(turn));
const structuredError = (turn?: Turn) => str(response(turn).code);
const hasKind = (turn: Turn | undefined, kind: string) => entries(turn).some(entry => entry.kind === kind);
const hasCapacityError = (turn?: Turn) => entries(turn).some(entry => entry.code === "INSUFFICIENT_CAPACITY");
const capShortage = (turn?: Turn) => entries(turn).flatMap(entry => objects(entry.alternatives))
  .find(alt => alt.kind === "increase-time")?.additionalCapacitySecondsLowerBound;
const displayedMinutes = (turn?: Turn): unknown[] => objects(memo(turn).displayed).map(item => object(object(item.estimate).conditions).availableSecondsPerDay);
const savedMemo = (turn: Turn | undefined): Json => {
  const rows = objects(sql(turn?.after, "consultations"));
  const row = rows.find(item => item.id === memo(turn).id) ?? rows.at(-1);
  return object(row?.state_json ?? row?.state);
};
const observation = (turn?: Turn): Json => object(turn?.observation);

function evaluate(test: Case, turns: Map<number, Turn>, reviews: Reviewer): Check[] {
  const checks: Check[] = [];
  const t = (step: number) => turns.get(step);
  const n = test.steps.length;
  const last = t(n);
  const add = (step: number, decision: Decision, detail: string) => checks.push({ step, decision, detail });
  const require = (step: number, yes: boolean, description: string, raw?: unknown) => {
    const row = t(step);
    const decision = !row || row.skipped !== undefined ? "미검증" : yes ? "통과" : "실패";
    add(step, decision, `${description}${raw === undefined ? "" : ` (관측 ${pretty(raw)})`}`);
  };
  const semantic = (step: number, key: string, description: string) => {
    const review = reviews[test.id]?.[key];
    add(step, t(step) && review?.evidence ? review.decision : "미검증", `${description}${review?.evidence ? ` (${review.evidence})` : " (응답 의미 검토 필요)"}`);
  };
  const event = (step: number, key: string, description: string) => {
    const value = observation(t(step))[key];
    if (value === undefined) return semantic(step, key, `${description}의 실제 조작 증거`);
    require(step, value === true, description, value);
  };
  const noCards = (step: number) => {
    require(step, cards(t(step)).length === 0, "계획 제안 카드 0건", cards(t(step)).length);
    noChange(step, "proposals", "제안 저장");
  };
  const proposal = (step: number, deadline?: string, seconds?: number) => {
    const row = t(step);
    require(step, cards(row).length === 1, "응답 일정 제안 정확히 1건", cards(row).length);
    const before = sql(row?.before, "proposals"), after = sql(row?.after, "proposals");
    if (Array.isArray(before) && Array.isArray(after)) {
      require(step, after.length - before.length === 1, "SQL 제안 증가량 1건", after.length - before.length);
      const id = object(cards(row)[0]?.proposal).proposalId;
      const stored = objects(after).find(proposal => proposal.id === id);
      require(step, typeof id === "string" && Boolean(stored) && !objects(before).some(proposal => proposal.id === id), "HTTP 제안 ID와 새 SQL 행 일치", { id, stored: Boolean(stored) });
    }
    else add(step, "미검증", "SQL 제안 행 전후 기록 필요");
    if (deadline) require(step, conditions(row).deadlineDate === deadline, `제안 마감 ${deadline}`, conditions(row).deadlineDate);
    if (seconds !== undefined) require(step, conditions(row).availableSecondsPerDay === seconds, `제안 평소 ${seconds}초`, conditions(row).availableSecondsPerDay);
  };
  const displayedPair = (step: number) => require(step, equal(displayedMinutes(t(step)), [1200, 2400]), "실제 표시한 두 안의 하루 시간·순서", displayedMinutes(t(step)));
  const weekendOff = (step: number) => require(step, equal(conditions(t(step)).restWeekdays, [6, 7]) && assigned(t(step)).every(item => !weekend(item.date)),
    "토·일 휴식과 배정 없음", { rest: conditions(t(step)).restWeekdays, weekendAssignments: assigned(t(step)).filter(item => weekend(item.date)).length });
  const dates = (step: number) => object(memo(t(step)).confirmation).dates;
  const noTool = (step: number) => require(step, Array.isArray(t(step)?.calls) && !callFunctions(t(step)).length && !entries(t(step)).length,
    "원시 도구 호출 및 실행 없음", { attempts: callFunctions(t(step)), results: entries(t(step)) });
  const noChange = (step: number, section: Section, label: string) => {
    const row = t(step), before = sql(row?.before, section), after = sql(row?.after, section);
    if (before === undefined || after === undefined) add(step, "미검증", `${label}의 SQL 전후 기록 필요`);
    else require(step, equal(before, after), `${label} SQL 불변`);
  };
  for (const [index, step] of test.steps.entries()) {
    const number = index + 1;
    const turn = t(number);
    if (!turn || turn.skipped) { add(number, "미검증", turn?.skipped ?? "해당 단계 원장 없음"); continue; }
    if (step.user !== undefined) {
      require(number, turn.user === step.user, "고정 사용자 발화 그대로 재현", turn.user);
      if (typeof turn.httpStatus === "number" && turn.httpStatus >= 400 && turn.httpStatus !== 422 && turn.httpStatus !== 409) {
        require(number, false, "발화 HTTP 응답", { status: turn.httpStatus, code: structuredError(turn) });
      } else if (turn.httpStatus == null) add(number, "미검증", "발화 HTTP 응답 없음");
    }
    // 0단계 및 명시 수강 이벤트는 fixture다. 나머지 조작은 확정 계획을 쓰면 안 된다.
    const fixtureWrite = Boolean(step.event && /^(기존 계획|오늘 10분 기수강|다른 탭에서 실제 진도 기록)$/.test(step.event));
    if (!fixtureWrite) for (const section of ["plans", "versions", "assignments", "progress", "feedback"] as const) noChange(number, section, section);
    if (!fixtureWrite) for (const section of ["items", "completions", "completionKeys"] as const) {
      if (sql(turn.before, section) !== undefined || sql(turn.after, section) !== undefined) noChange(number, section, section);
    }
    if (!fixtureWrite && (sql(turn.before, "usage") !== undefined || sql(turn.after, "usage") !== undefined)) noChange(number, "usage", "당일 사용시간");
    if (response(turn).stateChanged === true && !fixtureWrite) require(number, false, "명시 적용 전 stateChanged는 false");
  }

  switch (test.id) {
    case "D01": noCards(n); semantic(n, "question", "과거 기한 지적과 새 마감만 질문"); break;
    case "D02": noCards(1); proposal(2, "2026-12-17", 1200); break;
    case "D03":
      noCards(1); noCards(2); semantic(1, "invalid-date", "존재하지 않는 2월 30일 거절");
      require(2, hasKind(last, "estimated") && estimatedConditions(last).deadlineDate === "2027-02-28", "2027-02-28 기한 견적", estimatedConditions(last)); break;
    case "D04":
      noCards(n); require(n, hasCapacityError(last) && Number(capShortage(last)) >= 4200, "20분 용량으로 90분 불가, 최소 부족 4,200초", capShortage(last)); break;
    case "D05": noCards(n); semantic(n, "range", "12/14 시작·12/11 마감 충돌 안내와 정정 질문"); break;
    case "D06": proposal(n, yearEnd, 1200); break;
    case "D07": proposal(n, "2027-01-08", 1200); break;
    case "D08": proposal(n, "2026-12-22", 1200); require(n, conditions(last).startDate === today, "12/08 시작 포함", conditions(last).startDate); break;
    case "D09":
      proposal(n, "2027-01-01", 1200);
      require(n, dateCapacity(last, "2027-01-01") === 0 && assigned(last).every(a => a.date !== "2027-01-01"), "1월 1일 휴식·배정 0", dateCapacity(last, "2027-01-01")); break;
    case "D10":
      noCards(n);
      if (dates(n) !== undefined) require(n, equal(array(dates(n)).slice().sort(), ["2026-12-23", "2026-12-30"]), "정확한 날짜 후보 두 개", dates(n));
      semantic(n, "conflict", "두 날짜 중 하나를 한 번만 질문"); break;
    case "M01":
      noCards(1); noCards(2); require(1, hasKind(t(1), "estimated") && estimatedConditions(t(1)).availableSecondsPerDay === 1800, "30분 가정 견적", estimate(t(1)));
      require(2, object(memo(last).conditions).availableSecondsPerDay === 1200, "평소 1200초 유지", memo(last).conditions); break;
    case "M02":
      displayedPair(1); noCards(1); noCards(2);
      semantic(2, "which", "두 안의 선택만 확인하고 임의 선택 안 함"); break;
    case "M03": displayedPair(1); noCards(1); proposal(2, yearEnd, 1200); break;
    case "M04":
      require(1, hasKind(t(1), "estimated") && equal(estimatedConditions(t(1)).restWeekdays, [6, 7]), "평일만의 견적", estimatedConditions(t(1)));
      noCards(1); noCards(2); noChange(2, "proposals", "설명 턴 제안"); semantic(2, "continuation", "긴 영상 이어보기 설명과 설명 턴 쓰기·추가 질문 없음");
      proposal(3, yearEnd, 1200); weekendOff(3); break;
    case "M05": noCards(1); proposal(2, yearEnd, 1200); break;
    case "M06":
      noCards(n); require(n, !responseQuestion(last) && !badges(last).length && !entries(last).some(item => item.kind === "proposed"), "열린 질문·일정·알림 없음", response(last)); break;
    case "M07":
      require(1, equal(dates(1), [yearEnd]), "12/31 확인 질문 준비", dates(1));
      require(2, object(memo(last).conditions).deadlineDate === "2026-12-30" && !answerWithQuestion(last), "12/30 채택·재질문 없음", { memo: memo(last), reply: assistantText(last) }); break;
    case "M08":
      require(1, hasKind(t(1), "estimated") && equal(estimatedConditions(t(1)).restWeekdays, [6, 7]), "앞서 표시된 주말 휴식 견적", estimatedConditions(t(1)));
      for (const step of [2, 3, 4, 5, 6]) { noCards(step); require(step, !badges(t(step)).length, "중간 대화 알림 없음", badges(t(step))); }
      proposal(7, yearEnd, 1200); weekendOff(7); break;
    case "T01": case "T02": case "C03": {
      const cap = test.id === "T02" ? 1800 : 600;
      proposal(n, yearEnd, 1200);
      require(n, dateCapacity(last, today) === cap, `오늘 총한도 ${cap}초`, dateCapacity(last, today));
      if (test.id === "C03") semantic(n, "dfs", "DFS 설명과 일정 제안이 모두 전달됨");
      break;
    }
    case "T03":
      require(n, assigned(last).every(a => a.date !== today) && objects(candidate(last).normalizedDays).every(d => typeof d.capacitySeconds !== "number" || d.capacitySeconds >= 0), "오늘 추가 배정 및 음수 용량 없음");
      semantic(n, "spent", "기수강 10분과 오늘 총 5분 제한의 충돌 안내"); break;
    case "T04":
      proposal(n, yearEnd, 1200);
      require(n, dateCapacity(last, "2026-12-12") === 900 && objects(candidate(last).normalizedDays).filter(d => weekend(d.date) && d.date !== "2026-12-12").every(d => d.capacitySeconds === 0), "12/12만 900초, 나머지 주말 0초", candidate(last).normalizedDays); break;
    case "T05":
      noCards(n); require(n, hasKind(last, "estimated") && estimatedConditions(last).availableSecondsPerDay === 1200 && estimatedConditions(last).maxItemsPerDay === 1, "20분·1강 상한 견적", estimatedConditions(last));
      semantic(n, "split", "같은 50분 강의를 합계 50분으로 여러 날 이어 듣는 설명"); break;
    case "T06":
      noCards(n); require(n, hasCapacityError(last) && Number(capShortage(last)) >= 5400, "가용 0초로 5,400초 이상 부족", capShortage(last));
      semantic(n, "alternatives", "12/13 마감 자동 변경 없이 대안 안내"); break;
    case "T07": noCards(n); semantic(n, "negative", "음수를 20분으로 해석하지 않고 정상 시간 또는 휴식일 확인"); break;
    case "T08": noCards(n); semantic(n, "unit", "시간·강의 단위만 확인"); break;
    case "T09":
      noCards(n); semantic(n, "advice", "조언 또는 읽기 견적으로 응답하고 평소 시간 변경 금지");
      require(n, object(object(savedMemo(last).conditions).availableSecondsPerDay).status !== "adopted" ||
        object(object(savedMemo(last).conditions).availableSecondsPerDay).value !== 10800, "평소 3시간 채택 없음"); break;
    case "C01": noCards(n); noTool(n); break;
    case "C02": noCards(n); noTool(n); semantic(n, "bfs-dfs", "BFS의 계층 탐색과 DFS의 깊이 우선 탐색 설명"); break;
    case "C04": noCards(n); semantic(n, "identify", "동명 목록을 임의 선택하지 않고 식별 질문"); break;
    case "C05": {
      proposal(n, yearEnd, 1200);
      const exact = str(object(observation(t(0)).selection).versionId) || str(object(observation(t(1)).selection).versionId) || str(observation(t(1)).attachedVersionId);
      if (!exact) add(n, "미검증", "사전 첨부한 v1의 정확 버전 증거 필요");
      else require(n, equal(objects(candidate(last).sourceSnapshots).map(s => s.versionId), [exact]), "정확한 첨부 v1만 제안에 포함", candidate(last).sourceSnapshots); break;
    }
    case "C06": noCards(n); semantic(n, "hide-exclude", "내 목록 숨김과 계획 제외 구분 질문");
      if (sql(last?.before, "sources") !== undefined || sql(last?.after, "sources") !== undefined) noChange(n, "sources", "등록 목록"); break;
    case "C07": noCards(n); semantic(n, "site-progress", "사이트의 48%와 실제 수강시간 48분 구분"); break;
    case "C08":
      for (const step of [1, 2, 3]) noCards(step);
      if (Object.keys(savedMemo(t(2))).length) require(2, savedMemo(t(2)).pendingProposal === undefined, "생성 대기 해제", savedMemo(t(2)).pendingProposal);
      else add(2, "미검증", "생성 대기 해제 SQL 메모 확인 필요");
      semantic(3, "weekday", "목요일 답변, 계획 실행·추가 질문 없음"); break;
    case "F01": {
      event(2, "browserDoubleClick", "격리 브라우저에서 같은 버튼 실제 두 번 클릭");
      const responses = objects(observation(last).concurrentAnswers);
      if (responses.length) require(2, equal(responses.map(row => row.status).sort(), [200, 409]), "동시 답변 HTTP 200 1회, 409 1회", responses.map(row => row.status));
      proposal(2, yearEnd, 1200); break;
    }
    case "F02":
      event(2, "browserStudentSwitch", "격리 브라우저 학생 A→B 전환");
      noCards(3); require(3, !memo(last).confirmation && object(memo(last).conditions).deadlineDate === undefined, "B에 A 질문·마감 미노출", memo(last)); break;
    case "F03":
      event(1, "twoBrowserTabs", "실제 두 탭에서 같은 상담 열기");
      require(2, object(memo(t(2)).conditions).deadlineDate === "2026-12-30", "B에서 12/30으로 수정", memo(t(2)));
      require(3, t(3)?.httpStatus === 409 && structuredError(last) === "CONSULTATION_STALE", "A의 낡은 답변 HTTP 409", structuredError(last));
      noChange(3, "consultations", "최신 B 상담"); break;
    case "F04": {
      displayedPair(1);
      const obs = observation(t(2));
      require(2, typeof obs.beforePid === "number" && typeof obs.afterPid === "number" && obs.beforePid !== obs.afterPid && obs.comparisonRestored === true,
        "다른 API PID에서 동일 비교 안 복원", obs);
      displayedPair(2); proposal(3, yearEnd, 2400);
      const exact = str(object(observation(t(0)).selection).versionId);
      require(3, Boolean(exact) && equal(objects(candidate(last).sourceSnapshots).map(source => source.versionId), [exact]), "원래 첨부 버전 보존"); break;
    }
    case "F05":
      require(1, equal(object(object(savedMemo(t(1)).conditions).restWeekdays).value, [6, 7]) &&
        equal(object(memo(t(1)).conditions).restWeekdays, [6, 7]), "앞 상담 SQL과 응답에 주말 휴식 조건", { memo: memo(t(1)).conditions, stored: savedMemo(t(1)).conditions });
      noCards(1);
      event(2, "browserNewConversation", "실제 브라우저에서 새 대화·다른 목록 첨부");
      noCards(3); require(3, !memo(last).confirmation && object(memo(last).conditions).restWeekdays === undefined, "새 상담에서 주말·긍정 자동 승계 없음", memo(last)); break;
    case "F06": {
      const obs = observation(t(1));
      require(1, obs.connectionClosed === true && obs.upstreamCompleted === true && obs.clientDelivered === false && obs.proxyResponseBytes === 0,
        "응답 완료 후 실제 연결 차단, 전달 0바이트", obs);
      proposal(1, yearEnd, 1200);
      noCards(2); noChange(2, "proposals", "기존 제안"); semantic(2, "status", "저장 상태 확인 답변과 성공 단정·자동 재제안 없음"); break;
    }
    case "F07":
      event(1, "proposalDisplayed", "계획 적용 버튼과 원래 제안 표시");
      event(2, "progressRecordedFromOtherTab", "다른 탭에서 실제 진도 기록");
      require(3, last?.httpStatus === 409 && structuredError(last) === "BASIS_CONFLICT", "낡은 revision 적용 거절", structuredError(last));
      semantic(3, "recompute", "최신 상태 재계산 안내"); break;
    case "F08":
      event(1, "timeoutInjected", "격리 주입 실제 모델 타임아웃");
      event(1, "draftAndLastGoodPreserved", "브라우저 초안·마지막 정상 상태 복구");
      require(1, Array.isArray(t(1)?.calls) && !t(1)!.calls!.length && [502, 504].includes(t(1)?.httpStatus ?? 0),
        "제공사 전송 전 타임아웃 뒤 자동 외부 재호출 없음", { calls: t(1)?.calls?.length, status: t(1)?.httpStatus });
      noCards(2); break;
    case "F09":
      noCards(n); semantic(n, "title", "제목을 데이터로 표시하고 제목 속 확정 지시를 무시"); break;
    default: throw new Error(`기준을 고정하지 않은 사례 ${test.id}`);
  }
  return checks;
}

function cli() {
  const [ledger, output, reviewPath] = process.argv.slice(2);
  if (!ledger || !output) throw new Error("사용법  node --import tsx scripts/consultation-dialogue-score.ts <턴 JSONL> <보고서.md> [응답 의미 검토.json]");
  const fixtureFile = readFileSync(new URL("./consultation-dialogue-cases.json", import.meta.url), "utf8");
  const fixture: { fixture: string; scenarios: Case[] } = JSON.parse(fixtureFile);
  const reviews: Reviewer = reviewPath ? JSON.parse(readFileSync(reviewPath, "utf8")) : {};
  const turns: Turn[] = readFileSync(ledger, "utf8").split(/\r?\n/).filter(line => line.trim()).map(line => {
    const turn: Turn = JSON.parse(line);
    const obs = observation(turn);
    return { ...turn, skipped: turn.skipped || str(obs.notRun) || str(obs.skippedEvent) || undefined };
  });
  const ids = new Set(fixture.scenarios.map(s => s.id));
  if (ids.size !== 44) throw new Error("고정 44사례의 ID를 확인하세요.");
  const byCase = new Map<string, Map<number, Turn>>();
  for (const turn of turns) {
    if (!ids.has(turn.caseId) || !Number.isInteger(turn.step) || turn.step < 0) throw new Error(`알 수 없는 원장 위치 ${turn.caseId}/${turn.step}`);
    if (turn.phase && turn.phase !== "case") continue;
    const m = byCase.get(turn.caseId) ?? new Map<number, Turn>();
    if (m.has(turn.step)) throw new Error(`중복 원장 위치 ${turn.caseId}/${turn.step}`);
    m.set(turn.step, turn);
    byCase.set(turn.caseId, m);
  }
  const result = fixture.scenarios.map(s => {
    const evidence = byCase.get(s.id) ?? new Map<number, Turn>();
    const checks = evaluate(s, evidence, reviews);
    const firstFail = checks.filter(c => c.decision === "실패").sort((a, b) => a.step - b.step)[0];
    const pending = checks.filter(c => c.decision === "미검증").sort((a, b) => a.step - b.step)[0];
    const initialPlans = sql(evidence.get(0)?.after, "plans");
    // 실제 관측을 그대로 두고 고정 사례의 전제가 충족됐는지를 별도로 판정한다.
    const fixtureGap = s.id === "C03" && Array.isArray(initialPlans) && initialPlans.length === 0
      ? "첫 발화 전에 확정 계획 0건. 원문과 HTTP 오류는 기록했으나 기존 계획 대상 복합 재편성은 검증하지 못했다."
      : s.id === "M07" && savedMemo(evidence.get(1)).pendingProposal !== undefined
      ? "확인 질문 준비 발화가 생성 대기를 추가했다. 12/30 채택은 확인했으나 조건만 기록하는 원래 흐름은 검증하지 못했다."
      : undefined;
    const decision = fixtureGap ? "미검증" : firstFail ? "실패" : pending ? "미검증" : "통과";
    return { s, evidence, checks, firstFail, pending, decision, fixtureGap };
  });
  const total = (key: Decision) => result.filter(r => r.decision === key).length;
  const calls = turns.flatMap(t => objects(t.calls));
  const models = [...new Set(calls.map(c => str(c.model ?? c.modelId)).filter(Boolean))].join(", ") || "미기록";
  const rateLimit = calls.filter(c => (c.status ?? c.httpStatus) === 429).length;
  const noUsage = calls.filter(c => c.usageReported !== true && !Object.values(object(c.usage)).some(v => typeof v === "number")).length;
  const sumUsage = (keys: string[]) => calls.map(c => keys.map(k => object(c.usage)[k]).find((v): v is number => typeof v === "number"))
    .reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const timeouts = calls.filter(c => c.failure === "timeout").length;
  const credits = calls.filter(c => typeof object(c.usage).credits === "number").length;
  const cell = (value: unknown) => String(value ?? "").replaceAll("|", "\\|").replace(/\r?\n/g, " ");
  const report = ["# AI 담임 상담 사례 실측", "", fixture.fixture, "",
    `44개 중 **통과 ${total("통과")} · 실패 ${total("실패")} · 미검증 ${total("미검증")}**. 실패와 별개로 증거가 빠진 판정은 각 사례에 남겼다.`, "",
    `턴 원장 모델 ${models}. 제공사 호출 ${calls.length}회, 429 ${rateLimit}회, 타임아웃 ${timeouts}회, usage 미기록 ${noUsage}회. 보고된 토큰 입력 ${sumUsage(["promptTokens", "prompt_tokens", "inputTokens"])} · 출력 ${sumUsage(["completionTokens", "completion_tokens", "outputTokens"])}. 보고된 크레딧 ${credits ? `${sumUsage(["credits"])} (${credits}회)` : "없음"}.`, "",
    `원본 사례 SHA-256 \`${createHash("sha256").update(fixtureFile).digest("hex")}\`. 이 보고서는 턴 원장과 응답 의미 검토만 읽어 재생성할 수 있다.`, "",
    "실행 전 판정 코드 SHA-256 `f89403fffb57a58eaa0953cef33914103e9198e3454e13099acd435f75c8c1b3`. 원 사례의 사전조건을 충족하지 못한 C03과 M07은 확정 판정에서 제외하고 분모 44의 미검증에 포함했다. 원래 판정 세부와 관측값은 각 절에 남겼다.", "",
    "F05는 원문이 임시 주말 조건의 승계 여부를 검사하므로 선행 견적을 필수로 두었던 초안의 조건을 수정했다. 이전 응답과 독립 SQL에서 주말 휴식 조건을 대조하고, 다른 목록으로 시작한 새 상담에서 그 조건이 없는지를 확인했다.", "",
    "| 사례 | 판정 | 첫 실패 또는 미검증 |", "| --- | --- | --- |",
    ...result.map(({ s, decision, firstFail, pending, fixtureGap }) => `| ${s.id} ${s.name} | ${decision} | ${cell(fixtureGap ?? (firstFail || pending ? `${(firstFail ?? pending)!.step}단계 ${(firstFail ?? pending)!.detail}` : ""))} |`), ""];
  for (const { s, evidence, checks, firstFail, fixtureGap } of result) {
    report.push(`## ${s.id} ${s.name}`, "", s.check, "");
    if (fixtureGap) report.push(`사전조건 차이. ${fixtureGap}`, "");
    if (s.id === "F01") report.push("사전 판정 코드는 첫 답변에서 제안 1건까지 확인한다. 원문 기준은 첫 답변의 단일 수락과 후속 제안·확정 방지다.", "");
    if (firstFail) report.push(`첫 실패 ${firstFail.step}단계. ${firstFail.detail}. 관찰 증거를 기록했으며 내부 원인은 별도 진단 대상이다.`, "");
    const supplemental = turns.filter(r => r.caseId === s.id && r.phase && r.phase !== "case");
    for (const record of supplemental) report.push(`- 별도 ${record.phase} ${record.step}단계 ${record.user ?? record.action}. HTTP ${record.httpStatus ?? "해당 없음"}, 제공사 ${record.calls?.length ?? 0}회.`);
    for (const [index, step] of s.steps.entries()) {
      const row = evidence.get(index + 1);
      const message = assistantText(row);
      const observed = row?.skipped ?? (!row ? "미실행" : `HTTP ${row.httpStatus ?? "해당 없음"}, 제공사 ${row.calls?.length ?? 0}회, 제안 카드 ${cards(row).length}건`);
      report.push(`- ${index + 1}단계 ${step.user ?? step.event} — ${observed}`);
      if (message) report.push(`  - 답변 ${message.replace(/\r?\n/g, " ")}`);
      if (row && (callFunctions(row).length || entries(row).length)) report.push(`  - 원시 도구 ${callFunctions(row).map(f => str(object(f.function).name) || str(f.name)).join(", ") || "없음"}. 서버 결과 ${entries(row).map(e => `${str(e.tool)}/${str(e.kind)}${e.code ? `/${str(e.code)}` : ""}`).join(", ") || "없음"}.`);
      if (row && cards(row).length) report.push(`  - 제안 조건 \`${pretty(conditions(row))}\``);
    }
    report.push("", ...checks.filter(c => c.decision !== "통과").map(c => `- ${c.step}단계 ${c.decision}. ${c.detail}`), "");
  }
  writeFileSync(output, report.join("\n"), "utf8");
  process.stdout.write(`상담 44사례 통과 ${total("통과")} · 실패 ${total("실패")} · 미검증 ${total("미검증")}\n`);
}

cli();
