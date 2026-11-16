import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { LearningPlanRepositoryError, type LearningPlanConfirmResult, type LearningPlanSaveProposalInput } from "../src/learning-plan/learning-plan.repository.js";

const basis = { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, catalogHash: "fixture-hash" };
const candidate = (url: string | null) => ({ format: "sources-v1", sourceSnapshots: [{ source: { url } }] });
const expectedResult = { planId: "plan", version: { versionId: "version" }, basis } as unknown as Omit<LearningPlanConfirmResult, "replayed">;

function harness(status: "pending" | "confirmed", url: string | null) {
  const queries: string[] = [];
  let connections = 0, released = 0;
  const saved = { id: "proposal", student_id: "student", target_plan_id: "plan", expected_basis_json: basis,
    input_json: { candidate: candidate(url) }, status, expired: false, result_json: expectedResult };
  const client = {
    async query(sql: string) {
      const normalized = sql.trim().replace(/\s+/g, " "); queries.push(normalized);
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(normalized) || normalized.startsWith("SELECT pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
      if (normalized.startsWith("SELECT id FROM students")) return { rows: [{ id: "student" }], rowCount: 1 };
      if (normalized.startsWith("SELECT *, expires_at <= clock_timestamp()")) return { rows: [saved], rowCount: 1 };
      if (normalized.startsWith("SELECT * FROM learning_plans")) throw new Error("REACHED_PLAN_VALIDATION");
      throw new Error("예상하지 못한 SQL 경로");
    },
    release() { released++; },
  };
  const pool = { async connect() { connections++; return client; } } as unknown as Pool;
  return { repository: createPostgresLearningPlanRepository(pool), queries, counts: () => ({ connections, released }), saved };
}
const confirm = { studentId: "student", proposalId: "proposal", expectedBasis: basis, expectedFormat: "sources-v1" as const };
const unsafe = "https://private.invalid/watch?token=synthetic";
const invalid = (error: unknown) => error instanceof LearningPlanRepositoryError && error.code === "INVALID_CANDIDATE" && !error.message.includes(unsafe);
const noWrites = (queries: string[]) => assert.equal(queries.some(sql => /^(INSERT|UPDATE|DELETE|MERGE|TRUNCATE)\b/i.test(sql)), false);

test("미확정 구형 제안은 주소 투영보다 먼저 기존 계획 검증에 진입한다", async () => {
  const h = harness("pending", unsafe), before = structuredClone(h.saved);
  await assert.rejects(h.repository.confirmProposal(confirm), (error: unknown) => error instanceof Error && error.message === "REACHED_PLAN_VALIDATION");
  assert.equal(h.queries[0], "BEGIN"); assert.equal(h.queries.at(-1), "ROLLBACK");
  noWrites(h.queries); assert.deepEqual(h.saved, before); assert.deepEqual(h.counts(), { connections: 1, released: 1 });
});

test("이미 확정된 정확한 기준 재시도는 과거 원본을 바꾸지 않고 결과를 재생한다", async () => {
  const h = harness("confirmed", unsafe), before = structuredClone(h.saved);
  const result = await h.repository.confirmProposal(confirm);
  assert.deepEqual(result, { ...expectedResult, replayed: true });
  assert.equal(h.queries.at(-1), "COMMIT"); noWrites(h.queries); assert.deepEqual(h.saved, before);
  assert.deepEqual(h.counts(), { connections: 1, released: 1 });
});

test("확정된 제안도 다른 기준은 재생하지 않고 롤백한다", async () => {
  const h = harness("confirmed", unsafe);
  await assert.rejects(h.repository.confirmProposal({ ...confirm, expectedBasis: { ...basis, planRevision: 1 } }),
    (error: unknown) => error instanceof LearningPlanRepositoryError && error.code === "BASIS_CONFLICT");
  assert.equal(h.queries.at(-1), "ROLLBACK"); noWrites(h.queries);
});

test("직접 제안 저장의 개인 링크는 DB 연결 전에 거절한다", async () => {
  const h = harness("pending", unsafe);
  const input = { studentId: "student", candidate: candidate(unsafe) } as unknown as LearningPlanSaveProposalInput;
  await assert.rejects(h.repository.saveProposal(input), invalid);
  assert.deepEqual(h.queries, []); assert.deepEqual(h.counts(), { connections: 0, released: 0 });
});

test("링크 없는 미확정 제안은 개인정보 검사 이후 기존 계획 검증으로 진행한다", async () => {
  const h = harness("pending", null);
  await assert.rejects(h.repository.confirmProposal(confirm), (error: unknown) => error instanceof Error && error.message === "REACHED_PLAN_VALIDATION");
  assert.ok(h.queries.some(sql => sql.startsWith("SELECT * FROM learning_plans")));
  assert.equal(h.queries.at(-1), "ROLLBACK"); noWrites(h.queries);
});

test("링크 없는 직접 제안도 개인정보 검사 이후 기존 계획 검증으로 진행한다", async () => {
  const h = harness("pending", null);
  const safeCandidate = { snapshotSchema: "metadata-v1", format: "sources-v1", sourceSnapshots: [], catalogSnapshot: [],
    items: [], assignments: [], normalizedDays: [], conditions: {}, excludedItems: [], progressSnapshot: null, carryoverCandidates: [] };
  const input = { studentId: "student", candidate: safeCandidate } as unknown as LearningPlanSaveProposalInput;
  await assert.rejects(h.repository.saveProposal(input), (error: unknown) => error instanceof Error && error.message === "REACHED_PLAN_VALIDATION");
  assert.ok(h.queries.some(sql => sql.startsWith("SELECT * FROM learning_plans")));
  assert.equal(h.queries.at(-1), "ROLLBACK"); noWrites(h.queries);
});
