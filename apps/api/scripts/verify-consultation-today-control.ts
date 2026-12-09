import assert from "node:assert/strict";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { createPostgresLearningPlanStudentDirectory } from "../src/db/learning-plan-student-directory.js";
import { seoulToday } from "../src/learning-plan/learning-plan.calendar.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import type { LearningPlanCandidate } from "../src/learning-plan/learning-plan.repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createChatService } from "../src/llm-chat/llm-chat.js";
import { prepareDialogueFixture, snapshotDialogue } from "./consultation-dialogue-fixtures.js";

const database = new URL(process.env.TEST_DATABASE_URL!);
assert.equal(database.hostname, "127.0.0.1");
assert.match(database.pathname, /^\/test_learning_plan_[a-f0-9]{32}$/);
assert.equal(database.href, process.env.DATABASE_URL);
const pool = new Pool({ connectionString: database.href });
if (process.env.CONSULTATION_DIALOGUE_REQUIRE_ALIGNED_CLOCK === "1") {
  const offset = process.env.CONSULTATION_DIALOGUE_CLOCK_OFFSET_SECONDS ?? "";
  assert.match(offset, /^-?\d+$/);
  const WallClock = Date;
  const now = () => WallClock.now() + Number(offset) * 1000;
  globalThis.Date = new Proxy(WallClock, {
    construct(target, args, newTarget) { return Reflect.construct(target, args.length ? args : [now()], newTarget); },
    get(target, name, receiver) { return name === "now" ? now : Reflect.get(target, name, receiver); },
  });
}
const today = seoulToday();
let modelFrames: Array<{ todayTime: { mode: "additional" | "total"; seconds: number } }
  | { availableSecondsPerDay: number; preserveToday: true } | { final: string }> = [];
