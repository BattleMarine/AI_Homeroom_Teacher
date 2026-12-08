import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildApp } from "../src/app.js";
import { learningPlanSourceHash } from "../src/learning-plan/learning-plan.sources.js";
import type { LearningPlanRepository, LearningPlanSaveProposalInput } from "../src/learning-plan/learning-plan.repository.js";
import type { LearningSourceRepository } from "../src/learning-source/learning-source.types.js";
import { ChatError, createChatService, readChatConfig, type ChatMessage } from "../src/llm-chat/llm-chat.js";
import { createMetadataSourceFixture } from "../test/helpers/canonical-source-fixture.js";
import { createRoleMeter, RoleMeterLimitError } from "./model-role-meter.js";

const phase = process.argv[2];
assert.ok(phase === "before" || phase === "after" || phase === "after-fix");
assert.equal(process.env.VERIFY_CONSULTATION_LUNA_BUDGET, "40");
const configured = readChatConfig();
assert.ok(configured?.model === "gpt-6-luna");
const config = configured;
const endpoint = new URL(config.baseUrl);
assert.ok(endpoint.protocol === "https:" && (endpoint.hostname === "mindlogic.ai" || endpoint.hostname.endsWith(".mindlogic.ai")));

const output = resolve("test-results", `plan-consultation-${phase}`);
const consumed = phase === "after-fix" ? ["before", "after"].reduce((sum, earlier) => {
  const lines = readFileSync(resolve("test-results", `plan-consultation-${earlier}`, "provider-ledger.jsonl"), "utf8");
  return sum + lines.trim().split("\n").filter(line => JSON.parse(line).event === "reserved").length;
}, 0) : 0;
assert.ok(consumed < 40);
mkdirSync(output, { recursive: true });
const meter = createRoleMeter(phase === "before" ? 16 : phase === "after" ? 24 : 40 - consumed, resolve(output, "provider-ledger.jsonl"));
const log = resolve(output, "turns.jsonl");
writeFileSync(log, "", { flag: "wx" });

const student = "consultation-synthetic-student";
const sourceId = "73000000-0000-4000-8000-000000000001", versionId = "73000000-0000-4000-8000-000000000002";
const selection = { kind: "user", sourceId, versionId } as const;
const origin = { providerId: null, providerName: null, externalId: null };
const source = createMetadataSourceFixture({ ownerStudentId: student, sourceId, versionId, title: "합성 그래프 강의 목록", subjectCode: "정보", source: origin,
  items: [1800, 600, 1800, 1200].map((durationSeconds, index) => ({ itemId: `74000000-0000-4000-8000-00000000000${index + 1}`,
    sequence: index + 1, title: `합성 강의 ${index + 1}`, durationSeconds, source: origin })) });
const reads = { basis: 0, plan: 0, source: 0, collection: 0 };
const proposals: LearningPlanSaveProposalInput[] = [];
const sources: LearningSourceRepository = {
  async register() { assert.fail("등록 권한 없음"); },
  async listOwned({ studentId }) { reads.collection++; return studentId === student ? [structuredClone(source)] : []; },
  async getOwnedVersion(input) {
    reads.source++;
    return input.studentId === student && input.sourceId === sourceId && input.versionId === versionId ? structuredClone(source) : undefined;
  },
};
const repository: LearningPlanRepository = {
  async readBasis(input) {
    reads.basis++;
    assert.equal(input.studentId, student);
    assert.equal(input.selections.length, 0);
    assert.ok(input.sourceSelections?.every(ref => ref.kind === "user" && ref.sourceId === sourceId && ref.versionId === versionId));
    const snapshots = input.sourceSelections?.length ? [structuredClone(source)] : [];
    return { plan: null, version: null, catalogSnapshot: [], sourceSnapshots: snapshots, progress: [], completions: [], historicalItems: [], dailyUsage: [],
      basis: { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, catalogHash: learningPlanSourceHash(snapshots, []) } };
  },
  async readPlan() { reads.plan++; return undefined; },
  async saveProposal(input) {
    proposals.push(structuredClone(input));
    return { proposalId: `synthetic-proposal-${proposals.length}`, targetPlanId: "synthetic-plan", studentId: student,
      expectedBasis: input.expectedBasis, createdAt: "2026-12-08T03:00:00Z", expiresAt: "2026-12-08T03:30:00Z" };
  },
  async confirmProposal() { assert.fail("확정 권한 없음"); },
  async recordProgress() { assert.fail("진도 쓰기 권한 없음"); },
  async recordCompletion() { assert.fail("피드백 쓰기 권한 없음"); },
};

