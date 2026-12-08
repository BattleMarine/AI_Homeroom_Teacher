import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import Fastify from "fastify";
import { registerSourceLinkPrivacy } from "../src/learning-source/learning-source.privacy-http.js";
import { ChatError, createChatService, readChatConfig, registerChatRoutes } from "../src/llm-chat/llm-chat.js";
import { registerSourceAssistantRoutes } from "../src/llm-chat/source-assistant.routes.js";
import { createStudentBinding } from "../src/llm-chat/student-binding.js";
import { roleCases, type Case } from "./model-role-corpus.js";
import { assessRoleCase } from "./model-role-assess.js";
import { createRoleMeter, RoleMeterLimitError } from "./model-role-meter.js";
import { owner, prepareFixtures } from "./verify-model-roles.js";

const today = "2027-01-04";
const cap = 120;
const local = resolve("test-results");
type Score = ReturnType<typeof assessRoleCase>;
type AssessmentInput = Parameters<typeof assessRoleCase>[0];
type RawCall = AssessmentInput["rawToolCalls"][number];
type Recorded = Omit<AssessmentInput, "scenario" | "sourceId" | "versionId" | "today">;
type OldCase = Recorded & { id: string; arm: string; assessment: Score; messages: Case["messages"]; trace: { calls: RawCall[] }[] };
type Evaluation = { id: string; status: number | "not-run"; code?: string; assessment?: Score; elapsedMs?: number; proposals?: number; rawCalls?: string[] };

function readCases<T>(path: string): T[] {
  return readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line) as T);
}

function score(scenario: Case, selection: { sourceId: string; versionId: string }, recorded: Recorded) {
  return assessRoleCase({ scenario, sourceId: selection.sourceId, versionId: selection.versionId, today, ...recorded });
}

function originalCases() {
  const rows = readCases<OldCase>(resolve(local, "luna-role-ab-ed4a2b2", "cases.jsonl")).filter(row => row.arm === "single");
  assert.equal(rows.length, 32);
  assert.equal(roleCases.length, rows.length);
  return new Map(rows.map(row => [row.id, row]));
}

function scoreOriginal(scenario: Case, selection: { sourceId: string; versionId: string }, row: OldCase) {
  return score(scenario, selection, { reply: row.reply, error: row.error, toolResults: row.toolResults,
    rawToolCalls: row.trace.flatMap(step => step.calls), proposals: row.proposals, beforeUnchanged: row.assessment.checks.activeStateUnchanged });
}

