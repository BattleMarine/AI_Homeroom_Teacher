import assert from "node:assert/strict";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { createPostgresLearningPlanStudentDirectory } from "../src/db/learning-plan-student-directory.js";
import { seoulToday } from "../src/learning-plan/learning-plan.calendar.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createChatService } from "../src/llm-chat/llm-chat.js";
import { prepareDialogueFixture, snapshotDialogue } from "./consultation-dialogue-fixtures.js";

const database = new URL(process.env.TEST_DATABASE_URL!);
assert.equal(database.hostname, "127.0.0.1");
assert.match(database.pathname, /^\/test_learning_plan_[a-f0-9]{32}$/);
assert.equal(database.href, process.env.DATABASE_URL);
const pool = new Pool({ connectionString: database.href });
const today = seoulToday();
const app = buildApp({
  chatService: createChatService({ config: () => undefined, fetch: async () => assert.fail("고정 대조에서는 제공사를 호출하지 않습니다.") }),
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
    const { bindingToken, studentId, studentIds } = await prepareDialogueFixture({ pool, request }, kind);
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
  }
} finally { await app.close(); await pool.end(); }
