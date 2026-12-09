import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DialogueScenario } from "./consultation-dialogue-corpus.js";

const sourceRoot = "test-results/consultation-dialogue/baseline-display-20261209/src";
const sourceHash = "748a21dad096d5306ff199b05a4b26c5f2e72e9aa2b4b777dead32cf34ea0ec5";
const previousRuns = [
  { id: "luna-restored-restart-20261209", calls: 28,
    cases: ["D05", "H02", "H11", "D02", "H04", "T01", "T02", "T03", "H07", "H08", "M02", "M05", "D04", "T06"] },
  { id: "luna-restored-additional-six-20261209", calls: 14, cases: ["D08", "M03", "T04", "H01", "H06", "H09"] },
] as const;

type BaselineInput = {
  scenarios: DialogueScenario[];
  sourceRoot: string;
  sourceHash: string;
  model: string;
  date: string;
  corpusHash: string;
  holdoutHash: string;
  casesFile: Buffer;
  holdoutFile: Buffer;
};

type LedgerRow = { event: string; id?: string; caseId?: string; status?: number };
type TurnRow = { caseId: string; phase?: string; step: number; action: string; user?: string; httpStatus?: number;
  before?: object; after?: object; observation?: { fixture?: boolean; fixtureFrom?: string; notRun?: string; failure?: string }; calls?: { id: string }[] };
type ClockRow = { providerScope: string; nextOrdinal: number; expectedModel: string; modelMatches: boolean;
  expectedSeoulDate: string; systemSeoulDates: string[]; fixtureReady: boolean; alignedClock: boolean; clockAligned: boolean; decision: string };

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const readLines = <T>(data: Buffer): T[] => data.toString("utf8").trim().split(/\r?\n/u).map(line => JSON.parse(line));

