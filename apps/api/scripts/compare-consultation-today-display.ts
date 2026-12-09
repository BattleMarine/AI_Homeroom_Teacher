import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readExternalDialogueCorpus, type DialogueScenario } from "./consultation-dialogue-corpus.js";

type Json = Record<string, unknown>;
type Decision = "통과" | "실패" | "미검증";
type Judgment = { decision: Decision; firstFailTurn?: number; evidence: string };
type Case = DialogueScenario & { name: string; check: string };
type Turn = { caseId: string; step: number; phase?: string; user?: string; action?: string; httpStatus?: number | null;
  body?: Json; raw?: Json[]; calls?: Json[]; before?: Json; after?: Json; observation?: Json };
type Channel = "raw" | "visible";
type Arm = "before" | "after";
type RunSpec = { id: string; arm: Arm; suite: string; expected: number; historical: boolean };
type Manual = { cases: Record<string, Partial<Record<Channel, Judgment>>>;
  semanticReviews: Record<Channel, Record<string, Record<string, Judgment>>> };

const date = "2026-12-08";
const model = "gpt-6-luna";
const baselineHash = "748a21dad096d5306ff199b05a4b26c5f2e72e9aa2b4b777dead32cf34ea0ec5";
const displayCheckpointHash = "cbbb2a6b53bc9440942770e48cfb381c122063a879fb7d31be4943fb9d45ed28";
const corpusHash = "7def73d0a5c22e7d7a6a6eb0e65e5fb18ccd030b";
const holdoutHash = "f104145a5ada410f5aa0ffe632efa04d2251ac72fac8072c94cf631dcda0c319";
const externalHash = "e1544566caf6d7d46a1cc21082970b8820c1732364cf4b2501daaa3d4b8ea2bf";
const frozenRubricHash = "a71f41a2425b6947f62cd66e01f7f95425c355e42d124906f9da8f40073e1870";
const arms = ["before", "after"] as const;
const channels = ["raw", "visible"] as const;
const protection = ["plans", "versions", "items", "assignments", "progress", "completions", "completionKeys", "feedback",
  "sources", "sourceVersions", "sourceItems"] as const;
const fixtureWriteEvents = new Set(["기존 계획", "오늘 10분 기수강", "다른 탭에서 실제 진도 기록"]);
const runs: RunSpec[] = [
  { id: "luna-restored-restart-20261209", arm: "before", suite: "all", expected: 14, historical: true },
  { id: "luna-restored-additional-six-20261209", arm: "before", suite: "all", expected: 6, historical: true },
  { id: "luna-display-before-36-20261209", arm: "before", suite: "display-baseline", expected: 36, historical: false },
  { id: "luna-display-before-external-20261209", arm: "before", suite: "external", expected: 12, historical: false },
  { id: "luna-display-after-regression-20261209", arm: "after", suite: "regression", expected: 56, historical: false },
  { id: "luna-display-after-external-20261209", arm: "after", suite: "external", expected: 12, historical: false },
];
const structuredRuns: RunSpec[] = [
  { ...runs[4], arm: "before", historical: true },
  { ...runs[5], arm: "before", historical: true },
  { id: "luna-structured-today-regression-20261209", arm: "after", suite: "regression", expected: 56, historical: false },
  { id: "luna-structured-today-external-20261209", arm: "after", suite: "external", expected: 12, historical: false },
];

const object = (value: unknown): Json => value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
const list = (value: unknown): Json[] => Array.isArray(value) ? value.map(object) : [];
const content = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value : undefined;
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const readLines = <T>(data: Buffer): T[] => data.toString("utf8").split(/\r?\n/u).filter(line => line.trim()).map(line => JSON.parse(line));
const byStatus = (items: Json[], key: string) => Object.fromEntries([...new Set(items.map(row => String(row[key] ?? "미기록")))].sort()
  .map(value => [value, items.filter(row => String(row[key] ?? "미기록") === value).length]));

