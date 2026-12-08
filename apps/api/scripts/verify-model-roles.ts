import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CourseCatalogRepository } from "../src/course-catalog/course-catalog.types.js";
import { LearningPlanRepositoryError, type LearningPlanReadResult, type LearningPlanRepository, type LearningPlanSaveProposalInput } from "../src/learning-plan/learning-plan.repository.js";
import { createLearningPlanService } from "../src/learning-plan/learning-plan.service.js";
import { learningPlanSourceHash } from "../src/learning-plan/learning-plan.sources.js";
import { createLearningSourceCandidates } from "../src/learning-source/learning-source.candidates.js";
import type { LearningSourceRepository } from "../src/learning-source/learning-source.types.js";
import { ChatError, createChatService, readChatConfig } from "../src/llm-chat/llm-chat.js";
import { createSourcePlanToolSession } from "../src/llm-chat/source-plan-tools.js";
import { createMetadataSourceFixture } from "../test/helpers/canonical-source-fixture.js";
import { roleCases, type Case } from "./model-role-corpus.js";
import { assessRoleCase } from "./model-role-assess.js";
import { createRoleMeter, RoleMeterLimitError, type RoleAttempt, type RoleAttemptMeta } from "./model-role-meter.js";

const today = "2027-01-04";
const cap = 200;
export const owner = "synthetic-role-comparison";
const newPlanUntil = "2027-01-17";
const clock = () => new Date(today + "T12:00:00+09:00");
const intentGuide = "판단 역할입니다. 학생이 요청한 범위와 빠진 조건을 분별하고, 기존 도구 규약에 맞춰 확인된 동작만 요청하세요. "
  + "도구 없이 끝낼 수 있는 일상 대화와 확인 질문은 바로 답하세요. 도구를 사용한 뒤에는 필요한 작업을 모두 마친 시점에 확인된 결과를 짧게 정리하세요.";
const explanationGuide = "최종 안내 역할입니다. 기존 응대 원칙과 학생 발화, 서버 도구의 실제 결과에 근거해 학생에게 한국어로 직접 답하세요. "
  + "내부 초안이 서버 결과와 어긋나면 서버 결과가 우선입니다. 빠진 조건은 질문하고, 조회·제안·확정·알림 예약을 정확히 구분하세요. "
  + "자료에 없는 날짜별 배정, 성공, 변경, 예약을 주장하지 마세요. 도구를 추가로 부르지 않습니다.";

type Arm = RoleAttemptMeta["arm"];
type ToolCall = { name: string; args: unknown };
type WireTurn = { role: string; content?: unknown; tool_calls?: unknown };
type WireRequest = {
  model: string; messages: WireTurn[]; max_tokens: number; stream: boolean;
  tools?: unknown; tool_choice?: unknown; parallel_tool_calls?: boolean;
};
type Choice = { finish_reason?: string; message?: {
  content?: unknown; tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>; function_call?: unknown;
} };
type CaseResult = {
  id: string; group: string; arm: Arm; status: "complete" | "error" | "not-run"; elapsedMs: number | null;
  error?: string; assessment?: ReturnType<typeof assessRoleCase>;
};

const catalog: CourseCatalogRepository = {
  async listCourses() { return []; },
  async getCourseCatalog() { return undefined; },
  async getDefaultCourseCatalog() { throw new Error("이 검증의 합성 자료는 카탈로그를 사용하지 않습니다."); },
};
const origin = { providerId: null, providerName: null, externalId: null };

