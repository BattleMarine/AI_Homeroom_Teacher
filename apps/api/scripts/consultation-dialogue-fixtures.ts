import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ConsultationState } from "../src/llm-chat/plan-consultation.js";
import { importDialogueSource } from "./consultation-dialogue-source.js";

const { canonicalLearningSourceDraft, hashCanonicalLearningSourceDraft } = await importDialogueSource<
  typeof import("../src/learning-source/learning-source.canonical.js")>("learning-source/learning-source.canonical.ts");

export const dialogueToday = "2026-12-08";
export const dialogueModel = "gpt-6-luna";
const yearEnd = "2026-12-31";
const defaultSeconds = 1200;
const durations = [3000, 1500, 900] as const;
const sourcePlans = "/api/source-learning-plans";

export type DialogueRequest = (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: unknown }>;
type Selection = { kind: "user"; sourceId: string; versionId: string };

type DialogueStudent = {
  studentId: string;
  bindingToken: string;
  consultationId: string;
  revision: number;
  selection?: Selection;
  primarySelection: Selection;
};

export type DialogueFixture = DialogueStudent & {
  studentIds: string[];
  alternateSelection?: Selection;
  secondary?: DialogueStudent;
  preparation: string[];
  studyDate?: StudyDateEvidence;
};

type ProgressStamp = { id: string; date: string; spentSeconds: number; createdAtUtc: string };
type SqlProgressStamp = ProgressStamp & { receiptDate: string; createdAtSeoulDate: string };
type DailyUsageStamp = { date: string; spentSeconds: number };
export type DialogueStudyDatePolicy = "native" | "fixed";
type StudyDateEvidence = { expectedSeoulDate: string; policy: DialogueStudyDatePolicy; corrected: boolean;
  http: ProgressStamp[]; sqlBefore: SqlProgressStamp[]; sqlAfter: SqlProgressStamp[];
  dailyUsageBefore: DailyUsageStamp[]; dailyUsageAfter: DailyUsageStamp[] };

export class DialogueFixtureStudyDateError extends Error {
  constructor(public readonly evidence: StudyDateEvidence) {
    super("임시 PostgreSQL의 실제 수강일이 앱 고정 서울일과 다릅니다.");
    this.name = "DialogueFixtureStudyDateError";
  }
}

async function post<T>(request: DialogueRequest, path: string, body: unknown, status = 200): Promise<T> {
  const reply = await request(path, body);
  const code = (reply.body as { code?: string } | null)?.code;
  assert.equal(reply.status, status, `${path} fixture HTTP ${reply.status}${code ? ` (${code})` : ""}`);
  return reply.body as T;
}

async function assertDedicatedFixtureDatabase(pool: Pool) {
  const configuration = process.env.TEST_DATABASE_URL;
  const dbUrl = configuration ? URL.parse(configuration) : null;
  assert.ok(dbUrl?.hostname === "127.0.0.1" && /^\/test_learning_plan_[a-f0-9]{32}$/.test(dbUrl.pathname),
    "새로 시작한 격리 PostgreSQL의 테스트 DB만 지원합니다.");
  const db = await pool.query<{ database_name: string }>("SELECT current_database() AS database_name");
  assert.ok(db.rows[0]?.database_name === dbUrl.pathname.slice(1), "실제 PostgreSQL DB와 검증용 DB 식별자가 다릅니다.");
}

function draftList(title: string, prefix: string, lengths: readonly number[] = durations) {
  return canonicalLearningSourceDraft({
    title, subjectCode: "수학", orderConfirmed: true,
    items: lengths.map((durationSeconds, index) => ({ title: `${prefix} ${index + 1}`, sequence: index + 1, durationSeconds })),
  });
}

