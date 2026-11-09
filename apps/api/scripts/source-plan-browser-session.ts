import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { openLearningPlanTestPool, prepareCurrentApiBuild, startLearningPlanHttpServer, type LearningPlanHttpServer } from "../test/helpers/learning-plan-http-harness.js";
import { createSourcePlanStudent, cleanupSourcePlanStudents, readOriginalRows, checkSourcePlan } from "../test/helpers/source-plan-fixture.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";
import { checkMixedPlan } from "../test/helpers/mixed-plan-check.js";

// 출력은 브라우저 검사 부모만 소비한다. 주소/결속/학생/원문은 공개 보고서로 복사하지 않는다.
const pool = await openLearningPlanTestPool(), students: string[] = [];
if (process.argv.includes("--audit-only")) {
  const own = (await pool.query("SELECT count(*)::int AS n FROM students WHERE id LIKE $1", ["source-plan-test-%"])).rows[0].n;
  console.log(JSON.stringify({ ownFixtureStudents: own })); await pool.end(); process.exit(0);
}
let api: LearningPlanHttpServer | undefined, vite: ChildProcess | undefined, cleaned = false;
const original = await readOriginalRows(pool);
const lines = createInterface({ input: process.stdin });
let inputClosed = false;
lines.once("close", () => { inputClosed = true; });
const watchdog = setTimeout(() => { lines.close(); process.stdin.destroy(); }, 180000); watchdog.unref();
process.stdout.on("error", () => { lines.close(); process.stdin.destroy(); });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => { lines.close(); process.stdin.destroy(); });
try {
  await prepareCurrentApiBuild();
  assert.equal(inputClosed, false, "부모 검증 프로세스가 준비 중 종료됐습니다.");
  process.stdout.write(JSON.stringify({ phase: "api-built" }) + "\n");
  for (let i = 0; i < 2; i++) students.push(await createSourcePlanStudent(pool));
  api = await startLearningPlanHttpServer();
  const frontendPort = await freePort();
  const origin = `http://127.0.0.1:${frontendPort}`;
  const frontendStartedAt = Date.now();
  vite = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "--host", "127.0.0.1", "--port", String(frontendPort), "--strictPort"], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)), env: { ...process.env, API_PROXY_TARGET: api.origin }, stdio: "ignore", windowsHide: true,
  });
  let launched = true; vite.on("error", () => { launched = false; });
  let ready = false;
  while (Date.now() - frontendStartedAt < 10_000) {
    assert.ok(launched && vite.exitCode === null);
    try { if ((await fetch(origin, { signal: AbortSignal.timeout(500) })).ok) { ready = true; break; } } catch { /* 자체 프론트 준비 */ }
    await delay(100);
  }
  assert.ok(ready);
  process.stdout.write(JSON.stringify({ ready: true, origin, students, apiStartupMs: api.startupMs, frontendStartupMs: Date.now() - frontendStartedAt }) + "\n");
  for await (const line of lines) {
    watchdog.refresh();
    const { id, command, input } = JSON.parse(line);
    try {
      const studentId = students[input?.student ?? 0]; assert.ok(studentId);
      let result: unknown;
      if (command === "audit") {
        const state = await readLearningPlanStateAudit(pool, studentId);
        const sources = (await pool.query("SELECT count(*)::int AS n FROM learning_sources WHERE owner_student_id=$1", [studentId])).rows[0].n;
        result = { digest: createHash("sha256").update(JSON.stringify(state)).digest("hex"), sources, counts: Object.fromEntries(Object.entries(state).map(([key, rows]) => [key, rows.length])) };
      } else if (command === "read" || command === "check" || command === "checkMixed") {
        const binding = await api.request<{ bindingToken: string }>("/api/llm-chat/bind", { studentId });
        const plan = await api.request<Parameters<typeof checkSourcePlan>[2]>("/api/source-learning-plans/current", { bindingToken: binding.bindingToken });
        result = command === "read" ? plan : command === "checkMixed" ? await checkMixedPlan(pool, studentId, plan) : await checkSourcePlan(pool, studentId, plan);
      } else if (command === "restart") {
        const previous = api.pid, port = Number(new URL(api.origin).port);
        await api.stop(); api = await startLearningPlanHttpServer({ port });
        result = { actualProcessRestart: previous !== api.pid };
      } else if (command === "stats") result = await api.request("/api/llm-chat/runtime-stats");
      else if (command === "close") { process.stdout.write(JSON.stringify({ id, result: { closing: true } }) + "\n"); break; }
      else throw new Error("지원하지 않는 검증 명령");
      process.stdout.write(JSON.stringify({ id, result }) + "\n");
    } catch { process.stdout.write(JSON.stringify({ id, error: "검증 명령 실패" }) + "\n"); }
  }
} catch { process.stdout.write(JSON.stringify({ fatal: true }) + "\n"); process.exitCode = 1; }
finally {
  clearTimeout(watchdog);
  lines.close();
  try {
    if (vite && vite.exitCode === null) {
      const processToStop = vite;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("자체 프론트 종료 확인 실패")), 5000);
        processToStop.once("exit", () => { clearTimeout(timer); resolve(); }); processToStop.kill();
      });
    }
    await api?.stop(); await cleanupSourcePlanStudents(pool, students); assert.deepEqual(await readOriginalRows(pool), original); cleaned = true;
  } catch { process.exitCode = 1; }
  await pool.end(); process.stdout.write(JSON.stringify({ closed: true, fixtureCleaned: cleaned }) + "\n");
}
async function freePort() {
  const probe = createServer(); await new Promise<void>((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
  const address = probe.address(); assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve())); return address.port;
}