export async function prepareFixtures() {
  const makeSource = (prefix: number, durations: number[]) => {
    const id = (suffix: number) => `${prefix}0000000-0000-4000-8000-00000000000${suffix}`;
    return createMetadataSourceFixture({
      ownerStudentId: owner, sourceId: id(1), versionId: id(2), title: "그래프 목록", subjectCode: "정보", source: origin,
      items: durations.map((durationSeconds, index) => ({ title: `그래프 강의 ${index + 1}`, durationSeconds, sequence: index + 1, itemId: id(index + 3), source: origin })),
    });
  };
  const singleLecture = makeSource(3, [1200]);
  const threeLectures = makeSource(4, [2400, 2400, 2400]);
  function open(source: typeof singleLecture, initial?: LearningPlanReadResult) {
    const selection = { kind: "user" as const, sourceId: source.sourceId, versionId: source.versionId };
    const state = structuredClone(initial);
    const execution = state ?? { progress: [], completions: [], historicalItems: [], dailyUsage: [] };
    const proposals: LearningPlanSaveProposalInput[] = [];
    const forbiddenWrites: string[] = [];
    const reads = { current: 0, basis: 0, source: 0, listing: 0 };
    function rejectWrite(action: string): never {
      forbiddenWrites.push(action);
      throw new Error("대역은 제안 외 학습 쓰기를 지원하지 않습니다.");
    }
    const matchesSource = (candidate: { kind: string; sourceId?: string; versionId?: string }) =>
      candidate.kind === "user" && candidate.sourceId === selection.sourceId && candidate.versionId === selection.versionId;
    const sources: LearningSourceRepository = {
      async listOwned({ studentId }) { reads.listing++; return studentId === owner ? [structuredClone(source)] : []; },
      async getOwnedVersion({ studentId, sourceId, versionId }) {
        reads.source++;
        return studentId === owner && matchesSource({ kind: "user", sourceId, versionId }) ? structuredClone(source) : undefined;
      },
      async register() { return rejectWrite("register"); },
    };
    const repository: LearningPlanRepository = {
      async readBasis({ studentId, sourceSelections = [], selections }) {
        reads.basis++;
        if (studentId !== owner || selections.length || !sourceSelections.every(matchesSource)) {
          throw new LearningPlanRepositoryError("NOT_FOUND", "합성 원본의 등록 버전을 확인해주세요.");
        }
        const selected = sourceSelections.length ? [structuredClone(source)] : [];
        return {
          plan: state?.plan ?? null, version: state?.version ?? null, catalogSnapshot: [], sourceSnapshots: selected,
          progress: execution.progress, completions: execution.completions, historicalItems: execution.historicalItems, dailyUsage: execution.dailyUsage,
          basis: { planId: state?.plan.planId ?? null, currentVersionId: state?.plan.currentVersionId ?? null,
            planRevision: state?.plan.planRevision ?? 0, completionRevision: state?.plan.completionRevision ?? 0, catalogHash: learningPlanSourceHash(selected) },
        };
      },
      async readPlan({ studentId }) { reads.current++; return studentId === owner ? state : undefined; },
      async saveProposal(input) {
        proposals.push(structuredClone(input));
        return { proposalId: "synthetic-proposal-" + proposals.length, studentId: owner, targetPlanId: "synthetic-plan",
          expectedBasis: input.expectedBasis, createdAt: clock().toISOString(), expiresAt: today + "T12:30:00+09:00" };
      },
      async confirmProposal() { return rejectWrite("confirm"); },
      async recordProgress() { return rejectWrite("progress"); },
      async recordCompletion() { return rejectWrite("feedback"); },
    };
    const service = createLearningPlanService(repository, clock, "sources-v1");
    return { selection, service, candidates: createLearningSourceCandidates(catalog, sources), state, proposals, reads, forbiddenWrites };
  }
  const seed = open(threeLectures);
  const setup = await seed.service.create({ studentId: owner, selections: [], sourceSelections: [seed.selection],
    startDate: today, deadlineDate: newPlanUntil, availableSecondsPerDay: 3600, dateOverrides: [{ date: "2027-01-13", totalSeconds: 2700 }] });
  assert.equal(setup.kind, "proposed");
  if (setup.kind !== "proposed") throw new Error("합성 계획 준비 실패");
  const seedState: LearningPlanReadResult = {
    plan: { studentId: owner, planId: "synthetic-plan", currentVersionId: "synthetic-version", planRevision: 1, completionRevision: 1 },
    version: { versionId: "synthetic-version", planId: "synthetic-plan", versionNumber: 1, kind: "create",
      scope: {}, reason: "비교용 합성 계획", diff: setup.diff, candidate: setup.candidate,
      catalogHash: setup.proposal.expectedBasis.catalogHash, createdAt: setup.proposal.createdAt },
    assignments: setup.candidate.assignments, completions: [],
    progress: [{ planId: "synthetic-plan", itemKey: setup.candidate.items[0].itemKey, positionSeconds: 1200, carryoverSinceDate: null }],
    dailyUsage: [{ studyDate: today, spentSeconds: 1200 }], historicalItems: setup.candidate.items,
  };
  return (mode: Case["fixture"]) => mode === "existing" ? open(threeLectures, seedState) : open(singleLecture);
}