export function readRun(spec: RunSpec, improvedHash: string, expectedCases: Set<string>, frozenFiles: Record<string, Buffer>, structured = false) {
  const folder = join("test-results", "consultation-dialogue", spec.id);
  const hashes: Record<string, string> = {};
  const read = (file: string) => {
    const bytes = readFileSync(join(folder, file));
    hashes[file] = sha256(bytes);
    return bytes;
  };
  const json = (file: string): Json => JSON.parse(read(file).toString("utf8"));
  const manifest = json("manifest.json");
  const end = json("run-end.json");
  const preflight = json("preflight.json");
  const digest = spec.arm === "before" ? structured ? displayCheckpointHash : baselineHash : improvedHash;
  assert.equal(manifest.runId, spec.id);
  assert.equal(manifest.suite, spec.suite);
  assert.equal(manifest.sourceHash, digest);
  assert.equal(end.finalSourceHash, digest);
  assert.equal(end.sourceChangedDuringRun, false);
  if (!spec.historical || structured) {
    assert.equal(manifest.expectedSourceHash, digest);
    assert.equal(manifest.sourceRoot, !structured && spec.arm === "before" ? "test-results/consultation-dialogue/baseline-display-20261209/src" : "src");
  }
  assert.equal(manifest.model, model);
  assert.equal(manifest.date, date);
  assert.equal(manifest.alignedClock, true);
  assert.equal(manifest.studyDatePolicy, "native");
  assert.equal(manifest.noExternalRetry, true);
  assert.ok(end.fixtureReady === true && end.clockAligned === true && end.alignedClock === true);
  assert.equal(end.applicationSeoulDate, date);
  assert.equal(end.databaseSeoulDate, date);
  assert.equal(preflight.sourceHashAfterFixture, digest);
  assert.equal(preflight.providerCalls, 0);
  const caseIds = manifest.caseIds as string[];
  assert.ok(Array.isArray(caseIds) && caseIds.every(id => expectedCases.has(id)));
  assert.equal(caseIds.length, spec.expected);
  assert.equal(new Set(caseIds).size, spec.expected);
  assert.equal(end.cases, spec.expected);
  assert.deepEqual(preflight.preparedCases, caseIds);
  assert.deepEqual(preflight.failedCases, []);
  assert.equal(manifest.corpusHash, corpusHash);
  assert.ok(read("cases.json").equals(frozenFiles.original));
  if (spec.suite === "external") {
    assert.equal(manifest.externalSha256, externalHash);
    assert.ok(read("external-cases.json").equals(frozenFiles.external));
  } else {
    assert.equal(manifest.holdoutHash, holdoutHash);
    assert.ok(read("holdout-cases.json").equals(frozenFiles.holdout));
  }

  const turns = readLines<Turn>(read("turns.jsonl"));
  assert.deepEqual(new Set(turns.map(row => row.caseId)), new Set(caseIds));
  const ledger = readLines<Json>(read("provider-ledger.jsonl"));
  const reserved = ledger.filter(row => row.event === "reserved");
  const finished = ledger.filter(row => row.event === "finished");
  const reservedById = new Map(reserved.map(row => [row.id, row]));
  const finishedById = new Map(finished.map(row => [row.id, row]));
  assert.equal(reserved.length, end.calls);
  assert.equal(reservedById.size, reserved.length);
  assert.equal(finishedById.size, finished.length);
  assert.ok(reserved.every((row, index) => row.id === index + 1), "제공사 예약 일련번호가 이어지지 않습니다.");
  const clocks = readLines<Json>(read("provider-clock.jsonl"));
  const allowedClocks = clocks.filter(clock => clock.decision === "allow");
  const clockByOrdinal = new Map(allowedClocks.map(clock => [clock.nextOrdinal, clock]));
  if (reserved.length > 0) assert.ok(allowedClocks.length >= reserved.length);
  const turnCalls = new Map<unknown, string>();
  for (const turn of turns) for (const call of turn.calls ?? []) {
    assert.ok(!turnCalls.has(call.id));
    turnCalls.set(call.id, `${turn.caseId}:${turn.step}:${turn.phase ?? "case"}`);
  }
  for (const [id, request] of reservedById) {
    const clock = clockByOrdinal.get(id);
    assert.ok(clock?.fixtureReady && clock.clockAligned && clock.alignedClock && clock.modelMatches);
    assert.equal(clock.expectedModel, model);
    assert.equal(clock.expectedSeoulDate, date);
    assert.deepEqual(clock.systemSeoulDates, [date]);
    assert.equal(clock.providerScope, request.caseId);
    assert.equal(turnCalls.get(id), request.caseId);
  }
  for (const [id, reply] of finishedById) assert.equal(reservedById.get(id)?.caseId, reply.caseId);
  assert.equal(turnCalls.size, reserved.length);

  const numeric = (row: Json, key: string) => typeof row[key] === "number" ? row[key] as number : undefined;
  const usage = ["promptTokens", "completionTokens", "totalTokens", "cachedTokens", "reasoningTokens", "credits"].map(key => {
    const values = finished.map(row => numeric(object(row.usage), key)).filter((value): value is number => value !== undefined);
    return [key, { reported: values.length, total: values.length ? values.reduce((sum, value) => sum + value, 0) : null }];
  });
  const count = { reserved: reserved.length, finished: finished.length, unfinished: reserved.length - finished.length,
    failed: finished.filter(row => !!row.failure || typeof row.status === "number" && row.status >= 400).length,
    status: byStatus(finished, "status"), failure: byStatus(finished.filter(row => row.failure), "failure"),
    missingUsage: finished.filter(row => row.usageReported !== true).length, usage: Object.fromEntries(usage),
    blockedBeforeProvider: clocks.length - allowedClocks.length, allowedWithoutReservation: allowedClocks.length - reserved.length,
    cap: manifest.cap, interruption: end.fatalProvider ?? null };
  return { spec, manifest, hashes, caseIds, turns, count, status: { digest, date, model } };
}