export function readDisplayBaselinePlan(input: BaselineInput) {
  assert.equal(input.sourceRoot, sourceRoot, "복원 기준선 사본 경로가 다릅니다.");
  assert.equal(input.sourceHash, sourceHash, "복원 기준선 사본의 바이트 지문이 다릅니다.");
  assert.equal(input.model, "gpt-6-luna");
  assert.equal(input.date, "2026-12-08");
  const byId = new Map(input.scenarios.map(scenario => [scenario.id, scenario]));
  assert.equal(byId.size, 56);
  assert.equal(input.scenarios.length, byId.size);
  const reused = new Set<string>();

  const priorRuns = previousRuns.map(run => {
    const path = join("test-results", "consultation-dialogue", run.id);
    const files = new Map<string, string>();
    const read = (name: string) => {
      const data = readFileSync(join(path, name));
      files.set(name, sha256(data));
      return data;
    };
    const json = (name: string) => JSON.parse(read(name).toString("utf8"));
    const manifest = json("manifest.json");
    assert.equal(manifest.runId, run.id);
    assert.equal(manifest.suite, "all");
    assert.equal(manifest.sourceHash, input.sourceHash);
    assert.equal(manifest.model, input.model);
    assert.equal(manifest.date, input.date);
    assert.equal(manifest.studyDatePolicy, "native");
    assert.equal(manifest.alignedClock, true);
    assert.equal(manifest.noExternalRetry, true);
    assert.deepEqual(manifest.caseIds, run.cases);
    assert.equal(manifest.corpusHash, input.corpusHash);
    assert.equal(manifest.holdoutHash, input.holdoutHash);
    assert.ok(read("cases.json").equals(input.casesFile));
    assert.ok(read("holdout-cases.json").equals(input.holdoutFile));

    const ended = json("run-end.json");
    assert.equal(ended.cases, run.cases.length);
    assert.equal(ended.calls, run.calls);
    assert.equal(ended.finalSourceHash, input.sourceHash);
    assert.equal(ended.sourceChangedDuringRun, false);
    assert.equal(ended.fixtureReady, true);
    assert.equal(ended.alignedClock, true);
    assert.equal(ended.clockAligned, true);
    assert.equal(ended.applicationSeoulDate, input.date);
    assert.equal(ended.databaseSeoulDate, input.date);
    assert.equal(ended.fatalProvider, undefined);
    const preflight = json("preflight.json");
    assert.equal(preflight.fixtureReady, true);
    assert.equal(preflight.clockAligned, true);
    assert.equal(preflight.providerCalls, 0);
    assert.equal(preflight.sourceHashAfterFixture, input.sourceHash);
    assert.deepEqual(preflight.preparedCases, run.cases);
    assert.deepEqual(preflight.failedCases, []);

    const ledger = readLines<LedgerRow>(read("provider-ledger.jsonl"));
    const reserved = ledger.filter(row => row.event === "reserved");
    const finished = ledger.filter(row => row.event === "finished");
    const clocks = readLines<ClockRow>(read("provider-clock.jsonl"));
    const expectedScopes = new Map<string, string>();
    assert.equal(reserved.length, run.calls);
    assert.equal(finished.length, run.calls);
    assert.equal(clocks.length, run.calls);
    for (const [index, reservation] of reserved.entries()) {
      assert.ok(reservation.id && reservation.caseId && !expectedScopes.has(reservation.id));
      expectedScopes.set(reservation.id, reservation.caseId);
      const clock = clocks[index];
      assert.equal(clock.providerScope, reservation.caseId);
      assert.equal(clock.nextOrdinal, index + 1);
      assert.equal(clock.expectedModel, input.model);
      assert.equal(clock.modelMatches, true);
      assert.equal(clock.expectedSeoulDate, input.date);
      assert.deepEqual(clock.systemSeoulDates, [input.date]);
      assert.ok(clock.fixtureReady && clock.alignedClock && clock.clockAligned && clock.decision === "allow");
    }
    assert.deepEqual(new Set(finished.map(row => row.id)), new Set(expectedScopes.keys()));
    for (const row of finished) {
      assert.equal(row.caseId, expectedScopes.get(row.id!));
      assert.equal(row.status, 200);
    }

    const turns = readLines<TurnRow>(read("turns.jsonl"));
    assert.deepEqual(new Set(turns.map(row => row.caseId)), new Set(run.cases));
    const observedCalls = new Set<string>();
    for (const id of run.cases) {
      const scenario = byId.get(id);
      assert.ok(scenario && !reused.has(id), `중복되거나 현재 코퍼스에 없는 기준선 사례 ${id}`);
      const rows = turns.filter(row => row.caseId === id);
      const [fixture, ...main] = rows;
      assert.ok(fixture.step === 0 && fixture.after && fixture.observation?.fixture, `${id} 초기 데이터가 없습니다.`);
      assert.equal(fixture.observation.fixtureFrom, scenario.fixtureFrom);
      assert.equal(main.length, scenario.steps.length, `${id} 원장에 모든 단계가 있어야 합니다.`);
      for (const [index, step] of scenario.steps.entries()) {
        const row = main[index];
        assert.ok(row.phase === "case" && row.before && row.after && !row.observation?.notRun && !row.observation?.failure,
          `${id}/${index + 1}의 HTTP 또는 SQL 검증 근거가 누락됐습니다.`);
        assert.equal(row.step, index + 1);
        assert.equal(row.user, step.user);
        assert.equal(row.action, step.event ?? "발화");
        if (step.user) assert.equal(row.httpStatus, 200);
        for (const call of row.calls ?? []) {
          assert.equal(expectedScopes.get(call.id), `${id}:${index + 1}:case`);
          assert.ok(!observedCalls.has(call.id));
          observedCalls.add(call.id);
        }
      }
      reused.add(id);
    }
    assert.deepEqual(observedCalls, new Set(expectedScopes.keys()));
    return { runId: run.id, caseIds: run.cases, calls: run.calls, inputHashes: Object.fromEntries(files) };
  });

  const remainingIds = input.scenarios.filter(scenario => !reused.has(scenario.id)).map(scenario => scenario.id);
  assert.equal(reused.size, 20);
  assert.equal(remainingIds.length, 36);
  return { priorRuns, reusedIds: [...reused], remainingIds };
}