async function run(mode: "offline" | "stub" | "live") {
  const open = await prepareFixtures();
  const original = originalCases();
  const offline = roleCases.map(scenario => {
    const row = original.get(scenario.id)!;
    return { id: scenario.id, original: row.assessment, rescored: scoreOriginal(scenario, open(scenario.fixture).selection, row) };
  });
  if (mode === "offline") {
    const priorPath = resolve(local, "luna-common-fixes-live", "cases.jsonl");
    const four = existsSync(priorPath) ? readCases<{ id: string; code?: string; status: number; unchanged: boolean; candidates: Recorded["proposals"]; assessment: Score; trace: RawCall[];
      body: { message?: { content: string }; toolResults?: Recorded["toolResults"] } }>(priorPath).map(row => {
      const scenario = roleCases.find(item => item.id === row.id)!;
      return { id: row.id, original: row.assessment, rescored: score(scenario, open(scenario.fixture).selection,
        { reply: row.body.message?.content, error: row.status === 200 ? undefined : row.code, toolResults: row.body.toolResults ?? [],
          rawToolCalls: row.trace, proposals: row.candidates, beforeUnchanged: row.unchanged }) };
    }) : [];
    const summary = { originalPassed: offline.filter(row => row.original.pass).length, rescoredPassed: offline.filter(row => row.rescored.pass).length, offline, four };
    writeFileSync(resolve(local, "luna-single-rescored.json"), JSON.stringify(summary, null, 2) + "\n", { flag: "wx" });
    console.log(JSON.stringify({ originalPassed: summary.originalPassed, rescoredPassed: summary.rescoredPassed,
      changed: offline.filter(row => row.original.pass !== row.rescored.pass).map(row => row.id), four: four.map(row => ({ id: row.id, pass: row.rescored.pass })) }));
    return;
  }

  const live = mode === "live";
  if (live) assert.equal(process.env.VERIFY_LUNA_SINGLE_LIMIT, String(cap), "승인된 단일 Luna 요청 한도를 확인해주세요.");
  const loadedConfig = live ? readChatConfig() : { model: "stub", apiKey: "stub-only", baseUrl: "https://example.invalid" };
  assert.ok(loadedConfig);
  const config = loadedConfig;
  if (live) {
    assert.equal(config.model, "gpt-6-luna");
    const endpoint = new URL(config.baseUrl);
    assert.ok(endpoint.protocol === "https:" && (endpoint.hostname === "mindlogic.ai" || endpoint.hostname.endsWith(".mindlogic.ai")));
  }
  const output = resolve(local, `luna-single-product-${mode}`);
  mkdirSync(output, { recursive: true });
  const log = resolve(output, "cases.jsonl");
  const meter = createRoleMeter(cap, resolve(output, "provider-ledger.jsonl"), live ? fetch : async () => Response.json({
    choices: [{ finish_reason: "stop", message: { content: "로컬 연결 확인용입니다." } }],
  }));
  writeFileSync(log, "", { flag: "wx" });

  const results = new Map<string, Evaluation>();
  const pending = [...roleCases];
  let haltReason: string | undefined;
  const DateOriginal = Date;
  const fixedTime = Date.parse(today + "T12:00:00+09:00");
  globalThis.Date = new Proxy(DateOriginal, { construct(target, args, newTarget) {
    return Reflect.construct(target, args.length ? args : [fixedTime], newTarget);
  } });
  function record(row: Evaluation, evidence?: object) {
    assert.ok(!results.has(row.id));
    results.set(row.id, row);
    appendFileSync(log, JSON.stringify({ ...row, ...evidence }) + "\n", { flush: true });
    console.log(JSON.stringify({ id: row.id, status: row.status, pass: row.assessment?.pass, failures: row.assessment?.failures, requests: meter.attempts.length }));
  }
  async function compare(scenario: Case) {
    const { id } = scenario;
    if (haltReason || !meter.remaining) return record({ id, status: "not-run", code: haltReason ?? "PROVIDER_ATTEMPT_LIMIT" });
    const f = open(scenario.fixture);
    const initial = JSON.stringify(f.state);
    const messages = structuredClone(scenario.messages);
    if (scenario.attach) messages.at(-1)!.content += "\n\n첨부한 내 등록 목록: " + JSON.stringify(f.selection);
    assert.deepEqual(messages, original.get(id)!.messages);
    const trace: RawCall[] = [];
    const chat = createChatService({ config: () => config, fetch: async (url, init) => {
      assert.equal(JSON.parse(String(init?.body)).model, config.model);
      assert.equal(String(url), config.baseUrl + "/chat/completions/");
      let response: Response;
      try { response = await meter.request({ caseId: id, arm: "single", stage: "single" }, url, init); }
      catch (error) {
        if (error instanceof RoleMeterLimitError) throw new ChatError(error.code, 429, "검증용 호출 한도에 도달했습니다.");
        throw error;
      }
      if (response.ok) {
        const packet = await response.clone().json().catch(() => null);
        for (const raw of packet?.choices?.[0]?.message?.tool_calls ?? []) {
          let args: unknown;
          try { args = JSON.parse(raw.function.arguments); } catch { args = { invalidJson: true }; }
          trace.push({ name: raw.function.name, args });
        }
      }
      return response;
    } });
    const binding = createStudentBinding();
    const directory = { async assertStudentExists(studentId: string) { assert.equal(studentId, owner); }, async listStudentTargets() { return []; } };
    const app = Fastify({ ajv: { customOptions: { removeAdditional: false } } });
    registerSourceLinkPrivacy(app);
    registerChatRoutes(app, chat, { binding, directory });
    registerSourceAssistantRoutes(app, { binding, directory, chat, service: f.service, candidates: f.candidates });
    try {
      const issued = await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: owner } });
      assert.equal(issued.statusCode, 200);
      const bindingToken = issued.json().bindingToken;
      const start = performance.now();
      const response = await app.inject({ method: "POST", url: "/api/source-learning-plans/messages", payload: { bindingToken, messages, localReminder: true } });
      const body = response.json();
      const elapsedMs = Math.round(performance.now() - start);
      if (["LLM_AUTH_FAILED", "LLM_CREDITS_REQUIRED"].includes(body.code)) haltReason = body.code;
      const unchanged = initial === JSON.stringify(f.state) && f.forbiddenWrites.length === 0;
      const assessment = score(scenario, f.selection, { reply: body.message?.content, error: response.statusCode === 200 ? undefined : body.code ?? `HTTP_${response.statusCode}`,
        toolResults: body.toolResults ?? [], rawToolCalls: trace, proposals: f.proposals, beforeUnchanged: unchanged });
      record({ id, status: response.statusCode, code: body.code, elapsedMs, assessment, proposals: f.proposals.length, rawCalls: trace.map(call => call.name) },
        { messages, trace, body, candidates: f.proposals, unchanged, reads: f.reads, forbiddenWrites: f.forbiddenWrites });
    } finally { await app.close(); }
  }
  try {
    await Promise.all(Array.from({ length: live ? 2 : 1 }, async () => {
      for (let scenario = pending.shift(); scenario; scenario = pending.shift()) await compare(scenario);
    }));
  } finally { globalThis.Date = DateOriginal; }
  const pairs = offline.map(old => {
    const current = results.get(old.id)!;
    return { ...current, baselinePassed: old.rescored.pass,
      comparison: current.status === "not-run" ? "not-run" : old.rescored.pass === current.assessment?.pass ? "same" : old.rescored.pass ? "regression" : "recovered" };
  });
  const summary = { model: config.model, today, cap, attempts: meter.attempts, cases: pairs };
  writeFileSync(resolve(output, "summary.json"), JSON.stringify(summary, null, 2) + "\n", { flag: "wx" });
  console.log(JSON.stringify({ requests: meter.attempts.length, passed: pairs.filter(row => row.assessment?.pass).length,
    regressions: pairs.filter(row => row.comparison === "regression").map(row => row.id), recovered: pairs.filter(row => row.comparison === "recovered").map(row => row.id) }));
}

const mode = process.argv[2];
assert.ok(mode === "offline" || mode === "stub" || mode === "live");
await run(mode);
