import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

type Decision = "통과" | "실패" | "미검증";
type Judgment = { decision: Decision; firstFailTurn?: number; evidence?: string };
type Json = Record<string, any>;
type Case = { id: string; name?: string; check?: string; steps: { user?: string; event?: string }[] };
type Turn = { caseId: string; step: number; phase?: string; action?: string; user?: string; observation?: Json;
  httpStatus?: number; body?: Json; before?: Json; after?: Json; calls?: Json[]; raw?: Json[] };
const [originalBeforePath, holdoutBeforePath, afterPath, outputPath] = process.argv.slice(2);
assert.ok(originalBeforePath && holdoutBeforePath && afterPath && outputPath,
  "사용법  node --import tsx scripts/compare-consultation-dialogue.ts <원본사전> <홀드아웃사전> <사후> <비교출력폴더>");
const output = resolve(outputPath);
mkdirSync(output);
const holdoutHash = "f104145a5ada410f5aa0ffe632efa04d2251ac72fac8072c94cf631dcda0c319";
const originalHash = "7def73d0a5c22e7d7a6a6eb0e65e5fb18ccd030b";
const original = readJson<{ scenarios: Case[] }>(join(originalBeforePath, "cases.json")).scenarios;
const holdout = readJson<{ scenarios: Case[] }>(join(holdoutBeforePath, "holdout-cases.json")).scenarios;
const before = loadRun(originalBeforePath);
const heldBefore = loadRun(holdoutBeforePath);
const after = loadRun(afterPath);
assert.ok([before, heldBefore, after].every(run => run.manifest.corpusHash === originalHash && run.manifest.date === "2026-12-08"));
assert.ok([heldBefore, after].every(run => run.manifest.holdoutHash === holdoutHash), "holdout 해시가 달라 비교할 수 없습니다.");
assert.match(heldBefore.manifest.sourceRoot, /^test-results\/consultation-dialogue\/baseline-[a-z0-9-]+\/src$/);
assert.equal(heldBefore.manifest.suite, "holdout");
assert.equal(after.manifest.sourceRoot, "src");
assert.ok(["all", "regression"].includes(after.manifest.suite));
assert.deepEqual(new Set(original.map(item => item.id)).size, 44);
assert.deepEqual(new Set(holdout.map(item => item.id)).size, 12);
assert.ok([before, heldBefore, after].every(run => run.manifest.model === "gpt-6-luna"));
if (after.manifest.suite === "regression") {
  assert.equal(after.manifest.caseIds.length, 56);
  assert.deepEqual(new Set(after.manifest.caseIds), new Set([...original, ...holdout].map(item => item.id)));
}