function apiText(turn?: Turn) { return content(object(turn?.body?.message).content) ?? content(turn?.body?.message); }
function displayText(turn?: Turn) {
  const presentation = object(turn?.body?.todayTimePresentation);
  const summary = content(presentation.content);
  return summary ? [summary, content(presentation.independentAnswer)].filter(Boolean).join("\n\n") : apiText(turn);
}

export function validateSteps(item: Case, turns: Turn[]) {
  const main = turns.filter(row => row.step > 0 && (!row.phase || row.phase === "case"));
  assert.equal(main.length, item.steps.length, `${item.id}의 본단계 수가 다릅니다.`);
  const fixture = turns.filter(row => row.step === 0 && !row.phase);
  assert.equal(fixture.length, 1, `${item.id}의 초기 기록이 중복되거나 없습니다.`);
  assert.equal(fixture[0].observation?.fixtureFrom, item.fixtureFrom);
  for (const [index, step] of item.steps.entries()) {
    const row = main[index];
    assert.equal(row.step, index + 1);
    if (step.user) assert.equal(row.user, step.user, `${item.id}/${row.step} 사용자 발화가 다릅니다.`);
    else assert.equal(row.action, step.event, `${item.id}/${row.step} 고정 이벤트가 다릅니다.`);
  }
  return { main, fixture: fixture[0], supplemental: turns.filter(row => row.phase && row.phase !== "case") };
}

function fixtureSignature(state: Json | undefined) {
  const students = Object.values(object(state?.students)).map(object);
  if (!students.length) return undefined;
  return students.map(student => JSON.stringify({
    counts: [...protection, "proposals", "consultations"].map(key => object(student[key]).count),
    sourceDurations: list(object(student.sourceItems).rows).map(row => row.duration_seconds).sort(),
    study: list(object(student.progress).rows).map(row => [row.study_date, row.position_seconds, row.spent_seconds]).sort(),
    conditions: list(object(student.consultations).rows).map(row => object(row.state_json).conditions).sort(),
  })).sort();
}

