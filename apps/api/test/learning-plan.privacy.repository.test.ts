import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { canonicalLearningPlanMetadataHash } from "../src/learning-plan/learning-plan.canonical.js";
import { learningPlanConfirmationRequestHash } from "../src/learning-plan/learning-plan.confirmation-contract.js";
import type { LearningPlanSaveProposalInput } from "../src/learning-plan/learning-plan.repository.js";

const hash = canonicalLearningPlanMetadataHash([], []);
const basis = { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, catalogHash: hash };
const candidate = { snapshotSchema: "metadata-v1" as const, format: "sources-v1" as const, sourceSnapshots: [], catalogSnapshot: [],
  items: [], assignments: [], normalizedDays: [], conditions: {}, excludedItems: [], progressSnapshot: null, carryoverCandidates: [] };
const confirm = { studentId: "student", proposalId: "proposal", expectedBasis: basis, expectedFormat: "sources-v1" as const };
function harness(status: "pending" | "confirmed") {
  const queries: string[] = [];
  const saved = { id: "proposal", student_id: "student", target_plan_id: "plan", expected_basis_json: basis,
    input_json: { kind: "create", scope: {}, reason: "사유", diff: {}, ...(status === "pending" ? { candidate } : {}) }, status, expired: false,
    capability: "sources-v1", request_hash: learningPlanConfirmationRequestHash({ studentId: "student", proposalId: "proposal", capability: "sources-v1", expectedBasis: basis }),
    confirmed_version_id: status === "confirmed" ? "version" : null,
    result_json: status === "confirmed" ? { schema: "confirmation-receipt-v1", planRevision: 1, completionRevision: 0, metadataHash: hash } : null };
  const version = { id: "version", plan_id: "plan", version_number: 1, kind: "create", scope_json: {}, reason: "사유", diff_json: {},
    candidate_json: candidate, catalog_hash: hash, created_at: new Date("2026-01-01T00:00:00Z") };
  const client = { async query(sql: string, params: unknown[] = []) {
    const q = sql.trim().replace(/\s+/g, " "); queries.push(q);
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(q) || q.startsWith("SELECT pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
    if (q.startsWith("SELECT id FROM students")) return { rows: [{ id: params[0] }], rowCount: 1 };
    if (q.startsWith("SELECT *, expires_at <= clock_timestamp()")) return params[1] === "student" ? { rows: [saved], rowCount: 1 } : { rows: [], rowCount: 0 };
    if (q.startsWith("SELECT * FROM learning_plan_versions")) return { rows: [version], rowCount: 1 };
    if (q.startsWith("SELECT * FROM learning_plans")) throw new Error("REACHED_PLAN_VALIDATION");
    throw new Error("예상하지 못한 SQL 경로");
  }, release() {} };
  return { repository: createPostgresLearningPlanRepository({ async connect() { return client; } } as unknown as Pool), queries, saved };
}
const noWrites = (queries: string[]) => assert.ok(queries.every(sql => !/^(INSERT|UPDATE|DELETE|MERGE|TRUNCATE)\b/i.test(sql)));
test("확정된 원요청은 당시 버전·영수증을 쓰기 없이 재생한다", async () => {
  const h = harness("confirmed"), result = await h.repository.confirmProposal(confirm);
  assert.equal(result.replayed, true); assert.equal(result.basis.planRevision, 1); assert.equal(result.version.versionId, "version");
  assert.equal(h.queries.at(-1), "COMMIT"); noWrites(h.queries);
});
test("다른 학생·원기준·영수증 revision은 재생하지 않는다", async () => {
  const other = harness("confirmed"); await assert.rejects(other.repository.confirmProposal({ ...confirm, studentId: "other" }), { code: "NOT_FOUND" }); noWrites(other.queries);
  const changed = harness("confirmed"); await assert.rejects(changed.repository.confirmProposal({ ...confirm, expectedBasis: { ...basis, completionRevision: 1 } }), { code: "BASIS_CONFLICT" }); noWrites(changed.queries);
  const tampered = harness("confirmed"); tampered.saved.result_json!.completionRevision = 1;
  await assert.rejects(tampered.repository.confirmProposal(confirm), { code: "INVALID_CANDIDATE" }); noWrites(tampered.queries);
});
test("미확정 제안은 원요청 검증 후 현재 계획 검증에 진입한다", async () => {
  const h = harness("pending");
  await assert.rejects(h.repository.confirmProposal(confirm), /REACHED_PLAN_VALIDATION/);
  assert.equal(h.queries.at(-1), "ROLLBACK"); noWrites(h.queries);
});
test("구조화된 접근 주소가 포함된 새 계획은 DB 연결 전에 거절한다", async () => {
  const h = harness("pending"), unsafe = { ...candidate, conditions: { sourceUrl: "https://private.invalid/?token=synthetic" } };
  await assert.rejects(h.repository.saveProposal({ studentId: "student", candidate: unsafe } as unknown as LearningPlanSaveProposalInput), { code: "INVALID_CANDIDATE" });
  assert.deepEqual(h.queries, []);
});
