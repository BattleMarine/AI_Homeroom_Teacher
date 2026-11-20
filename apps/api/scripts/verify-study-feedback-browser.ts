import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { seoulToday } from "../src/learning-plan/learning-plan.calendar.js";
import { openLearningPlanTestPool, startLearningPlanHttpServer } from "../test/helpers/learning-plan-http-harness.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";
import { cleanupSourcePlanStudents, createSourcePlanStudent, readOriginalRows } from "../test/helpers/source-plan-fixture.js";

const browserNode = process.env.VERIFY_PANEL_NODE;
assert.ok(browserNode && process.env.EXTENSION_TEST_PLAYWRIGHT && process.env.EXTENSION_TEST_BROWSER, "격리 Chrome 실행 변수가 필요합니다.");
delete process.env.MINDLOGIC_API_KEY;
delete process.env.LLM_MODEL;
delete process.env.LLM_BASE_URL;

type Audit = Awaited<ReturnType<typeof readLearningPlanStateAudit>>;
const root = fileURLToPath(new URL("../../../", import.meta.url));
const cache = resolve(root, "extension/node_modules/.cache");
const pool = await openLearningPlanTestPool();
const students: string[] = [];
let original: Awaited<ReturnType<typeof readOriginalRows>> | undefined;
let api: Awaited<ReturnType<typeof startLearningPlanHttpServer>> | undefined;
let buildDir: string | undefined;
let phase = "전용 테스트 DB 준비";