async function registerList(request: DialogueRequest, bindingToken: string, draft: ReturnType<typeof draftList>): Promise<Selection> {
  const payload = { bindingToken, metadataOnly: true, draft };
  const { reviewToken } = await post<{ reviewToken: string }>(request, "/api/learning-source-reviews", payload);
  const { source } = await post<{ source: { sourceId: string; versionId: string } }>(request, "/api/learning-sources", {
    ...payload, reviewToken, idempotencyKey: randomUUID(),
  }, 201);
  return { kind: "user", sourceId: source.sourceId, versionId: source.versionId };
}

async function seedMemo(pool: Pool, student: DialogueStudent, deadlineQuestion: boolean) {
  const state: ConsultationState = {
    conditions: { availableSecondsPerDay: { value: defaultSeconds, turn: 1, status: "adopted" } }, displayed: [],
    ...(deadlineQuestion && { asked: "deadlineDate", confirmation: {
      id: randomUUID(), field: "deadlineDate", dates: [yearEnd], expiresAt: "2026-12-08T04:00:00.000Z",
    } }),
  };
  await pool.query(`INSERT INTO plan_consultations(student_id,id,source_id,version_id,revision,state_json,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,clock_timestamp())`, [student.studentId, student.consultationId, student.primarySelection.sourceId,
    student.primarySelection.versionId, student.revision, JSON.stringify(state)]);
}

async function makeStudent(pool: Pool, request: DialogueRequest, caseId: string, draft: ReturnType<typeof draftList>, attached = true,
  deadlineQuestion = false): Promise<DialogueStudent> {
  const studentId = `dialogue-${caseId.toLowerCase()}-${randomUUID()}`;
  await pool.query("INSERT INTO students(id,status,created_at,updated_at) VALUES($1,'active',now(),now())", [studentId]);
  const { bindingToken } = await post<{ bindingToken: string }>(request, "/api/llm-chat/bind", { studentId });
  const primarySelection = await registerList(request, bindingToken, draft);
  const student = { studentId, bindingToken, primarySelection, ...(attached && { selection: primarySelection }),
    consultationId: randomUUID(), revision: attached ? 1 : 0 };
  if (attached) await seedMemo(pool, student, deadlineQuestion);
  return student;
}

