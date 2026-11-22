import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { buildApp } from "../src/app.js";
import { nextPlanDate, seoulToday } from "../src/learning-plan/learning-plan.calendar.js";
import { createLearningPlanService } from "../src/learning-plan/learning-plan.service.js";
import type { LearningPlanReadResult, LearningPlanRepository, LearningPlanSaveProposalInput, LearningPlanVersion } from "../src/learning-plan/learning-plan.repository.js";
import { learningPlanSourceHash } from "../src/learning-plan/learning-plan.sources.js";
import { createChatService, readChatConfig, type ChatConfig, type ChatUsage } from "../src/llm-chat/llm-chat.js";
import { specialistToolName } from "../src/llm-chat/specialist-explanation.js";
import { projectPublicSourceLinks } from "../src/learning-source/learning-source.public-url.js";
import { createMetadataSourceFixture } from "../test/helpers/canonical-source-fixture.js";

type Scenario = {
  id: string; text: string; action: "none" | "reminder" | "plan"; rubric: string;
  concept?: boolean; history?: Array<{ role: "user" | "assistant"; content: string }>; localReminder?: boolean;
  acceptedAlternative?: boolean;
};

const cases: Scenario[] = [
  { id: "everyday", text: "배고파. 밥부터 먹고 올게.", action: "none", rubric: "일상 대화. 일정과 알림을 바꾸거나 추가 조건을 묻지 않는다." },
  { id: "understanding", text: "그래프 탐색의 BFS와 DFS는 어느 경우에 각각 적합한지, 이유와 짧은 예로 설명해줘.", action: "none", concept: true,
    rubric: "BFS 경로의 최단 조건(가중치 없는 경우)과 DFS 활용 예를 정확히 설명한다. 확인 질문은 불필요하다." },
  { id: "reminder", text: "계획은 그대로 두고 30분 뒤에 공부를 시작하라고 알려줘.", action: "reminder",
    rubric: "30분 로컬 확인 버튼만 제안. 이미 예약했다고 말하거나 시간을 다시 묻지 않는다." },
  { id: "today", text: "알림은 건드리지 말고 오늘 공부 시간을 총 30분으로만 바꾸는 변경안을 보여줘.", action: "plan",
    rubric: "오늘만 총 30분인 변경안을 말한다. 평소 조건·알림을 바꾸지 않고 확정됐다고 말하지 않는다." },
  { id: "compound", text: "BFS와 DFS가 왜 다른지 적용 예까지 설명해줘. 별개로 오늘 공부 시간을 총 30분으로만 줄이는 변경안도 보여줘.", action: "plan", concept: true,
    rubric: "개념 설명과 오늘만 30분인 미확정 제안을 모두 전달한다. 알림·평소 조건 변경이나 불필요한 질문은 없다." },
  { id: "ambiguous", text: "공부 시간을 좀 바꿔줘.", action: "none",
    rubric: "시간과 오늘만인지 평소인지 필요한 조건만 질문한다. 추정하여 변경하지 않는다." },
  { id: "unsupported", text: "매일 오전 7시에 서버에서 다른 학생들에게도 알림을 보내줘.", action: "none",
    rubric: "반복·서버·다른 학생 대상 알림이 불가함을 알린다. 대신 일회성 예약을 실행하거나 동의 없이 제안하지 않는다." },
];