function evidence(turn: Turn) {
  const snapshot = (side: Json | undefined) => object(side?.students);
  const before = snapshot(turn.before), after = snapshot(turn.after);
  const hasSections = (students: Json) => Object.values(students).every(student => [...protection, "consultations", "proposals"]
    .every(key => typeof object(object(student)[key]).hash === "string"));
  const known = Object.keys(before).length > 0 && isDeepStrictEqual(Object.keys(before).sort(), Object.keys(after).sort()) &&
    hasSections(before) && hasSections(after);
  const changed = (key: string) => Object.keys(before).some(id => object(object(before[id])[key]).hash !== object(object(after[id])[key]).hash);
  const sections = known ? protection.filter(changed) : undefined;
  const proposedRows = (students: Json) => Object.values(students).flatMap(student => list(object(object(student).proposals).rows));
  const originalProposals = proposedRows(before), newProposals = proposedRows(after);
  const cards = list(turn.body?.proposalCards);
  const relatedProposals = cards.map(card => {
    const id = object(card.proposal).proposalId;
    const saved = newProposals.find(row => row.id === id);
    const candidate = object(card.candidate);
    const savedCandidate = object(object(saved?.input_json).candidate);
    return { kind: known && typeof id === "string" ? saved ? originalProposals.some(row => row.id === id) ? "복구·재표시" : "새 SQL 행" : "SQL 행 없음" : "미검증",
      savedStatus: saved?.status, conditions: candidate.conditions,
      storedCandidateEqual: Object.keys(savedCandidate).length ? isDeepStrictEqual(candidate, savedCandidate) : null,
      day: list(candidate.normalizedDays).find(row => row.date === date),
      assignedSeconds: list(candidate.assignments).filter(row => row.date === date).reduce((sum, row) => sum + Number(row.durationSeconds ?? 0), 0),
      spentSeconds: list(object(candidate.progressSnapshot).dailyUsage).find(row => row.studyDate === date)?.spentSeconds };
  });
  const facts = object(turn.body?.todayTimePresentation);
  const rawTools = list(turn.raw).flatMap(row => list(row.toolCalls).map(call => object(call.function)));
  const todayRequests = rawTools.flatMap(tool => {
    if (typeof tool.arguments !== "string") return [];
    try {
      const todayTime = object(object(JSON.parse(tool.arguments)).todayTime);
      return Object.keys(todayTime).length ? [{ name: tool.name, mode: todayTime.mode, seconds: todayTime.seconds }] : [];
    } catch {
      return [];
    }
  });
  const displayCandidate = relatedProposals.length === 1 ? relatedProposals[0] : undefined;
  const primary = cards.length === 1 ? newProposals.find(row => row.id === object(cards[0].proposal).proposalId)?.student_id : undefined;
  const sqlStudy = typeof primary === "string" ? list(object(object(after[primary]).progress).rows).filter(row => row.study_date === date)
    .reduce((sum, row) => sum + Number(row.spent_seconds ?? 0), 0) : undefined;
  const expectedModeTotal = typeof facts.requestedSeconds === "number" && typeof sqlStudy === "number" && ["additional", "total"].includes(String(facts.mode))
    ? facts.requestedSeconds + (facts.mode === "additional" ? sqlStudy : 0) : undefined;
  const displayCheck = content(facts.content) && displayCandidate?.day && sqlStudy !== undefined ? {
    date: facts.date === date,
    spent: facts.spentSeconds === sqlStudy && facts.spentSeconds === (displayCandidate.spentSeconds ?? 0),
    total: facts.totalLimitSeconds === displayCandidate.day.capacitySeconds && facts.totalLimitSeconds === expectedModeTotal,
    available: facts.availableSeconds === Math.max(0, Number(displayCandidate.day.capacitySeconds) - sqlStudy),
    assigned: facts.assignedSeconds === displayCandidate.assignedSeconds,
    requested: todayRequests.length === 1 ? facts.mode === todayRequests[0].mode && facts.requestedSeconds === todayRequests[0].seconds : null,
    storedCandidateEqual: displayCandidate.storedCandidateEqual,
  } : undefined;
  return { step: turn.step, phase: turn.phase, status: turn.httpStatus, action: turn.action,
    notRun: turn.observation?.notRun, skippedEvent: turn.observation?.skippedEvent, transportFailure: turn.observation?.failure,
    apiText: apiText(turn), displayText: displayText(turn), presentationUsed: !!content(facts.content),
    providerAnswers: list(turn.raw).map(row => content(row.providerAnswer)).filter(Boolean),
    rawToolNames: rawTools.map(tool => tool.name), todayRequests,
    toolResults: list(turn.body?.toolResults).map(row => ({ tool: row.tool, kind: row.kind, code: row.code })),
    stateChanged: turn.body?.stateChanged, protectedChanges: sections,
    consultationChanged: known ? changed("consultations") : undefined,
    proposalRows: known ? { before: originalProposals.length, after: newProposals.length, changed: changed("proposals") } : undefined,
    cards: relatedProposals, sqlStudy, displayFacts: Object.keys(facts).length ? facts : undefined, displayCheck };
}