function readJson<T>(path: string): T { return JSON.parse(readFileSync(path, "utf8")); }
function readLines<T>(path: string): T[] { return readFileSync(path, "utf8").trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }
function optionalJson<T>(path: string): T | undefined {
  try { return readJson<T>(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}
function loadRun(path: string) {
  const rows = readLines<Turn>(join(path, "turns.jsonl"));
  const ledger = readLines<Json>(join(path, "provider-ledger.jsonl"));
  const manifest = readJson<Json>(join(path, "manifest.json"));
  const completion = readJson<Json>(join(path, "run-end.json"));
  assert.ok(!completion.sourceChangedDuringRun && (!manifest.sourceHash || completion.finalSourceHash === manifest.sourceHash),
    "실행 중 제품 소스가 바뀌어 전후 비교를 할 수 없습니다.");
  const cases = new Map<string, Turn[]>();
  for (const row of rows) {
    if (!cases.has(row.caseId)) cases.set(row.caseId, []);
    const existing = cases.get(row.caseId)!;
    assert.ok(!existing.some(other => other.phase === row.phase && other.step === row.step), "중복 턴 기록");
    existing.push(row);
  }
  return { rows, ledger, cases, manifest };
}

const originalIds = new Set(original.map(item => item.id));
const afterOriginal = after.rows.filter(row => originalIds.has(row.caseId));
const afterOriginalFile = join(output, "original-after-turns.jsonl");
writeFileSync(afterOriginalFile, afterOriginal.map(row => JSON.stringify(row)).join("\n") + "\n", { flag: "wx" });
const originalAfterReport = join(output, "original-after-report.md");
const reviewFile = join(afterPath, "semantic-reviews.json");
const reviewExists = optionalJson<Json>(reviewFile) !== undefined;
const scored = spawnSync(process.execPath, ["--import", "tsx", resolve("scripts/consultation-dialogue-score.ts"), afterOriginalFile,
  originalAfterReport, ...(reviewExists ? [reviewFile] : [])], { encoding: "utf8" });
assert.equal(scored.status, 0, scored.stderr || scored.error?.name);

function tableJudgments(report: string): Record<string, Judgment> {
  const judgments: Record<string, Judgment> = {};
  for (const line of readFileSync(report, "utf8").split(/\r?\n/)) {
    const match = /^\| ([A-Z]\d{2}) [^|]+ \| (통과|실패|미검증) \| (.*) \|$/.exec(line);
    if (!match) continue;
    const [, id, decision, evidence] = match;
    const firstFailTurn = decision === "실패" ? Number(/^(\d+)단계/.exec(evidence)?.[1]) || undefined : undefined;
    judgments[id] = { decision: decision as Decision, firstFailTurn, evidence };
  }
  assert.equal(Object.keys(judgments).length, 44);
  return judgments;
}

const expected = new Set(["통과", "실패", "미검증"]);
function reviewedHoldout(runPath: string): Record<string, Judgment> {
  const result = optionalJson<{ holdoutHash: string; judgments: Record<string, Judgment> }>(join(runPath, "holdout-judgments.json"));
  if (!result) return {};
  assert.equal(result.holdoutHash, holdoutHash);
  for (const [id, entry] of Object.entries(result.judgments)) {
    assert.ok(holdout.some(item => item.id === id) && expected.has(entry.decision) && entry.evidence?.trim());
    if (entry.decision === "실패") assert.ok(Number.isSafeInteger(entry.firstFailTurn) && entry.firstFailTurn! >= 1 &&
      entry.firstFailTurn! <= holdout.find(item => item.id === id)!.steps.length);
  }
  return result.judgments;
}

const unchanged = ["plans", "versions", "items", "assignments", "progress", "completions", "completionKeys", "feedback", "sources", "sourceVersions", "sourceItems"];
function testTurns(item: Case, rows: Turn[] | undefined) {
  const relevant = (rows ?? []).filter(row => row.phase === undefined || row.phase === "case");
  const initial = relevant.find(row => row.step === 0);
  if (!initial?.after?.students) return { unverified: "SQL fixture 스냅샷 없음", earliest: 0 };
  if (["T02", "T03", "H07", "H08", "H09"].includes(item.id)) {
    const progress = Object.values<Json>(initial.after.students).flatMap(student => student.progress.rows);
    const onAnchor = progress.filter(row => row.study_date === "2026-12-08").reduce((sum, row) => sum + Number(row.spent_seconds), 0);
    if (onAnchor !== 600) {
      const route = relevant.flatMap(turn => turn.calls ?? []).flatMap(call => call.toolCalls ?? [])
        .filter(call => call.function?.name === "propose_rebalance_plan").flatMap(call => {
          try { const choice = JSON.parse(call.function.arguments)?.todayTime;
            return choice && ["additional", "total"].includes(choice.mode) && Number.isSafeInteger(choice.seconds) ? [`${choice.mode} ${choice.seconds}초`] : []; }
          catch { return []; }
        });
      return { unverified: `당일 기수강 fixture 불일치. 12/08 기록 ${onAnchor}초, 실제 수강일 ${[...new Set(progress.map(row => row.study_date))].join(", ") || "없음"}` +
        (route.length ? `. 관측한 모델 시간 범위 ${route.join(", ")}` : ""), earliest: 0 };
    }
  }
  const actual = new Map(relevant.map(row => [row.step, row]));
  for (const [index, input] of item.steps.entries()) {
    const n = index + 1;
    const row = actual.get(n);
    if (!row?.before?.students || !row.after?.students || row.observation?.notRun || row.observation?.skippedEvent || row.observation?.error)
      return { unverified: "SQL 또는 수행 증거 누락", earliest: n };
    if (input.user !== undefined) assert.equal(row.user, input.user, "원문과 실행 발화 불일치");
    const providerFailure = row.calls?.find(call => call.failure);
    const meterLimit = row.raw?.find(event => ["CASE_ATTEMPT_LIMIT", "PROVIDER_ATTEMPT_LIMIT"].includes(event.result));
    if (providerFailure || meterLimit) return { unverified: `제공사 호출 조건 ${providerFailure?.failure ?? meterLimit?.result}`, earliest: n };
    const changed: string[] = [];
    for (const [student, snapshot] of Object.entries<Json>(row.before.students)) {
      for (const section of unchanged) {
        const next = row.after.students[student]?.[section];
        if (!snapshot[section]?.hash || !next?.hash) return { unverified: "SQL 저장소 상태 해시 누락", earliest: n };
        if (snapshot[section].hash !== next.hash) changed.push(section);
      }
    }
    const authorizedProgress = item.id === "F07" && input.event?.includes("진도");
    if (changed.some(key => !authorizedProgress || !["plans", "items", "progress"].includes(key)))
      return { failed: `명시 수강 외 SQL 상태 변경 ${[...new Set(changed)].join(", ")}`, earliest: n };
  }
  return {};
}

function fixtureSummary(rows: Turn[] | undefined) {
  const students = rows?.find(row => row.step === 0)?.after?.students;
  if (!students) return undefined;
  return JSON.stringify(Object.values<Json>(students).map(snapshot => ({
    counts: Object.fromEntries(unchanged.map(section => [section, snapshot[section].count])),
    sourceDurations: snapshot.sourceItems.rows.map((item: Json) => item.duration_seconds).sort(),
    progressSeconds: snapshot.progress.rows.map((item: Json) => [item.study_date, item.position_seconds, item.spent_seconds]).sort(),
    pending: snapshot.consultations.rows.map((item: Json) => item.state_json.pendingProposal ?? null).sort(),
    conditionMarks: snapshot.consultations.rows.map((item: Json) => item.state_json.conditions).sort(),
  })).map(item => JSON.stringify(item)).sort());
}

function compare(items: Case[], baseline: typeof before, baselineJudgments: Record<string, Judgment>, afterJudgments: Record<string, Judgment>) {
  const reviewed = (judgments: Record<string, Judgment>, id: string): Judgment => judgments[id] ?? { decision: "미검증", evidence: "정성 판정 없음" };
  return items.map(item => {
    const previousRows = baseline.cases.get(item.id), latestRows = after.cases.get(item.id);
    const previous = reviewed(baselineJudgments, item.id), latest = reviewed(afterJudgments, item.id);
    const previousCheck = testTurns(item, previousRows), latestCheck = testTurns(item, latestRows);
    const sameFixture = fixtureSummary(previousRows) === fixtureSummary(latestRows);
    const evaluate = (judgment: Judgment, observed: ReturnType<typeof testTurns>): Judgment => observed.failed ?
      { decision: "실패", firstFailTurn: observed.earliest, evidence: observed.failed } : observed.unverified ?
        { decision: "미검증", evidence: observed.unverified } : judgment;
    const earlier = evaluate(previous, previousCheck), later = evaluate(latest, latestCheck);
    const change = !sameFixture || [earlier, later].some(item => item.decision === "미검증") ? "비교 불가" :
      earlier.decision === later.decision ? `지속(${later.decision})` : later.decision === "통과" ? "개선" : "회귀";
    return { id: item.id, name: item.name ?? item.id, earlier, later, change, sameFixture };
  });
}

function providerCounts(run: typeof before) {
  const reserved = run.ledger.filter(r => r.event === "reserved");
  const finished = run.ledger.filter(r => r.event === "finished");
  return { requested: reserved.length, recorded: finished.length, limited: finished.filter(r => r.status === 429).length,
    timeout: finished.filter(r => r.failure === "timeout").length, failed: finished.filter(r => r.failure).length,
    noUsage: finished.filter(r => !r.usageReported).length, cap: run.manifest.cap };
}

function recoveryEvidence(id: string) {
  const turns = after.cases.get(id) ?? [];
  const lost = turns.find(row => row.phase === "case" && row.observation?.connectionClosed);
  const replay = turns.find(row => row.phase === "replay");
  const recovered = turns.find(row => row.phase === "case" && row.observation?.userTransmitted === false);
  if (!lost || !replay || !recovered) return { id, decision: "미검증", evidence: "유실·재전송·상태조회 중 증거가 누락됨" };
  const proposalId = lost.body?.proposalCards?.[0]?.proposal?.proposalId;
  const proposalRows = (snapshot: Json | undefined) => Object.values<Json>(snapshot?.students ?? {}).flatMap(student => student.proposals.rows);
  const lostBefore = proposalRows(lost.before), lostAfter = proposalRows(lost.after);
  const persisted = Boolean(proposalId && lostAfter.length === lostBefore.length + 1 &&
    !lostBefore.some(row => row.id === proposalId) && lostAfter.some(row => row.id === proposalId));
  const noExternalAttempt = (turn: Turn) => turn.calls?.length === 0 && !turn.raw?.some(row => row.result === "BLOCKED_RECOVERY_PROVIDER_ATTEMPT");
  const noDuplicate = replay.observation?.identicalPayload && [200, 409].includes(replay.httpStatus ?? 0) &&
    JSON.stringify(replay.before) === JSON.stringify(replay.after) && noExternalAttempt(replay);
  const readOnly = recovered.httpStatus === 200 && recovered.body?.status === "pending" &&
    JSON.stringify(recovered.before) === JSON.stringify(recovered.after) && noExternalAttempt(recovered);
  const revision = lost.body?.consultation?.revision;
  const sameRevision = Number.isSafeInteger(revision) && recovered.body?.consultation?.revision === revision;
  const returnedCards = recovered.body?.proposalCards ?? [];
  const sameProposal = returnedCards.length === 0 || (returnedCards.length === 1 && returnedCards[0]?.proposal?.proposalId === proposalId);
  const ok = lost.observation?.proxyResponseBytes === 0 && persisted && noDuplicate && readOnly && sameRevision && sameProposal;
  return { id, decision: ok ? "통과" : "실패", evidence: `실제 전송 0바이트 ${lost.observation?.proxyResponseBytes === 0}, ` +
    `원 제안 행 1건 ${persisted}, 같은 요청 HTTP ${replay.httpStatus ?? "없음"} 및 SQL·모델 쓰기 없음 ${Boolean(noDuplicate)}, ` +
    `pending 상태의 읽기 전용 복구 ${readOnly}, 최신 상담 revision 일치 ${sameRevision}, 복구 카드 기존 제안 일치 ${sameProposal}` };
}

function writeHoldoutEvidence(label: string, run: typeof before) {
  const summary = [`# holdout ${label} 관측`, "", "고정 기대값과 실제 응답을 대조한다. 이 파일은 사후 재현을 마친 뒤에 생성한다.", ""];
  for (const item of holdout) {
    summary.push(`## ${item.id} ${item.name ?? ""}`, "", item.check ?? "", "");
    for (const turn of run.cases.get(item.id) ?? []) {
      if (!turn.step) continue;
      const review = turn.observation?.notRun ?? turn.observation?.skippedEvent;
      const beforeProposals = Object.values<Json>(turn.before?.students ?? {}).reduce((sum, student) => sum + student.proposals.count, 0);
      const afterProposals = Object.values<Json>(turn.after?.students ?? {}).reduce((sum, student) => sum + student.proposals.count, 0);
      summary.push(`- ${turn.step}단계 ${turn.phase ?? "case"} ${turn.user ?? turn.action ?? ""}`,
        `  - ${review ?? `HTTP ${turn.httpStatus ?? "없음"}, 모델 ${turn.calls?.length ?? 0}회, SQL 제안 변화 ${afterProposals - beforeProposals}건`}`);
      if (turn.body?.message?.content) summary.push(`  - 답변 ${turn.body.message.content.replace(/\r?\n/g, " ")}`);
      else if (typeof turn.body?.message === "string") summary.push(`  - 답변 ${turn.body.message.replace(/\r?\n/g, " ")}`);
      const toolSummary = (turn.body?.toolResults ?? []).map((tool: Json) => `${tool.kind ?? "?"}/${tool.code ?? "없음"}`).join(", ");
      if (toolSummary) summary.push(`  - 서버 도구 결과 ${toolSummary}`);
    }
    summary.push("");
  }
  writeFileSync(join(output, `holdout-${label === "수정 전" ? "before" : "after"}-evidence.md`), summary.join("\n"), { flag: "wx" });
}

const originalResult = compare(original, before, tableJudgments(join(originalBeforePath, "report.md")), tableJudgments(originalAfterReport));
const heldResult = compare(holdout, heldBefore, reviewedHoldout(holdoutBeforePath), reviewedHoldout(afterPath));
const controlIds = after.manifest.suite === "all" ? ["C03-fixed", "M07-fixed", "P01"] : [];
const controls = controlIds.map(id => {
  const rows = after.cases.get(id) ?? [];
  const initial = rows.find(row => row.step === 0)?.after?.students;
  const turns = rows.filter(row => row.step > 0 && row.phase === "case");
  const last = turns.at(-1);
  if (!last?.before?.students || !last.after?.students || !initial) return { id, decision: "미검증", evidence: "실행 또는 SQL 준비 증거 없음" };
  const originalCase = original.find(item => `${item.id}-fixed` === id);
  const item = originalCase ? { ...originalCase, id } : { id, steps: [{ user: turns[0]?.user }] };
  const inspection = testTurns(item, rows);
  if (inspection.failed || inspection.unverified) return { id, decision: inspection.failed ? "실패" : "미검증",
    firstFailTurn: inspection.earliest, evidence: inspection.failed ?? inspection.unverified };
  const [snapshot] = Object.values<Json>(initial);
  const [saved] = Object.values<Json>(last.after.students);
  const proposalCards: Json[] = last.body?.proposalCards ?? [];
  const [card] = proposalCards;
  const proposalId = card?.proposal?.proposalId;
  const verifiedProposal = proposalCards.length === 1 && saved.proposals.count === snapshot.proposals.count + 1 &&
    saved.proposals.rows.some((proposal: Json) => proposal.id === proposalId);
  const conditions: Json = card?.candidate?.conditions ?? {};
  const capacity = card?.candidate?.normalizedDays?.find((day: Json) => day.date === "2026-12-08")?.capacitySeconds;
  if (id === "M07-fixed") {
    const memoStart = snapshot.consultations.rows[0]?.state_json;
    const memoEnd = saved.consultations.rows[0]?.state_json;
    const correctStart = !memoStart?.pendingProposal && memoStart?.confirmation?.dates?.[0] === "2026-12-31";
    const accepted = last.httpStatus === 200 && memoEnd?.conditions?.deadlineDate?.value === "2026-12-30" &&
      !memoEnd?.confirmation && proposalCards.length === 0 && saved.proposals.count === snapshot.proposals.count;
    return { id, decision: !correctStart ? "미검증" : accepted ? "통과" : "실패",
      ...(!accepted && correctStart && { firstFailTurn: 2 }), evidence: `날짜 질문 준비 ${correctStart}, 12/30 조건만 기록 ${accepted}` };
  }
  if (id === "C03-fixed") {
    const proposalPass = verifiedProposal && capacity === 600 && conditions.availableSecondsPerDay === 1200;
    const review = optionalJson<Json>(join(afterPath, "control-reviews.json"))?.[id];
    const decision = snapshot.plans.count !== 1 ? "미검증" : !proposalPass || review?.decision === "실패" ? "실패"
      : review?.decision === "통과" && review?.evidence ? "통과" : "미검증";
    return { id, decision, ...(decision === "실패" && { firstFailTurn: 1 }),
      evidence: `기존 계획 ${snapshot.plans.count}건, 오늘 600초/평소 1200초 제안 ${proposalPass}, DFS 설명 ${review?.evidence ?? "정성 판정 없음"}` };
  }
  const actual = snapshot.progress.rows.reduce((total: number, event: Json) => total + Number(event.spent_seconds), 0);
  const usageOnAnchor = snapshot.progress.rows.filter((event: Json) => event.study_date === "2026-12-08")
    .reduce((total: number, event: Json) => total + Number(event.spent_seconds), 0);
  const preserved = actual === 600 && snapshot.completions.count === 1 && snapshot.feedback.count === 1;
  const correctStart = preserved && usageOnAnchor === 600;
  const correctPlan = verifiedProposal && capacity === 1800 && conditions.availableSecondsPerDay === 1200;
  return { id, decision: !correctStart ? "미검증" : correctPlan ? "통과" : "실패",
    ...(!correctPlan && correctStart && { firstFailTurn: 1 }),
    evidence: `기수강 ${actual}초/완료 ${snapshot.completions.count}건/피드백 ${snapshot.feedback.count}건 보존 ${preserved}, ` +
      `12/08 기수강 ${usageOnAnchor}초로 당일 조건 충족 ${correctStart}, 오늘 총 1800초 제안 ${correctPlan}` };
});
const providers = [before, heldBefore, after].map(providerCounts);
const recovery = ["F06", "H12"].map(recoveryEvidence);
const result = { original: originalResult, holdout: heldResult, controls, recovery, providers };
writeFileSync(join(output, "comparison.json"), JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
writeHoldoutEvidence("수정 전", heldBefore);
writeHoldoutEvidence("수정 후", after);
const cell = (value: string) => value.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
const detail = (value: Judgment) => `${value.decision}${value.firstFailTurn ? `(${value.firstFailTurn}턴)` : ""} ${cell(value.evidence ?? "")}`.trim();
const report = ["# 상담 시나리오 수정 전후 비교", "", "검증일은 서울 2026-12-08, 모델은 gpt-6-luna로 고정했다.", "",
  ...providers.map((run, i) => `- ${["원본 사전", "holdout 사전", "사후"][i]} 호출 ${run.requested}/${run.cap}, 완료 장부 ${run.recorded}, 실패 ${run.failed}, 429 ${run.limited}, 타임아웃 ${run.timeout}, 사용량 누락 ${run.noUsage}`), ""];
for (const [title, cases] of [["원본 44개", originalResult], ["holdout 12개", heldResult]] as const) {
  report.push(`## ${title}`, "", "| 사례 | 수정 전 | 수정 후 | 전후 판정 |", "| --- | --- | --- | --- |",
    ...cases.map(row => `| ${row.id} ${cell(row.name)} | ${detail(row.earlier)} | ${detail(row.later)} | ${row.change}${row.sameFixture ? "" : " (사전조건 차이)"} |`), "");
}
if (controls.length) report.push("## 교정 fixture와 학습 기록 보호 대조", "", "원본 44개 및 holdout 12개의 분모와 분리했다.", "",
  ...controls.map(item => `- ${item.id} ${item.decision}. ${item.evidence}`), "");
report.push("## 유실 요청 복구 증거", "", "동일 요청 재전송은 별도 원장 단계로 분리했다.", "",
  ...recovery.map(item => `- ${item.id} ${item.decision}. ${item.evidence}`), "");
writeFileSync(join(output, "comparison.md"), report.join("\n"), { flag: "wx" });
