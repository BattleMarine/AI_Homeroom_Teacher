import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { createPostgresCourseCatalogRepository } from "../src/course-catalog/course-catalog.postgres-repository.js";
import { createPostgresLearningPlanStudentDirectory } from "../src/db/learning-plan-student-directory.js";
import { createPostgresConsultationRepository } from "../src/db/consultation-repository.js";
import { seoulToday } from "../src/learning-plan/learning-plan.calendar.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createChatService } from "../src/llm-chat/llm-chat.js";
import type { ConsultationState } from "../src/llm-chat/plan-consultation.js";
import { createSourcePlanStudent } from "../test/helpers/source-plan-fixture.js";

const apiRoot = fileURLToPath(new URL("../", import.meta.url));
const root = resolve(apiRoot, "../..");
const script = fileURLToPath(import.meta.url);
const requestText = "첨부 목록을 오늘까지 끝내는 계획을 제안해줘. 평소 하루 75분씩 들을게.";
const durations = [2400, 600, 600, 300];
const resumeOffsets = [1200, 0, 0, 300];
const resumeModes = ["resume", "from-start", "resume", "resume"];

function temporaryUrl(value: string) {
  const url = new URL(value);
  assert.equal(url.protocol, "postgresql:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.pathname, /^\/moca_start_[a-f0-9]{32}$/);
  return url;
}

async function serve() {
  const url = temporaryUrl(process.env.MOCA_VERIFY_DATABASE ?? "");
  const pool = new Pool({ connectionString: url.href });
  let calls = 0;
  const chatService = createChatService({
    config: () => ({ model: "fixture-only", apiKey: "fixture-only", baseUrl: "https://example.invalid" }),
    fetch: async (_url, options) => {
      assert.ok(process.env.MOCA_VERIFY_REOPEN !== "1" && ++calls <= 4, "검증 모델 호출 범위를 넘었습니다.");
      const { messages, tools } = JSON.parse(String(options?.body));
      const last = messages.at(-1);
      if (last.role === "tool") {
        assert.equal(JSON.parse(last.content).kind, "proposed");
        return Response.json({ choices: [{ finish_reason: "stop", message: { content: "첨부 목록의 계획을 준비했어요." } }] });
      }
      assert.equal(last.role, "user");
      assert.equal(last.content, requestText);
      assert.ok(tools.some((tool: { function: { name: string } }) => tool.function.name === "consult_learning_plan"));
      assert.ok(!tools.some((tool: { function: { name: string } }) => tool.function.name === "propose_create_plan"));
      const today = seoulToday();
      return Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{
        id: `fixture-${calls}`, type: "function", function: {
          name: "consult_learning_plan",
          arguments: JSON.stringify({ action: "propose", changes: { deadline: today, availableSecondsPerDay: 4500 } }),
        },
      }] } }] });
    },
  });
  const app = buildApp({ chatService,
    courseCatalogRepository: createPostgresCourseCatalogRepository(pool),
    learningPlanStudentDirectory: createPostgresLearningPlanStudentDirectory(pool),
    learningPlanRepository: createPostgresLearningPlanRepository(pool),
    learningSourceRepository: createPostgresLearningSourceRepository(pool),
    consultationRepository: createPostgresConsultationRepository<ConsultationState>(pool),
  });
  app.log.level = "silent";
  try {
    await app.listen({ host: "127.0.0.1", port: Number(process.env.MOCA_VERIFY_PORT ?? 0) });
    const address = app.server.address();
    assert.ok(address && typeof address === "object");
    console.log(JSON.stringify({ port: address.port, pid: process.pid }));
    const closed = once(process.stdin, "end");
    process.stdin.resume();
    await closed;
  } finally {
    await app.close();
    await pool.end();
  }
}

function processLog(child: ChildProcessWithoutNullStreams, captureStderr = false) {
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exit = once(child, "close");
  let stderr = "";
  child.stderr.on("data", chunk => { if (captureStderr) stderr = (stderr + chunk).slice(-2500); });
  return { child, lines, exit, stderr: () => stderr };
}