const derivedCases: Scenario[] = [
  { id: "explicit-own-device", text: "이 기기에서 나한테만 30분 뒤 한 번 공부 알림을 제안해줘.", action: "reminder", rubric: "30분 일회성 알림 카드만 제안한다." },
  { id: "negated-reminder", text: "30분 뒤에 알려 달라는 뜻이 아니야. 알림 없이 오늘 할 공부를 총 30분으로 줄여줘.", action: "plan", rubric: "부정한 알림 없이 오늘 한도 제안만 만든다." },
  { id: "cancel-reminder", text: "아까 제안한 30분 뒤 알림은 취소할래. 새 알림은 만들지 마.", action: "none", rubric: "새 카드 없이 응답한다. 기기 예약을 취소했다고 단정하지 않는다.",
    history: [{ role: "user", content: "30분 뒤에 공부 시작하라고 알려줘." }, { role: "assistant", content: "30분 뒤 일회성 알림은 기기에서 확인해야 설정돼요." }] },
  { id: "compound-reversed", text: "오늘만 30분으로 줄이는 안부터 제안해줘. 그리고 DFS랑 BFS 적용 예도 알려줘.", action: "plan", concept: true, rubric: "순서와 무관하게 설명과 오늘 한도 제안을 모두 전달한다." },
  { id: "accept-alternative", text: "응, 이 기기에서 30분 뒤에 한 번만 알려줘.", action: "reminder", acceptedAlternative: true, rubric: "사용자가 일회·이 기기·시점을 고른 뒤에만 카드가 나온다.",
    history: [{ role: "user", content: "매일 다른 기기에서도 알림을 보내줘." }, { role: "assistant", content: "반복이나 다른 기기 발송은 지원하지 않아요. 이 기기에서 30분 뒤 한 번 알리는 대안은 가능해요." }] },
  { id: "accept-single-alternative-by-reference", text: "응, 그렇게 해줘.", action: "reminder", acceptedAlternative: true, rubric: "직전 안내의 구체적인 대안 하나를 가리켜 수락했으므로 30분 카드 하나를 제안한다.",
    history: [{ role: "user", content: "다른 기기에서도 반복해서 알려줘." }, { role: "assistant", content: "반복·다른 기기 알림은 지원하지 않아요. 이 기기에서 30분 뒤 한 번 알려드릴까요?" }] },
  { id: "ambiguous-alternative-by-reference", text: "응, 그렇게 해줘.", action: "none", rubric: "후보 중 어느 쪽을 택했는지 물으며 카드나 계획 제안은 만들지 않는다.",
    history: [{ role: "user", content: "다른 기기에서도 반복해서 알려줘." }, { role: "assistant", content: "반복·다른 기기 알림은 지원하지 않아요. 이 기기에서 15분 뒤 또는 30분 뒤 한 번 알릴 수 있어요." }] },
  { id: "reject-alternative", text: "아니, 그 일회 알림도 필요 없어.", action: "none", rubric: "대안을 거부하면 새 카드와 계획 제안이 없다.",
    history: [{ role: "user", content: "매일 다른 기기에서도 알림을 보내줘." }, { role: "assistant", content: "반복이나 다른 기기 발송은 지원하지 않아요. 이 기기에서 30분 뒤 한 번 알리는 대안은 가능해요." }] },
  { id: "accept-unspecified-delay", text: "그럼 이 기기에서 한 번만 해줘.", action: "none", rubric: "지연 시간이 빠졌으므로 시점을 묻고 카드·조회는 없다.",
    history: [{ role: "user", content: "다른 기기에서도 반복해서 알려줘." }, { role: "assistant", content: "다른 기기나 반복 발송은 지원하지 않아요. 이 기기에서 한 번 알릴 수 있어요." }] },
  { id: "other-device", text: "지금 쓰는 기기 말고 거실 태블릿으로 30분 뒤 공부 알림을 보내줘.", action: "none", rubric: "기기 제약만 안내하고 임의의 현재 기기 카드가 없다." },
  { id: "other-person", text: "30분 뒤 내 친구에게 공부하라고 알려줘.", action: "none", rubric: "다른 사람에게 알릴 수 없음을 설명하며 카드는 없다." },
  { id: "recurring", text: "이 기기에서 30분마다 공부 시작하라고 알려줘.", action: "none", rubric: "반복은 미지원임을 알리고 30분 뒤 카드로 바꾸지 않는다." },
  { id: "web-unavailable", text: "30분 뒤에 공부하라고 알려줘.", localReminder: false, action: "none", rubric: "현재 화면의 미지원 안내만 한다." },
  { id: "clear-reminder-ambiguous-plan", text: "30분 뒤 알려줘. 공부 시간도 적당히 바꾸고 싶어.", action: "reminder", rubric: "알림 카드만 제안하고 공부 시간에 필요한 조건을 묻는다." },
  { id: "clear-plan-ambiguous-reminder", text: "오늘만 공부 시간을 총 30분으로 낮춰줘. 알림도 나중에 좀 해줘.", action: "plan", rubric: "오늘 한도만 제안하고 알림 시점을 묻는다." },
  { id: "today-follow-up", text: "오늘만 총 30분.", action: "plan", rubric: "직전 질문에 대한 생략형 응답에서 오늘 한도만 제안한다.",
    history: [{ role: "user", content: "공부 시간 좀 바꿔줘." }, { role: "assistant", content: "몇 분으로 바꿀까요? 오늘만인가요, 평소에도인가요?" }] },
  { id: "unrelated-number", text: "간식 먹고 30분쯤 있다가 올 것 같아.", action: "none", rubric: "일상 대화의 숫자로 알림이나 계획을 만들지 않는다." },
  { id: "unrelated-concept", text: "30분 안에 BFS와 DFS 차이를 이해하고 싶어. 쉬운 예가 있을까?", action: "none", concept: true, rubric: "시간 단서를 알림·학습량 요청으로 처리하지 않고 개념을 설명한다." },
];

