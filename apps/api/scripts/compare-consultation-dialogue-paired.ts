import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

type Decision = "통과" | "실패" | "미검증";
type Judgment = { decision: Decision; firstFailTurn?: number; evidence?: string };
type Json = Record<string, any>;
type Turn = { caseId: string; step: number; phase?: string; observation?: Json; body?: Json; after?: Json; httpStatus?: number };
type PreviousRow = { id: string; name: string; group: "original" | "holdout"; final: Judgment; currentRun: string };
type ComparedRow = { id: string; name: string; later: Judgment };
const [previousFile, scoreDirectory, latestRunDirectory, outputDirectory] = process.argv.slice(2);
assert.ok(previousFile && scoreDirectory && latestRunDirectory && outputDirectory,
  "사용법  node --import tsx scripts/compare-consultation-dialogue-paired.ts <직전유효paired-cases.json> <새역사비교폴더> <새regression실행폴더> <직접비교출력폴더>");

const date = "2026-12-08";
const model = "gpt-6-luna";
const corpusHash = "7def73d0a5c22e7d7a6a6eb0e65e5fb18ccd030b";
const holdoutHash = "f104145a5ada410f5aa0ffe632efa04d2251ac72fac8072c94cf631dcda0c319";
const decisionNames = new Set<Decision>(["통과", "실패", "미검증"]);
function readJson<T>(path: string): T { return JSON.parse(readFileSync(path, "utf8")); }
function readLines<T>(path: string): T[] { return readFileSync(path, "utf8").trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }

function loadRun(directory: string) {
  const manifest = readJson<Json>(join(directory, "manifest.json"));
  const end = readJson<Json>(join(directory, "run-end.json"));
  assert.ok(manifest.date === date && manifest.model === model && manifest.corpusHash === corpusHash && manifest.holdoutHash === holdoutHash);
  assert.ok(end.sourceChangedDuringRun === false && end.finalSourceHash === manifest.sourceHash && end.clockAligned === true,
    "제품 지문 또는 실제 서울일이 준비되지 않은 원장입니다.");
  const turns = readLines<Turn>(join(directory, "turns.jsonl"));
  const ledger = readLines<Json>(join(directory, "provider-ledger.jsonl"));
  const reserved = ledger.filter(row => row.event === "reserved");
  const finished = ledger.filter(row => row.event === "finished");
  assert.equal(reserved.length, end.calls, "실행 종료 행과 제공사 예약 수가 다릅니다.");
  return { manifest, ordered: turns, calls: { reserved: reserved.length, finished: finished.length, cap: manifest.cap,
    failed: finished.filter(row => row.failure).length, rateLimit: finished.filter(row => row.status === 429).length,
    timeout: finished.filter(row => row.failure === "timeout").length, missingUsage: finished.filter(row => !row.usageReported).length } };
}

const previous = readJson<{ rows: PreviousRow[] }>(previousFile).rows;
const scored = readJson<{ original: ComparedRow[]; holdout: ComparedRow[] }>(join(scoreDirectory, "comparison.json"));
assert.equal(scored.original.length, 44);
assert.equal(scored.holdout.length, 12);
assert.equal(previous.length, 56);
assert.equal(previous.filter(item => item.group === "original").length, 44);
assert.equal(previous.filter(item => item.group === "holdout").length, 12);
const latest = loadRun(latestRunDirectory);
assert.equal(latest.manifest.suite, "regression");
assert.equal(latest.manifest.caseIds.length, 56);
const ids = new Set(previous.map(row => row.id));
assert.equal(ids.size, 56);
assert.deepEqual(new Set(latest.manifest.caseIds), ids);
const originalIds = new Set(scored.original.map(row => row.id));
assert.deepEqual(originalIds, new Set(previous.filter(row => row.group === "original").map(row => row.id)));
assert.deepEqual(new Set(scored.holdout.map(row => row.id)), new Set(previous.filter(row => row.group === "holdout").map(row => row.id)));
assert.deepEqual(readLines<Turn>(join(scoreDirectory, "original-after-turns.jsonl")), latest.ordered.filter(row => originalIds.has(row.caseId)),
  "신규 엄격 판정이 지정된 regression 원장에서 생성되지 않았습니다.");
const latestJudgments = new Map([...scored.original, ...scored.holdout].map(row => [row.id, row.later]));
const oldRuns = new Map<string, ReturnType<typeof loadRun>>();
const commonDirectory = dirname(resolve(latestRunDirectory));
function oldRun(id: string) {
  assert.match(id, /^[a-z0-9-]{6,60}$/);
  const existing = oldRuns.get(id);
  if (existing) return existing;
  const run = loadRun(join(commonDirectory, id));
  assert.equal(run.manifest.runId, id);
  oldRuns.set(id, run);
  return run;
}

const sections = ["plans", "versions", "items", "assignments", "progress", "completions", "completionKeys", "feedback", "sources", "sourceVersions", "sourceItems"];
function fixture(run: typeof latest, caseId: string) {
  const students = run.ordered.find(row => row.caseId === caseId && row.step === 0 && row.phase === undefined)?.after?.students;
  if (!students) return undefined;
  return Object.values<Json>(students).map(row => JSON.stringify({
    counts: Object.fromEntries(sections.map(name => [name, row[name].count])),
    sourceDurations: row.sourceItems.rows.map((item: Json) => item.duration_seconds).sort(),
    progressSeconds: row.progress.rows.map((item: Json) => [item.study_date, item.position_seconds, item.spent_seconds]).sort(),
    pending: row.consultations.rows.map((item: Json) => item.state_json.pendingProposal ?? null).sort(),
    conditionMarks: row.consultations.rows.map((item: Json) => item.state_json.conditions).sort(),
  })).sort();
}

