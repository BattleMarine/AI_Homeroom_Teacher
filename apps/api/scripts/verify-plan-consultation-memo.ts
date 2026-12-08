import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import { Pool } from "pg";
import { seoulToday } from "../src/learning-plan/learning-plan.calendar.js";

const databaseUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
assert.equal(databaseUrl.hostname, "127.0.0.1");
assert.match(databaseUrl.pathname, /^\/test_learning_plan_[a-f0-9]{32}$/);
const pool = new Pool({ connectionString: databaseUrl.href });
const db = (await pool.query<{ name: string }>("SELECT current_database() AS name")).rows[0].name;
assert.equal(db, databaseUrl.pathname.slice(1));
const student = `memo-${randomUUID()}`, other = `memo-${randomUUID()}`;
let child: ChildProcess | undefined, origin = "", firstPid = 0;
async function start() {
  child = fork("scripts/consultation-test-server.ts", [], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("검증 서버 시작 기한 초과")), 45000);
    child!.once("message", (data: any) => { clearTimeout(timer); resolve(data.port); });
    child!.once("exit", () => { clearTimeout(timer); reject(new Error("검증 서버 시작 실패")); });
  });
  origin = `http://127.0.0.1:${port}`;
  assert.ok(child.pid);
  return child.pid;
}
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const process = child;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { process.kill(); reject(new Error("검증 서버 종료 기한 초과")); }, 10000);
    process.once("exit", () => { clearTimeout(timer); resolve(); });
    process.disconnect();
  });
  child = undefined;
}
async function post(path: string, body: unknown, status = 200): Promise<any> {
  const response = await fetch(origin + path, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const payload = await response.json();
  assert.equal(response.status, status, `${path} HTTP ${response.status} ${payload.code ?? ""}`);
  return payload;
}
async function bind(id: string) { return (await post("/api/llm-chat/bind", { studentId: id })).bindingToken; }
async function register(bindingToken: string, suffix: string) {
  const draft = { title: `합성 목록 ${suffix}`, subjectCode: "수학", orderConfirmed: true,
    items: [{ title: `합성 강의 ${suffix}`, sequence: 1, durationSeconds: suffix === "B" ? 600 : 1800 }] };
  const body = { bindingToken, metadataOnly: true, draft };
  const { reviewToken } = await post("/api/learning-source-reviews", body);
  const { source } = await post("/api/learning-sources", { ...body, reviewToken, idempotencyKey: randomUUID() }, 201);
  return { kind: "user", sourceId: source.sourceId, versionId: source.versionId };
}

try {
  await pool.query("INSERT INTO students(id,status,created_at,updated_at) VALUES($1,'active',now(),now()),($2,'active',now(),now())", [student, other]);
  firstPid = await start();
  let bindingToken = await bind(student);
  const selection = await register(bindingToken, "A"), second = await register(bindingToken, "B"), id = randomUUID();
  const message = { messages: [{ role: "user", content: "하루 20분이면 얼마나 걸려?" }], consultation: { id, selection, revision: 0 } };
  const response = await post("/api/source-learning-plans/messages", { bindingToken, ...message });
  assert.equal(response.consultation.revision, 1);
  assert.equal(response.consultation.displayed.length, 1);
  const saved = (await pool.query("SELECT revision,state_json FROM plan_consultations WHERE student_id=$1 AND id=$2", [student,id])).rows[0];
  assert.equal(saved.revision, 1);
  assert.equal(saved.state_json.displayed.length, 1);
  assert.ok(!JSON.stringify(saved).includes("하루 20분이면"));
  const counts = await pool.query("SELECT (SELECT count(*)::int FROM learning_plans WHERE student_id=$1) AS plans, (SELECT count(*)::int FROM learning_plan_proposals WHERE student_id=$1) AS proposals", [student]);
  assert.deepEqual(counts.rows[0], { plans: 0, proposals: 0 });
  await stop();
  assert.notEqual(await start(), firstPid);
  bindingToken = await bind(student);
  const resumed = await post("/api/source-learning-plans/consultations/resume", { bindingToken, selection, id });
  assert.deepEqual(resumed.consultation, response.consultation);
  await post("/api/source-learning-plans/consultations/resume", { bindingToken, selection: second, id }, 409);
  const otherToken = await bind(other);
  await post("/api/source-learning-plans/consultations/resume", { bindingToken: otherToken, selection, id }, 404);
  await post("/api/source-learning-plans/messages", { bindingToken, ...message }, 409);
  await post("/api/source-learning-plans/consultations/resume", { bindingToken, selection, id: randomUUID() }, 404);
  assert.deepEqual((await pool.query("SELECT revision,state_json FROM plan_consultations WHERE student_id=$1 AND id=$2", [student,id])).rows[0], saved);
  let revision = resumed.consultation.revision;
  async function continueMemo(content: string) {
    const reply = await post("/api/source-learning-plans/messages", {
      bindingToken, messages: [{ role: "user", content }], consultation: { id, selection, revision },
    });
    assert.equal(reply.consultation.revision, ++revision);
    assert.equal(reply.stateChanged, false);
    return reply;
  }
  assert.deepEqual((await continueMemo("광합성이 뭐야?")).consultation.displayed, resumed.consultation.displayed);
  const pair = (await continueMemo("하루 20분과 30분을 비교해줘.")).consultation.displayed;
  assert.deepEqual(pair.map(({ estimate }: { estimate: { studyDayCount: number } }) => estimate.studyDayCount), [2, 1]);
  const failed = await continueMemo("하루 0분이면 얼마나 걸려?");
  assert.equal(failed.toolResults[0].kind, "not-plannable");
  assert.deepEqual(failed.consultation.displayed, pair);
  const unclear = await continueMemo("그렇게 짜줘.");
  assert.match(unclear.consultation.question, /두 안/);
  assert.equal(unclear.proposalCards.length, 0);
  const first = await continueMemo("첫 번째로 짜줘.");
  assert.match(first.consultation.question, /언제까지/);
  assert.equal(first.proposalCards.length, 0);
  const card = await continueMemo("15일 뒤까지");
  assert.equal(card.proposalCards.length, 1);
  const candidate = card.proposalCards[0].candidate;
  assert.equal(candidate.conditions.availableSecondsPerDay, 1200);
  assert.equal(candidate.conditions.deadlineDate, card.consultation.dateBasis.deadlineDate);
  assert.deepEqual(candidate.sourceSnapshots.map((snapshot: { versionId: string }) => snapshot.versionId), [selection.versionId]);
  const finalCounts = await pool.query("SELECT (SELECT count(*)::int FROM learning_plans WHERE student_id=$1) AS plans, (SELECT count(*)::int FROM learning_plan_proposals WHERE student_id=$1) AS proposals", [student]);
  assert.deepEqual(finalCounts.rows[0], { plans: 0, proposals: 1 });
  const repeatId = randomUUID();
  const kinds: string[] = [];
  const closes: string[] = [];
  for (const [revision, content] of ["계획을 만들어줘", "하루 20분 정도?", "계획을 만들어줘", "연말 안에는 끝내고 싶은데",
    "12월 말일까지로 해줘", "12월 31일."].entries()) {
    const response = await post("/api/source-learning-plans/messages", {
      bindingToken, messages: [{ role: "user", content }],
      consultation: { id: repeatId, selection: second, revision },
    });
    assert.equal(response.stateChanged, false);
    kinds.push(response.toolResults[0].kind);
    for (const proposal of response.proposalCards) {
      assert.equal(proposal.candidate.conditions.availableSecondsPerDay, 1200);
      assert.deepEqual(proposal.candidate.sourceSnapshots.map((snapshot: { versionId: string }) => snapshot.versionId), [second.versionId]);
      closes.push(proposal.candidate.conditions.deadlineDate);
    }
  }
  assert.deepEqual(kinds, ["needs-clarification", "estimated", "needs-clarification", "proposed", "conditions-recorded", "conditions-recorded"]);
  assert.deepEqual(closes, [seoulToday().slice(0, 4) + "-12-31"]);
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM learning_plans WHERE student_id=$1) AS plans, (SELECT count(*)::int FROM learning_plan_proposals WHERE student_id=$1) AS proposals", [student])).rows[0], { plans: 0, proposals: 2 });
  const exactId = randomUUID();
  let exact;
  for (const [revision, content] of ["계획을 만들어줘", "20분", "주말을 제외하고, 12월 31일 안에 끝내고 싶어."].entries()) {
    exact = await post("/api/source-learning-plans/messages", { bindingToken, messages: [{ role: "user", content }],
      consultation: { id: exactId, selection: second, revision } });
  }
  assert.equal(exact.consultation.confirmation, undefined);
  assert.equal(exact.consultation.question, undefined);
  assert.equal(exact.proposalCards.length, 1);
  assert.deepEqual(exact.proposalCards[0].candidate.conditions.restWeekdays, [6, 7]);

  const actionableId = randomUUID();
  let asking;
  for (const [revision, content] of ["계획을 만들어줘", "20분", "12월 31일로 할까요?"].entries()) {
    asking = await post("/api/source-learning-plans/messages", { bindingToken, messages: [{ role: "user", content }],
      consultation: { id: actionableId, selection: second, revision } });
  }
  const confirmation = asking.consultation.confirmation;
  assert.deepEqual(confirmation.dates, [seoulToday().slice(0, 4) + "-12-31"]);
  const restoredQuestion = await post("/api/source-learning-plans/consultations/resume", { bindingToken, id: actionableId, selection: second });
  assert.deepEqual(restoredQuestion.consultation.confirmation, confirmation);
  const answer = { bindingToken, id: actionableId, selection: second, revision: asking.consultation.revision,
    questionId: confirmation.id, answer: { kind: "accept", date: confirmation.dates[0] } };
  await post("/api/source-learning-plans/consultations/answer", { ...answer, selection }, 409);
  const accepted = await post("/api/source-learning-plans/consultations/answer", answer);
  assert.equal(accepted.proposalCards.length, 1);
  assert.equal(accepted.consultation.confirmation, undefined);
  await post("/api/source-learning-plans/consultations/answer", answer, 409);
  assert.deepEqual((await pool.query("SELECT (SELECT count(*)::int FROM learning_plans WHERE student_id=$1) AS plans, (SELECT count(*)::int FROM learning_plan_proposals WHERE student_id=$1) AS proposals", [student])).rows[0], { plans: 0, proposals: 4 });
  console.log("실제 API PID 재시작: 견적·독립 SQL·재결속/복구·범위·두 안 비교·실패/일상 보존, 연말 및 명확한 세 발화·답변 버튼의 제안/현재 계획 불변 통과 (외부 모델 0회)");
} finally {
  try { await stop(); } finally { await pool.end(); }
}