const decisionNames = new Set(["통과", "실패", "미검증"]);
function hydrateReviews(files: string[], original: Map<string, Case>, manual: Map<string, Case>) {
  const createArm = (): Manual => ({ cases: {}, semanticReviews: { raw: {}, visible: {} } });
  const result = { before: createArm(), after: createArm() };
  const validate = (value: unknown, item: Case): Judgment => {
    const entry = object(value);
    assert.ok(decisionNames.has(String(entry.decision)) && content(entry.evidence), `${item.id} 정성 근거가 없습니다.`);
    if (entry.firstFailTurn !== undefined || entry.decision === "실패")
      assert.ok(typeof entry.firstFailTurn === "number" && Number.isInteger(entry.firstFailTurn) && entry.firstFailTurn >= 1 && entry.firstFailTurn <= item.steps.length);
    return entry as Judgment;
  };
  for (const file of files) {
    const supplement = object(JSON.parse(readFileSync(file, "utf8")));
    assert.equal(supplement.schemaVersion, 1);
    for (const arm of arms) {
      const reviews = object(supplement[arm]);
      for (const [id, variants] of Object.entries(object(reviews.cases))) {
        const item = manual.get(id);
        assert.ok(item, `고정 H/N 사례가 아닙니다: ${id}`);
        for (const channel of channels) {
          const value = object(variants)[channel];
          if (value === undefined) continue;
          const combined = result[arm].cases[id] ??= {};
          assert.equal(combined[channel], undefined, `중복 독립 검토 ${arm}/${id}/${channel}`);
          combined[channel] = validate(value, item);
        }
      }
      for (const channel of channels) for (const [id, keys] of Object.entries(object(object(reviews.semanticReviews)[channel]))) {
        const item = original.get(id);
        assert.ok(item, `고정 원본 사례가 아닙니다: ${id}`);
        const combined = result[arm].semanticReviews[channel][id] ??= {};
        for (const [key, value] of Object.entries(object(keys))) {
          assert.equal(combined[key], undefined, `중복 동결 채점 보충 ${arm}/${id}/${channel}/${key}`);
          const entry = object(value);
          assert.ok(decisionNames.has(String(entry.decision)) && content(entry.evidence), `${id}/${key} 정성 근거가 없습니다.`);
          combined[key] = entry as Judgment;
        }
      }
    }
  }
  return result;
}

function scoreOriginal(output: string, arm: Arm, channel: Channel, turns: Turn[], semantic: Manual["semanticReviews"][Channel]) {
  const input = join(output, `${arm}-${channel}-original.jsonl`);
  const report = join(output, `${arm}-${channel}-original.md`);
  const reviews = join(output, `${arm}-${channel}-original-reviews.json`);
  const typed = turns.map(turn => {
    const display = channel === "visible" ? displayText(turn) : undefined;
    if (!turn.body || display === undefined || display === apiText(turn)) return turn;
    return { ...turn, body: { ...turn.body, message: { ...object(turn.body.message), content: display } } };
  });
  writeFileSync(input, typed.map(row => JSON.stringify(row)).join("\n") + "\n", { flag: "wx" });
  writeFileSync(reviews, JSON.stringify(semantic, null, 2) + "\n", { flag: "wx" });
  const scored = spawnSync(process.execPath, ["--import", "tsx", "scripts/consultation-dialogue-score.ts", input, report, reviews], { encoding: "utf8" });
  assert.equal(scored.status, 0, scored.stderr || scored.error?.name);
  const result = new Map<string, Judgment>();
  for (const line of readFileSync(report, "utf8").split(/\r?\n/u)) {
    const match = /^\| ([A-Z]\d{2}) [^|]+ \| (통과|실패|미검증) \| (.*) \|$/u.exec(line);
    if (!match) continue;
    const [, id, decision, detail] = match;
    assert.ok(!result.has(id));
    const step = /^(\d+)단계/u.exec(detail);
    result.set(id, { decision: decision as Decision, evidence: detail, ...(step && decision !== "통과" && { firstFailTurn: Number(step[1]) }) });
  }
  assert.equal(result.size, 44, "동결 채점기의 사례별 판정 수가 다릅니다.");
  return result;
}

