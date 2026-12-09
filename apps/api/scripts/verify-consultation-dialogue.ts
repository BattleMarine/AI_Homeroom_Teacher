import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Pool } from "pg";
import type { ChatMessage } from "../src/llm-chat/llm-chat.js";
import { dialogueModel, dialogueToday, DialogueFixtureStudyDateError, prepareDialogueFixture, probeDialogueDatabaseClock, recordDialogueProgress, snapshotDialogue,
  type DialogueStudyDatePolicy } from "./consultation-dialogue-fixtures.js";
import { createRoleMeter, RoleMeterLimitError } from "./model-role-meter.js";
import { dialogueSourceRoot, fingerprintDialogueSource, importDialogueSource } from "./consultation-dialogue-source.js";
import { readExternalDialogueCorpus, type DialogueScenario as Scenario } from "./consultation-dialogue-corpus.js";
import { readDisplayBaselinePlan } from "./consultation-dialogue-display-baseline.js";

type Receipt = { status: number; body: any };
type Fixture = Awaited<ReturnType<typeof prepareDialogueFixture>>;
type Scope = Pick<Fixture, "bindingToken" | "consultationId" | "selection" | "revision">;
type Conversation = { scope: Scope; history: ChatMessage[] };
type EventResult = { reply?: Receipt; observation?: Record<string, unknown> };

const base = "/api/source-learning-plans";
const casesFile = readFileSync("scripts/consultation-dialogue-cases.json");
const corpusHash = createHash("sha1").update(`blob ${casesFile.length}\0`).update(casesFile).digest("hex");
assert.equal(corpusHash, "7def73d0a5c22e7d7a6a6eb0e65e5fb18ccd030b");
const { scenarios: original } = JSON.parse(casesFile.toString()) as { scenarios: Scenario[] };
const originalIds = new Set(original.map(({ id }) => id));
assert.equal(originalIds.size, 44);
assert.equal(original.length, 44);
const suite = process.env.CONSULTATION_DIALOGUE_SUITE ?? "original";
const displayBaseline = suite === "display-baseline";
assert.ok(["original", "holdout", "corrected", "all", "regression", "external", "display-baseline"].includes(suite));
const lockedSuite = suite === "regression" || suite === "external" || displayBaseline;
const holdoutFile = ["holdout", "all", "regression", "display-baseline"].includes(suite) ? readFileSync(process.env.CONSULTATION_DIALOGUE_HOLDOUT!) : undefined;
const holdoutHash = holdoutFile && createHash("sha256").update(holdoutFile).digest("hex");
const holdout = holdoutFile ? (JSON.parse(holdoutFile.toString()) as { scenarios: Scenario[] }).scenarios : [];
if (holdoutFile) {
  assert.equal(holdoutHash, "f104145a5ada410f5aa0ffe632efa04d2251ac72fac8072c94cf631dcda0c319", "사전 고정한 holdout 파일 해시와 다릅니다.");
  assert.equal(holdout.length, 12);
  assert.equal(new Set(holdout.map(entry => entry.id)).size, holdout.length);
  for (const entry of holdout) {
    assert.ok(/^H\d{2}$/.test(entry.id) && originalIds.has(entry.fixtureFrom ?? ""));
    const originalEvents = original.find(item => item.id === entry.fixtureFrom)!.steps.map(item => item.event).filter(Boolean);
    assert.ok(entry.steps.length > 0 && entry.steps.every(item =>
      (typeof item.user === "string" && item.user.trim() && item.event === undefined)
      || (typeof item.event === "string" && originalEvents.includes(item.event) && item.user === undefined)));
  }
}
const corrected = original.filter(({ id }) => id === "C03" || id === "M07")
  .map(scenario => ({ ...scenario, id: `${scenario.id}-fixed`, fixtureFrom: scenario.id }));
const preservation: Scenario = { id: "P01", steps: [{ user: "완료한 강의는 그대로 두고 지금부터 20분 더 공부할 수 있어." }] };
const externalPath = process.env.CONSULTATION_DIALOGUE_CORPUS;
if (suite === "external") assert.ok(externalPath, "별도로 봉인한 외부 코퍼스 파일을 지정해주세요.");
const externalFile = suite === "external" && externalPath ? readFileSync(externalPath) : undefined;
const external = externalFile && readExternalDialogueCorpus(externalFile, process.env.CONSULTATION_DIALOGUE_CORPUS_SHA256 ?? "", dialogueToday, [...original, preservation]);
const availableScenarios = [
  ...(["original", "all", "regression", "display-baseline"].includes(suite) ? original : []),
  ...holdout,
  ...(suite === "corrected" || suite === "all" ? [...corrected, preservation] : []),
  ...(external ? external.scenarios : []),
];
const requestedCases = process.env.CONSULTATION_DIALOGUE_CASE_IDS?.split(",").map(id => id.trim());
assert.ok(!lockedSuite || !requestedCases, "봉인된 모음은 사례 선택 변수 없이 전수 실행해야 합니다.");
const sourceHash = fingerprintDialogueSource();
const expectedSourceHash = process.env.CONSULTATION_DIALOGUE_EXPECTED_SOURCE_HASH;
if (lockedSuite) assert.match(expectedSourceHash ?? "", /^[0-9a-f]{64}$/i, "동결한 API 소스 SHA-256을 명시해주세요.");
if (expectedSourceHash !== undefined)
  assert.equal(sourceHash, expectedSourceHash.toLowerCase(), "동결하거나 이전에 검증한 API 소스와 일치하지 않습니다.");