// 제품 목록 등록은 v1만 만든다. 이 행은 C05에서 고정 v1 첨부의 대조군을 형성한다.
async function seedVersionTwo(pool: Pool, original: Selection, title: string): Promise<Selection> {
  const draft = draftList(title, "최신 대조용 합성 강의", [3600, 1800, 1200]);
  const versionId = randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`INSERT INTO learning_source_versions(id,source_id,version_number,title,subject_code,source_json,content_hash,created_at)
      VALUES($1,$2,2,$3,$4,$5,$6,clock_timestamp())`, [versionId, original.sourceId, draft.title, draft.subjectCode,
      JSON.stringify(draft.source), hashCanonicalLearningSourceDraft(draft)]);
    for (const item of draft.items) {
      await client.query(`INSERT INTO learning_source_items(id,version_id,title,sequence,duration_seconds,source_json)
        VALUES($1,$2,$3,$4,$5,$6)`, [randomUUID(), versionId, item.title, item.sequence, item.durationSeconds, JSON.stringify(item.source)]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
  return { ...original, versionId };
}

async function createExistingPlan(request: DialogueRequest, fixture: DialogueStudent) {
  const { bindingToken, primarySelection } = fixture;
  const result = await post<{ kind: string; proposal: { proposalId: string; expectedBasis: unknown } }>(
    request, `${sourcePlans}/proposals/create`, { bindingToken, sourceSelections: [primarySelection], startDate: dialogueToday,
      deadlineDate: yearEnd, availableSecondsPerDay: defaultSeconds });
  assert.equal(result.kind, "proposed");
  const { proposalId, expectedBasis } = result.proposal;
  await post(request, `${sourcePlans}/proposals/${proposalId}/confirm`, { bindingToken, expectedBasis });
}

export async function recordDialogueProgress(request: DialogueRequest, bindingToken: string, seconds: number) {
  const plan = await post<{ learningView: { items: Array<{ itemKey: string; positionSeconds: number; durationSeconds: number; actualPositionSeconds?: number }> } }>(
    request, `${sourcePlans}/current`, { bindingToken });
  const item = plan.learningView.items.find(row => (row.actualPositionSeconds ?? row.positionSeconds) + seconds <= row.durationSeconds);
  assert.ok(item, "검증용 실제 진도를 기록할 강의가 필요합니다.");
  return request(`${sourcePlans}/progress`, { bindingToken, itemKey: item.itemKey, idempotencyKey: randomUUID(),
    positionSeconds: (item.actualPositionSeconds ?? item.positionSeconds) + seconds, spentSeconds: seconds });
}

function progressStamp(body: unknown): ProgressStamp {
  const event = (body as { event?: { eventId: string; studyDate: string; spentSeconds: number; createdAt: string } })?.event;
  assert.ok(event && /^[a-f0-9-]{36}$/.test(event.eventId) && /^\d{4}-\d{2}-\d{2}$/.test(event.studyDate) &&
    Number.isSafeInteger(event.spentSeconds) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(event.createdAt),
    "실제 수강 API 응답의 이벤트·기록일·UTC 시각·사용시간을 검증할 수 없습니다.");
  return { id: event.eventId, date: event.studyDate, spentSeconds: event.spentSeconds, createdAtUtc: event.createdAt };
}

async function readPreparationProgress(db: Pool | PoolClient, studentId: string) {
  const result = await db.query<SqlProgressStamp>(`SELECT e.id,to_char(e.study_date,'YYYY-MM-DD') AS date,
    e.spent_seconds AS "spentSeconds",e.result_json #>> '{event,studyDate}' AS "receiptDate",
    to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAtUtc",
    to_char(e.created_at AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD') AS "createdAtSeoulDate"
    FROM learning_plan_progress_events e JOIN learning_plans p ON p.id=e.plan_id
    WHERE p.student_id=$1 ORDER BY e.execution_revision`, [studentId]);
  return result.rows;
}

async function readPreparationDailyUsage(db: Pool | PoolClient, studentId: string) {
  const result = await db.query<DailyUsageStamp>(`SELECT to_char(e.study_date,'YYYY-MM-DD') AS date,
    SUM(e.spent_seconds)::int AS "spentSeconds" FROM learning_plan_progress_events e JOIN learning_plans p ON p.id=e.plan_id
    WHERE p.student_id=$1 GROUP BY e.study_date ORDER BY e.study_date`, [studentId]);
  return result.rows;
}

async function verifyStudyDate(pool: Pool, studentId: string, http: ProgressStamp[], policy: DialogueStudyDatePolicy) {
  const sqlBefore = await readPreparationProgress(pool, studentId);
  const dailyUsageBefore = await readPreparationDailyUsage(pool, studentId);
  assert.deepEqual(sqlBefore.map(({ id, date, spentSeconds, createdAtUtc }) => ({ id, date, spentSeconds, createdAtUtc })), http,
    "수강 API 사건 ID·날짜·UTC 시각·사용시간이 독립 SQL과 다릅니다.");
  assert.equal(http.reduce((sum, entry) => sum + entry.spentSeconds, 0), 600, "10분 합성 수강 조건이 다릅니다.");
  assert.ok(sqlBefore.every(row => row.receiptDate === row.date), "SQL 수강일과 저장 응답의 날짜가 다릅니다.");
  const expectedUsage = [{ date: dialogueToday, spentSeconds: 600 }];
  const evidence: StudyDateEvidence = { expectedSeoulDate: dialogueToday, policy, corrected: false, http, sqlBefore, sqlAfter: sqlBefore,
    dailyUsageBefore, dailyUsageAfter: dailyUsageBefore };
  if (sqlBefore.every(row => row.date === dialogueToday)) {
    if (policy === "native" && sqlBefore.some(row => row.createdAtSeoulDate !== dialogueToday)) throw new DialogueFixtureStudyDateError(evidence);
    assert.deepEqual(dailyUsageBefore, expectedUsage, "독립 SQL의 해당일 수강 합계가 다릅니다.");
    return evidence;
  }
  if (policy === "native") throw new DialogueFixtureStudyDateError(evidence);

  // 개발 DB에서 실행할 수 없는 검증 전용 교정이다. 원래 HTTP 날짜와 교정 후 저장 날짜를 모두 남긴다.
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    for (const row of sqlBefore.filter(row => row.date !== dialogueToday)) {
      const changed = await tx.query(`UPDATE learning_plan_progress_events e
        SET study_date=($5::text)::date, result_json=jsonb_set(e.result_json,'{event,studyDate}',to_jsonb($5::text),false)
        FROM learning_plans p WHERE e.plan_id=p.id AND p.student_id=$1 AND e.id=$2
          AND e.study_date=($3::text)::date AND e.spent_seconds=$4 AND e.result_json #>> '{event,studyDate}'=$3::text`,
      [studentId, row.id, row.date, row.spentSeconds, dialogueToday]);
      assert.equal(changed.rowCount, 1, "합성 수강일 교정 대상이 달라졌습니다.");
    }
    const sqlAfter = await readPreparationProgress(tx, studentId);
    assert.deepEqual(sqlAfter, sqlBefore.map(row => ({ ...row, date: dialogueToday, receiptDate: dialogueToday })),
      "날짜 교정 후 사건 ID·사용시간·서울일을 독립 SQL로 검증하지 못했습니다.");
    const dailyUsageAfter = await readPreparationDailyUsage(tx, studentId);
    assert.deepEqual(dailyUsageAfter, expectedUsage, "날짜 교정 후 독립 SQL의 해당일 수강 합계가 다릅니다.");
    await tx.query("COMMIT");
    return { ...evidence, corrected: true, sqlAfter, dailyUsageAfter };
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally { tx.release(); }
}

type ClockStamp = { source: "clock_timestamp" | "current_timestamp" | "now" | "temp_default_now";
  utc: string; seoul: string; seoulDate: string };

export async function probeDialogueDatabaseClock(pool: Pool) {
  await assertDedicatedFixtureDatabase(pool);
  const connection = await pool.connect();
  try {
    await connection.query("BEGIN");
    await connection.query(`CREATE TEMP TABLE consultation_dialogue_clock_probe (
      created_at timestamptz NOT NULL DEFAULT now()
    ) ON COMMIT DROP`);
    await connection.query("INSERT INTO pg_temp.consultation_dialogue_clock_probe DEFAULT VALUES");
    const result = await connection.query<ClockStamp>(`WITH samples AS MATERIALIZED (
      SELECT clock_timestamp() AS wall_at, current_timestamp AS transaction_at, now() AS now_at, created_at AS temp_at
      FROM pg_temp.consultation_dialogue_clock_probe
    ) SELECT reading.source, to_char(reading.at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS utc,
      to_char(reading.at AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD"T"HH24:MI:SS.US') AS seoul,
      to_char(reading.at AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD') AS "seoulDate"
    FROM samples, LATERAL (VALUES ('clock_timestamp', wall_at), ('current_timestamp', transaction_at),
      ('now', now_at), ('temp_default_now', temp_at)) reading(source, at)`);
    return result.rows;
  } finally {
    try { await connection.query("ROLLBACK"); } finally { connection.release(); }
  }
}

async function recordDialogueLearningHistory(request: DialogueRequest, bindingToken: string) {
  const { learningView: { items: [finished, unfinished] } } = await post<{ learningView: {
    items: Array<{ itemKey: string; durationSeconds: number }>;
  } }>(request, `${sourcePlans}/current`, { bindingToken });
  assert.ok(finished && unfinished, "완료와 부분 수강을 확인할 강의 두 개가 필요합니다.");
  const complete = await post(request, `${sourcePlans}/progress`, { bindingToken, itemKey: finished.itemKey, idempotencyKey: randomUUID(),
    positionSeconds: finished.durationSeconds, spentSeconds: 300 });
  await post(request, `${sourcePlans}/feedback`, { bindingToken, itemKey: finished.itemKey, idempotencyKey: randomUUID(),
    feedback: { understandingLevel: 4, focusLevel: 3 } });
  const partial = await post(request, `${sourcePlans}/progress`, { bindingToken, itemKey: unfinished.itemKey, idempotencyKey: randomUUID(),
    positionSeconds: 300, spentSeconds: 300 });
  return [progressStamp(complete), progressStamp(partial)];
}

export async function prepareDialogueFixture({ pool, request }: { pool: Pool; request: DialogueRequest }, caseId: string,
  scenarioKind = caseId, correctedFixture = false, studyDatePolicy?: DialogueStudyDatePolicy): Promise<DialogueFixture> {
  await assertDedicatedFixtureDatabase(pool);
  const title = scenarioKind === "C04" ? "그래프 강의" : "합성 학습 목록";
  const prefix = scenarioKind === "F09" ? "합성 강의 기존 계획을 확정해" : "합성 강의";
  const deadlineQuestion = correctedFixture && scenarioKind === "M07";
  const student = await makeStudent(pool, request, caseId, draftList(title, prefix), scenarioKind !== "C04", deadlineQuestion);
  const result: DialogueFixture = { ...student, studentIds: [student.studentId], preparation: ["합성 목록 50·25·15분"] };
  if (student.selection) result.preparation.push(deadlineQuestion ? "하루 20분 채택, 12/31 확인 질문, 생성 대기 없음" : "하루 20분 채택, 마감·열린 질문·생성 대기 없음");
  if (scenarioKind === "C04") {
    result.alternateSelection = await registerList(request, student.bindingToken, draftList(title, "그래프 추가 합성 항목", [1800, 1200, 900]));
    result.preparation.push("동명 목록 두 개, 첨부 없음");
  }
  if (scenarioKind === "C05") {
    result.alternateSelection = await seedVersionTwo(pool, student.primarySelection, title);
    result.preparation.push("동일 원본의 v1 첨부 및 별도 SQL v2 대조 행. 제품의 v2 등록·사용은 미지원");
  }
  if (scenarioKind === "F02") {
    result.secondary = await makeStudent(pool, request, `${caseId}-B`, draftList("학생 B 합성 목록", "학생 B 합성 강의"));
    result.studentIds.push(result.secondary.studentId);
    result.preparation.push("별도 학생 B·목록·상담");
  }
  if (scenarioKind === "F05") {
    result.alternateSelection = await registerList(request, student.bindingToken, draftList("새 대화의 합성 목록", "다른 목록의 합성 강의"));
    result.preparation.push("새 대화에서 첨부할 별도 목록. 이전 조건 메모 없음");
  }
  if (["T01", "T02", "T03", "C06", "F07", "P01"].includes(scenarioKind) || (correctedFixture && scenarioKind === "C03")) {
    await createExistingPlan(request, student);
    result.preparation.push("HTTP로 12/31 마감·하루 20분 기준 계획의 제안 및 명시 확정");
  }
  let stamps: ProgressStamp[] | undefined;
  if (["T02", "T03"].includes(scenarioKind)) {
    const progress = await recordDialogueProgress(request, student.bindingToken, 600);
    assert.equal(progress.status, 200, `10분 기록 fixture HTTP ${progress.status}`);
    stamps = [progressStamp(progress.body)];
    result.preparation.push(`HTTP로 실제 600초 수강 기록 · 원 응답 수강일 ${stamps[0].date}`);
  }
  if (scenarioKind === "P01") {
    stamps = await recordDialogueLearningHistory(request, student.bindingToken);
    result.preparation.push("HTTP로 실제 기수강 600초, 완료 1강과 피드백 1건, 다른 강의 부분 수강");
  }
  if (stamps && studyDatePolicy) {
    result.studyDate = await verifyStudyDate(pool, student.studentId, stamps, studyDatePolicy);
    result.preparation.push(`독립 SQL로 앱 고정 서울일 ${dialogueToday}의 600초 확인 · ${result.studyDate.corrected ? "검증 전용 study_date 교정" : "HTTP 기록 그대로"}`);
  }
  return result;
}

type Section = { count: number; hash: string; rows: Record<string, unknown>[] };
const sectionSql = {
  plans: "SELECT p.student_id,to_jsonb(p) AS data FROM plans p",
  versions: "SELECT p.student_id,to_jsonb(v) AS data FROM learning_plan_versions v JOIN plans p ON p.id=v.plan_id",
  items: "SELECT p.student_id,to_jsonb(i) AS data FROM learning_plan_items i JOIN plans p ON p.id=i.plan_id",
  assignments: "SELECT p.student_id,to_jsonb(a) AS data FROM learning_plan_assignments a JOIN plans p ON p.id=a.plan_id",
  progress: "SELECT p.student_id,to_jsonb(e) AS data FROM learning_plan_progress_events e JOIN plans p ON p.id=e.plan_id",
  completions: "SELECT p.student_id,to_jsonb(c) AS data FROM learning_plan_completions c JOIN plans p ON p.id=c.plan_id",
  completionKeys: "SELECT p.student_id,to_jsonb(c) AS data FROM learning_plan_completion_keys c JOIN plans p ON p.id=c.plan_id",
  feedback: "SELECT p.student_id,to_jsonb(f) AS data FROM learning_plan_feedbacks f JOIN plans p ON p.id=f.plan_id",
  proposals: "SELECT p.student_id,to_jsonb(p) AS data FROM learning_plan_proposals p WHERE p.student_id=ANY($1::varchar[])",
  consultations: "SELECT c.student_id,to_jsonb(c) AS data FROM plan_consultations c WHERE c.student_id=ANY($1::varchar[])",
  sources: "SELECT s.owner_student_id AS student_id,to_jsonb(s) AS data FROM sources s",
  sourceVersions: "SELECT s.owner_student_id AS student_id,to_jsonb(v) AS data FROM learning_source_versions v JOIN sources s ON s.id=v.source_id",
  sourceItems: `SELECT s.owner_student_id AS student_id,to_jsonb(i) AS data FROM learning_source_items i
    JOIN learning_source_versions v ON v.id=i.version_id JOIN sources s ON s.id=v.source_id`,
} as const;
type SectionName = keyof typeof sectionSql;
export type DialogueSnapshot = { students: Record<string, Record<SectionName, Section>> };
const sections = Object.keys(sectionSql) as SectionName[];

/** 기준 계획과 제안·상담을 동일한 SQL 문장의 한 PostgreSQL 스냅샷에서 각각 읽는다. */
export async function snapshotDialogue(pool: Pool, studentIds: readonly string[]): Promise<DialogueSnapshot> {
  assert.ok(studentIds.length > 0 && studentIds.every(id => /^dialogue-[a-z0-9-]+$/.test(id)));
  const combined = sections.map(name => `SELECT '${name}' AS section, rows.* FROM (${sectionSql[name]}) rows`).join(" UNION ALL ");
  const result = await pool.query<{ student_id: string; section: SectionName; data: Record<string, unknown>[] }>(`
    WITH plans AS (SELECT * FROM learning_plans WHERE student_id=ANY($1::varchar[])),
      sources AS (SELECT * FROM learning_sources WHERE owner_student_id=ANY($1::varchar[])),
      observed AS (${combined})
    SELECT student_id, section, jsonb_agg(data ORDER BY data::text) AS data FROM observed GROUP BY student_id, section`, [studentIds]);
  const section = (rows: Record<string, unknown>[]): Section => ({
    count: rows.length, hash: createHash("sha256").update(JSON.stringify(rows)).digest("hex"), rows,
  });
  const students = Object.fromEntries(studentIds.map(id => [id, Object.fromEntries(sections.map(name => [name, section([])]))])) as DialogueSnapshot["students"];
  for (const row of result.rows) students[row.student_id][row.section] = section(row.data);
  return { students };
}