const rows = previous.map(row => {
  const current = latestJudgments.get(row.id);
  assert.ok(current && decisionNames.has(current.decision) && decisionNames.has(row.final.decision));
  const lastRun = oldRun(row.currentRun);
  assert.ok(lastRun.manifest.caseIds.includes(row.id));
  const beforeFixture = fixture(lastRun, row.id), afterFixture = fixture(latest, row.id);
  const sameFixture = Boolean(beforeFixture && afterFixture && isDeepStrictEqual(beforeFixture, afterFixture));
  const comparable = sameFixture && row.final.decision !== "미검증" && current.decision !== "미검증";
  const change = !comparable ? "비교 불가" : (row.final.decision === current.decision ? `${current.decision} 유지`
    : current.decision === "통과" ? "개선" : "회귀");
  return { id: row.id, name: row.name, group: row.group, previous: row.final, latest: current, previousRun: row.currentRun, sameFixture, change };
});

function restartEvidence(run: typeof latest) {
  const turns = run.ordered.filter(turn => turn.caseId === "F04" && turn.phase === "case");
  const asked = turns.find(turn => turn.step === 1)?.body?.consultation;
  const recovery = turns.find(turn => turn.step === 2);
  const resumed = recovery?.body?.consultation;
  const chosen = turns.find(turn => turn.step === 3)?.body?.proposalCards?.[0]?.candidate?.conditions;
  const before = asked?.displayed ?? [], after = resumed?.displayed ?? [];
  const observed = recovery?.observation;
  const twoOptions = before.length === 2 && after.length === 2;
  return {
    strictRunnerFlag: observed?.comparisonRestored ?? null,
    structuralRunnerFlag: observed?.comparisonRestoredStructurally ?? null,
    independentlyEqualDisplayed: twoOptions && isDeepStrictEqual(before, after),
    independentlyEqualComparison: twoOptions && isDeepStrictEqual(asked?.comparison, resumed?.comparison),
    actualPidChanged: Number.isInteger(observed?.beforePid) && Number.isInteger(observed?.afterPid) && observed?.beforePid !== observed?.afterPid,
    orderedSeconds: after.map((item: Json) => item.estimate?.conditions?.availableSecondsPerDay),
    optionIdsPreserved: twoOptions && before.every((item: Json, index: number) => !!item.optionId && item.optionId === after[index]?.optionId),
    selectedProposalSeconds: chosen?.availableSecondsPerDay ?? null,
  };
}

type Row = typeof rows[number];
const count = <T extends string>(items: Row[], value: (row: Row) => T) =>
  Object.fromEntries([...new Set(items.map(value))].map(key => [key, items.filter(item => value(item) === key).length]));
const grouping = ["original", "holdout"] as const;
const totals = Object.fromEntries(grouping.map(group => {
  const matches = rows.filter(row => row.group === group);
  return [group, { previous: count(matches, row => row.previous.decision), latest: count(matches, row => row.latest.decision), change: count(matches, row => row.change) }];
}));
const previousRunIds = [...oldRuns.keys()];
const usage = { previous: previousRunIds.map(runId => ({ runId, ...oldRun(runId).calls })), latest: { runId: latest.manifest.runId, ...latest.calls } };
const previousF04 = previous.find(row => row.id === "F04")!;
const f04 = { previous: restartEvidence(oldRun(previousF04.currentRun)), latest: restartEvidence(latest) };
const output = resolve(outputDirectory);
mkdirSync(output);
writeFileSync(join(output, "paired-cases.json"), JSON.stringify({ totals, rows, usage, f04 }, null, 2) + "\n", { flag: "wx" });
const cell = (value: string) => value.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
const result = (judgment: Judgment) => cell(`${judgment.decision}${judgment.firstFailTurn ? `(${judgment.firstFailTurn}턴)` : ""} ${judgment.evidence ?? ""}`.trim());
const report = ["# 직전 유효 전수와 새 regression 비교", "", "직전의 최초·보완 유효 조합과 새 56개를 사례 ID로 연결했다. 동일 초기 fixture와 양쪽 검증 판정이 있는 경우에만 전이를 집계했다.", "",
  `직전 제공사 예약 ${usage.previous.reduce((sum, run) => sum + run.reserved, 0)}회 · 신규 예약 ${usage.latest.reserved}회.`, ""];
for (const group of grouping) {
  const items = rows.filter(row => row.group === group);
  report.push(`## ${group === "original" ? "원본 44개" : "고정 holdout 12개"}`, "",
    ...Object.entries(totals[group].change).map(([label, value]) => `- ${label} ${value}개`), "",
    "| 사례 | 직전 유효 판정 | 신규 판정 | 변화 |", "| --- | --- | --- | --- |",
    ...items.map(row => `| ${row.id} ${cell(row.name)} | ${result(row.previous)} | ${result(row.latest)} | ${row.change}${row.sameFixture ? "" : " (fixture 차이)"} |`), "");
}
report.push("## F04 서버 재시작 독립 관측", "", "표의 판정은 기존 엄격 채점 그대로다. 구조 동등성 및 제안 선택은 독립 관측이다.", "",
  ...Object.entries(f04).map(([arm, observed]) => `- ${arm === "previous" ? "직전" : "신규"} \`${JSON.stringify(observed)}\``), "");
writeFileSync(join(output, "paired-cases.md"), report.join("\n"), { flag: "wx" });