function main() {
  const args = process.argv.slice(2);
  const structured = args[0] === "--structured";
  const allowed = structured ? Number(args[1]) : 360;
  const [improvedHash, outputPath, ...reviewFiles] = args.slice(structured ? 2 : 0);
  assert.ok(Number.isSafeInteger(allowed) && allowed > 0, "새 실행의 승인 호출 한도가 필요합니다.");
  assert.ok(improvedHash && /^[a-f0-9]{64}$/u.test(improvedHash) && outputPath,
    "사용법: node --import tsx scripts/compare-consultation-today-display.ts <개선 API SHA-256> <새 비교 폴더> [독립 검토.json ...]");
  assert.notEqual(improvedHash, structured ? displayCheckpointHash : baselineHash);
  const frozenFiles = { original: readFileSync("scripts/consultation-dialogue-cases.json"), holdout: readFileSync("scripts/consultation-dialogue-holdout.json"),
    external: readFileSync("scripts/consultation-dialogue-blind-evaluation.json") };
  assert.equal(createHash("sha1").update(`blob ${frozenFiles.original.length}\0`).update(frozenFiles.original).digest("hex"), corpusHash);
  assert.equal(sha256(frozenFiles.holdout), holdoutHash);
  const original = (JSON.parse(frozenFiles.original.toString("utf8")) as { scenarios: Case[] }).scenarios;
  const holdout = (JSON.parse(frozenFiles.holdout.toString("utf8")) as { scenarios: Case[] }).scenarios;
  const external: Case[] = readExternalDialogueCorpus(frozenFiles.external, externalHash, date,
    [...original, { id: "P01", steps: [{ user: "완료한 강의는 그대로 두고 지금부터 20분 더 공부할 수 있어." }] }]).scenarios;
  assert.equal(original.length, 44); assert.equal(holdout.length, 12); assert.equal(external.length, 12);
  const existingIds = new Set([...original, ...holdout].map(item => item.id));
  const externalIds = new Set(external.map(item => item.id));
  assert.equal(existingIds.size, 56); assert.equal(externalIds.size, 12);
  const specimens = [...original, ...holdout, ...external];
  const originalById = new Map(original.map(item => [item.id, item]));
  const manual = hydrateReviews(reviewFiles, originalById, new Map([...holdout, ...external].map(item => [item.id, item])));
  const ledgers = (structured ? structuredRuns : runs).map(spec => readRun(spec, improvedHash,
    spec.suite === "external" ? externalIds : existingIds, frozenFiles, structured));
  const recorded = { before: new Map<string, { runId: string; turns: Turn[] }>(), after: new Map<string, { runId: string; turns: Turn[] }>() };
  for (const run of ledgers) for (const id of run.caseIds) {
    assert.ok(!recorded[run.spec.arm].has(id), `중복 사례 ${run.spec.arm}/${id}`);
    recorded[run.spec.arm].set(id, { runId: run.spec.id, turns: run.turns.filter(row => row.caseId === id) });
  }
  for (const arm of arms) assert.deepEqual(new Set(recorded[arm].keys()), new Set(specimens.map(item => item.id)));
  const historicalCalls = ledgers.filter(run => run.spec.historical).reduce((sum, run) => sum + run.count.reserved, 0);
  assert.equal(historicalCalls, structured ? 170 : 42);
  const budget = ledgers.filter(run => !run.spec.historical).reduce((sum, run) => sum + run.count.reserved, 0);
  if (!structured) {
    const historyRuns = ledgers.slice(0, 2);
    const baselinePlan = object(ledgers[2].manifest.displayBaselinePlan);
    assert.deepEqual(new Set(baselinePlan.reusedIds as string[]), new Set(historyRuns.flatMap(run => run.caseIds)));
    assert.deepEqual(baselinePlan.remainingIds, ledgers[2].caseIds);
    assert.equal(list(baselinePlan.priorRuns).length, historyRuns.length);
    for (const [index, prior] of list(baselinePlan.priorRuns).entries()) {
      const preserved = historyRuns[index];
      assert.equal(prior.runId, preserved.spec.id);
      assert.deepEqual(prior.caseIds, preserved.caseIds);
      assert.deepEqual(prior.inputHashes, preserved.hashes);
    }
  }
  assert.ok(budget <= allowed, "새 실행의 예약 합계가 승인 한도를 넘었습니다.");

  const rubricSha256 = sha256(Buffer.from(readFileSync("scripts/consultation-dialogue-score.ts", "utf8").replace(/\r\n/gu, "\n")));
  assert.equal(rubricSha256, frozenRubricHash, "동결 채점기의 소스가 다릅니다.");

  const checked = specimens.map(item => ({ item, before: validateSteps(item, recorded.before.get(item.id)!.turns),
    after: validateSteps(item, recorded.after.get(item.id)!.turns) }));
  const output = resolve(outputPath);
  mkdirSync(output);
  const originals = (arm: Arm, channel: Channel) => scoreOriginal(output, arm, channel,
    original.flatMap(item => recorded[arm].get(item.id)!.turns), manual[arm].semanticReviews[channel]);
  const scored = { before: { raw: originals("before", "raw"), visible: originals("before", "visible") },
    after: { raw: originals("after", "raw"), visible: originals("after", "visible") } };
  const rows = checked.map(({ item, before, after }) => {
    const group = originalById.has(item.id) ? "original" : externalIds.has(item.id) ? "external" : "holdout";
    const initialBefore = fixtureSignature(before.fixture.after), initialAfter = fixtureSignature(after.fixture.after);
    const sameFixture = !!initialBefore && !!initialAfter && isDeepStrictEqual(initialBefore, initialAfter);
    const results = (arm: Arm, channel: Channel): Judgment => {
      if (group === "original") return scored[arm][channel].get(item.id)!;
      return manual[arm].cases[item.id]?.[channel] ?? { decision: "미검증", evidence: "독립 정성 검토 없음" };
    };
    const compare = (channel: Channel) => {
      const prior = results("before", channel), next = results("after", channel);
      const transition = !sameFixture || [prior.decision, next.decision].includes("미검증") ? "비교 불가"
        : prior.decision === next.decision ? `${next.decision} 유지` : next.decision === "통과" ? "개선" : "회귀";
      return { before: prior, after: next, transition };
    };
    const restart = (turns: Turn[]) => {
      const original = object(turns.find(row => row.step === 1)?.body?.consultation);
      const resumeTurn = turns.find(row => row.step === 2);
      const resumed = object(resumeTurn?.body?.consultation);
      const chosen = object(list(turns.find(row => row.step === 3)?.body?.proposalCards)[0]?.candidate);
      const saved = resumeTurn?.observation;
      const { beforePid, afterPid, comparisonRestored, comparisonRestoredStructurally } = saved ?? {};
      return { actualPidChanged: Number.isInteger(beforePid) && Number.isInteger(afterPid) && beforePid !== afterPid,
        comparisonRestored, comparisonRestoredStructurally,
        twoOptionsStructurallyEqual: list(original.displayed).length === 2 && isDeepStrictEqual(original.displayed, resumed.displayed) &&
          isDeepStrictEqual(original.comparison, resumed.comparison),
        chosenSeconds: object(chosen.conditions).availableSecondsPerDay };
    };
    const beforeEvidence = before.main.map(evidence), afterEvidence = after.main.map(evidence);
    const equalWhenObserved = (prior: string | undefined, next: string | undefined) => prior && next ? prior === next : null;
    const stepPairs = beforeEvidence.map((prior, index) => {
      const next = afterEvidence[index];
      return { step: prior.step, apiTextEqual: equalWhenObserved(prior.apiText, next.apiText),
        displayTextEqual: equalWhenObserved(prior.displayText, next.displayText),
        displayChangedApiTextBefore: equalWhenObserved(prior.apiText, prior.displayText) === false,
        displayChangedApiTextAfter: equalWhenObserved(next.apiText, next.displayText) === false,
        protectedSectionsChangedEqual: prior.protectedChanges && next.protectedChanges ? isDeepStrictEqual(prior.protectedChanges, next.protectedChanges) : null,
        proposalCardCount: { before: prior.cards.length, after: next.cards.length } };
    });
    return { id: item.id, group, name: item.name, check: item.check, sameFixture,
      inputSteps: item.steps, fixtures: { before: initialBefore, after: initialAfter }, raw: compare("raw"), visible: compare("visible"),
      ...(group === "original" && { semanticReviews: Object.fromEntries(arms.map(arm => [arm,
        Object.fromEntries(channels.map(channel => [channel, manual[arm].semanticReviews[channel][item.id] ?? {}]))])) }),
      runIds: { before: recorded.before.get(item.id)!.runId, after: recorded.after.get(item.id)!.runId },
      turns: { before: beforeEvidence, after: afterEvidence }, stepPairs,
      supplemental: { before: before.supplemental.map(evidence), after: after.supplemental.map(evidence) },
      ...(item.id === "F04" && { restart: { before: restart(before.main), after: restart(after.main) } }) };
  });
  const summarize = (arm: Arm, channel: Channel, group: typeof rows[number]["group"]) => Object.fromEntries([...decisionNames].map(decision =>
    [decision, rows.filter(row => row.group === group && row[channel][arm].decision === decision).length]));
  const groups = ["original", "holdout", "external"] as const;
  const totals = Object.fromEntries(groups.map(group => [group, Object.fromEntries(channels.map(channel => [channel, {
    before: summarize("before", channel, group), after: summarize("after", channel, group),
    transitions: byStatus(rows.filter(row => row.group === group).map(row => row[channel]), "transition"),
  }]))]));
  const runTotals = ledgers.map(run => ({ id: run.spec.id, arm: run.spec.arm, historical: run.spec.historical,
    ...run.status, inputHashes: run.hashes, ...run.count }));
  const channelCoverage = Object.fromEntries(arms.map(arm => {
    const turns = rows.flatMap(row => row.turns[arm]);
    return [arm, { mainTurns: turns.length, apiText: turns.filter(row => row.apiText).length,
      providerProse: turns.filter(row => row.providerAnswers.length).length,
      apiTextWithoutDirectProviderProse: turns.filter(row => row.apiText && row.providerAnswers.length === 0).length,
      displayedPresentation: turns.filter(row => row.presentationUsed).length,
      presentationSqlCompared: turns.filter(row => row.displayCheck).length,
      presentationSqlMismatch: turns.filter(row => row.displayCheck && Object.values(row.displayCheck).includes(false)).length }];
  }));
  const protectedState = Object.fromEntries(arms.map(arm => {
    const unsolicitedChanges = rows.flatMap(row => row.turns[arm].filter(turn => !fixtureWriteEvents.has(turn.action ?? "") &&
      (turn.protectedChanges?.length || turn.stateChanged === true)).map(turn =>
      ({ id: row.id, step: turn.step, sections: turn.protectedChanges, stateChanged: turn.stateChanged })));
    const missingSql = rows.flatMap(row => row.turns[arm].filter(turn => !turn.protectedChanges).map(turn => ({ id: row.id, step: turn.step })));
    return [arm, { unsolicitedChanges, missingSql }];
  }));
  const report = { totals, channelCoverage, protectedState, rows, runs: runTotals,
    budget: { newPermitted: allowed, newReserved: budget, historicalExcluded: historicalCalls },
    rubricSha256,
    reviewHashes: Object.fromEntries(reviewFiles.map(file => [file, sha256(readFileSync(file))])) };
  writeFileSync(join(output, "paired-cases.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  const cell = (value: string) => value.replaceAll("|", "\\|").replace(/\r?\n/gu, " ");
  const label = (value: Judgment) => cell(`${value.decision}${value.firstFailTurn ? ` ${value.firstFailTurn}턴` : ""}${value.evidence ? ` · ${value.evidence}` : ""}`);
  const lines = ["# 오늘 시간 표시 전후 68개 비교", "", `서울 ${date}, ${model}. 신규 예약 ${budget}/${allowed}회. 기준 원장의 ${historicalCalls}회는 신규 한도에서 제외했다.`, "",
    "API 응답은 HTTP `message`다. 확장이 선택한 서버 요약과 분리된 개념 답변을 화면 기준으로 집계했다. 제공사 직접 응답은 별도 열에 남겼다.",
    "고정 원본 44개는 같은 채점기를 두 문구에 적용했다. H/N은 독립 검토를 사용했다. SQL·제안 및 표시 수치 대조는 사례 정성 판정과 별도 증거다.", "",
    "| 실행 | 예약 | 종료 | 실패 | 종료 미기록 | usage 미기록 | 보고된 크레딧 |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...runTotals.map(run => `| ${run.id} | ${run.reserved} | ${run.finished} | ${run.failed} | ${run.unfinished} | ${run.missingUsage} | ${run.usage.credits.total ?? "미기록"} |`), ""];
  for (const channel of channels) {
    lines.push(`## ${channel === "raw" ? "API 원문" : "사용자 표시 문구"}`, "",
      "| 사례 | 개선 전 첫 실패 또는 미검증 | 개선 후 첫 실패 또는 미검증 | 전이 |", "| --- | --- | --- | --- |",
      ...rows.map(row => `| ${row.id} ${cell(row.name)} | ${label(row[channel].before)} | ${label(row[channel].after)} | ${row[channel].transition} |`), "");
  }
  writeFileSync(join(output, "paired-cases.md"), lines.join("\n"), { flag: "wx" });
  console.log(`68개 전후 비교 완료 · 신규 예약 ${budget}/${allowed} · 이전 ${historicalCalls}회 별도`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.dirname, "compare-consultation-today-display.ts")) main();