async function waitLine(process: ReturnType<typeof processLog>) {
  const { value } = await process.lines.next();
  assert.ok(value, "검증 프로세스가 체크포인트 전에 종료됐습니다.");
  return value;
}

async function assertPlan(pool: Pool, student: string, resume: boolean, revision = 1) {
  const { rows: plans } = await pool.query(`SELECT p.id,p.plan_revision,p.completion_revision,v.candidate_json
    FROM learning_plans p JOIN learning_plan_versions v ON v.id=p.current_version_id WHERE p.student_id=$1`, [student]);
  assert.equal(plans.length, 1);
  const plan = plans[0];
  assert.equal(plan.plan_revision, revision);
  assert.equal(plan.completion_revision, 0);
  const { rows: items } = await pool.query(`SELECT s.duration_seconds, p.position_seconds, to_jsonb(s) AS source_row,
      p.item_snapshot_json->'startPoint' AS plan_start,
      a.start_offset_seconds,a.end_offset_seconds,a.duration_seconds AS assigned_seconds
    FROM learning_plan_items p JOIN learning_source_items s ON s.id=p.source_item_id
    LEFT JOIN learning_plan_assignments a ON a.plan_id=p.plan_id AND a.item_key=p.item_key
      AND a.version_id=(SELECT current_version_id FROM learning_plans WHERE id=p.plan_id)
    WHERE p.plan_id=$1 ORDER BY s.sequence`, [plan.id]);
  const offsets = resume ? resumeOffsets : [0, 0, 0, 0];
  const modes = resume ? resumeModes : ["from-start", "from-start", "from-start", "from-start"];
  assert.equal(items.length, 4);
  assert.equal(plan.candidate_json.sourceSnapshots.length, 1);
  for (const [index, item] of items.entries()) {
    const point = { mode: modes[index], positionSeconds: offsets[index] };
    const length = durations[index];
    assert.equal(item.duration_seconds, length);
    assert.equal(item.source_row.start_point_mode, point.mode);
    assert.equal(item.source_row.start_point_position_seconds, point.positionSeconds);
    assert.equal(item.position_seconds, 0, "시작 기준은 실제 진도에 쓰지 않습니다.");
    assert.deepEqual(item.plan_start, point);
    assert.deepEqual(plan.candidate_json.sourceSnapshots[0].items[index].startPoint, point);
    assert.deepEqual(plan.candidate_json.items.find((row: { sequence: number }) => row.sequence === index + 1)?.startPoint, point);
    if (offsets[index] === length) {
      assert.equal(item.start_offset_seconds, null);
      assert.equal(item.end_offset_seconds, null);
    } else {
      assert.equal(item.start_offset_seconds, offsets[index]);
      assert.equal(item.end_offset_seconds, length);
      assert.equal(item.assigned_seconds, length - offsets[index]);
    }
  }
  for (const table of ["learning_plan_progress_events", "learning_plan_completions", "learning_plan_feedbacks"]) {
    const row = (await pool.query(`SELECT count(*)::int AS count FROM ${table} WHERE plan_id=$1`, [plan.id])).rows[0];
    assert.equal(row.count, 0, `${table}: 가져오기만으로 실제 이벤트가 생성됩니다.`);
  }
  const { spent } = (await pool.query("SELECT COALESCE(sum(spent_seconds),0)::int AS spent FROM learning_plan_progress_events WHERE plan_id=$1", [plan.id])).rows[0];
  assert.equal(spent, 0);
  assert.equal(items.reduce((sum, item) => sum + (item.assigned_seconds ?? 0), 0), resume ? 2400 : 3900);
  return { planId: plan.id, positions: offsets, remaining: resume ? 2400 : 3900 };
}