let mockRequests = 0;
const app = buildApp({
  chatService: createChatService({ config: () => ({ apiKey: "fixture-only", model: "fixture-only", baseUrl: "https://example.invalid" }),
    fetch: async (_url, init) => {
      const frame = modelFrames.shift();
      assert.ok(frame, "정해진 대역 응답 외 호출은 허용하지 않습니다.");
      mockRequests++;
      const input = JSON.parse(String(init?.body));
      assert.equal(input.model, "fixture-only");
      const choice = "final" in frame ? { finish_reason: "stop", message: { content: frame.final } }
        : { finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "fixed-today-tool", type: "function", function: {
          name: "propose_rebalance_plan", arguments: JSON.stringify({ selectionMode: "keep", ...frame }),
        } }] } };
      return Response.json({ choices: [choice] });
    } }),
  learningPlanRepository: createPostgresLearningPlanRepository(pool),
  learningPlanStudentDirectory: createPostgresLearningPlanStudentDirectory(pool),
  learningSourceRepository: createPostgresLearningSourceRepository(pool),
});
const base = "/api/source-learning-plans";
let origin = "";
async function request(path: string, body?: unknown, method = body === undefined ? "GET" : "POST") {
  const response = await fetch(origin + path, { method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  return { status: response.status, body: await response.json() };
}

try {
  const row = (await pool.query("SELECT current_database() AS name, to_char(clock_timestamp() AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD') AS today")).rows[0];
  assert.equal(row.name, database.pathname.slice(1));
  assert.equal(row.today, today);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  origin = `http://127.0.0.1:${address.port}`;
  for (const [kind, mode, seconds, total] of [["T02", "additional", 1200, 1800], ["T03", "total", 300, 300]] as const) {
    const { bindingToken, studentId, studentIds } = await prepareDialogueFixture({ pool, request }, kind, kind, false, "native");
    const before = (await snapshotDialogue(pool, studentIds)).students[studentId];
    assert.equal(before.progress.count, 1);
    assert.equal(before.progress.rows[0].study_date, today);
    assert.equal(before.progress.rows[0].spent_seconds, 600);
    const current = await request(`${base}/current`, { bindingToken });
    assert.equal(current.status, 200);
    const proposed = await request(`${base}/proposals/rebalance`, { bindingToken, expectedBasis: current.body.basis, todayTime: { mode, seconds } });
    assert.equal(proposed.status, 200, proposed.body.code);
    assert.equal(proposed.body.kind, "proposed");
    const candidate = proposed.body.candidate;
    assert.equal(candidate.conditions.availableSecondsPerDay, 1200);
    assert.deepEqual(candidate.conditions.dateOverrides.find((entry: { date: string }) => entry.date === today), { date: today, totalSeconds: total });
    assert.deepEqual(candidate.progressSnapshot.dailyUsage, [{ studyDate: today, spentSeconds: 600 }]);
    if (mode === "total") assert.ok(candidate.assignments.every((entry: { date: string }) => entry.date !== today));
    const after = (await snapshotDialogue(pool, studentIds)).students[studentId];
    for (const name of ["plans", "versions", "items", "assignments", "progress", "completions", "feedback"] as const) assert.equal(after[name].hash, before[name].hash, name);
    assert.equal(after.proposals.count, before.proposals.count + 1);
    console.log(JSON.stringify({ mode, date: today, spentSeconds: 600, requestedSeconds: seconds, totalSeconds: total,
      remainingSeconds: Math.max(0, total - 600), usualSeconds: 1200, currentUnchanged: true, providerCalls: 0 }));

    const timeRequest = mode === "total" ? "오늘 한도는 오 분으로." : "지금부터 스무 분을 더 공부할 수 있겠어.";
    const requestQuote = "BFS에서 거리의 기준도 설명해줘.";
    const independent = "BFS에서는 가중치가 동일할 때 간선 수로 최단 거리를 구합니다.";
    const expectedIndependent = mode === "additional" ? independent : undefined;
    modelFrames = [{ todayTime: { mode, seconds } }, { final: mode === "total" ? "실제 기록까지 모두 5분으로 줄어들어요."
      : JSON.stringify({ independentAnswer: { timeRequest, request: requestQuote, content: independent } }) }];
    const messages = [{ role: "user", content: expectedIndependent ? `${timeRequest} ${requestQuote}` : timeRequest }];
    const response = await request(`${base}/messages`, { bindingToken, messages });
    assert.equal(response.status, 200, response.body.code);
    assert.equal(modelFrames.length, 0);
    assert.equal(response.body.stateChanged, false);
    assert.equal(response.body.proposalCards.length, 1);
    const summary = response.body.todayTimePresentation;
    assert.equal(summary.usualLimitPreserved, true);
    assert.equal(summary.spentSeconds, 600);
    assert.equal(summary.totalLimitSeconds, total);
    assert.equal(summary.availableSeconds, Math.max(0, total - 600));
    assert.equal(summary.assignedSeconds, candidate.assignments.filter((entry: { date: string }) => entry.date === today)
      .reduce((sum: number, entry: { durationSeconds: number }) => sum + entry.durationSeconds, 0));
    assert.match(summary.content, /아직 확정되지 않은/);
    assert.doesNotMatch(summary.content, /줄어들어요|BFS/);
    assert.equal(summary.independentAnswer, expectedIndependent);
    const chatAfter = (await snapshotDialogue(pool, studentIds)).students[studentId];
    for (const name of ["plans", "versions", "items", "assignments", "progress", "completions", "feedback"] as const) assert.equal(chatAfter[name].hash, before[name].hash, name);
    assert.equal(chatAfter.proposals.count, after.proposals.count + 1);
    const row = chatAfter.proposals.rows.find(row => row.id === response.body.proposalCards[0].proposal.proposalId);
    assert.equal(row?.status, "pending");
    console.log(JSON.stringify({ mode, structuredAnswer: !!expectedIndependent, actualSqlMatches: true, pending: true, providerCalls: 0 }));
  }
  const { bindingToken, studentId, studentIds } = await prepareDialogueFixture({ pool, request }, "Q06", "P01", false, "native");
  const exception = { date: "2026-12-10", totalSeconds: 780 };
  const initial = await request(`${base}/current`, { bindingToken });
  assert.equal(initial.status, 200);
  const setup = await request(`${base}/proposals/rebalance`, {
    bindingToken, expectedBasis: initial.body.basis, dateOverrideUpdates: [exception],
  });
  assert.equal(setup.status, 200, setup.body.code);
  assert.equal(setup.body.kind, "proposed");
  const confirm = (proposal: { proposalId: string; expectedBasis: unknown }) =>
    request(`${base}/proposals/${proposal.proposalId}/confirm`, { bindingToken, expectedBasis: proposal.expectedBasis });
  const setupConfirmation = await confirm(setup.body.proposal);
  assert.equal(setupConfirmation.status, 200, setupConfirmation.body.code);

  const expectedUsage = [{ studyDate: today, spentSeconds: 600 }];
  const beforeRead = await request(`${base}/current`, { bindingToken });
  assert.equal(beforeRead.status, 200);
  assert.equal(beforeRead.body.version.candidate.conditions.availableSecondsPerDay, 1200);
  assert.deepEqual(beforeRead.body.version.candidate.conditions.dateOverrides, [exception]);
  assert.deepEqual(beforeRead.body.dailyUsage, expectedUsage);
  const oldVersionId = beforeRead.body.basis.currentVersionId;
  const before = (await snapshotDialogue(pool, studentIds)).students[studentId];
  assert.equal(before.plans.rows[0].current_version_id, oldVersionId);
  assert.equal(before.progress.count, 2);
  assert.equal(before.completions.count, 1);
  assert.equal(before.feedback.count, 1);

  modelFrames = [{ availableSecondsPerDay: 1440, preserveToday: true },
    { final: "오늘은 20분을 유지하고 평소 한도만 24분으로 바꾸는 제안이에요." }];
  const reply = await request(`${base}/messages`, { bindingToken, messages: [
    { role: "user", content: "오늘 쓰는 시간은 그대로 두고 앞으로 평소 하루 한도를 24분으로 바꿔줘." },
  ] });
  assert.equal(reply.status, 200, reply.body.code);
  assert.equal(reply.body.stateChanged, false);
  assert.equal(reply.body.proposalCards.length, 1);
  assert.equal(modelFrames.length, 0);
  const { proposal } = reply.body.proposalCards[0];
  const pending = (await snapshotDialogue(pool, studentIds)).students[studentId];
  assert.equal(pending.proposals.count, before.proposals.count + 1);
  assert.equal(pending.proposals.rows.find(row => row.id === proposal.proposalId)?.status, "pending");
  const history = ["progress", "completions", "completionKeys", "feedback"] as const;
  for (const name of ["plans", "versions", "items", "assignments", ...history] as const)
    assert.equal(pending[name].hash, before[name].hash, name);

  const confirmed = await confirm(proposal);
  assert.equal(confirmed.status, 200, confirmed.body.code);
  assert.equal(confirmed.body.replayed, false);
  const versionId = confirmed.body.version.versionId;
  assert.notEqual(versionId, oldVersionId);
  const reread = await request(`${base}/current`, { bindingToken });
  assert.equal(reread.status, 200);
  assert.equal(reread.body.basis.currentVersionId, versionId);
  assert.equal(reread.body.basis.planRevision, beforeRead.body.basis.planRevision + 1);
  assert.deepEqual(reread.body.dailyUsage, expectedUsage);
  for (const field of ["progress", "completions"] as const)
    assert.deepEqual(reread.body[field], beforeRead.body[field], field);

  const saved = (await snapshotDialogue(pool, studentIds)).students[studentId];
  assert.equal(saved.plans.rows[0].current_version_id, versionId);
  assert.equal(saved.proposals.rows.find(row => row.id === proposal.proposalId)?.status, "confirmed");
  assert.equal(saved.versions.count, before.versions.count + 1);
  assert.deepEqual(saved.versions.rows.find(row => row.id === oldVersionId), before.versions.rows.find(row => row.id === oldVersionId));
  assert.deepEqual(saved.assignments.rows.filter(row => row.version_id === oldVersionId), before.assignments.rows.filter(row => row.version_id === oldVersionId));
  for (const name of history) assert.equal(saved[name].hash, before[name].hash, name);
  const stored = saved.versions.rows.find(row => row.id === versionId)?.candidate_json as LearningPlanCandidate | undefined;
  assert.ok(stored);
  for (const candidate of [stored, reread.body.version.candidate] as LearningPlanCandidate[]) {
    assert.equal(candidate.conditions.availableSecondsPerDay, 1440);
    const overrides = candidate.conditions.dateOverrides;
    assert.ok(Array.isArray(overrides));
    assert.equal(overrides.length, 2);
    assert.deepEqual(new Set(overrides), new Set([{ date: today, totalSeconds: 1200 }, exception]));
    assert.equal(candidate.normalizedDays.find(day => day.date === today)?.capacitySeconds, 1200);
    assert.equal(candidate.normalizedDays.find(day => day.date === "2026-12-09")?.capacitySeconds, 1440);
    assert.equal(candidate.normalizedDays.find(day => day.date === exception.date)?.capacitySeconds, 780);
    assert.deepEqual(candidate.progressSnapshot?.dailyUsage, expectedUsage);
  }
  assert.equal(saved.progress.rows.reduce((total, event) => {
    assert.equal(event.study_date, today);
    return total + Number(event.spent_seconds);
  }, 0), 600);
  assert.equal(mockRequests, 6);
  console.log(JSON.stringify({ caseId: "Q06", date: today, todaySeconds: 1200, usualSeconds: 1440, exceptionSeconds: 780,
    spentSeconds: 600, currentUnchangedBeforeConfirm: true, confirmed: true, actualSqlMatches: true, oldVersionPreserved: true,
    completionsPreserved: 1, feedbackPreserved: 1, providerCalls: 0 }));
} finally { await app.close(); await pool.end(); }