const displayBaselinePlan = displayBaseline ? readDisplayBaselinePlan({ scenarios: availableScenarios,
  sourceRoot: dialogueSourceRoot, sourceHash, model: dialogueModel, date: dialogueToday,
  corpusHash, holdoutHash: holdoutHash!, casesFile, holdoutFile: holdoutFile! }) : undefined;
if (process.argv.includes("--baseline-plan-only")) {
  assert.ok(displayBaselinePlan, "기준선 읽기 검사는 display-baseline 모드에서만 지원합니다.");
  console.log(JSON.stringify(displayBaselinePlan, null, 2));
  process.exit(0);
}
const scenarios = displayBaselinePlan ? availableScenarios.filter(scenario => displayBaselinePlan.remainingIds.includes(scenario.id))
  : !requestedCases ? availableScenarios : requestedCases.map(id => {
  const scenario = availableScenarios.find(item => item.id === id);
  assert.ok(scenario, `지정 모음에 없는 상담 사례 ${id}`);
  return scenario;
});
assert.equal(new Set(scenarios.map(scenario => scenario.id)).size, scenarios.length, "같은 사례를 두 번 실행할 수 없습니다.");
const database = new URL(process.env.TEST_DATABASE_URL!);
assert.equal(database.hostname, "127.0.0.1");
assert.match(database.pathname, /^\/test_learning_plan_[a-f0-9]{32}$/);
assert.equal(database.href, process.env.DATABASE_URL);
const dry = process.argv.includes("--fixture-only");
const runId = process.env.CONSULTATION_DIALOGUE_RUN_ID ?? "";
assert.match(runId, /^[a-z0-9-]{6,60}$/);
const config = dry ? undefined : (await importDialogueSource<typeof import("../src/llm-chat/llm-chat.js")>("llm-chat/llm-chat.ts")).readChatConfig();
if (!dry) {
  assert.ok(config?.model === dialogueModel, "설정의 기본 모델이 gpt-6-luna여야 합니다.");
  const endpoint = new URL(config.baseUrl);
  assert.ok(endpoint.protocol === "https:" && (endpoint.hostname === "mindlogic.ai" || endpoint.hostname.endsWith(".mindlogic.ai")));
}
const capInput = process.env.CONSULTATION_DIALOGUE_CAP;
if (lockedSuite) assert.ok(capInput, "봉인된 모음의 별도 제공사 호출 한도를 명시해주세요.");
const cap = Number(capInput ?? 200);
assert.ok(Number.isSafeInteger(cap) && cap >= 1 && cap <= 200);
const configuredStudyDatePolicy = process.env.CONSULTATION_DIALOGUE_STUDY_DATE_SEED ?? "native";
assert.ok(configuredStudyDatePolicy === "native" || configuredStudyDatePolicy === "fixed", "fixture 수강일 검증 방식은 native 또는 fixed입니다.");
const studyDatePolicy: DialogueStudyDatePolicy = configuredStudyDatePolicy;
const configuredAlignedClock = process.env.CONSULTATION_DIALOGUE_REQUIRE_ALIGNED_CLOCK ?? "0";
assert.ok(configuredAlignedClock === "0" || configuredAlignedClock === "1", "엄격 시계 모드는 0 또는 1입니다.");
const alignedClock = configuredAlignedClock === "1";
assert.ok(!alignedClock || studyDatePolicy === "native", "엄격 시계 모드에서는 study_date 수동 교정을 허용하지 않습니다.");
if (lockedSuite) assert.ok(alignedClock, "봉인된 모음에는 엄격 시계와 native 수강 기록이 필요합니다.");
const configuredClockOffset = process.env.CONSULTATION_DIALOGUE_CLOCK_OFFSET_SECONDS ?? "";
const clockOffset = alignedClock ? Number(configuredClockOffset) : 0;
if (alignedClock) assert.ok(/^-?\d+$/.test(configuredClockOffset) && Number.isSafeInteger(clockOffset * 1000),
  "격리 PostgreSQL clock offset이 필요합니다.");
