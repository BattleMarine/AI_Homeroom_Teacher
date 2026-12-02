import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readdir, rm } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { buildApp } from "../src/app.js";
import { createPostgresCourseCatalogRepository } from "../src/course-catalog/course-catalog.postgres-repository.js";
import { createPostgresLearningPlanStudentDirectory } from "../src/db/learning-plan-student-directory.js";
import { readValidatedMigrationHistory } from "../src/db/migration-history.js";
import { seoulToday } from "../src/learning-plan/learning-plan.calendar.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import type { LearningPlanBasis, LearningPlanCandidate } from "../src/learning-plan/learning-plan.repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import type { buildLearningPlanView, ChatCurrentPlan } from "../src/llm-chat/learning-plan-view.js";
import { createChatService } from "../src/llm-chat/llm-chat.js";
import { openLearningPlanTestPool } from "../test/helpers/learning-plan-http-harness.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";
import { checkSourcePlan, cleanupSourcePlanStudents, createSourcePlanStudent, readOriginalRows } from "../test/helpers/source-plan-fixture.js";

type Snapshot = ChatCurrentPlan & { plan: NonNullable<ChatCurrentPlan["plan"]>; learningView: ReturnType<typeof buildLearningPlanView> };
type Proposal = { kind: string; proposal: { proposalId: string; expectedBasis: LearningPlanBasis }; candidate: LearningPlanCandidate };
type DraftItem = { title: string; sequence: number; durationSeconds: number };
type Audit = Awaited<ReturnType<typeof readLearningPlanStateAudit>>;

const browserNode = process.env.VERIFY_PANEL_NODE;
assert.ok(browserNode && process.env.EXTENSION_TEST_PLAYWRIGHT && process.env.EXTENSION_TEST_BROWSER, "격리 Chrome 실행 변수가 필요합니다.");
const root = fileURLToPath(new URL("../../../", import.meta.url));
const cache = resolve(root, "extension/node_modules/.cache");
const today = seoulToday();
const dayAt = (offset: number) => new Date(Date.parse(today) + offset * 86_400_000).toISOString().slice(0, 10);
const requestText = "오늘은 시간이 부족해요. 평소 한도는 유지하고 오늘 총 공부시간만 10분으로 바꾸는 변경안을 보여주세요.";
const students: string[] = [];
const tools: string[] = [];
const bindings = new Set<string>();
let stubCalls = 0;

// 제공사 설정을 읽거나 네트워크로 전달하지 않는 모델 대역이다.
const chatService = createChatService({
  config: () => ({ model: "fixture-only", apiKey: "fixture-only", baseUrl: "https://example.invalid" }),
  fetch: async (_url, options) => {
    assert.ok(++stubCalls <= 4, "두 차례의 대화만 허용합니다.");
    const body = String(options?.body);
    assert.ok(students.every(id => !body.includes(id)) && [...bindings].every(token => !body.includes(token)));
    assert.equal(body.includes("bindingToken"), false);
    const message = JSON.parse(body).messages.at(-1);
    if (message.role === "tool") {
      assert.equal(JSON.parse(message.content).kind, "proposed");
      tools.push("제안 설명");
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: "오늘 총한도 10분 변경안을 준비했어요. 확인 전에는 적용되지 않아요." } }] });
    }
    assert.equal(message.content, requestText);
    tools.push("오늘 한도 제안");
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{
      id: `fixture-${stubCalls}`, type: "function", function: { name: "propose_rebalance_plan",
        arguments: JSON.stringify({ selectionMode: "keep", todayTime: { mode: "total", seconds: 600 } }) },
    }] } }] });
  },
});

const pool = await openLearningPlanTestPool();
const app = buildApp({
  chatService,
  courseCatalogRepository: createPostgresCourseCatalogRepository(pool),
  learningPlanStudentDirectory: createPostgresLearningPlanStudentDirectory(pool),
  learningPlanRepository: createPostgresLearningPlanRepository(pool),
  learningSourceRepository: createPostgresLearningSourceRepository(pool),
});
app.log.level = "silent";
let original: Awaited<ReturnType<typeof readOriginalRows>> | undefined;
let migrationRows: unknown[] | undefined;
let buildDir: string | undefined;
let phase = "전용 DB 검사";