try {
  original = await readOriginalRows(pool);
  const studentId = await createSourcePlanStudent(pool);
  students.push(studentId);
  api = await startLearningPlanHttpServer();
  const { bindingToken } = await api.request<{ bindingToken: string }>("/api/llm-chat/bind", { studentId });
  const bound = <T>(route: string, input: object = {}, status = 200) => api!.request<T>(`/api/${route}`, { bindingToken, ...input }, status);
  const plan = <T>(route: string, input?: object) => bound<T>(`source-learning-plans/${route}`, input);
  const draft = { title: "수강과 피드백 검증 목록", subjectCode: "국어", orderConfirmed: true,
    items: [{ title: "감지 후보 연습", sequence: 1, durationSeconds: 12 }, { title: "직접 기록 연습", sequence: 2, durationSeconds: 15 }] };
  const { reviewToken } = await bound<{ reviewToken: string }>("learning-source-reviews", { draft, metadataOnly: true });
  const { source } = await bound<{ source: { sourceId: string; versionId: string } }>("learning-sources", {
    draft, metadataOnly: true, reviewToken, idempotencyKey: randomUUID(),
  }, 201);
  const date = seoulToday();
  const created = await plan<{ kind: string; proposal: { proposalId: string; expectedBasis: unknown };
    candidate: { items: Array<{ itemKey: string; sequence: number }> } }>("proposals/create", {
    sourceSelections: [{ kind: "user", sourceId: source.sourceId, versionId: source.versionId }],
    startDate: date, deadlineDate: date, availableSecondsPerDay: 120,
  });
  assert.equal(created.kind, "proposed");
  const [first, second] = [...created.candidate.items].sort((a, b) => a.sequence - b.sequence).map(item => item.itemKey);
  assert.ok(first && second && first !== second);
  await plan(`proposals/${created.proposal.proposalId}/confirm`, { expectedBasis: created.proposal.expectedBasis });

  const audit = () => readLearningPlanStateAudit(pool, studentId);
  const initial = await audit();
  const proposals = async () => (await pool.query("SELECT to_jsonb(p) AS row FROM learning_plan_proposals p WHERE student_id=$1 ORDER BY id", [studentId])).rows;
  const originalProposals = await proposals();
  const report = async () => (await pool.query(`SELECT p.plan_revision, p.completion_revision,
    (SELECT coalesce(sum(spent_seconds), 0)::int FROM learning_plan_progress_events WHERE plan_id=p.id) AS spent,
    (SELECT count(*)::int FROM learning_plan_progress_events WHERE plan_id=p.id) AS events,
    (SELECT count(*)::int FROM learning_plan_completions WHERE plan_id=p.id) AS completed,
    (SELECT count(*)::int FROM learning_plan_feedbacks WHERE plan_id=p.id) AS feedback,
    (SELECT count(*)::int FROM learning_plan_completion_keys WHERE plan_id=p.id) AS feedback_keys
    FROM learning_plans p WHERE p.student_id=$1`, [studentId])).rows[0];
  const assertCounts = async (expected: Record<string, number>) => {
    const actual = await report();
    if (Object.entries(expected).some(([key, count]) => actual?.[key] !== count)) {
      console.error(JSON.stringify({ phase, expected, actual: Object.fromEntries(Object.keys(expected).map(key => [key, actual?.[key]])) }));
      assert.fail("가상 학생의 독립 집계가 예상과 다릅니다.");
    }
  };

  phase = "격리 검증용 확장 빌드";
  await mkdir(cache, { recursive: true });
  buildDir = await mkdtemp(resolve(cache, "verify-feedback-"));
  const fixtureOrigin = "http://127.0.0.1:43223";
  await new Promise<void>((done, reject) => {
    const child = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--config", "extension/vite.config.ts", "--outDir", buildDir!], {
      cwd: root, env: { ...process.env, EXTENSION_API_ORIGIN: api!.origin, EXTENSION_TEST_VIDEO_URL: `${fixtureOrigin}/fixture-video.html` },
      stdio: "ignore", windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? done() : reject(new Error("검증용 확장 빌드 실패")));
  });

  phase = "격리 Chrome 실행";
  const browser = spawn(browserNode, ["extension/study-feedback.browser.test.cjs", studentId, first, second,
    relative(root, buildDir), api.origin, fixtureOrigin], {
    cwd: root, stdio: ["pipe", "pipe", "inherit"], windowsHide: true, timeout: 180_000,
  });
  const finished = new Promise<number | null>((done, reject) => {
    browser.once("error", reject);
    browser.once("close", done);
  });
  void finished.catch(() => {});
  const expected = ["REJECTED", "CANDIDATE_EDITED", "PROGRESS_LOST", "PROGRESS_REPLAY", "BEFORE_SKIP", "SKIPPED", "BEFORE_FEEDBACK", "FEEDBACK_LOST", "FEEDBACK_REPLAY", "REVIEWED"] as const;
  let progress: Audit | undefined;
  let beforeSkip: Audit | undefined;
  let beforeFeedback: Audit | undefined;
  let feedback: Audit | undefined;
  let next = 0;
  try {
    for await (const marker of createInterface({ input: browser.stdout })) {
      assert.equal(marker, expected[next]);
      next++;
      phase = marker;
      const state = await audit();
      for (const table of ["learning_plan_versions", "learning_plan_assignments"]) assert.deepEqual(state[table], initial[table]);
      assert.deepEqual(await proposals(), originalProposals);
      if (marker === "REJECTED" || marker === "CANDIDATE_EDITED") assert.deepEqual(state, initial);
      if (marker === "PROGRESS_LOST") {
        progress = state;
        await assertCounts({ plan_revision: 1, completion_revision: 1, spent: 2, events: 1, completed: 0, feedback: 0, feedback_keys: 0 });
        const [event] = (await pool.query(`SELECT e.item_key, e.position_seconds, e.spent_seconds FROM learning_plan_progress_events e
          JOIN learning_plans p ON p.id=e.plan_id WHERE p.student_id=$1`, [studentId])).rows;
        assert.deepEqual(event, { item_key: first, position_seconds: 5, spent_seconds: 2 });
      }
      if (marker === "PROGRESS_REPLAY") assert.deepEqual(state, progress);
      if (marker === "BEFORE_SKIP") {
        beforeSkip = state;
        await assertCounts({ plan_revision: 1, completion_revision: 2, spent: 9, events: 2, completed: 1, feedback: 0, feedback_keys: 0 });
      }
      if (marker === "SKIPPED") assert.deepEqual(state, beforeSkip);
      if (marker === "BEFORE_FEEDBACK") {
        beforeFeedback = state;
        await assertCounts({ plan_revision: 1, completion_revision: 3, spent: 24, events: 3, completed: 2, feedback: 0, feedback_keys: 0 });
      }
      if (marker === "FEEDBACK_LOST") {
        feedback = state;
        assert.ok(beforeFeedback);
        for (const table of ["learning_plan_items", "learning_plan_progress_events", "learning_plan_completions"])
          assert.deepEqual(state[table], beforeFeedback[table]);
        await assertCounts({ plan_revision: 1, completion_revision: 4, spent: 24, events: 3, completed: 2, feedback: 1, feedback_keys: 1 });
        const stored = (await pool.query(`SELECT f.item_key,f.payload_json,f.feedback_revision FROM learning_plan_feedbacks f
          JOIN learning_plans p ON p.id=f.plan_id WHERE p.student_id=$1`, [studentId])).rows;
        assert.deepEqual(stored, [{ item_key: second, payload_json: { understandingLevel: 2, focusLevel: 4 }, feedback_revision: 4 }]);
      }
      if (marker === "FEEDBACK_REPLAY" || marker === "REVIEWED") assert.deepEqual(state, feedback);
      browser.stdin.write("ok\n");
    }
    assert.equal(await finished, 0, "격리 Chrome 검증 실패");
    assert.equal(next, expected.length);
    const view = (await plan<{ learningView: { items: Array<{ itemKey: string; completed: boolean; feedbackSubmitted: boolean }>;
      reviewSuggestions: Array<{ itemKey: string; startOffsetSeconds: number; endOffsetSeconds: number }> } }>("current")).learningView;
    assert.deepEqual(view.items.map(item => [item.itemKey, item.completed, item.feedbackSubmitted]), [[first, true, false], [second, true, true]]);
    assert.deepEqual(view.reviewSuggestions, [{ itemKey: second, startOffsetSeconds: 0, endOffsetSeconds: 15 }]);
    assert.equal((await api.request<{ attempts: number }>("/api/llm-chat/runtime-stats")).attempts, 0);
    assert.deepEqual(await audit(), feedback);
    console.log("통과: 감지 확인·거절·수정, 진도·피드백 응답 유실 재시도, 건너뛰기, 기존 구간 복습과 DB 완료 보존");
  } finally {
    browser.stdin.end();
    if (browser.exitCode === null && browser.signalCode === null) browser.kill();
    await finished.catch(() => {});
  }
} catch (error) {
  console.error(JSON.stringify({ phase, message: "수강·피드백 통합 검증 실패", location: error instanceof Error
    ? error.stack?.match(/verify-study-feedback-browser\.ts:\d+:\d+/)?.[0] : undefined }));
  process.exitCode = 1;
} finally {
  try {
    await api?.stop();
    if (students.length) await cleanupSourcePlanStudents(pool, students);
    if (original) assert.deepEqual(await readOriginalRows(pool), original, "검증 DB 원본 행이 달라졌습니다.");
    if (buildDir) {
      assert.match(relative(cache, resolve(buildDir)), /^verify-feedback-[A-Za-z0-9]+$/);
      await rm(buildDir, { recursive: true, force: true });
    }
    if (original) console.log("전용 DB 기존 행 보존 및 격리 검증 자료 정리 확인");
  } finally {
    await pool.end();
  }
}