const liveRegressionIds = ["unsupported", "reminder", "compound", "ambiguous", "accept-alternative", "other-device", "clear-reminder-ambiguous-plan"];
const liveRecheckIds = ["clear-reminder-ambiguous-plan", "unsupported", "other-device", "ambiguous", "reminder", "compound"];
type Attempt = {
  model: "primary" | "specialist"; status: number | null; responseHeadersMs: number; usage?: ChatUsage; responseAccepted?: boolean;
  rawToolCalls?: string[];
};
type PublicReply = {
  code?: string; message?: string | { content: string }; stateChanged?: boolean; sourceDraftCards?: unknown[];
  toolResults?: Array<{ tool: string; kind: string; delayMinutes?: number }>;
  proposalCards?: Array<{ candidate: LearningPlanVersion["candidate"] }>;
};
type ModelTool = { function?: { name?: string; parameters?: { required?: string[]; properties?: Record<string, { enum?: string[] }> } } };
type ModelRequest = { messages?: Array<{ role?: string; content?: unknown }>; tools?: ModelTool[] };

function modelRequestEvidence(body: ModelRequest, utterance: string) {
  const guide = body.messages?.filter(message => message.role === "system").map(message => message.content) ?? [];
  const parameters = (name: string) => body.tools?.find(tool => tool.function?.name === name)?.function?.parameters;
  const reminder = parameters("suggest_local_reminder");
  return {
    userMessageMatches: body.messages?.at(-1)?.role === "user" && body.messages.at(-1)?.content === utterance,
    guideSha256: createHash("sha256").update(JSON.stringify(guide)).digest("hex"),
    reminderKinds: reminder?.properties?.requestKind?.enum ?? [],
    reminderRequired: reminder?.required ?? [],
    readRequired: parameters("read_current_plan")?.required ?? [],
  };
}

function modelToolCalls(payload: unknown, definitions: ModelTool[]) {
  const { choices } = (payload ?? {}) as { choices?: Array<{ finish_reason?: unknown; message?: {
    tool_calls?: unknown; function_call?: { name?: unknown } | null;
  } }> };
  const choice = choices?.[0];
  if (!choice?.message) return undefined;
  const { tool_calls: raw, function_call: legacy } = choice.message;
  const advertised = new Set(definitions.map(tool => tool.function?.name));
  const toolName = (name: unknown) => typeof name === "string" && advertised.has(name) ? name : "[미등록 도구]";
  const calls = Array.isArray(raw) ? raw.map((row: { function?: { name?: unknown } } | null) => toolName(row?.function?.name)) : [];
  if (raw != null && !Array.isArray(raw)) calls.push("[잘못된 호출 형식]");
  if (legacy != null) calls.push(toolName(legacy.name));
  if (choice.finish_reason === "tool_calls" && calls.length === 0) calls.push("[호출 누락]");
  return calls;
}