function parseCalls(choice: Choice | undefined) {
  return (Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : []).map(call => {
    const name = call.function?.name ?? "";
    let args: unknown;
    try { args = JSON.parse(call.function?.arguments ?? ""); }
    catch { args = { invalidJson: true }; }
    return { name, args };
  });
}

async function choiceOf(response: Response): Promise<Choice | undefined> {
  if (!response.ok) return undefined;
  try { return (await response.clone().json()).choices?.[0]; }
  catch { return undefined; }
}

function summarize(results: CaseResult[], attempts: RoleAttempt[]) {
  const metrics = Object.fromEntries((["single", "layered"] as const).map(arm => {
    const runs = results.filter(row => row.arm === arm && row.status !== "not-run");
    const calls = attempts.filter(attempt => attempt.arm === arm);
    const elapsed = runs.flatMap(row => row.elapsedMs === null ? [] : [row.elapsedMs]).sort((a, b) => a - b);
    const quantile = (p: number) => elapsed.length ? elapsed[Math.ceil(elapsed.length * p) - 1] : null;
    const usage = Object.fromEntries((["promptTokens", "completionTokens", "totalTokens", "cachedTokens", "reasoningTokens", "credits"] as const)
      .map(key => { const values = calls.flatMap(call => call.usage[key] === null ? [] : [call.usage[key]]);
        return [key, { total: values.length ? values.reduce((sum, value) => sum + value, 0) : null, reported: values.length }]; }));
    return [arm, { cases: runs.length, passed: runs.filter(row => row.assessment?.pass).length,
      providerRequests: calls.length, providerFailures: calls.filter(call => call.failure !== null).length,
      rateLimits: calls.filter(call => call.status === 429).length, timeouts: calls.filter(call => call.failure === "timeout").length,
      missingUsage: calls.filter(call => call.usage.promptTokens === null || call.usage.completionTokens === null).length,
      explainRequests: calls.filter(call => call.stage === "explain").length,
      errors: runs.filter(row => row.status === "error").length, medianMs: quantile(0.5), p95Ms: quantile(0.95), usage,
      unexpectedToolCalls: runs.reduce((n, row) => n + (row.assessment?.unexpectedToolCalls.length ?? 0), 0),
      missingActions: runs.reduce((n, row) => n + (row.assessment?.missing.length ?? 0), 0),
      replyCandidateMismatches: runs.reduce((n, row) => n + (row.assessment?.replyCandidateMismatches.length ?? 0), 0),
    }];
  }));
  const pairs = roleCases.map(scenario => {
    const a = results.find(row => row.id === scenario.id && row.arm === "single");
    const b = results.find(row => row.id === scenario.id && row.arm === "layered");
    if (!a || !b || a.status === "not-run" || b.status === "not-run") return { id: scenario.id, result: "incomplete" };
    const passA = a.assessment?.pass === true;
    const passB = b.assessment?.pass === true;
    return { id: scenario.id, result: passA === passB ? passA ? "both-pass" : "both-fail" : passA ? "single-win" : "layered-win" };
  });
  return { metrics, pairs, providerRequests: attempts.length, cap };
}

