import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "../src/app.js";
import { createPostgresCourseCatalogRepository } from "../src/course-catalog/course-catalog.postgres-repository.js";
import { createPostgresLearningPlanStudentDirectory } from "../src/db/learning-plan-student-directory.js";
import { seoulToday } from "../src/learning-plan/learning-plan.calendar.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createChatService } from "../src/llm-chat/llm-chat.js";
import { openLearningPlanTestPool } from "../test/helpers/learning-plan-http-harness.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";
import { cleanupSourcePlanStudents, createSourcePlanStudent, readOriginalRows } from "../test/helpers/source-plan-fixture.js";

const browserNode = process.env.VERIFY_PANEL_NODE;
assert.ok(browserNode && process.env.EXTENSION_TEST_PLAYWRIGHT && process.env.EXTENSION_TEST_BROWSER, "격리 Chrome 실행 변수가 필요합니다.");
const root = fileURLToPath(new URL("../../../", import.meta.url));
const cache = resolve(root, "extension/node_modules/.cache");
const pool = await openLearningPlanTestPool();
const students: string[] = [];
const answer = "방문한 정점을 표시하면 같은 정점을 반복 방문하지 않고 탐색을 끝낼 수 있어요.";
const resultText = "오늘 총 공부시간 30분 변경안을 준비했어요. 확인 전에는 적용되지 않아요.";
const question = "그래프 순회에서 방문 표시를 왜 하나요?";
const adjustment = "오늘은 30분만 할게. 오늘 총 공부시간만 30분으로 바꾸는 제안을 보여줘.";
const seen: string[] = [];
const stop = (content: string) => Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
const chat = createChatService({
  config: () => ({ model: "fixture-only", apiKey: "fixture-only", baseUrl: "https://example.invalid" }),
  fetch: async (_url, init) => {
    const body = String(init?.body);
    assert.ok(students.every(id => !body.includes(id)) && !body.includes("bindingToken"));
    const messages: Array<{ role: string; content: string }> = JSON.parse(body).messages;
    const last = messages.at(-1);
    if (last?.role === "tool") {
      const result = JSON.parse(last.content);
      assert.equal(result.kind, "proposed");
      seen.push("제안 설명");
      return stop(resultText);
    }
    if (last?.content === question) {
      seen.push("이해 질문");
      return stop(answer);
    }
    assert.equal(last?.content, adjustment);
    seen.push("오늘 시간 제안");
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{
      id: "screen-comparison", type: "function", function: { name: "propose_rebalance_plan",
        arguments: JSON.stringify({ selectionMode: "keep", todayTime: { mode: "total", seconds: 1800 } }) },
    }] } }] });
  },
});
const app = buildApp({ chatService: chat, courseCatalogRepository: createPostgresCourseCatalogRepository(pool),
  learningSourceRepository: createPostgresLearningSourceRepository(pool), learningPlanRepository: createPostgresLearningPlanRepository(pool),
  learningPlanStudentDirectory: createPostgresLearningPlanStudentDirectory(pool) });
app.log.level = "silent";
let original: Awaited<ReturnType<typeof readOriginalRows>> | undefined;
let buildDir: string | undefined;
let phase = "전용 DB 준비";