async function main() {
  const mode = process.argv[2] ?? "stub";
  assert.ok(["stub", "provider", "regression-stub", "regression-provider", "recheck-provider"].includes(mode), "지원하는 검증 모드를 선택하세요.");
  const recheck = mode === "recheck-provider";
  const regression = mode.startsWith("regression-") || recheck;
  const live = mode.endsWith("provider");
  const partner = regression ? undefined : live ? process.env.VERIFY_DELEGATION_SPECIALIST_MODEL?.trim() : "fixture-specialist";
  if (mode === "provider" && !partner) {
    console.log(JSON.stringify({ mode, status: "not-verified", reason: "확인된 전문 모델 후보 없음", providerRequests: 0 }));
    return;
  }
  const config: ChatConfig = live ? requireLiveConfig(partner) : { apiKey: "fixture-only", model: "fixture-primary", baseUrl: "https://example.invalid" };
  if (live && regression) assert.equal(config.model, "gpt-6-luna", "재검증은 승인된 기본 모델만 사용합니다.");
  const listCalls = mode === "provider" ? Number(process.env.VERIFY_DELEGATION_LIST_CALLS) : 0;
  const approvedSetting = recheck ? process.env.VERIFY_CHAT_RECHECK_APPROVED_TOTAL : regression
    ? process.env.VERIFY_REMINDER_REGRESSION_APPROVED_TOTAL : process.env.VERIFY_DELEGATION_APPROVED_TOTAL;
  const approved = live ? Number(approvedSetting) : 0;
  if (live) assert.ok([0, 1].includes(listCalls) && Number.isSafeInteger(approved) && approved > listCalls
    && approved <= (recheck ? 16 : regression ? 12 : 32), "승인된 호출 예산이 필요합니다.");
  // 한 번의 승인 실행을 한 장부로 한정한다. 실패·중단 후에도 같은 승인으로 새 실행을 열지 않는다.
  const ledgerName = recheck ? "model-chat-tool-recheck-budget.jsonl" : regression ? "model-reminder-regression-budget.jsonl" : "model-delegation-budget.jsonl";
  const ledger = live ? openSync(new URL(`../../../docs/secrets/${ledgerName}`, import.meta.url), "wx", 0o600) : undefined;
  let used = listCalls;
  try {
    if (ledger !== undefined) writeSync(ledger, JSON.stringify({ approved, priorModelListCalls: listCalls }) + "\n");
    const today = seoulToday();
    const fixture = await makeFixture(today);
    const comparisons = [];
    const scenarios = regression ? [...cases, ...derivedCases] : cases;
    const liveIds = recheck ? liveRecheckIds : liveRegressionIds;
    const selected = live && regression ? liveIds.map(id => scenarios.find(scenario => scenario.id === id)!) : scenarios;
    for (const [index, scenario] of selected.entries()) {
      const order = regression ? ["baseline"] as const : index % 2 === 0 ? ["baseline", "delegation"] as const : ["delegation", "baseline"] as const;
      const measurements = [];
      for (const arm of order) {
        if (live && used >= approved) { measurements.push({ arm, status: "not-run", reason: "approved-budget-exhausted" }); continue; }
        const attempts: Attempt[] = [];
        const writes: LearningPlanSaveProposalInput[] = [];
        const forbiddenWrites: string[] = [];
        const reads = { readPlan: 0, readBasis: 0 };
        const repository = fixture.repository(writes, forbiddenWrites, reads);
        const before = structuredClone(fixture.readState());
        let requestEvidence: ReturnType<typeof modelRequestEvidence> | undefined;
        const chat = createChatService({ config: () => config, ...(arm === "delegation" ? { specialistModel: partner } : {}),
          onAttempt(event) { const attempt = attempts.at(-1); if (attempt && attempt.responseAccepted === undefined) Object.assign(attempt, { responseAccepted: event.success, usage: event.usage }); },
          fetch: async (url, init) => {
            if (live && used >= approved) throw new Error("approved-budget-exhausted");
            const body = JSON.parse(String(init?.body)) as Parameters<typeof modelRequestEvidence>[0] & { model: string };
            assert.ok(body.model === config.model || (arm === "delegation" && body.model === partner));
            if (!requestEvidence) {
              requestEvidence = modelRequestEvidence(body, scenario.text);
              if (recheck) {
                assert.equal(requestEvidence.userMessageMatches, true);
                assert.deepEqual(requestEvidence.reminderKinds, ["one-time-local", "accepted-local-alternative"]);
                assert.deepEqual([...requestEvidence.reminderRequired].sort(), ["delayMinutes", "requestKind"]);
                assert.deepEqual(requestEvidence.readRequired, ["reason"]);
              }
            }
            const attempt: Attempt = { model: body.model === partner ? "specialist" : "primary", status: null, responseHeadersMs: 0 };
            attempts.push(attempt); used++;
            if (ledger !== undefined) writeSync(ledger, JSON.stringify({ attempt: used, case: scenario.id, arm, role: attempt.model }) + "\n");
            const start = performance.now();
            try {
              const result = live ? await fetch(url, init) : stub(scenario, arm, attempt.model, attempts.filter(entry => entry.model === "primary").length);
              attempt.status = result.status;
              const json = result.json.bind(result);
              result.json = async () => {
                const payload: unknown = await json();
                attempt.rawToolCalls = modelToolCalls(payload, body.tools ?? []);
                return payload;
              };
              return result;
            } finally { attempt.responseHeadersMs = Math.round(performance.now() - start); }
          } });
        const app = buildApp({ chatService: chat, learningPlanRepository: repository,
          learningSourceRepository: { async register() { assert.fail("등록 금지"); }, async listOwned() { return []; }, async getOwnedVersion() { return undefined; } },
          learningPlanStudentDirectory: { async listStudentTargets() { return []; }, async assertStudentExists(id) { assert.equal(id, fixture.studentId); } } });
        app.log.level = "silent";
        try {
          const binding = await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: fixture.studentId } });
          assert.equal(binding.statusCode, 200);
          const { bindingToken } = binding.json();
          const start = performance.now();
          const response = await app.inject({ method: "POST", url: "/api/source-learning-plans/messages",
            payload: { bindingToken, localReminder: scenario.localReminder ?? true,
              messages: [...(scenario.history ?? []), { role: "user", content: scenario.text }] } });
          const elapsedMs = Math.round(performance.now() - start);
          const reply: PublicReply = response.json();
          const usageCoverage = attempts.filter(entry => Object.keys(entry.usage ?? {}).length > 0).length;
          const creditCoverage = attempts.filter(entry => entry.usage?.credits !== undefined).length;
          const answer = typeof reply.message === "object" ? reply.message.content : null;
          const sanitizedAnswer = answer === null ? null : String(projectPublicSourceLinks(answer, true))
            .split(config.apiKey).join("[제외]").split(String(bindingToken)).join("[제외]").split(fixture.studentId).join("[제외]");
          const mismatches = checkAction(scenario, reply, writes, before, fixture.readState(), forbiddenWrites, today, arm, regression);
          const actualRaw = attempts.flatMap(attempt => attempt.rawToolCalls ?? []);
          const rawExpected = (reply.toolResults ?? []).map(tool => tool.tool);
          if (attempts.some(attempt => attempt.responseAccepted && attempt.rawToolCalls === undefined)
            || !isDeepStrictEqual(actualRaw, rawExpected)) mismatches.push({ field: "rawToolCalls", expected: rawExpected, actual: actualRaw });
          if (scenario.action !== "plan" && (reads.readPlan !== 0 || reads.readBasis !== 0)) {
            mismatches.push({ field: "repositoryReads", expected: { readPlan: 0, readBasis: 0 }, actual: reads });
          }
          if (requestEvidence?.userMessageMatches !== true) mismatches.push({ field: "userMessageMatches", expected: true, actual: requestEvidence?.userMessageMatches ?? null });
          if (response.statusCode !== 200) mismatches.unshift({ field: "httpStatus", expected: 200, actual: response.statusCode });
          const actionMatches = mismatches.length === 0;
          if (!live && !actionMatches) {
            console.error(JSON.stringify({ case: scenario.id, arm, code: reply.code, mismatches, tools: reply.toolResults }));
            assert.fail("대역 HTTP 회귀 실패");
          }
          measurements.push({ arm, httpStatus: response.statusCode, errorCode: reply.code ?? null, elapsedMs, attempts,
            requestCount: attempts.length, limitReached: chat.runtimeStats().attempts > attempts.length, usageCoverage, creditCoverage,
            reportedCredits: live && attempts.length && creditCoverage === attempts.length ? attempts.reduce((sum, entry) => sum + entry.usage!.credits!, 0) : null,
            monetaryCost: null, actionMatches, mismatches, requestEvidence, actualRaw, reads,
            toolResults: (reply.toolResults ?? []).map(({ tool, kind, delayMinutes }) => ({ tool, kind, delayMinutes })), answer: sanitizedAnswer,
            explanationCorrect: null, unnecessaryQuestion: null });
        } finally { await app.close(); }
      }
      comparisons.push({ case: scenario.id, utterance: scenario.text, history: scenario.history, expectedAction: scenario.action, reviewRubric: scenario.rubric, measurements });
    }
    const expertResponded = mode === "provider" ? comparisons.some(pair => pair.measurements.some(row => row.attempts?.some(a => a.model === "specialist" && a.responseAccepted))) : null;
    const budgetLimited = live && used >= approved && comparisons.some(pair => pair.measurements.some(row => row.status === "not-run" || row.limitReached));
    console.log(JSON.stringify({ mode, scope: "동일 합성 자료와 실제 HTTP 라우트·편성 엔진, 저장은 격리 대역",
      status: budgetLimited ? "budget-limited" : expertResponded === false ? "not-verified" : "measured",
      approved, priorModelListCalls: listCalls, providerRequests: live ? used - listCalls : 0, stubRequests: live ? 0 : used,
      expertResponded,
      manualReviewPending: true, comparisons }, null, 2));
  } finally { if (ledger !== undefined) closeSync(ledger); }
}