async function main() {
  const mode = process.argv[2];
  assert.ok(mode === "live" || mode === "stub", "live 또는 stub 모드를 지정합니다.");
  assert.ok(roleCases.length >= 30 && new Set(roleCases.map(row => row.id)).size === roleCases.length);
  const live = mode === "live";
  if (live) assert.equal(process.env.VERIFY_LUNA_ROLE_APPROVED_TOTAL, String(cap), "현재 비교의 승인 한도를 확인해주세요.");
  const selectedConfig = live ? readChatConfig() : { model: "fixture", apiKey: "fixture-only", baseUrl: "https://example.invalid" };
  assert.ok(selectedConfig, "로컬 모델 설정이 없습니다.");
  const config = selectedConfig;
  if (live) {
    assert.equal(config.model, "gpt-6-luna", "이번 비교는 기존 Luna 모델만 사용합니다.");
    const endpoint = new URL(config.baseUrl);
    assert.ok(endpoint.protocol === "https:" && (endpoint.hostname === "mindlogic.ai" || endpoint.hostname.endsWith(".mindlogic.ai")));
  }
  const output = resolve("test-results", live ? "luna-role-ab-ed4a2b2" : "luna-role-ab-stub");
  mkdirSync(output, { recursive: true });
  // 실호출 재실행은 기존 실행 장부에서 거절한다.
  const meter = createRoleMeter(cap, resolve(output, "provider-ledger.jsonl"), live ? fetch : async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as WireRequest;
    if (body.tools && !body.messages.some(turn => turn.role === "tool")) {
      return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{
        id: "fixture-read", type: "function", function: { name: "query_learning_sources", arguments: "{}" },
      }] } }] });
    }
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "검증 대역의 응답이에요." } }] });
  });
  const caseLog = resolve(output, "cases.jsonl");
  writeFileSync(caseLog, "", { flag: "wx" });
  const fixture = await prepareFixtures();
  const results: CaseResult[] = [];
  const initialRequests = new Map<string, string>();
  let halted: string | undefined;
  function record(row: CaseResult, raw?: object) {
    results.push(row);
    appendFileSync(caseLog, JSON.stringify({ ...row, ...raw }) + "\n", { flush: true });
  }
  async function run(scenario: Case, arm: Arm) {
    const row = { id: scenario.id, group: scenario.group, arm };
    if (meter.remaining <= 0 || halted) {
      record({ ...row, status: "not-run", elapsedMs: null, error: halted ?? "PROVIDER_ATTEMPT_LIMIT" });
      return;
    }
    const f = fixture(scenario.fixture);
    const initial = JSON.stringify(f.state);
    const messages = scenario.messages.map(message => ({ ...message }));
    if (scenario.attach) {
      assert.equal(messages.at(-1)?.role, "user");
      messages[messages.length - 1].content += "\n\n첨부한 내 등록 목록: " + JSON.stringify(f.selection);
    }
    const session = createSourcePlanToolSession(owner, f.service, f.candidates, undefined, true);
    const trace: { stage: RoleAttemptMeta["stage"]; calls: ToolCall[]; content?: unknown }[] = [];
    let firstRequestHash: string | undefined;
    const chat = createChatService({
      config: () => config,
      fetch: async (url, init) => {
        const request = JSON.parse(String(init?.body)) as WireRequest;
        assert.equal(request.model, config.model);
        assert.equal(String(url), config.baseUrl + "/chat/completions/");
        if (!firstRequestHash) {
          firstRequestHash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
          const previous = initialRequests.get(scenario.id);
          if (previous && previous !== firstRequestHash) {
            halted = "PAIR_INPUT_MISMATCH";
            throw new ChatError(halted, 500, "두 경로의 초기 요청이 다릅니다.");
          }
          initialRequests.set(scenario.id, firstRequestHash);
        }
        const send = async (stage: RoleAttemptMeta["stage"], body: WireRequest) => {
          const response = await meter.request({ caseId: scenario.id, arm, stage }, url, { ...init, body: JSON.stringify(body) });
          const choice = await choiceOf(response);
          trace.push({ stage, calls: parseCalls(choice), content: choice?.message?.content });
          return { response, choice };
        };
        try {
          const first = await send(arm === "single" ? "single" : "intent", arm === "single" ? request :
            { ...request, messages: [{ ...request.messages[0], content: String(request.messages[0].content) + "\n" + intentGuide }, ...request.messages.slice(1)] });
          const draft = first.choice?.message?.content;
          const usedTools = request.messages.some(turn => turn.role === "tool");
          if (arm === "single" || !usedTools || first.choice?.finish_reason !== "stop" || parseCalls(first.choice).length ||
              first.choice.message?.function_call != null || typeof draft !== "string" || !draft.trim()) return first.response;

          // 설명은 서버 도구가 실제로 반환한 같은 문맥과 판단 메모만 받는다. 새 계획 계산이나 날짜 보정은 하지 않는다.
          const written = await send("explain", { model: request.model, stream: false, max_tokens: request.max_tokens,
            messages: [{ ...request.messages[0], content: String(request.messages[0].content) + "\n" + explanationGuide },
              ...request.messages.slice(1),
              { role: "assistant", content: "판단 역할의 초안(검증 결과보다 우선하지 않음): " + draft }] });
          if (parseCalls(written.choice).length || written.choice?.finish_reason === "tool_calls" || written.choice?.message?.function_call != null) {
            throw new ChatError("EXPLANATION_TOOL_DENIED", 502, "설명 단계에는 도구 권한이 없습니다.");
          }
          return written.response;
        } catch (error) {
          if (error instanceof RoleMeterLimitError) throw new ChatError(error.code, 429, "실험 호출 한도에 도달했습니다.");
          throw error;
        }
      },
    });
    const start = performance.now();
    let reply: Awaited<ReturnType<typeof chat.complete>> | undefined;
    let failure: ChatError | undefined;
    try { reply = await chat.complete(messages, session); }
    catch (error) { failure = error instanceof ChatError ? error : new ChatError("EXPERIMENT_ERROR", 500, "비교 실행이 실패했습니다."); }
    const elapsedMs = Math.round(performance.now() - start);
    if (failure && ["LLM_AUTH_FAILED", "LLM_CREDITS_REQUIRED"].includes(failure.code)) halted ??= failure.code;
    const toolResults = reply?.toolResults ?? failure?.details?.toolResults ?? [];
    const assessment = assessRoleCase({
      scenario, reply: reply?.message.content, error: failure?.code, toolResults, rawToolCalls: trace.flatMap(attempt => attempt.calls),
      proposals: f.proposals, beforeUnchanged: initial === JSON.stringify(f.state) && !f.forbiddenWrites.length,
      sourceId: f.selection.sourceId, versionId: f.selection.versionId, today,
    });
    record({ ...row, status: failure?.code === "PROVIDER_ATTEMPT_LIMIT" ? "not-run" : failure ? "error" : "complete",
      elapsedMs, error: failure?.code, assessment },
    { messages, firstRequestHash, trace, toolResults, proposals: f.proposals, reads: f.reads, reply: reply?.message.content, forbiddenWrites: f.forbiddenWrites });
  }

  const DateOriginal = Date;
  // 제공사 지연과 호출 장부는 Date.now()를 사용한다. 제품의 날짜 해석만 양쪽에서 같은 합성 오늘로 고정한다.
  globalThis.Date = new Proxy(DateOriginal, { construct(target, args, newTarget) {
    return Reflect.construct(target, args.length ? args : [clock().getTime()], newTarget);
  } });
  try {
    const queue = roleCases.map((scenario, index) => ({ scenario, index }));
    await Promise.all(Array.from({ length: live ? 2 : 1 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const { scenario, index } = next;
        const order: Arm[] = index % 2 === 0 ? ["single", "layered"] : ["layered", "single"];
        for (const arm of order) await run(scenario, arm);
        console.log(JSON.stringify({ case: scenario.id, pairsProcessed: results.length / 2, attempts: meter.attempts.length }));
      }
    }));
  } finally { globalThis.Date = DateOriginal; }
  const identitiesMatch = roleCases.every(scenario => results.filter(row => row.id === scenario.id).length === 2);
  assert.ok(identitiesMatch);
  const summary = { model: config.model, today, mode, ...summarize(results, meter.attempts), results };
  writeFileSync(resolve(output, "summary.json"), JSON.stringify(summary, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify({ mode, model: config.model, ...summarize(results, meter.attempts) }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main();