const fixture = ["하루 20분씩 들으면 며칠 걸려?", "주말은 쉬고 하루 최대 한 강의만", "그 기준이면 며칠?", "15일 뒤인 23일까지", "그렇게 계획을 짜줘"];
const history: ChatMessage[] = [];
let context: unknown;
let step = 0;
let raw: unknown[] = [];
const DateOriginal = Date;
globalThis.Date = new Proxy(DateOriginal, { construct(target, args, newTarget) {
  return Reflect.construct(target, args.length ? args : [DateOriginal.parse("2026-12-08T12:00:00+09:00")], newTarget);
} });
const chatService = createChatService({ config: () => config, fetch: async (url, init) => {
  assert.equal(JSON.parse(String(init?.body)).model, config.model);
  assert.equal(String(url), config.baseUrl + "/chat/completions/");
  let response: Response;
  try { response = await meter.request({ caseId: `turn-${step}`, arm: "single", stage: "single" }, url, init); }
  catch (error) {
    if (error instanceof RoleMeterLimitError) throw new ChatError(error.code, 429, "검증 한도에 도달했습니다.");
    throw error;
  }
  if (response.ok) {
    const data = await response.clone().json().catch(() => null);
    raw.push(data?.choices?.[0]);
  }
  return response;
} });
const app = buildApp({ chatService, learningPlanRepository: repository, learningSourceRepository: sources, learningPlanStudentDirectory: {
  async listStudentTargets() { return []; }, async assertStudentExists(studentId) { assert.equal(studentId, student); },
} });
const turns: object[] = [];
const checks: { step: number; field: string; pass: boolean }[] = [];
try {
  const issued = await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: student } });
  assert.equal(issued.statusCode, 200);
  const bindingToken = issued.json().bindingToken;
  for (const utterance of fixture) {
    step++;
    if (!meter.remaining) break;
    raw = [];
    const startReads = { ...reads }, before = proposals.length;
    history.push({ role: "user", content: phase === "before" ? utterance + "\n\n첨부한 내 등록 목록: " + JSON.stringify(selection) : utterance });
    const response = await app.inject({ method: "POST", url: "/api/source-learning-plans/messages", payload: {
      bindingToken, messages: history, ...(phase !== "before" ? { consultation: { selection, ...(context ? { token: context } : {}) } } : {}),
    } });
    const body = response.json();
    const record = { step, utterance, status: response.statusCode, body, raw, proposals: proposals.slice(before),
      reads: Object.fromEntries(Object.entries(reads).map(([key, count]) => [key, count - startReads[key as keyof typeof reads]])) };
    turns.push(record);
    if (phase !== "before") {
      const check = (field: string, pass: boolean) => checks.push({ step, field, pass });
      check("http-success", response.statusCode === 200);
      check("no-current-plan-mutation", body.stateChanged === false);
      check("no-repeat-source-or-current-plan-read", record.reads.source === 0 && record.reads.collection === 0 && record.reads.plan === 0);
      check("proposal-count", record.proposals.length === (step === 5 ? 1 : 0));
      check("no-unneeded-question", !body.consultation?.question &&
        !body.toolResults?.some((tool: { kind: string }) => tool.kind === "needs-clarification"));
      if (step === 1 || step === 3) {
        const estimate = body.consultation?.estimate;
        check("estimate-uses-engine-and-actual-duration", record.reads.basis === 1 && estimate?.totalDurationSeconds === 5400);
        check("expected-completion-and-days", estimate?.completionDate === (step === 1 ? "2026-12-12" : "2026-12-15") &&
          estimate?.studyDayCount === (step === 1 ? 5 : 6) && estimate?.calendarDayCount === (step === 1 ? 5 : 8));
      }
      if (step === 2) {
        const conditions = body.consultation?.adopted;
        check("rest-and-distinct-cap-adopted", conditions?.maxItemsPerDay === 1 && JSON.stringify(conditions?.restWeekdays) === "[6,7]");
      }
      if (step === 4) check("seoul-relative-date", body.consultation?.dateBasis?.baseDate === "2026-12-08" &&
        body.consultation?.dateBasis?.deadlineDate === "2026-12-23");
      if (step === 5) {
        const candidate = record.proposals[0]?.candidate;
        const conditions = candidate?.conditions;
        check("all-four-conditions-preserved", conditions?.deadlineDate === "2026-12-23" && conditions?.availableSecondsPerDay === 1200 &&
          JSON.stringify(conditions?.restWeekdays) === "[6,7]" && conditions?.maxItemsPerDay === 1);
        const days = new Map<string, { items: Set<string>; seconds: number }>();
        for (const row of candidate?.assignments ?? []) {
          const day = days.get(row.date) ?? { items: new Set<string>(), seconds: 0 };
          day.items.add(row.itemKey);
          day.seconds += row.durationSeconds;
          days.set(row.date, day);
        }
        check("saved-candidate-covers-all-content-within-constraints", !!candidate &&
          candidate.assignments.reduce((total, row) => total + row.durationSeconds, 0) === 5400 &&
          [...days].every(([date, day]) => date >= "2026-12-08" && date <= "2026-12-23" &&
            ![0, 6].includes(new Date(date + "T00:00:00Z").getUTCDay()) && day.items.size <= 1 && day.seconds <= 1200));
      }
    }
    appendFileSync(log, JSON.stringify(record) + "\n", { flush: true });
    console.log(JSON.stringify({ step, status: response.statusCode, code: body.code, tools: body.toolResults?.map((tool: { tool: string; kind: string; code?: string }) => [tool.tool, tool.kind, tool.code]),
      requests: meter.attempts.length, proposals: proposals.length }));
    if (["LLM_AUTH_FAILED", "LLM_CREDITS_REQUIRED", "PROVIDER_ATTEMPT_LIMIT", "LLM_RATE_LIMITED"].includes(body.code)) break;
    context = body.consultation?.token;
    // 실패 턴에도 사용자 발화를 보존하고 같은 사례를 재호출하지 않는다.
    history.push({ role: "assistant", content: body.message?.content ?? body.message ?? "상담 응답을 받지 못했습니다." });
  }
  writeFileSync(resolve(output, "summary.json"), JSON.stringify({ phase, model: config.model, calls: meter.attempts.length, turns, proposals, checks }, null, 2) + "\n", { flag: "wx" });
  if (phase !== "before") {
    const failures = checks.filter(check => !check.pass);
    console.log(JSON.stringify({ executedTurns: turns.length, totalTurns: fixture.length, failures }));
    if (failures.length || turns.length !== fixture.length) process.exitCode = 1;
  }
} finally { await app.close(); globalThis.Date = DateOriginal; }