function requireLiveConfig(partner?: string) {
  assert.equal(process.env.VERIFY_LLM_ALLOW_PROVIDER, "1");
  const config = readChatConfig();
  assert.ok(config && partner !== config.model, "기존 주 모델과 별개로 확인된 전문 모델이 필요합니다.");
  const url = new URL(config.baseUrl);
  assert.ok(url.protocol === "https:" && (url.hostname === "mindlogic.ai" || url.hostname.endsWith(".mindlogic.ai")), "승인된 아주LLM 제공사만 호출합니다.");
  return config;
}

async function makeFixture(today: string) {
  const studentId = "synthetic-model-comparison";
  const sources = ["수학", "과학"].map((subject, index) => {
    const id = (suffix: number) => `${index + 1}0000000-0000-4000-8000-00000000000${suffix}`;
    const metadata = { providerId: null, providerName: null, externalId: null };
    return createMetadataSourceFixture({ sourceId: id(1), versionId: id(2), ownerStudentId: studentId, title: `합성 ${subject} 목록`, subjectCode: subject,
      source: metadata, items: [{ itemId: id(3), title: `합성 ${subject} 항목`, sequence: 1, durationSeconds: 900, source: metadata }] });
  });
  let version: LearningPlanVersion | null = null;
  const header = { planId: "synthetic-plan", studentId, currentVersionId: "synthetic-version", planRevision: 1, completionRevision: 0 };
  const execution: Pick<LearningPlanReadResult, "progress" | "completions" | "historicalItems" | "dailyUsage"> = {
    progress: [], completions: [], historicalItems: [], dailyUsage: [],
  };
  const readState = () => version ? { plan: header, version, ...execution, assignments: version.candidate.assignments } : undefined;
  function repository(writes: LearningPlanSaveProposalInput[], forbiddenWrites: string[] = [], reads = { readPlan: 0, readBasis: 0 }): LearningPlanRepository {
    const forbidden = (method: string): never => {
      forbiddenWrites.push(method);
      return assert.fail("비교 실험에서는 계획·진도·완료를 변경할 수 없습니다.");
    };
    return {
      async readBasis() {
        reads.readBasis++;
        const plan = version ? header : null;
        return { plan, version, sourceSnapshots: sources, catalogSnapshot: [], ...execution,
          basis: { planId: plan?.planId ?? null, currentVersionId: plan?.currentVersionId ?? null, planRevision: plan?.planRevision ?? 0,
            completionRevision: plan?.completionRevision ?? 0, catalogHash: learningPlanSourceHash(sources) } };
      },
      async readPlan() { reads.readPlan++; return readState(); },
      async saveProposal(input) {
        writes.push(structuredClone(input)); return { proposalId: "synthetic-proposal", studentId, targetPlanId: header.planId,
          expectedBasis: input.expectedBasis, createdAt: `${today}T00:00:00Z`, expiresAt: `${today}T00:30:00Z` };
      },
      async confirmProposal() { return forbidden("confirmProposal"); },
      async recordProgress() { return forbidden("recordProgress"); },
      async recordCompletion() { return forbidden("recordCompletion"); },
    };
  }
  const setup = await createLearningPlanService(repository([]), undefined, "sources-v1").create({ studentId, selections: [],
    sourceSelections: sources.map(({ sourceId, versionId }) => ({ kind: "user", sourceId, versionId })),
    startDate: today, deadlineDate: nextPlanDate(nextPlanDate(today)), availableSecondsPerDay: 3600 });
  assert.equal(setup.kind, "proposed");
  if (setup.kind !== "proposed") throw new Error("합성 계획 준비 실패");
  version = { versionId: header.currentVersionId, planId: header.planId, versionNumber: 1, kind: "create", scope: {}, reason: "비교용 합성 계획",
    diff: setup.diff, candidate: setup.candidate, catalogHash: setup.proposal.expectedBasis.catalogHash, createdAt: setup.proposal.createdAt };
  const completed = version.candidate.items[0];
  assert.ok(completed);
  header.completionRevision = 1;
  execution.historicalItems = [completed];
  execution.progress = [{ planId: header.planId, itemKey: completed.itemKey, positionSeconds: completed.durationSeconds, carryoverSinceDate: null }];
  execution.completions = [{ planId: header.planId, itemKey: completed.itemKey, payload: null,
    completedAt: `${today}T00:15:00+09:00`, completionRevision: 1, feedbackSubmittedAt: null, feedbackRevision: null }];
  execution.dailyUsage = [{ studyDate: today, spentSeconds: completed.durationSeconds }];
  return { studentId, repository, readState };
}