try {
  const migrationFiles = (await readdir(new URL("../src/db/migrations/", import.meta.url))).filter(file => file.endsWith(".sql")).sort();
  const schemaClient = await pool.connect();
  try {
    const history = await readValidatedMigrationHistory(schemaClient, migrationFiles);
    assert.ok(migrationFiles.every(file => history.has(file)), "전용 DB의 마이그레이션이 오래되었습니다.");
    migrationRows = (await schemaClient.query("SELECT id FROM app_schema_migrations ORDER BY id")).rows;
  } finally { schemaClient.release(); }
  original = await readOriginalRows(pool);

  phase = "가상 학습 자료 준비";
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  async function post<T>(route: string, payload: object, status = 200): Promise<T> {
    const response = await fetch(`${origin}/api/${route}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000),
    });
    assert.equal(response.status, status);
    return response.json() as Promise<T>;
  }
  async function makeStudent(items: DraftItem[], startDate: string, deadlineDate: string) {
    const student = await createSourcePlanStudent(pool);
    students.push(student);
    const { bindingToken } = await post<{ bindingToken: string }>("llm-chat/bind", { studentId: student });
    bindings.add(bindingToken);
    const bound = <T>(route: string, body: object = {}, status = 200) => post<T>(route, { ...body, bindingToken }, status);
    const plan = <T>(route: string, body?: object) => bound<T>(`source-learning-plans/${route}`, body);
    const draft = { title: "이어 듣기 검증용 목록", subjectCode: "정보", orderConfirmed: true, items };
    const { reviewToken } = await bound<{ reviewToken: string }>("learning-source-reviews", { draft, metadataOnly: true });
    const { source } = await bound<{ source: { sourceId: string; versionId: string } }>("learning-sources", {
      draft, metadataOnly: true, reviewToken, idempotencyKey: randomUUID(),
    }, 201);
    const confirm = async (proposal: Proposal) => {
      assert.equal(proposal.kind, "proposed");
      await plan(`proposals/${proposal.proposal.proposalId}/confirm`, { expectedBasis: proposal.proposal.expectedBasis });
    };
    const proposal = await plan<Proposal>("proposals/create", {
      sourceSelections: [{ kind: "user", sourceId: source.sourceId, versionId: source.versionId }],
      availableSecondsPerDay: 1800, startDate, deadlineDate,
    });
    await confirm(proposal);
    return { student, plan, confirm, itemKey: proposal.candidate.items[0].itemKey };
  }

  const primary = await makeStudent([{ title: "40분 이어 듣기 강의", sequence: 1, durationSeconds: 2400 }], dayAt(-1), dayAt(2));
  const { event } = await primary.plan<{ event: { eventId: string } }>("progress", {
    itemKey: primary.itemKey, positionSeconds: 900, spentSeconds: 900, idempotencyKey: randomUUID(),
  });
  // 공개 API가 기록일을 받지 않으므로 전용 DB에서 방금 만든 검증 이벤트만 전날로 옮긴다.
  const yesterday = dayAt(-1);
  const yesterdayAt = new Date(`${yesterday}T18:00:00+09:00`).toISOString();
  const shifted = await pool.query(`UPDATE learning_plan_progress_events e SET study_date=$3::date,created_at=$4::timestamptz,
    result_json=jsonb_set(jsonb_set(result_json,'{event,studyDate}',to_jsonb($3::text)),'{event,createdAt}',to_jsonb($4::text))
    FROM learning_plans p WHERE e.id=$1 AND e.plan_id=p.id AND p.student_id=$2`, [event.eventId, primary.student, yesterday, yesterdayAt]);
  assert.equal(shifted.rowCount, 1);
  const first = await primary.plan<Snapshot>("current");
  assert.equal(first.learningView.today.totalSeconds, 1800);
  assert.equal(first.learningView.today.spentSeconds, 0);
  assert.equal(first.learningView.items[0].positionSeconds, 900);
  assert.equal(first.learningView.today.assignments[0]?.itemKey, primary.itemKey);
  const initial = await readLearningPlanStateAudit(pool, primary.student);

  const multi = await makeStudent([
    { title: "오늘 첫 번째 가상 강의", sequence: 1, durationSeconds: 540 },
    { title: "오늘 두 번째 가상 강의", sequence: 2, durationSeconds: 420 },
  ], today, today);
  const multiInitial = await readLearningPlanStateAudit(pool, multi.student);
  const multiPlan = await multi.plan<Snapshot>("current");
  assert.deepEqual(multiPlan.learningView.today.assignments.map(row => row.remainingSeconds), [540, 420]);
  assert.equal(multiPlan.learningView.today.remainingScheduledSeconds, 960);
  assert.equal(multiPlan.learningView.today.remainingSeconds, 1800);

  phase = "격리 확장 빌드";
  await mkdir(cache, { recursive: true });
  buildDir = await mkdtemp(resolve(cache, "verify-resume-"));
  const env = { ...process.env };
  for (const key of ["MINDLOGIC_API_KEY", "LLM_MODEL", "LLM_BASE_URL", "DATABASE_URL", "TEST_DATABASE_URL"]) delete env[key];
  const build = spawn(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--config", "extension/vite.config.ts", "--outDir", buildDir], {
    cwd: root, windowsHide: true, timeout: 90_000, stdio: "ignore",
    env: { ...env, EXTENSION_API_ORIGIN: origin, EXTENSION_UI_COMPARISON: "", EXTENSION_TEST_VIDEO_URL: "" },
  });
  assert.equal(await exitCode(build), 0, "격리 확장 빌드에 실패했습니다.");

  phase = "격리 Chrome 실행";
  const child = spawn(browserNode, [
    "extension/study-resume.browser.test.cjs", relative(root, buildDir), origin, primary.student, multi.student, requestText,
  ], { cwd: root, env, windowsHide: true, timeout: 120_000, stdio: ["pipe", "pipe", "inherit"] });
  const done = exitCode(child);
  const checkpoints = ["DRAFT", "FIRST_PROPOSED", "DISMISSED", "SECOND_PROPOSED", "CONFIRMED", "RECORD_OPENED", "RECORDED", "REOPENED", "MULTIPLE"];
  let confirmedAudit: Audit | undefined;
  let recordedAudit: Audit | undefined;
  let heard = 0;
  try {
    for await (const marker of createInterface({ input: child.stdout })) {
      assert.equal(marker, checkpoints[heard++], "브라우저 검사 순서 불일치");
      phase = marker;
      const currentAudit = await readLearningPlanStateAudit(pool, primary.student);
      if (["DRAFT", "FIRST_PROPOSED", "DISMISSED", "SECOND_PROPOSED"].includes(marker)) {
        assert.deepEqual(currentAudit, initial, "확정 전에 현재 학습 상태가 바뀌었습니다.");
        assert.deepEqual((await primary.plan<Snapshot>("current")).basis, first.basis);
        const rows = (await pool.query(`SELECT status, input_json->>'kind' AS kind,
          input_json->'candidate'->'conditions'->'dateOverrides' AS overrides,
          input_json->'candidate'->'conditions'->>'availableSecondsPerDay' AS usual
          FROM learning_plan_proposals WHERE student_id=$1 AND status='pending'`, [primary.student])).rows;
        const proposals = marker === "DRAFT" ? 0 : marker === "SECOND_PROPOSED" ? 2 : 1;
        assert.equal(rows.length, proposals);
        for (const row of rows) assert.deepEqual(row, { status: "pending", kind: "rebalance", usual: "1800", overrides: [{ date: today, totalSeconds: 600 }] });
      }
      if (marker === "CONFIRMED") {
        confirmedAudit = currentAudit;
        assert.equal(currentAudit.learning_plan_versions.length, initial.learning_plan_versions.length + 1);
        assert.deepEqual(currentAudit.learning_plan_progress_events, initial.learning_plan_progress_events);
        assert.deepEqual(currentAudit.learning_plan_completions, initial.learning_plan_completions);
        const saved = await primary.plan<Snapshot>("current");
        await checkSourcePlan(pool, primary.student, saved);
        assert.equal(saved.version.candidate.conditions.availableSecondsPerDay, 1800);
        assert.deepEqual(saved.version.candidate.conditions.dateOverrides, [{ date: today, totalSeconds: 600 }]);
        assert.equal(saved.learningView.today.totalSeconds, 600);
        assert.equal(saved.learningView.today.spentSeconds, 0);
        assert.deepEqual(saved.learningView.today.assignments.map(row => [row.itemKey, row.startOffsetSeconds, row.endOffsetSeconds]), [[primary.itemKey, 900, 1500]]);
      }
      if (marker === "RECORD_OPENED") assert.deepEqual(currentAudit, confirmedAudit);
      if (marker === "RECORDED") {
        recordedAudit = currentAudit;
        assert.ok(confirmedAudit);
        assert.deepEqual(currentAudit.learning_plan_versions, confirmedAudit.learning_plan_versions);
        assert.deepEqual(currentAudit.learning_plan_assignments, confirmedAudit.learning_plan_assignments);
        assert.deepEqual(currentAudit.learning_plan_completions, confirmedAudit.learning_plan_completions);
        const events = (await pool.query(`SELECT study_date::text AS date, position_seconds AS position, spent_seconds AS spent
          FROM learning_plan_progress_events WHERE plan_id=$1 AND item_key=$2 ORDER BY study_date`, [first.plan.planId, primary.itemKey])).rows;
        assert.deepEqual(events, [{ date: yesterday, position: 900, spent: 900 }, { date: today, position: 1140, spent: 240 }]);
        const saved = await primary.plan<Snapshot>("current");
        await checkSourcePlan(pool, primary.student, saved);
        assert.equal(saved.learningView.items[0].positionSeconds, 1140);
        assert.equal(saved.learningView.today.assignments[0].remainingSeconds, 360);
        assert.equal(saved.learningView.today.remainingSeconds, 360);
        assert.equal(saved.learningView.today.remainingScheduledSeconds, 360);
      }
      if (["REOPENED", "MULTIPLE"].includes(marker)) assert.deepEqual(currentAudit, recordedAudit);
      if (marker === "MULTIPLE") assert.deepEqual(await readLearningPlanStateAudit(pool, multi.student), multiInitial);
      child.stdin.write("ok\n");
    }
    assert.equal(await done, 0);
    assert.equal(heard, checkpoints.length);
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await done.catch(() => undefined);
  }
  assert.deepEqual(tools, ["오늘 한도 제안", "제안 설명", "오늘 한도 제안", "제안 설명"]);
  console.log("설치형 Chrome → 실제 HTTP·전용 PostgreSQL: 초안·거절·미확정 불변, 평소 30분·오늘 10분 확정, 4분 수강 후 재열기 19분·6분, 여러 강의 9·16·30분 구분 통과");
  console.log("외부 모델 요청 0회, 모델 대역 응답 4회");
} catch (error) {
  const location = error instanceof Error ? error.stack?.match(/verify-study-resume\.ts:\d+:\d+/)?.[0] : undefined;
  console.error(JSON.stringify({ phase, error: "이어 듣기 종단 검증 실패", location }));
  process.exitCode = 1;
} finally {
  try {
    await app.close();
    if (students.length) await cleanupSourcePlanStudents(pool, students);
    if (original) assert.deepEqual(await readOriginalRows(pool), original, "전용 DB 기존 행이 달라졌습니다.");
    if (migrationRows) assert.deepEqual((await pool.query("SELECT id FROM app_schema_migrations ORDER BY id")).rows, migrationRows);
    if (original) console.log("가상 학생 정리 후 전용 DB 기존 행과 마이그레이션 이력 대조 통과");
  } finally {
    try {
      if (buildDir) {
        assert.match(relative(cache, resolve(buildDir)), /^verify-resume-[A-Za-z0-9]+$/);
        await rm(buildDir, { recursive: true, force: true });
      }
    } finally { await pool.end(); }
  }
}

function exitCode(child: ReturnType<typeof spawn>) {
  const promise = new Promise<number | null>((done, reject) => {
    child.once("error", reject);
    child.once("close", done);
  });
  void promise.catch(() => undefined);
  return promise;
}
