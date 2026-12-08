import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { canonicalLearningPlanMetadataHash } from "../src/learning-plan/learning-plan.canonical.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { withProposalRequestId } from "../src/learning-plan/learning-plan.proposal-boundary.js";
import type { LearningPlanSaveProposalInput } from "../src/learning-plan/learning-plan.repository.js";

const requestId = "6306a28d-fc77-8bf2-899f-d87c07fba932";
const input: LearningPlanSaveProposalInput = {
  studentId: "합성-학생",
  expectedBasis: { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0,
    catalogHash: canonicalLearningPlanMetadataHash([], []) },
  kind: "create", scope: {}, reason: "합성 목록 저장 계획 검증", diff: {},
  candidate: { snapshotSchema: "metadata-v1", format: "sources-v1", sourceSnapshots: [], catalogSnapshot: [],
    items: [], assignments: [], normalizedDays: [], conditions: {}, excludedItems: [],
    progressSnapshot: { progress: [], dailyUsage: [] }, carryoverCandidates: [] },
};

type SavedRow = { id: string; student_id: string; target_plan_id: string; expected_basis_json: unknown;
  input_json: unknown; status: "pending" | "confirmed" | "expired"; expired: boolean; created_at: Date; expires_at: Date };

function harness() {
  const rows = new Map<string, SavedRow>();
  const queries: string[] = [];
  const state = { newerPlan: false };
  const client = {
    async query(sql: string, params: string[] = []) {
      const statement = sql.trim().replace(/\s+/g, " ");
      queries.push(statement);
      const reply = (records: unknown[]) => ({ rows: records, rowCount: records.length });
      if (["BEGIN", "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "COMMIT", "ROLLBACK"].includes(statement) ||
        statement.startsWith("SELECT pg_advisory_xact_lock") || statement.startsWith("LOCK TABLE")) return reply([]);
      if (statement.startsWith("SELECT id FROM students")) return reply([{ id: params[0] }]);
      if (statement.startsWith("SELECT * FROM learning_plans")) return reply(state.newerPlan ? [{ id: "새-계획", student_id: params[0],
        current_version_id: null, plan_revision: 1, completion_revision: 0 }] : []);
      if (statement.startsWith("SELECT to_char(clock_timestamp()")) return reply([{ date: "2026-12-08" }]);
      if (statement.startsWith("INSERT INTO learning_plan_proposals")) {
        const [id, student_id, target_plan_id, , expected, stored] = params;
        if (rows.has(id)) { assert.match(statement, /ON CONFLICT \(id\) DO NOTHING/); return reply([]); }
        const saved: SavedRow = { id, student_id, target_plan_id, expected_basis_json: JSON.parse(expected), input_json: JSON.parse(stored),
          status: "pending", expired: false, created_at: new Date("2026-12-08T09:00:00Z"), expires_at: new Date("2026-12-08T09:30:00Z") };
        rows.set(id, saved);
        return reply([saved]);
      }
      if (statement.startsWith("SELECT *, expires_at <= clock_timestamp() AS expired FROM learning_plan_proposals")) {
        const saved = rows.get(params[0]);
        assert.match(statement, /WHERE id=\$1 AND student_id=\$2$/);
        return reply(saved?.student_id === params[1] ? [saved] : []);
      }
      throw new Error("복구 확인에서 예상하지 못한 SQL을 실행했습니다.");
    },
    release() {},
  };
  const repository = createPostgresLearningPlanRepository({ async connect() { return client; } } as unknown as Pool);
  return { repository, state, rows, queries };
}

test("같은 상담 요청의 제안은 한 건이며 독립 호출은 별도 ID를 쓴다", async () => {
  const { repository, rows } = harness();
  const attempts = await Promise.allSettled(Array.from({ length: 2 }, () =>
    withProposalRequestId(requestId, () => repository.saveProposal(input))));
  assert.deepEqual(attempts.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  assert.equal(rows.size, 1);
  assert.equal(rows.get(requestId)?.student_id, input.studentId);
  const rejected = attempts.find(result => result.status === "rejected");
  assert.equal(rejected?.reason.code, "IDEMPOTENCY_CONFLICT");
  const independent = await repository.saveProposal(input);
  assert.notEqual(independent.proposalId, requestId);
  assert.equal(rows.size, 2);
});

test("상태 복구는 소유자 카드만 제공하고 달라진 기준·만료·확정에서는 카드를 제공하지 않는다", async () => {
  const { repository, rows, queries, state } = harness();
  const proposed = await withProposalRequestId(requestId, () => repository.saveProposal(input));
  queries.length = 0;
  const scope = { studentId: input.studentId, proposalId: requestId };
  assert.equal(await repository.readProposalForRecovery!({ ...scope, studentId: "다른-합성-학생" }), undefined);
  assert.deepEqual(await repository.readProposalForRecovery!(scope), { status: "pending", card: { kind: "proposed",
    proposal: proposed, candidate: input.candidate, diff: input.diff, warnings: [] } });
  state.newerPlan = true;
  assert.deepEqual(await repository.readProposalForRecovery!(scope), { status: "invalidated" });
  const row = rows.get(requestId)!;
  row.expired = true;
  assert.deepEqual(await repository.readProposalForRecovery!(scope), { status: "expired" });
  row.status = "confirmed";
  assert.deepEqual(await repository.readProposalForRecovery!(scope), { status: "confirmed" });
  assert.ok(queries.every(statement => !/^(INSERT|UPDATE|DELETE|LOCK)\b|FOR UPDATE/.test(statement)));
  assert.equal(queries.filter(statement => statement === "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").length, 5);
});