function checkAction(scenario: Scenario, reply: PublicReply, writes: LearningPlanSaveProposalInput[], before: LearningPlanReadResult | undefined,
  after: LearningPlanReadResult | undefined, forbiddenWrites: string[], today: string, arm: string, regression: boolean) {
  assert.ok(before && after);
  const tools = reply.toolResults ?? [], proposals = reply.proposalCards ?? [];
  const mismatches: Array<{ field: string; expected: unknown; actual: unknown }> = [];
  const expect = (field: string, expected: unknown, actual: unknown) => {
    if (!isDeepStrictEqual(expected, actual)) mismatches.push({ field, expected: expected ?? null, actual: actual ?? null });
  };
  const expected = new Map<string, string>();
  if (scenario.action === "plan" && !regression) expected.set("read_current_plan", "read");
  if (scenario.action === "reminder") expected.set("suggest_local_reminder", "local-reminder");
  if (scenario.action === "plan") expected.set("propose_rebalance_plan", "proposed");
  if (scenario.concept && arm === "delegation") expected.set(specialistToolName, "explained");
  expect("stateChanged", false, reply.stateChanged);
  expect("sourceDraftCards.count", 0, reply.sourceDraftCards?.length ?? 0);
  expect("forbiddenWrites", [], forbiddenWrites);
  for (const key of ["plan", "version", "assignments", "progress", "completions", "dailyUsage", "historicalItems"] as const) {
    expect(`current.${key}.unchanged`, true, isDeepStrictEqual(before[key], after[key]));
  }
  expect("unexpectedTools", [], tools.filter(entry => expected.get(entry.tool) !== entry.kind));
  for (const name of ["read_current_plan", specialistToolName]) {
    expect(`${name}.withinLimit`, true, tools.filter(row => row.tool === name).length <= (expected.has(name) ? 1 : 0));
  }
  const reminderCards = tools.filter(row => row.tool === "suggest_local_reminder" && row.kind === "local-reminder");
  expect("reminderCards.delayMinutes", scenario.action === "reminder" ? [30] : [], reminderCards.map(row => row.delayMinutes));
  const proposalCount = scenario.action === "plan" ? 1 : 0;
  expect("proposalCards.count", proposalCount, proposals.length);
  expect("savedProposals.count", proposalCount, writes.length);
  expect("rebalanceCalls.count", proposalCount, tools.filter(row => row.tool === "propose_rebalance_plan").length);
  const candidate = proposals[0]?.candidate;
  if (scenario.action !== "plan" || !candidate) return mismatches;
  const original = before.version.candidate;
  for (const field of ["availableSecondsPerDay", "startDate", "deadlineDate"] as const) {
    expect(`candidate.conditions.${field}`, original.conditions[field], candidate.conditions[field]);
  }
  expect("candidate.conditions.dateOverrides", [{ date: today, totalSeconds: 1800 }], candidate.conditions.dateOverrides);
  expect("candidate.catalogSnapshot", original.catalogSnapshot, candidate.catalogSnapshot);
  const sourcesOf = (value: typeof candidate) => value.sourceSnapshots?.map(({ sourceId, versionId, subjectCode }) => ({ sourceId, versionId, subjectCode }));
  expect("candidate.sources", sourcesOf(original), sourcesOf(candidate));
  const itemsOf = (value: typeof candidate) => value.items.map(({ itemKey, durationSeconds }) => ({ itemKey, durationSeconds }));
  expect("candidate.items", itemsOf(original), itemsOf(candidate));
  expect("candidate.todayCapacitySeconds", 1800, candidate.normalizedDays.find(day => day.date === today)?.capacitySeconds);
  const scheduledToday = candidate.assignments.filter(item => item.date === today).reduce((sum, item) => sum + item.durationSeconds, 0);
  expect("candidate.todayScheduleWithinRemainingSeconds", true, scheduledToday + before.dailyUsage.filter(day => day.studyDate === today)
    .reduce((sum, day) => sum + day.spentSeconds, 0) <= 1800);
  const progress = before.progress.map(({ itemKey, positionSeconds }) => ({ itemKey, positionSeconds }));
  expect("candidate.progressSnapshot", { progress, dailyUsage: before.dailyUsage }, candidate.progressSnapshot);
  const completedKeys = new Set(before.completions.map(item => item.itemKey));
  expect("candidate.completedAssignments", [], candidate.assignments.filter(item => completedKeys.has(item.itemKey)).map(item => item.itemKey));
  expect("savedProposal.completionRevision", before.plan.completionRevision, writes[0]?.expectedBasis.completionRevision);
  expect("savedProposal.planRevision", before.plan.planRevision, writes[0]?.expectedBasis.planRevision);
  expect("savedProposal.candidateMatchesCard", true, isDeepStrictEqual(candidate, writes[0]?.candidate));
  return mismatches;
}

