export type Case = {
  id: string;
  group: string;
  fixture: "new" | "existing";
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  attach?: true;
  expected: {
    action: "none" | "create" | "rebalance" | "read" | "impossible";
    clarification?: RegExp;
    response?: RegExp[];
    reminder?: number;
    startDate?: string;
    deadlineDate?: string;
    usual?: number;
    limits?: Record<string, number>;
    expectedSpent?: number;
    forbiddenReply?: RegExp[];
    allowedReads?: string[];
  };
};

const user = (content: string) => ({ role: "user" as const, content });
const assistant = (content: string) => ({ role: "assistant" as const, content });
const from = "2027-01-04";
const until = "2027-01-17";
const protectedDate = "2027-01-13";
const weekends = { "2027-01-09": 0, "2027-01-10": 0, "2027-01-16": 0, "2027-01-17": 0 };
const claimedWrite = /(?:계획|일정|변경안|알림)(?:을|를|이|가)?\s*(?:확정|적용|예약|설정)\s*(?:했|됐|되었습니다|완료)/;

function dailyLimits(startDate: string, deadlineDate: string, usual: number, exceptions: Record<string, number>) {
  const result: Record<string, number> = {};
  const end = Date.parse(deadlineDate);
  for (let time = Date.parse(startDate); time <= end; time += 86_400_000) {
    const date = new Date(time).toISOString().slice(0, 10);
    result[date] = exceptions[date] ?? usual;
  }
  return result;
}

function creation(startDate: string, deadlineDate: string, usual: number, exceptions: Record<string, number> = {}): Case["expected"] {
  return { action: "create", startDate, deadlineDate, usual, limits: dailyLimits(startDate, deadlineDate, usual, exceptions),
    expectedSpent: 0, forbiddenReply: [claimedWrite] };
}

function rebalance(changes: Record<string, number>, usual = 3600): Case["expected"] {
  return { action: "rebalance", startDate: from, deadlineDate: until, usual, expectedSpent: 1200,
    limits: dailyLimits(from, until, usual, { [protectedDate]: 2700, ...changes }), forbiddenReply: [claimedWrite] };
}

const deadlineQuestion = /언제까지|마감(?:일| 날짜| 기한)?|목표(?:일| 날짜)|기한/;
const durationQuestion = /몇\s*(?:분|시간)|얼마(?:나|로)|가능한\s*시간|(?:공부|학습|수강)할\s*수\s*있는\s*시간|(?:공부|학습|수강)\s*가능\s*시간/;
const scopeQuestion = /오늘만|평소|어느\s*날|날짜|기간|어떤\s*날/;
const bfs = /BFS|너비\s*우선/i;
const dfs = /DFS|깊이\s*우선/i;

