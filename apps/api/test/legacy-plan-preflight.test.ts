import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { inspectLegacyPlanIntegrity, LegacyPlanPreflightError } from "../src/db/legacy-plan-preflight.js";
import { legacyCatalogHash as learningPlanCatalogHash } from "../src/db/legacy-plan-fingerprints.js";
import { learningPlanMetadataHash } from "../src/learning-plan/learning-plan.metadata.js";
import { legacySourceContentHash, legacyPlanSourceHash, legacySourceDraftHash } from "../src/db/legacy-plan-fingerprints.js";
import type { LegacyUserLearningSource } from "../src/db/legacy-types.js";

function fixture() {
  const candidate = { catalogSnapshot: [], items: [], assignments: [], normalizedDays: [], conditions: {}, excludedItems: [],
    progressSnapshot: { progress: [], dailyUsage: [] }, carryoverCandidates: [] };
  const hash = learningPlanCatalogHash([]);
  const expected = { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, catalogHash: hash };
  const version = { versionId: "version", planId: "plan", candidate, kind: "create", scope: {}, reason: "fixture", diff: {} };
  const input = { studentId: "student", expectedBasis: expected, candidate, kind: "create", scope: {}, reason: "fixture", diff: {} };
  const row = { student_id: "student", target_plan_id: "plan", expected_basis_json: expected, input_json: input,
    status: "confirmed", confirmed_version_id: "version", result_json: { planId: "plan", version,
      basis: { planId: "plan", currentVersionId: "version", planRevision: 1, completionRevision: 0, catalogHash: hash } },
    version_candidate: candidate, version_hash: hash, version_kind: "create", version_scope: {}, version_reason: "fixture", version_diff: {}, version_number: 1 };
  return structuredClone({ row, versions: [{ id: "version", plan_id: "plan", candidate_json: candidate, catalog_hash: hash }] });
}
function db(data: ReturnType<typeof fixture>) {
  const queries: string[] = [];
  const client = { queries, query: async (sql: string) => {
    queries.push(sql);
    if (sql.includes("FROM learning_plan_versions") && !sql.includes("learning_plan_proposals")) return { rows: data.versions };
    if (sql.includes("FROM learning_plan_assignments") || sql.includes("FROM learning_plan_items")) return { rows: [] };
    if (sql.includes("FROM learning_plan_proposals")) return { rows: [data.row] };
    throw new Error("예상하지 못한 SQL");
  } };
  return client as unknown as Pick<PoolClient, "query"> & { queries: string[] };
}

test("확정 제안과 원본 버전의 기준 및 중복 본문을 읽기 전용으로 검증한다", async () => {
  const data = fixture(), original = structuredClone(data), client = db(data);
  assert.deepEqual(await inspectLegacyPlanIntegrity(client), { versions: 1, proposals: 1, confirmed: 1 });
  assert.deepEqual(data, original);
  assert.ok(client.queries.every(sql => sql.startsWith("SELECT ")));
});

test("해시·최초 기준·학생 귀속·확정 결과 변조 시 원문 없이 중단한다", async () => {
  const mutations: Array<(data: ReturnType<typeof fixture>) => void> = [
    data => { data.versions[0].catalog_hash = "tampered"; },
    data => { data.row.expected_basis_json.catalogHash = "tampered"; },
    data => { data.row.input_json.studentId = "another-student"; },
    data => { data.row.result_json.version.reason = "different"; },
    data => { data.row.result_json.basis.completionRevision = -1; },
    data => { data.row.result_json.basis.completionRevision = 1; },
    data => { data.row.result_json.basis.planRevision = 2; },
  ];
  for (const mutate of mutations) {
    const data = fixture(); mutate(data);
    await assert.rejects(inspectLegacyPlanIntegrity(db(data)), error => error instanceof LegacyPlanPreflightError
      && !error.message.includes("another-student") && !error.message.includes("tampered"));
  }
});

test("구형 제안을 확정할 때 버전만 메타데이터로 투영된 정상 사례를 허용한다", async () => {
  const data = fixture();
  const projected = { ...structuredClone(data.row.version_candidate), snapshotSchema: "metadata-v1" };
  const metadataHash = learningPlanMetadataHash([], []);
  data.row.version_candidate = projected;
  data.row.version_hash = metadataHash;
  data.row.result_json.version.candidate = structuredClone(projected);
  data.row.result_json.basis.catalogHash = metadataHash;
  data.versions[0] = { id: "version", plan_id: "plan", candidate_json: structuredClone(projected), catalog_hash: metadataHash };
  assert.deepEqual(await inspectLegacyPlanIntegrity(db(data)), { versions: 1, proposals: 1, confirmed: 1 });
  data.row.result_json.version.candidate.conditions = { tampered: true };
  await assert.rejects(inspectLegacyPlanIntegrity(db(data)), LegacyPlanPreflightError);
});

test("격리된 구형 원본 해시 규약의 고정 벡터와 원본 변조를 검사한다", () => {
  const raw = { title: "직접 목록", subjectCode: "국어", orderConfirmed: true,
    items: [{ title: "항목", sequence: 1, durationSeconds: 60 }] };
  const expected = "d1a7a50540a11aa81b7cda2648345610c140c9a75a800b259465c257368359a6";
  assert.equal(legacySourceDraftHash(raw), expected);
  const identity = { providerId: null, providerName: null, externalId: null, url: null };
  const source: LegacyUserLearningSource = { kind: "user", sourceId: "source", versionId: "version", versionNumber: 1,
    ownerStudentId: "student", visibility: "private", title: raw.title, subjectCode: raw.subjectCode, source: identity,
    items: raw.items.map((item, index) => ({ ...item, itemId: `item-${index}`, source: identity })),
    contentHash: expected, createdAt: "2026-01-01T00:00:00.000Z" };
  assert.equal(legacySourceContentHash(source), expected);
  assert.equal(legacyPlanSourceHash([source]), legacyPlanSourceHash([structuredClone(source)]));
  const changed = structuredClone(source); changed.items[0].durationSeconds++;
  assert.throws(() => legacyPlanSourceHash([changed]));
});