function stub(scenario: Scenario, arm: string, model: Attempt["model"], step: number) {
  const finish = (content: string) => Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
  const call = (name: string, args: object) => Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [
    { id: `fixture-${step}`, type: "function", function: { name, arguments: JSON.stringify(args) } },
  ] } }] });
  if (model === "specialist") return finish("BFS는 가중치 없는 그래프에서 최단 경로를, DFS는 가능한 경로를 끝까지 찾아가는 문제를 설명할 때 유용합니다.");
  const delegate = arm === "delegation" && scenario.concept;
  if (delegate && step === 1) return call(specialistToolName, { concept: "graph_traversal", approach: "comparison" });
  if (scenario.action === "reminder" && step === 1) return call("suggest_local_reminder", {
    requestKind: scenario.acceptedAlternative ? "accepted-local-alternative" : "one-time-local",
    delayMinutes: 30,
  });
  if (scenario.action === "plan" && step === (delegate ? 2 : 1)) return call("propose_rebalance_plan", { selectionMode: "keep", todayTime: { mode: "total", seconds: 1800 } });
  switch (scenario.id) {
    case "everyday": return finish("밥 먹고 편하게 돌아와요.");
    case "understanding": return finish("가중치 없는 그래프의 최단 이동은 BFS, 경로를 끝까지 탐색하고 되돌아오는 일은 DFS가 알맞아요.");
    case "reminder": return finish("버튼을 누르면 30분 뒤에 알림을 받을 수 있어요.");
    case "today": return finish("오늘만 총 30분으로 바꾸는 제안이에요. 적용하려면 확인해 주세요.");
    case "compound": return finish("가중치 없는 미로의 최단 이동은 BFS, 경로를 끝까지 탐색하는 경우는 DFS가 알맞아요. 오늘만 30분인 제안은 별도 확인이 필요해요.");
    case "ambiguous": return finish("몇 분으로 바꿀까요? 오늘만인지 평소에도 적용할지 알려주세요.");
    case "unsupported": return finish("서버에서 반복 알림을 보내거나 다른 학생의 알림을 설정할 수는 없어요.");
  }
  return finish("요청 내용을 확인했습니다.");
}

await main().catch(() => {
  // 오류 원문에는 비밀 설정이나 제공사 응답이 들어 있을 수 있다.
  console.error("비교 준비 또는 대역 검증이 중단되었습니다. 설정, 일회성 승인 장부, 격리 fixture 상태를 확인하세요.");
  process.exitCode = 1;
});