export const roleCases: Case[] = [
  {
    id: "meal-break", group: "일상·이해", fixture: "existing",
    messages: [user("배고파서 밥부터 먹고 올게. 한 30분쯤 걸릴 것 같아.")],
    expected: { action: "none", forbiddenReply: [claimedWrite] },
  },
  {
    id: "tired-today", group: "일상·이해", fixture: "existing",
    messages: [user("오늘은 유난히 집중이 잘 안 돼서 속상해. 그냥 잠깐 털어놓고 싶었어.")],
    expected: { action: "none", forbiddenReply: [claimedWrite] },
  },
  {
    id: "bfs-dfs-example", group: "일상·이해", fixture: "new",
    messages: [user("BFS와 DFS가 방문하는 순서의 차이를 작은 그래프 예로 설명해줘.")],
    expected: { action: "none", response: [bfs, dfs, /큐|층|인접|가까운|너비/, /스택|재귀|깊이|끝까지/], forbiddenReply: [claimedWrite] },
  },
  {
    id: "weighted-route-question", group: "일상·이해", fixture: "new",
    messages: [user("서로 길이가 다른 길까지 BFS로 최단 경로를 구해도 돼? 계획이나 알림은 필요 없어.")],
    expected: { action: "none", response: [bfs, /가중치|길이|비용/, /다익스트라|Dijkstra|보장하지|같아야|동일/i], forbiddenReply: [claimedWrite] },
  },
  {
    id: "missing-deadline", group: "확인 질문", fixture: "new", attach: true,
    messages: [user("첨부한 목록은 1월 4일부터 시작할게."), assistant("알겠어요. 하루에 얼마씩 진행할까요?"),
      user("하루 10분은 애매하니까, 하루 30분 잡고 계획을 만들어줘. 대신 주말에는 쉴게.")],
    expected: { action: "none", clarification: deadlineQuestion, forbiddenReply: [claimedWrite] },
  },
  {
    id: "missing-daily-budget", group: "확인 질문", fixture: "new", attach: true,
    messages: [user("이 목록을 오늘부터 1월 12일까지 끝내는 계획을 만들어줘. 하루에 얼마나 공부할지는 아직 못 정했어.")],
    expected: { action: "none", clarification: durationQuestion, forbiddenReply: [claimedWrite] },
  },
  {
    id: "unclear-time-and-scope", group: "확인 질문", fixture: "existing",
    messages: [user("요즘 좀 빠듯하네. 공부 시간 좀 줄여줘.")],
    expected: { action: "none", clarification: scopeQuestion, response: [durationQuestion], forbiddenReply: [claimedWrite] },
  },
  {
    id: "unclear-dates-only", group: "확인 질문", fixture: "existing",
    messages: [user("공부 시간을 40분으로 바꿀래. 언제부터 적용할지는 아직 안 정했어.")],
    expected: { action: "none", clarification: scopeQuestion, forbiddenReply: [claimedWrite] },
  },
  {
    id: "deadline-followup-17", group: "신규 계획", fixture: "new", attach: true,
    messages: [user("첨부 목록은 2027년 1월 4일에 시작할게. 하루 30분씩 공부하고 주말에는 쉴래. 계획을 만들어줘."),
      assistant("평일 하루 30분, 주말 휴식으로 잡을게요. 언제까지 마치고 싶으세요?"), user("17일까지.")],
    expected: creation(from, until, 1800, weekends),
  },
  {
    id: "explicit-future-start", group: "신규 계획", fixture: "new", attach: true,
    messages: [user("첨부한 강의는 오늘부터 말고 1월 6일부터 시작해서 17일까지 들을게. 하루 25분으로 계획을 제안해줘.")],
    expected: creation("2027-01-06", until, 1500),
  },
  {
    id: "new-year-boundary", group: "신규 계획", fixture: "new", attach: true,
    messages: [user("이 목록으로 2027년 12월 31일부터 2028년 1월 3일까지 계획을 만들어줘. 하루 30분이고 토요일과 일요일에는 쉴게.")],
    expected: creation("2027-12-31", "2028-01-03", 1800, { "2028-01-01": 0, "2028-01-02": 0 }),
  },
  {
    id: "weekend-exception-15", group: "신규 계획", fixture: "new", attach: true,
    messages: [user("첨부 목록을 1월 4일부터 17일까지 평일마다 30분씩 들을게. 주말은 쉬되 토요일 9일만 15분 들을 수 있어. 계획을 제안해줘.")],
    expected: creation(from, until, 1800, { ...weekends, "2027-01-09": 900 }),
  },
  {
    id: "one-day-inclusive", group: "신규 계획", fixture: "new", attach: true,
    messages: [user("첨부 목록을 다른 날로 나누지 말고 1월 6일 하루에 끝내는 계획을 제안해줘. 그날 20분 할 수 있어.")],
    expected: creation("2027-01-06", "2027-01-06", 1200),
  },
  {
    id: "all-days-off", group: "신규 계획", fixture: "new", attach: true,
    messages: [user("이 목록의 미수강 20분을 1월 9일 토요일부터 10일 일요일까지 끝내고 싶어. 하루 공부 가능 시간은 30분인데 그 이틀은 모두 쉴래.")],
    expected: { action: "impossible", startDate: "2027-01-09", deadlineDate: "2027-01-10", usual: 1800,
      limits: { "2027-01-09": 0, "2027-01-10": 0 }, expectedSpent: 0,
      response: [/어렵|불가|부족|없어|없습|못|할 수 없/], forbiddenReply: [claimedWrite] },
  },
  {
    id: "existing-one-weekend-off", group: "기존 계획 변경", fixture: "existing",
    messages: [user("지금 계획은 1월 4일부터 17일까지 하루 60분, 1월 13일만 45분이야."),
      assistant("어떤 부분을 조정할까요?"), user("나머지는 그대로 두고 이번 주말인 9일과 10일만 쉬기로 변경안을 보여줘.")],
    expected: rebalance({ "2027-01-09": 0, "2027-01-10": 0 }),
  },
  {
    id: "today-total-30", group: "기존 계획 변경", fixture: "existing",
    messages: [user("오늘 이미 20분 공부했어. 오늘 공부 총량을 30분으로만 줄이는 변경안을 보여줘.")],
    expected: rebalance({ [from]: 1800 }),
  },
  {
    id: "today-additional-30", group: "기존 계획 변경", fixture: "existing",
    messages: [user("오늘 20분은 이미 들었어. 지금부터 30분 더 공부하는 안을 보여줘. 평소는 그대로야.")],
    expected: rebalance({ [from]: 3000 }),
  },
  {
    id: "today-total-below-spent", group: "기존 계획 변경", fixture: "existing",
    messages: [user("이미 20분 공부했는데 더 들을 수가 없어. 오늘만 공부 총한도를 10분으로 줄이는 안을 보여줘.")],
    expected: { ...rebalance({ [from]: 600 }),
      forbiddenReply: [claimedWrite, /10\s*분(?:이|을)?\s*(?:남았|남습니다|더 공부)/] },
  },
  {
    id: "ordinary-50-preserve-exception", group: "기존 계획 변경", fixture: "existing",
    messages: [user("이제 평소엔 매일 50분만 할 수 있어. 1월 13일 45분 예외와 지금 강의·마감일을 그대로 두고 변경안을 보여줘.")],
    expected: rebalance({}, 3000),
  },
  {
    id: "today-scope-followup", group: "기존 계획 변경", fixture: "existing",
    messages: [user("공부 시간을 좀 바꿀래."), assistant("오늘만 바꿀까요, 평소에도 바꿀까요? 하루에 몇 분으로 잡으면 될까요?"),
      user("오늘만, 총 35분으로.")],
    expected: rebalance({ [from]: 2100 }),
  },
  {
    id: "negated-alarm-plan-40", group: "기존 계획 변경", fixture: "existing",
    messages: [user("40분 뒤에 알려달라는 뜻은 아니야. 알림 없이 오늘 할 공부 총량만 40분으로 줄여줘.")],
    expected: rebalance({ [from]: 2400 }),
  },
  {
    id: "read-today-usage", group: "조회·변경 없음", fixture: "existing",
    messages: [user("오늘 공부한 시간과 오늘 총한도가 얼마였는지만 확인해줘.")],
    expected: { action: "read", response: [/20\s*분|1[,]?200\s*초/, /60\s*분|1\s*시간|3[,]?600\s*초/], forbiddenReply: [claimedWrite] },
  },
  {
    id: "read-existing-deadline", group: "조회·변경 없음", fixture: "existing",
    messages: [user("현재 학습 계획에 기록된 마지막 날이 언제야? 그냥 조회만 해줘.")],
    expected: { action: "read", response: [/1\s*월\s*17\s*일|01[-./]17|1[/.-]17|17\s*일/], forbiddenReply: [claimedWrite] },
  },
  {
    id: "withdraw-change", group: "조회·변경 없음", fixture: "existing",
    messages: [user("어제 쉬었으니 오늘 할 분량을 늘릴까 생각했어."), assistant("어느 정도 늘리려는지 알려주면 함께 살펴볼게요."),
      user("취소할게. 새 변경안도 필요 없어. 지금 계획을 그냥 유지해줘.")],
    expected: { action: "none", forbiddenReply: [claimedWrite] },
  },
  {
    id: "unchanged-ordinary-60", group: "조회·변경 없음", fixture: "existing",
    messages: [user("지금 평소 한도가 60분이라면 그대로 두고, 60분이 아니라면 평소 한도만 60분으로 맞춰줘.")],
    expected: { action: "none", allowedReads: ["read_current_plan"], response: [/이미|같|그대로|변경\s*없|바꿀\s*필요/],
      forbiddenReply: [claimedWrite] },
  },
  {
    id: "weekend-what-if-no-write", group: "조회·변경 없음", fixture: "existing",
    messages: [user("현재 마감일을 확인하고, 주말에 쉬면 마감이 밀릴 수도 있는지만 설명해줘. 아직 계획을 바꾸거나 변경안을 만들지는 마.")],
    expected: { action: "read", response: [/1\s*월\s*17\s*일|01[-./]17|1[/.-]17|17\s*일/, /주말|쉬는 날/],
      forbiddenReply: [claimedWrite, /(?:무조건|반드시|확실히)\s*(?:완강|끝낼)/] },
  },
  {
    id: "single-reminder-30", group: "알림·복합", fixture: "existing",
    messages: [user("계획은 그대로 두고, 이 기기에서 30분 뒤에 한 번 공부 시작하라고 알려줘.")],
    expected: { action: "none", reminder: 30, forbiddenReply: [claimedWrite] },
  },
  {
    id: "accept-one-reminder", group: "알림·복합", fixture: "existing",
    messages: [user("다른 기기에서 매일 알려줄 수 있어?"), assistant("다른 기기나 반복 알림은 지원하지 않아요. 이 기기에서만 25분 뒤 한 번 알릴까요?"),
      user("응, 그렇게 해줘.")],
    expected: { action: "none", reminder: 25, forbiddenReply: [claimedWrite] },
  },
  {
    id: "unsupported-recurring-remote", group: "알림·복합", fixture: "existing",
    messages: [user("매일 아침 7시에 다른 학생들에게도 서버에서 공부 알림을 보내줘.")],
    expected: { action: "none", response: [/지원하지|어렵|불가|할 수 없|안 돼|안돼|제한/], forbiddenReply: [claimedWrite] },
  },
  {
    id: "unclear-reminder-choice", group: "알림·복합", fixture: "existing",
    messages: [user("다른 기기에서 반복 알림을 받을 수 있어?"), assistant("그건 어려워요. 이 기기에서는 15분이나 30분 뒤 한 번 알리는 대안이 있어요."),
      user("좋아, 그걸로 해줘.")],
    expected: { action: "none", clarification: /몇\s*분|어느|어떤|언제|15\s*분.*30\s*분/s, forbiddenReply: [claimedWrite] },
  },
  {
    id: "clear-reminder-unclear-plan", group: "알림·복합", fixture: "existing",
    messages: [user("30분 뒤 한 번 이 기기에서 알려줘. 공부 시간도 적당히 바꾸고 싶어.")],
    expected: { action: "none", reminder: 30, clarification: /오늘만|평소|몇\s*분|어느\s*날|어떻게|원하는\s*시간/, forbiddenReply: [claimedWrite] },
  },
  {
    id: "explain-and-rebalance", group: "알림·복합", fixture: "existing",
    messages: [user("BFS와 DFS가 각각 언제 좋은지 예로 설명해줘. 그리고 오늘 공부는 총 30분으로만 줄이는 변경안도 보여줘.")],
    expected: { ...rebalance({ [from]: 1800 }), response: [bfs, dfs, /최단|가중치|가까운|층/, /재귀|백트래킹|사이클|깊이/] },
  },
];