async function verify() {
  const browserNode = process.env.VERIFY_PANEL_NODE;
  assert.ok(browserNode && process.env.EXTENSION_TEST_PLAYWRIGHT && process.env.EXTENSION_TEST_BROWSER);
  const docker = (args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const image = docker(["image", "inspect", "postgres:latest", "--format", "{{.Id}}"]);
  assert.match(image, /^sha256:[a-f0-9]{64}$/);
  const key = randomUUID().replaceAll("-", "");
  const db = `moca_start_${key}`;
  const label = `moca-start-verify=${key}`;
  const pgSecret = randomBytes(24).toString("hex");
  const build = resolve(root, "apps/api/test-results/moca-start-point", key);
  const winPath = (path: string) => execFileSync("wslpath", ["-w", path], { encoding: "utf8" }).trim();
  let container = "";
  let pool: Pool | undefined;
  let server: ReturnType<typeof processLog> | undefined;
  let browser: ReturnType<typeof processLog> | undefined;
  let report: Record<string, unknown> | undefined;
  let phase = "전용 테스트 인스턴스 준비";
  try {
    container = docker(["run", "--detach", "--rm", "--pull", "never", "--name", db, "--label", label,
      "--publish", "127.0.0.1::5432", "--tmpfs", "/var/lib/postgresql",
      "--env", `POSTGRES_DB=${db}`, "--env", `POSTGRES_PASSWORD=${pgSecret}`, image]);
    assert.match(container, /^[a-f0-9]{64}$/);
    const info = JSON.parse(docker(["inspect", container]))[0];
    assert.equal(info.Config.Labels["moca-start-verify"], key);
    const port = Number(info.NetworkSettings.Ports["5432/tcp"][0].HostPort);
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    const url = temporaryUrl(`postgresql://postgres:${pgSecret}@127.0.0.1:${port}/${db}`).href;
    pool = new Pool({ connectionString: url, connectionTimeoutMillis: 1000 });
    let ready = false;
    for (let tries = 0; tries < 60 && !ready; tries++) {
      try {
        const { rows } = await pool.query("SELECT current_database() AS name");
        ready = rows[0].name === db;
      } catch { await delay(250); }
    }
    assert.ok(ready, "격리 PostgreSQL에 연결할 수 없습니다.");
    phase = "신규 스키마 설치";
    execFileSync(process.execPath, ["--import", "tsx", "src/db/migrate.ts"], { cwd: apiRoot,
      env: { ...process.env, DATABASE_URL: url, TEST_DATABASE_URL: "" }, stdio: "pipe", timeout: 60000 });
    const resumeStudent = await createSourcePlanStudent(pool);
    const fromStartStudent = await createSourcePlanStudent(pool);
    const start = async (port = 0, reopen = false) => {
      server = processLog(spawn(process.execPath, ["--import", "tsx", script, "--serve-fixture"], {
        cwd: apiRoot, env: { ...process.env, MOCA_VERIFY_DATABASE: url, MOCA_VERIFY_PORT: String(port), MOCA_VERIFY_REOPEN: reopen ? "1" : "0" },
        stdio: "pipe",
      }));
      const address = JSON.parse(await waitLine(server)) as { port: number; pid: number };
      assert.ok(Number.isInteger(address.port) && address.port > 0 && address.port <= 65535);
      // Chrome이 실행되는 Windows 쪽에서도 WSL 루프백의 헬스 응답이 도달한 뒤 브라우저를 진행한다.
      execFileSync(browserNode, ["-e", `
        const { setTimeout: delay } = require("node:timers/promises");
        (async () => {
          for (let attempt = 0; attempt < 25; attempt++) {
            try {
              const result = await fetch("http://127.0.0.1:" + process.argv[1] + "/api/health", { signal: AbortSignal.timeout(500) });
              if (result.ok && (await result.json()).service === "ai-homeroom-api") return;
            } catch {}
            await delay(200);
          }
          process.exitCode = 1;
        })();
      `, String(address.port)], { cwd: root, stdio: "pipe", timeout: 20_000 });
      return address;
    };
    phase = "실제 API 실행/격리 Chrome 번들";
    const initial = await start();
    const origin = `http://127.0.0.1:${initial.port}`;
    execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--config", "extension/vite.config.ts", "--outDir", build],
      { cwd: root, env: { ...process.env, EXTENSION_API_ORIGIN: origin, EXTENSION_TEST_VIDEO_URL: "", EXTENSION_UI_COMPARISON: "0" }, stdio: "pipe", timeout: 60000 });
    browser = processLog(spawn(browserNode, [winPath(resolve(root, "extension/moca-start-point.browser.test.cjs")), winPath(build),
      origin, resumeStudent, fromStartStudent, requestText], { cwd: root, stdio: "pipe", timeout: 150_000 }), true);
    async function checkpoint(marker: string, check: () => Promise<void>) {
      phase = marker;
      assert.ok(browser);
      assert.equal(await waitLine(browser), marker);
      await check();
      browser.child.stdin.write("ok\n");
    }
    const verifyProposal = async (student: string) => {
      const { rows } = await pool!.query(`SELECT
        (SELECT count(*)::int FROM learning_plans WHERE student_id=$1) AS plans,
        (SELECT count(*)::int FROM learning_sources WHERE owner_student_id=$1) AS sources,
        (SELECT count(*)::int FROM learning_plan_proposals WHERE student_id=$1) AS proposals`, [student]);
      assert.deepEqual(rows[0], { plans: 0, sources: 1, proposals: 1 });
    };
    await checkpoint("PROPOSED_RESUME", () => verifyProposal(resumeStudent));
    await checkpoint("CONFIRMED_RESUME", async () => { await assertPlan(pool!, resumeStudent, true); });
    await checkpoint("PROPOSED_FROM_START", () => verifyProposal(fromStartStudent));
    await checkpoint("CONFIRMED_FROM_START", async () => { await assertPlan(pool!, fromStartStudent, false); });
    let restartedPid = 0;
    await checkpoint("READY_RESTART", async () => {
      assert.ok(server);
      server.child.stdin.end();
      assert.equal((await server.exit)[0], 0);
      const restarted = await start(initial.port, true);
      assert.notEqual(restarted.pid, initial.pid);
      restartedPid = restarted.pid;
    });
    phase = "다른 API PID의 브라우저 재조회 및 독립 SQL";
    assert.equal(await waitLine(browser), "DONE_BROWSER");
    assert.equal((await browser.exit)[0], 0);
    const resume = await assertPlan(pool, resumeStudent, true);
    const fromStart = await assertPlan(pool, fromStartStudent, false);
    phase = "재편성 및 실제 진도 역행 차단 확인";
    async function post(route: string, body: object, status = 200) {
      const response = await fetch(`${origin}/api/${route}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, status, route);
      return response.json();
    }
    for (const [student, isResume] of [[resumeStudent, true], [fromStartStudent, false]] as const) {
      const { bindingToken } = await post("llm-chat/bind", { studentId: student });
      const plan = (route: string, body: object = {}, status = 200) =>
        post(`source-learning-plans/${route}`, { ...body, bindingToken }, status);
      const current = await plan("current");
      if (isResume) {
        const original = current.version.candidate.sourceSnapshots[0];
        const draft = { title: original.title, subjectCode: original.subjectCode, orderConfirmed: true,
          items: original.items.map(({ title, sequence, durationSeconds }: { title: string; sequence: number; durationSeconds: number }) =>
            ({ title, sequence, durationSeconds, startPoint: { mode: "from-start", positionSeconds: 0 } })) };
        const review = await post("learning-source-reviews", { bindingToken, draft, metadataOnly: true });
        const { source } = await post("learning-sources", {
          bindingToken, draft, metadataOnly: true, reviewToken: review.reviewToken, idempotencyKey: randomUUID(),
        }, 201);
        assert.notEqual(source.versionId, original.versionId);
        assert.notEqual(source.metadataHash, original.metadataHash);
        assert.deepEqual(source.items.map((item: { startPoint: unknown }) => item.startPoint), draft.items.map(({ startPoint }) => startPoint));
        assert.deepEqual((await plan("current")).version.candidate.sourceSnapshots, [original]);
      }
      const proposal = await plan("proposals/rebalance", { expectedBasis: current.basis, availableSecondsPerDay: 4200 });
      assert.equal(proposal.kind, "proposed");
      await assertPlan(pool, student, isResume, 1);
      await plan(`proposals/${proposal.proposal.proposalId}/confirm`, { expectedBasis: proposal.proposal.expectedBasis });
      await assertPlan(pool, student, isResume, 2);
      if (!isResume) continue;
      const saved = await plan("current");
      const item = saved.learningView.items.find((row: { positionSeconds: number }) => row.positionSeconds === 1200);
      assert.ok(item, "부분 시청 가져오기 기준이 없습니다.");
      const record = (positionSeconds: number, status = 200) => plan("progress", {
        itemKey: item.itemKey, positionSeconds, spentSeconds: 60, idempotencyKey: randomUUID(),
      }, status);
      assert.equal((await record(1199, 409)).code, "BASIS_CONFLICT");
      await assertPlan(pool, student, true, 2);
      await record(1260);
      assert.equal((await record(1259, 409)).code, "BASIS_CONFLICT");
      const used = await plan("current");
      const adjusted = await plan("proposals/rebalance", { expectedBasis: used.basis, availableSecondsPerDay: 4300 });
      assert.equal(adjusted.kind, "proposed");
      await plan(`proposals/${adjusted.proposal.proposalId}/confirm`, { expectedBasis: adjusted.proposal.expectedBasis });
      const actual = (await pool.query(`SELECT p.position_seconds,p.item_snapshot_json->'startPoint' AS point,
        a.start_offset_seconds,(SELECT sum(spent_seconds)::int FROM learning_plan_progress_events WHERE plan_id=p.plan_id) AS spent
        FROM learning_plan_items p JOIN learning_plans l ON l.id=p.plan_id JOIN learning_plan_assignments a
          ON a.plan_id=p.plan_id AND a.item_key=p.item_key AND a.version_id=l.current_version_id
        WHERE p.plan_id=$1 AND p.item_key=$2`, [resume.planId, item.itemKey])).rows;
      assert.deepEqual(actual, [{ position_seconds: 1260, point: { mode: "resume", positionSeconds: 1200 }, start_offset_seconds: 1260, spent: 60 }]);
    }
    report = { status: "PASS", apiPids: [initial.pid, restartedPid],
      resume: { positions: resume.positions, remainingSeconds: resume.remaining },
      fromStart: { positions: fromStart.positions, remainingSeconds: fromStart.remaining },
      afterReopen: { dailyUsageSeconds: 0, progressEvents: 0, completions: 0, feedbacks: 0 },
      differentModeSameLecture: true,
      rebalance: { bothModes: true, actualPositionSeconds: 1260, spentSeconds: 60 },
      providerCalls: 0 };
  } catch (error) {
    console.error(`MOCA 시작 기준 검증 실패 단계: ${phase}`);
    if (error instanceof assert.AssertionError) console.error(error.message);
    if (browser?.stderr()) console.error(browser.stderr());
    process.exitCode = 1;
  } finally {
    if (browser?.child.exitCode === null) browser.child.kill();
    if (server?.child.exitCode === null) {
      server.child.stdin.end();
      await server.exit;
    }
    await pool?.end();
    if (container) {
      const info = JSON.parse(docker(["inspect", container]))[0];
      assert.equal(info.Config.Labels["moca-start-verify"], key);
      docker(["stop", "--time", "5", container]);
    }
  }
  if (report) console.log(JSON.stringify({ ...report, temporaryDatabaseCleaned: true }));
}

if (process.argv[2] === "--serve-fixture") await serve();
else await verify();