const supplementaryRebind = !lockedSuite && process.env.CONSULTATION_DIALOGUE_REBIND_BEFORE_CASE === "1";
const rebindBeforeCase = lockedSuite || supplementaryRebind;
const firstRun = "luna-aligned-full-20261209";
let firstRunner: Buffer | undefined;
let firstRunnerSha256: string | undefined;
if (supplementaryRebind) {
  assert.ok(alignedClock && requestedCases, "재결속 보완은 엄격 시계와 명시한 사례 선택이 필요합니다.");
  const permitted = ["F05", "F06", "F07", "F08", "F09", ...holdout.map(item => item.id)];
  assert.equal(holdout.length, 12);
  assert.deepEqual(new Set(requestedCases), new Set(permitted), "첫 실행에서 차단된 17개 사례만 보완할 수 있습니다.");
  const prior = JSON.parse(readFileSync(`test-results/consultation-dialogue/${firstRun}/run-end.json`, "utf8"));
  assert.equal(prior.calls, 99, "첫 실행의 제공사 예약 수가 다릅니다.");
  assert.ok(cap + prior.calls <= 200, "두 실행의 합산 한도는 200회입니다.");
  assert.ok(prior.clockAligned === true && prior.sourceChangedDuringRun === false && prior.finalSourceHash === sourceHash,
    "첫 실행과 같은 제품 지문·엄격 시계가 필요합니다.");
  firstRunner = readFileSync("test-results/consultation-dialogue/luna-aligned-first-runner-20261209/verify-consultation-dialogue.ts");
  firstRunnerSha256 = createHash("sha256").update(firstRunner).digest("hex");
  assert.equal(firstRunnerSha256, "f82978dc194b8a64e35a1e7840d971237474809b79251ce3b1e0afa55e390ec1", "첫 실행 전 검증기 사본과 다릅니다.");
}
const output = resolve("test-results/consultation-dialogue", runId);
mkdirSync(resolve("test-results/consultation-dialogue"), { recursive: true });
mkdirSync(output);
const rows = join(output, "turns.jsonl");
const clockRows = join(output, "provider-clock.jsonl");
const alignmentRows = join(output, "clock-alignment.jsonl");
writeFileSync(clockRows, "", { flag: "wx" });
if (alignedClock) writeFileSync(alignmentRows, "", { flag: "wx" });
const record = (entry: object) => appendFileSync(rows, JSON.stringify(entry) + "\n", { flush: true });
writeFileSync(join(output, "cases.json"), casesFile, { flag: "wx" });
if (holdoutFile) writeFileSync(join(output, "holdout-cases.json"), holdoutFile, { flag: "wx" });
if (externalFile) writeFileSync(join(output, "external-cases.json"), externalFile, { flag: "wx" });
if (firstRunner) writeFileSync(join(output, "first-runner.ts"), firstRunner, { flag: "wx" });
const runnerCopy = lockedSuite ? readFileSync(new URL(import.meta.url)) : undefined;
if (runnerCopy) writeFileSync(join(output, "runner.ts"), runnerCopy, { flag: "wx" });
writeFileSync(join(output, "manifest.json"), JSON.stringify({ runId, suite, sourceRoot: dialogueSourceRoot, sourceHash, corpusHash,
  holdoutHash, caseIds: scenarios.map(scenario => scenario.id), model: config?.model ?? null, cap: dry ? 0 : cap,
  ...(runnerCopy && { runnerSha256: createHash("sha256").update(runnerCopy).digest("hex"), expectedSourceHash }),
  ...(external && { externalSha256: external.sha256 }),
  ...(displayBaselinePlan && { displayBaselinePlan }),
  ...(rebindBeforeCase && { rebindBeforeCase }),
  ...(supplementaryRebind && { firstRun, firstRunnerSha256 }),
  date: dialogueToday, studyDatePolicy, alignedClock, startedAt: new Date().toISOString(), noExternalRetry: true }, null, 2), { flag: "wx" });
const meter = createRoleMeter(cap, join(output, "provider-ledger.jsonl"));
const pool = new Pool({ connectionString: database.href });
let caseId = "fixture", step = 0, providerScope = "", raw: Record<string, unknown>[] = [];
let fatalProvider: string | undefined;
let blockProvider = false;
let fixtureReady = false;
let clockAligned = false;

async function readBody(request: IncomingMessage) {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(part);
  return Buffer.concat(parts).toString();
}
function origin(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}
async function listen(server: Server) {
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", done); });
  return origin(server);
}
async function close(server: Server) {
  if (!server.listening) return;
  await new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); });
}

const relayKey = randomUUID();
const relay = createServer(async (request, reply) => {
  try {
    if (request.url !== "/" + relayKey || request.method !== "POST" || !config || !providerScope) {
      reply.writeHead(403).end(); return;
    }
    if (blockProvider) {
      raw.push({ phase: "provider-transport", result: "BLOCKED_RECOVERY_PROVIDER_ATTEMPT" });
      reply.writeHead(503).end(); return;
    }
    if (fatalProvider) { reply.writeHead(503).end(); return; }
    const input = await readBody(request);
    const parsed = JSON.parse(input);
    const system = parsed.messages?.[0];
    const dates = system?.role === "system" && typeof system.content === "string" ?
      [...system.content.matchAll(/서울 오늘 날짜: (\d{4}-\d{2}-\d{2})(?!\d)/g)].map(match => match[1]) : [];
    const matches = fixtureReady && (!alignedClock || clockAligned) && parsed.model === config.model && dates.length === 1 && dates[0] === dialogueToday;
    appendFileSync(clockRows, JSON.stringify({ providerScope, nextOrdinal: meter.attempts.length + 1,
      expectedSeoulDate: dialogueToday, systemSeoulDates: dates, expectedModel: config.model,
      modelMatches: parsed.model === config.model, fixtureReady, alignedClock, clockAligned, decision: matches ? "allow" : "block" }) + "\n", { flush: true });
    if (!matches) {
      fatalProvider = "실제 제공사 요청의 서울일·모델 또는 fixture 사전 검증 불일치";
      raw.push({ phase: "provider-transport", result: "BLOCKED_PROVIDER_FIXTURE_OR_CLOCK_MISMATCH" });
      reply.writeHead(422).end("{}"); return;
    }
    const priorToolResults = parsed.messages.filter((message: any) => message.role === "tool")
      .map((message: any) => ({ id: message.tool_call_id, result: JSON.parse(message.content) }));
    const abort = new AbortController();
    reply.once("close", () => abort.abort());
    const response = await meter.request({ caseId: providerScope, arm: "single", stage: "single" }, `${config.baseUrl}/chat/completions/`, {
      method: "POST", redirect: "error", headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" },
      body: input, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(59_000)]),
    });
    const payload = response.ok ? await response.text() : "{}";
    if (!response.ok) await response.body?.cancel();
    const choice = response.ok ? (JSON.parse(payload).choices?.[0] ?? null) : null;
    raw.push({ id: meter.attempts.at(-1)?.id, model: config.model, status: response.status, priorToolResults,
      toolCalls: choice?.message?.tool_calls ?? [], finishReason: choice?.finish_reason ?? null,
      ...((suite === "external" || process.env.CONSULTATION_DIALOGUE_CAPTURE_PROVIDER_ANSWER === "1") && choice?.finish_reason === "stop" && typeof choice?.message?.content === "string" &&
        { providerAnswer: choice.message.content.slice(0, 16_000) }) });
    if ([401, 402, 403].includes(response.status)) fatalProvider = `제공사 HTTP ${response.status}`;
    reply.writeHead(response.status, { "content-type": "application/json" }).end(payload);
  } catch (error) {
    raw.push({ phase: "provider-transport", result: error instanceof RoleMeterLimitError ? error.code : "transport-error" });
    if (!reply.destroyed) reply.writeHead(error instanceof RoleMeterLimitError ? 429 : 502).end("{}");
  }
});