try {
  original = await readOriginalRows(pool);
  const studentId = await createSourcePlanStudent(pool);
  students.push(studentId);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  async function post<T>(route: string, payload: object, expectedStatus = 200): Promise<T> {
    const response = await fetch(`${origin}/api/${route}`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(15000) });
    assert.equal(response.status, expectedStatus, `HTTP 검증 실패: ${route.split("/")[0]}`);
    return response.json() as Promise<T>;
  }
  const { bindingToken } = await post<{ bindingToken: string }>("llm-chat/bind", { studentId });
  const bound = <T>(route: string, input: object = {}, status = 200) => post<T>(route, { ...input, bindingToken }, status);
  const plan = <T>(route: string, input?: object) => bound<T>(`source-learning-plans/${route}`, input);
  const draft = { title: "화면 비교용 가상 목록", subjectCode: "정보", orderConfirmed: true,
    items: [{ title: "그래프 순회 기초", sequence: 1, durationSeconds: 2400 }] };
  const { reviewToken } = await bound<{ reviewToken: string }>("learning-source-reviews", { draft, metadataOnly: true });
  const { source } = await bound<{ source: { sourceId: string; versionId: string } }>("learning-sources", {
    draft, metadataOnly: true, reviewToken, idempotencyKey: randomUUID(),
  }, 201);
  const date = seoulToday();
  const deadlineDate = new Date(Date.parse(`${date}T00:00:00Z`) + 2 * 86400000).toISOString().slice(0, 10);
  const created = await plan<{ kind: string; proposal: { proposalId: string; expectedBasis: unknown }; candidate: { items: Array<{ itemKey: string }> } }>("proposals/create", {
    sourceSelections: [{ kind: "user", sourceId: source.sourceId, versionId: source.versionId }],
    startDate: date, deadlineDate, availableSecondsPerDay: 3600,
  });
  assert.equal(created.kind, "proposed");
  await plan(`proposals/${created.proposal.proposalId}/confirm`, { expectedBasis: created.proposal.expectedBasis });
  await plan("progress", { itemKey: created.candidate.items[0].itemKey, positionSeconds: 120, spentSeconds: 120, idempotencyKey: randomUUID() });
  const before = await readLearningPlanStateAudit(pool, studentId);
  assert.equal(before.learning_plan_progress_events.length, 1);

  phase = "격리 확장 빌드";
  await mkdir(cache, { recursive: true });
  buildDir = await mkdtemp(resolve(cache, "verify-surfaces-"));
  await run(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--config", "extension/vite.config.ts", "--outDir", buildDir], {
    ...process.env, EXTENSION_API_ORIGIN: origin, EXTENSION_UI_COMPARISON: "1", EXTENSION_TEST_VIDEO_URL: "",
  });
  phase = "격리 Chrome 화면 비교";
  const browserSettings = { EXTENSION_COMPARE_DIR: relative(root, buildDir), EXTENSION_COMPARE_API_ORIGIN: origin,
    EXTENSION_COMPARE_LIVE: "1", EXTENSION_COMPARE_STUDENT: studentId };
  const browserEnv: NodeJS.ProcessEnv = { ...process.env, ...browserSettings };
  for (const key of ["MINDLOGIC_API_KEY", "LLM_MODEL", "LLM_BASE_URL", "DATABASE_URL", "TEST_DATABASE_URL"]) delete browserEnv[key];
  browserEnv.WSLENV = [browserEnv.WSLENV, ...Object.keys(browserSettings), "EXTENSION_COMPARE_MODE"].filter(Boolean).join(":");
  for (const mode of ["sidebar", "floating"]) {
    await run(browserNode, ["extension/comparison.browser.test.cjs"], { ...browserEnv, EXTENSION_COMPARE_MODE: mode }, true);
  }

  phase = "오늘 한도 및 미확정 검증";
  assert.deepEqual(seen, ["이해 질문", "오늘 시간 제안", "제안 설명", "이해 질문", "오늘 시간 제안", "제안 설명"]);
  assert.deepEqual(await readLearningPlanStateAudit(pool, studentId), before);
  const proposals = (await pool.query(`SELECT status, input_json->>'kind' AS kind,
    input_json->'candidate'->'conditions'->'dateOverrides' AS date_overrides,
    input_json->'candidate'->'conditions'->>'availableSecondsPerDay' AS available
    FROM learning_plan_proposals WHERE student_id=$1 AND status='pending'`, [studentId])).rows;
  assert.equal(proposals.length, 2);
  for (const proposal of proposals) {
    assert.equal(proposal.kind, "rebalance");
    assert.equal(proposal.available, "3600");
    assert.deepEqual(proposal.date_overrides, [{ date, totalSeconds: 1800 }]);
  }
  console.log("동일 가상 학생과 모델 대역으로 두 화면의 제안 생성, 실제 계획·진도 보존, 오늘 30분·평소 60분 대조 통과");
} catch (error) {
  console.error(JSON.stringify({ phase, error: "화면 비교 검증 실패", location: error instanceof Error ? error.stack?.match(/verify-chat-surfaces\.ts:\d+:\d+/)?.[0] : undefined }));
  process.exitCode = 1;
} finally {
  try {
    await app.close();
    if (students.length) await cleanupSourcePlanStudents(pool, students);
    if (original) assert.deepEqual(await readOriginalRows(pool), original, "전용 DB 기존 행을 보존해야 합니다.");
    if (buildDir) {
      assert.match(relative(cache, resolve(buildDir)), /^verify-surfaces-[A-Za-z0-9]+$/);
      await rm(buildDir, { recursive: true, force: true });
    }
    if (original) console.log("전용 DB 원본 행과 격리 검증 자료 정리 확인");
  } finally {
    await pool.end();
  }
}

function run(executable: string, args: string[], env: NodeJS.ProcessEnv, visible = false) {
  return new Promise<void>((done, reject) => {
    const child = spawn(executable, args, { cwd: root, env, windowsHide: true, timeout: 120000, stdio: visible ? "inherit" : "ignore" });
    child.once("error", reject);
    child.once("close", code => code === 0 ? done() : reject(new Error("검증 프로세스 실패")));
  });
}