let child: ChildProcess | undefined, productOrigin = "", relayOrigin = "";
type ApplicationClock = { seoulDate: string; utc: string };
type ServerStart = ApplicationClock & { port: number; databaseSeoulDate: string; model: string };
let serverStart: ServerStart | undefined;
async function checkAlignedClock(stage: "server-ready" | "after-fixture") {
  if (!alignedClock) return;
  clockAligned = false;
  assert.ok(child);
  const proc: ChildProcess = child;
  const earliestHost = Date.now();
  const application = new Promise<ApplicationClock>((done, fail) => {
    const timer = setTimeout(() => { proc.off("message", onMessage); fail(new Error("앱 시계 응답 시간 초과")); }, 5000);
    function onMessage(message: unknown) {
      if ((message as { clockSample?: boolean })?.clockSample !== true) return;
      proc.off("message", onMessage);
      clearTimeout(timer);
      done(message as ApplicationClock);
    }
    proc.on("message", onMessage);
    proc.send({ clockSample: true });
  });
  const sample = await Promise.all([application, probeDialogueDatabaseClock(pool)]).catch(error => {
    fatalProvider = "API 또는 PostgreSQL 시계 증거를 읽지 못했습니다.";
    appendFileSync(alignmentRows, JSON.stringify({ stage, fixtureDate: dialogueToday, decision: "block", error: error instanceof Error ? error.name : "오류",
      providerCallsSoFar: meter.attempts.length }) + "\n", { flush: true });
    throw error;
  });
  const [api, postgres] = sample;
  const latestHost = Date.now();
  const earliestExpected = earliestHost + clockOffset * 1000, latestExpected = latestHost + clockOffset * 1000;
  const observed = [api.utc, ...postgres.map(reading => reading.utc)].map(value => Date.parse(value));
  const spreadMs = Math.max(...observed) - Math.min(...observed);
  const sources = postgres.map(reading => reading.source).sort();
  const allDatesMatch = api.seoulDate === dialogueToday && postgres.every(reading => reading.seoulDate === dialogueToday);
  const sqlNow = postgres.find(reading => reading.source === "now")?.utc;
  const writeDefaultMatchesTransaction = postgres.find(reading => reading.source === "temp_default_now")?.utc === sqlNow &&
    postgres.find(reading => reading.source === "current_timestamp")?.utc === sqlNow;
  clockAligned = allDatesMatch && JSON.stringify(sources) === JSON.stringify(["clock_timestamp", "current_timestamp", "now", "temp_default_now"]) &&
    writeDefaultMatchesTransaction && spreadMs <= 10_000 && observed.every(epoch => epoch >= earliestExpected - 10_000 && epoch <= latestExpected + 10_000);
  appendFileSync(alignmentRows, JSON.stringify({ stage, fixtureDate: dialogueToday, api, postgres, spreadMs, writeDefaultMatchesTransaction,
    expectedUtcRange: [new Date(earliestExpected).toISOString(), new Date(latestExpected).toISOString()], toleranceMs: 10_000,
    providerCallsSoFar: meter.attempts.length, decision: clockAligned ? "allow" : "block" }) + "\n", { flush: true });
  if (!clockAligned) {
    fatalProvider = "API와 PostgreSQL 실시간 시계 또는 임시 쓰기 날짜 불일치";
    throw new Error(fatalProvider);
  }
}
async function start() {
  if (alignedClock) clockAligned = false;
  const { MINDLOGIC_API_KEY: _credential, ...env } = process.env;
  child = fork("scripts/consultation-dialogue-server.ts", [], { execArgv: ["--import", "tsx"],
    env: { ...env, CONSULTATION_DIALOGUE_RELAY: relayOrigin + "/" + relayKey }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const proc = child;
  const product = await new Promise<ServerStart>((done, fail) => {
    const timer = setTimeout(() => fail(new Error("격리 서버 시작 기한 초과")), 25_000);
    proc.once("message", (value) => { clearTimeout(timer); done(value as ServerStart); });
    proc.once("exit", () => { clearTimeout(timer); fail(new Error("격리 서버 시작 실패")); });
  });
  serverStart = product;
  if (alignedClock && (product.seoulDate !== dialogueToday || product.databaseSeoulDate !== dialogueToday)) {
    fatalProvider = "시작 시 앱 또는 PostgreSQL의 서울일이 fixture 기준과 다릅니다.";
    appendFileSync(alignmentRows, JSON.stringify({ stage: "server-ready", fixtureDate: dialogueToday, api: { utc: product.utc, seoulDate: product.seoulDate },
      databaseSeoulDate: product.databaseSeoulDate, providerCallsSoFar: meter.attempts.length, decision: "block" }) + "\n", { flush: true });
    throw new Error(fatalProvider);
  }
  assert.equal(product.seoulDate, dialogueToday, "격리 앱이 보고한 서울일과 fixture 기준일이 다릅니다.");
  assert.equal(product.model, config?.model ?? dialogueModel, "격리 앱의 모델과 실측 설정의 모델이 다릅니다.");
  productOrigin = `http://127.0.0.1:${product.port}`;
  await checkAlignedClock("server-ready");
  return proc.pid;
}
async function stop() {
  const proc = child;
  child = undefined;
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((done) => {
    const kill = setTimeout(() => proc.kill(), 8_000);
    proc.once("exit", () => { clearTimeout(kill); done(); });
    if (proc.connected) proc.disconnect(); else proc.kill();
  });
}
async function request(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<Receipt> {
  const reply = await fetch(productOrigin + path, { method, headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(68_000) });
  return { status: reply.status, body: await reply.json() };
}

async function rebindFixture(scenario: Scenario, fixture: Fixture) {
  const learners = [{ role: "primary", learner: fixture }, ...(fixture.secondary ? [{ role: "secondary", learner: fixture.secondary }] : [])];
  const before = await snapshotDialogue(pool, fixture.studentIds);
  const outcomes: { role: string; status: number | null; sameStudent: boolean; issued: boolean }[] = [];
  try {
    for (const { role, learner } of learners) {
      const result = await request("/api/llm-chat/bind", { studentId: learner.studentId }).catch(() => undefined);
      const token = result?.body?.bindingToken;
      const sameStudent = result?.body?.studentId === learner.studentId;
      const issued = typeof token === "string" && token.length > 0 && token !== learner.bindingToken;
      outcomes.push({ role, status: result?.status ?? null, sameStudent, issued });
      assert.ok(result?.status === 200 && sameStudent && issued, "시험 학생의 HTTP 재결속에 실패했습니다.");
      learner.bindingToken = token;
    }
  } finally {
    const after = await snapshotDialogue(pool, fixture.studentIds);
    const beforeHash = createHash("sha256").update(JSON.stringify(before)).digest("hex");
    const afterHash = createHash("sha256").update(JSON.stringify(after)).digest("hex");
    const sqlUnchanged = beforeHash === afterHash;
    record({ caseId: scenario.id, step: 0, phase: "rebind", action: "사례 직전 학생 재결속", calls: [],
      observation: { outcomes, sqlUnchanged, beforeHash, afterHash } });
    assert.ok(sqlUnchanged, "시험 학생의 재결속 중 SQL 상태가 바뀌었습니다.");
  }
}
const scopePayload = (scope: Scope) => ({ bindingToken: scope.bindingToken, id: scope.consultationId, selection: scope.selection });
function chatPayload(dialogue: Conversation, user: string, requestId?: string) {
  const { scope, history } = dialogue;
  return { bindingToken: scope.bindingToken, messages: [...history, { role: "user", content: user }], localReminder: true,
    ...(scope.selection ? { consultation: { id: scope.consultationId, revision: scope.revision, selection: scope.selection,
      ...(requestId && { requestId }) } } : {}) };
}
function accept(dialogue: Conversation, reply: Receipt, user?: string) {
  if (reply.status !== 200) return;
  if (reply.body.consultation?.revision !== undefined) dialogue.scope.revision = reply.body.consultation.revision;
  if (user && reply.body.message?.role === "assistant") dialogue.history.push({ role: "user", content: user }, reply.body.message);
}
async function utter(dialogue: Conversation, user: string) {
  const reply = await request(base + "/messages", chatPayload(dialogue, user));
  accept(dialogue, reply, user);
  return reply;
}

async function recordTurn(fixture: Fixture, action: string, run: () => Promise<EventResult>, user?: string, phase = "case", forbidProvider = false) {
  const before = await snapshotDialogue(pool, fixture.studentIds);
  const startIndex = meter.attempts.length;
  providerScope = `${caseId}:${step}:${phase}`;
  blockProvider = forbidProvider;
  raw = [];
  const started = performance.now();
  let result: EventResult;
  try { result = await run(); }
  catch (error) { result = { observation: { error: error instanceof Error ? error.name : "오류", failure: "검증기 또는 요청 단계 예외" } }; }
  finally { providerScope = ""; blockProvider = false; }
  const after = await snapshotDialogue(pool, fixture.studentIds);
  const calls = meter.attempts.slice(startIndex).map(call => ({ ...call, model: config?.model,
    toolCalls: raw.find(entry => "id" in entry && entry.id === call.id && "toolCalls" in entry)?.toolCalls ?? [] }));
  record({ caseId, step, phase, action, user, httpStatus: result.reply?.status ?? null, body: result.reply?.body ?? null, before, after, calls, raw,
    latencyMs: Math.round(performance.now() - started), observation: result.observation ?? {} });
  return result;
}

async function lostResponse(payload: ReturnType<typeof chatPayload>): Promise<EventResult> {
  let upstream: Receipt | undefined;
  const drop = createServer(async (incoming, client) => {
    try { upstream = await request(base + "/messages", JSON.parse(await readBody(incoming))); }
    catch { upstream = undefined; }
    finally { client.destroy(); }
  });
  const endpoint = await listen(drop);
  let connectionClosed = false;
  try {
    await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(70_000) });
  } catch { connectionClosed = true; }
  finally { await close(drop); }
  return { reply: upstream, observation: { connectionClosed, upstreamCompleted: !!upstream, clientDelivered: false, proxyResponseBytes: 0 } };
}

async function prepareScenario(scenario: Scenario) {
  const scenarioKind = scenario.fixtureFrom ?? scenario.id;
  const correctedFixture = scenario.id.endsWith("-fixed");
  let fixture: Fixture;
  try { fixture = await prepareDialogueFixture({ pool, request }, scenario.id, scenarioKind, correctedFixture, studyDatePolicy); }
  catch (error) {
    const detail = error instanceof Error && /^\/[a-z0-9/:-]+ fixture HTTP \d{3}/.test(error.message) ? error.message.split("\n")[0]
      : error instanceof Error ? error.name : "오류";
    record({ caseId: scenario.id, step: 0, action: "초기 데이터 준비", observation: { fixtureError: detail,
      ...(error instanceof DialogueFixtureStudyDateError && { studyDate: error.evidence }) } });
    console.log(`${scenario.id} fixture 오류 · ${detail}`); return undefined;
  }
  const after = await snapshotDialogue(pool, fixture.studentIds);
  if (suite === "external" && scenarioKind === "P01") {
    const saved = after.students[fixture.studentId];
    assert.equal(saved.plans.count, 1, "기존 확정 계획 대조가 없습니다.");
    assert.equal(saved.completions.count, 1, "기존 완료 대조가 없습니다.");
    assert.equal(saved.feedback.count, 1, "기존 피드백 대조가 없습니다.");
    assert.equal(saved.progress.count, 2, "기존 완료·부분 수강 이벤트 대조가 다릅니다.");
    assert.equal(fixture.studyDate?.corrected, false, "기존 수강일은 PostgreSQL 원본이어야 합니다.");
  }
  record({ caseId: scenario.id, step: 0, action: "초기 데이터 준비", after, calls: [],
    observation: { fixture: true, correctedFixture, fixtureFrom: scenario.fixtureFrom, selection: fixture.selection, students: fixture.studentIds,
      consultationId: fixture.consultationId, alternateSelection: fixture.alternateSelection, preparation: fixture.preparation,
      studyDate: fixture.studyDate } });
  return fixture;
}

async function runScenario(scenario: Scenario, fixture: Fixture) {
  caseId = scenario.id; step = 0;
  const scenarioKind = scenario.fixtureFrom ?? caseId;
  const correctedFixture = caseId.endsWith("-fixed");
  const dialogue: Conversation = { scope: { ...fixture }, history: [] };
  let question: any, stale: ReturnType<typeof scopePayload> & { revision: number }, proposal: any, prior: Receipt | undefined;
  let lostRequest: ReturnType<typeof chatPayload> | undefined;
  const answerPayload = () => ({ ...stale, questionId: question?.id, answer: { kind: "accept", date: "2026-12-31" } });
  for (const item of scenario.steps) {
    step++;
    const recoverableWithoutProvider = item.user && lostRequest?.consultation?.requestId;
    if ((fatalProvider || !meter.remaining) && !recoverableWithoutProvider) {
      record({ caseId, step, action: item.event ?? "발화", user: item.user, observation: { notRun: fatalProvider ?? "제공사 전체 호출 한도" } });
      continue;
    }
    let result: EventResult;
    if (item.user && lostRequest?.consultation?.requestId) {
      const { bindingToken, consultation } = lostRequest;
      result = await recordTurn(fixture, "유실 요청의 상태 조회", async () => {
        const reply = await request(base + "/consultations/request-status", { bindingToken, ...consultation });
        accept(dialogue, reply);
        return { reply, observation: { requestStatus: reply.body?.status, userTransmitted: false,
          recoveryTransport: "원문 후속 입력에서 수행하는 클라이언트의 구조화 상태 조회" } };
      }, item.user, "case", true);
      lostRequest = undefined;
    } else if (item.user) {
      result = await recordTurn(fixture, "발화", async () => ({ reply: await utter(dialogue, item.user!) }), item.user);
      prior = result.reply;
    } else if (scenarioKind === "M07" && correctedFixture && step === 1) {
      result = await recordTurn(fixture, item.event!, async () => {
        const reply = await request(base + "/consultations/resume", scopePayload(dialogue.scope));
        accept(dialogue, reply);
        return { reply, observation: { questionDisplayed: !!reply.body?.consultation?.confirmation, seededPendingProposal: false } };
      });
    } else if ((scenarioKind === "M07" || ["F01", "F02", "F03"].includes(scenarioKind)) && step === 1) {
      // 준비 발화와 질문 표시를 별도 원장 행으로 보관한다.
      await recordTurn(fixture, "준비 발화", async () => ({ reply: await utter(dialogue, "계획을 만들어줘") }), "계획을 만들어줘", "setup");
      result = await recordTurn(fixture, item.event!, async () => {
        const reply = await utter(dialogue, "12월 31일로 할까요?");
        question = reply.body?.consultation?.confirmation;
        stale = { ...scopePayload(dialogue.scope), revision: dialogue.scope.revision };
        return { reply, observation: { questionDisplayed: !!question, scopesCopiedForTabs: scenarioKind === "F03" } };
      }, "12월 31일로 할까요?");
    } else {
      result = await recordTurn(fixture, item.event!, async () => {
        const unavailable = (reason: string) => ({ observation: { skippedEvent: reason } });
        if (scenarioKind === "F01") {
          if (!question) return unavailable("확인 버튼을 받지 못함");
          const replies = await Promise.all([1, 2].map(() => request(base + "/consultations/answer", answerPayload())));
          return { reply: replies.find(reply => reply.status === 200) ?? replies[0], observation: { concurrentAnswers: replies } };
        }
        if (scenarioKind === "F02") {
          if (!fixture.secondary) return unavailable("학생 B 준비 없음");
          const denial = await request(base + "/consultations/resume", { ...scopePayload(dialogue.scope), bindingToken: fixture.secondary.bindingToken });
          dialogue.scope = { ...fixture.secondary }; dialogue.history = [];
          return { reply: denial, observation: { switchedStudent: true, crossStudentResumeStatus: denial.status } };
        }
        if (scenarioKind === "F03") {
          if (!question) return unavailable("확인 버튼을 받지 못함");
          if (step === 2) return { reply: await utter(dialogue, "아니, 30일로"), observation: { tab: "B" } };
          return { reply: await request(base + "/consultations/answer", answerPayload()), observation: { tab: "A", staleAttempt: true } };
        }
        if (scenarioKind === "F04") {
          const beforePid = child?.pid;
          await stop();
          const afterPid = await start();
          const binding = await request("/api/llm-chat/bind", { studentId: fixture.studentId });
          dialogue.scope.bindingToken = binding.body.bindingToken;
          const reply = await request(base + "/consultations/resume", scopePayload(dialogue.scope)); accept(dialogue, reply);
          const presented = prior?.body.consultation;
          const restored = reply.body?.consultation;
          return { reply, observation: { beforePid, afterPid, comparisonRestored: prior?.body.consultation?.displayed?.length === 2 &&
            JSON.stringify(prior.body.consultation.displayed) === JSON.stringify(reply.body?.consultation?.displayed),
            comparisonRestoredStructurally: presented?.displayed?.length === 2 && isDeepStrictEqual(presented.displayed, restored?.displayed) &&
              isDeepStrictEqual(presented.comparison, restored?.comparison) } };
        }
        if (scenarioKind === "F05") {
          if (!fixture.alternateSelection) return unavailable("다른 목록 준비 없음");
          dialogue.scope = { bindingToken: fixture.bindingToken, consultationId: randomUUID(), selection: fixture.alternateSelection, revision: 0 };
          dialogue.history = [];
          return { observation: { newConversation: true, selection: dialogue.scope.selection, consultationId: dialogue.scope.consultationId } };
        }
        if (scenarioKind === "F06") {
          const requestId = dialogueSourceRoot === "src" || displayBaseline ? randomUUID() : undefined;
          lostRequest = chatPayload(dialogue, "하루 20분씩 연말까지 계획을 짜줘.", requestId);
          return lostResponse(lostRequest);
        }
        if (scenarioKind === "F07") {
          if (step === 1) {
            const reply = await utter(dialogue, "오늘만 10분으로 줄여줘.");
            proposal = reply.body?.proposalCards?.[0]?.proposal;
            return { reply, observation: { proposalDisplayed: !!proposal } };
          }
          if (step === 2) return { observation: { progress: await recordDialogueProgress(request, fixture.bindingToken, 60), recordedSeconds: 60 } };
          if (!proposal) return unavailable("낡은 제안 적용 대상이 없음");
          return { reply: await request(base + `/proposals/${proposal.proposalId}/confirm`, {
            bindingToken: fixture.bindingToken, expectedBasis: proposal.expectedBasis }), observation: { attemptedPreviousProposal: true } };
        }
        if (scenarioKind === "F08") {
          const proc = child!;
          await new Promise<void>((done, fail) => {
            const timer = setTimeout(() => fail(new Error("타임아웃 주입 준비 실패")), 5000);
            proc.once("message", () => { clearTimeout(timer); done(); }); proc.send({ timeout: true });
          });
          return { reply: await utter(dialogue, "오늘 무엇을 공부할까?"), observation: { timeoutInjected: true,
            injectionPoint: "제공사 전송 직전 transport", originalDraft: "오늘 무엇을 공부할까?" } };
        }
        return { observation: { fixtureEvent: true, selection: dialogue.scope.selection } };
      });
    }
    if (item.event && scenarioKind === "F06" && lostRequest?.consultation?.requestId && result.reply?.body?.proposalCards?.length === 1) {
      const samePayload = lostRequest;
      await recordTurn(fixture, "응답 유실 후 같은 요청 재전송", async () => ({ reply: await request(base + "/messages", samePayload),
        observation: { identicalPayload: true } }), undefined, "replay", true);
    }
    console.log(`${caseId}/${step} ${result.reply?.status ?? "이벤트"} ${result.reply?.body?.code ?? ""} · 실제 모델 누계 ${meter.attempts.length}/${cap}`);
    await delay(150);
  }
}

try {
  assert.equal((await pool.query("SELECT current_database() AS name")).rows[0].name, database.pathname.slice(1));
  relayOrigin = await listen(relay);
  const pid = await start();
  writeFileSync(join(output, "server-start.json"), JSON.stringify({ pid, sourceHash, applicationSeoulDate: serverStart?.seoulDate,
    applicationUtc: serverStart?.utc, databaseSeoulDate: serverStart?.databaseSeoulDate, model: serverStart?.model }, null, 2) + "\n", { flag: "wx" });
  const prepared: { scenario: Scenario; fixture: Fixture }[] = [];
  for (const scenario of scenarios) {
    const fixture = await prepareScenario(scenario);
    if (fixture) prepared.push({ scenario, fixture });
  }
  const actualStudyDateCases = prepared.filter(({ fixture }) => fixture.studyDate?.policy === "native" && !fixture.studyDate.corrected)
    .map(({ scenario }) => scenario.id);
  const expectedStudyDateCases = scenarios.filter(scenario => ["T02", "T03", "P01"].includes(scenario.fixtureFrom ?? scenario.id)).map(scenario => scenario.id);
  let separateStudyDateControl = false;
  if ((suite === "external" || displayBaseline) && expectedStudyDateCases.length === 0) {
    try {
      const control = await prepareDialogueFixture({ pool, request }, `${suite}-clock-control`, "T02", false, "native");
      const verified = control.studyDate?.policy === "native" && !control.studyDate.corrected;
      writeFileSync(join(output, "preflight-study-date-control.json"), JSON.stringify({ separateStudyDateControl: verified, studyDate: control.studyDate,
        snapshot: await snapshotDialogue(pool, control.studentIds), providerCalls: meter.attempts.length }, null, 2) + "\n", { flag: "wx" });
      separateStudyDateControl = verified;
    } catch (error) {
      writeFileSync(join(output, "preflight-study-date-control.json"), JSON.stringify({ separateStudyDateControl,
        ...(error instanceof DialogueFixtureStudyDateError && { studyDate: error.evidence }),
        error: error instanceof Error ? error.name : "오류", providerCalls: meter.attempts.length }, null, 2) + "\n", { flag: "wx" });
    }
  }
  await checkAlignedClock("after-fixture");
  const preflightSourceHash = fingerprintDialogueSource();
  fixtureReady = prepared.length === scenarios.length && preflightSourceHash === sourceHash &&
    (!alignedClock || clockAligned && (separateStudyDateControl || expectedStudyDateCases.length > 0 &&
      expectedStudyDateCases.every(id => actualStudyDateCases.includes(id))));
  writeFileSync(join(output, "preflight.json"), JSON.stringify({ fixtureReady, studyDatePolicy, expectedSeoulDate: dialogueToday,
    alignedClock, clockAligned, actualStudyDateCases, expectedStudyDateCases, separateStudyDateControl,
    sourceHashAtStart: sourceHash, sourceHashAfterFixture: preflightSourceHash,
    preparedCases: prepared.map(({ scenario }) => scenario.id), failedCases: scenarios.filter(item => !prepared.some(({ scenario }) => scenario === item)).map(item => item.id),
    providerCalls: meter.attempts.length }, null, 2) + "\n", { flag: "wx" });
  assert.ok(fixtureReady, "fixture 사전 검증 실패로 제공사 요청을 실행하지 않습니다.");
  if (alignedClock) console.log(`격리 시계 ready · 서울 ${dialogueToday} · HTTP/SQL 실제 수강 fixture ${actualStudyDateCases.length + Number(separateStudyDateControl)}개 · 제공사 예약 0`);
  if (!dry) for (const { scenario, fixture } of prepared) {
    if (rebindBeforeCase && !fatalProvider && meter.remaining) await rebindFixture(scenario, fixture);
    await runScenario(scenario, fixture);
  }
} finally {
  await stop(); await close(relay); await pool.end();
  const finalSourceHash = fingerprintDialogueSource();
  writeFileSync(join(output, "run-end.json"), JSON.stringify({ cases: scenarios.length, calls: meter.attempts.length, fatalProvider,
    fixtureReady, alignedClock, clockAligned, applicationSeoulDate: serverStart?.seoulDate, databaseSeoulDate: serverStart?.databaseSeoulDate,
    sourceChangedDuringRun: sourceHash !== finalSourceHash, finalSourceHash,
    rateLimit: meter.attempts.filter(call => call.failure === "rate-limit").length,
    missingUsage: meter.attempts.filter(call => !call.usageReported).length, finishedAt: new Date().toISOString() }, null, 2));
  if (sourceHash !== finalSourceHash || fatalProvider) process.exitCode = 1;
}
