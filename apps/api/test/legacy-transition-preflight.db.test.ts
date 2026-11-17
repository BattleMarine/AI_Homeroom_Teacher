import assert from "node:assert/strict";
import test from "node:test";
import { inspectLegacyCatalogAccess, requireSafeLegacyCatalogAccess } from "../src/db/legacy-catalog-access-preflight.js";
import { inspectLegacyPlanIntegrity, LegacyPlanPreflightError } from "../src/db/legacy-plan-preflight.js";
import { legacyCatalogHash as learningPlanCatalogHash } from "../src/db/legacy-plan-fingerprints.js";
import { openLearningPlanTestPool } from "./helpers/learning-plan-http-harness.js";

test("전용 DB의 임시 테이블에서 구형 사전검사·변조 차단을 검증한다", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const pool = await openLearningPlanTestPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`CREATE TEMP TABLE courses (source_url text);
      CREATE TEMP TABLE lessons (id text, source_url text, playback_target_id text);
      CREATE TEMP TABLE learning_plan_versions (id text, plan_id text, candidate_json jsonb, catalog_hash text, version_number integer,
        kind text, scope_json jsonb, reason text, diff_json jsonb);
      CREATE TEMP TABLE learning_plan_assignments (version_id text,plan_id text,item_key text,scheduled_date date,item_order integer,
        duration_seconds integer,segment_key text,start_offset_seconds integer,end_offset_seconds integer);
      CREATE TEMP TABLE learning_plan_items (plan_id text,item_key text,lesson_id text,subject_code text,source_id text,source_version_id text,source_item_id text);
      CREATE TEMP TABLE learning_plan_proposals (student_id text, target_plan_id text, expected_basis_json jsonb,
        input_json jsonb, status text, confirmed_version_id text, result_json jsonb)`);
    const candidate = { catalogSnapshot: [], items: [], assignments: [], normalizedDays: [], conditions: {}, excludedItems: [],
      progressSnapshot: { progress: [], dailyUsage: [] }, carryoverCandidates: [] };
    const hash = learningPlanCatalogHash([]);
    const basis = { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, catalogHash: hash };
    const input = { studentId: "synthetic-owner", expectedBasis: basis, candidate, kind: "create", scope: {}, reason: "예시", diff: {} };
    const version = { versionId: "synthetic-version", planId: "synthetic-plan", candidate, kind: "create", scope: {}, reason: "예시", diff: {} };
    const result = { planId: "synthetic-plan", version, basis: { planId: "synthetic-plan", currentVersionId: "synthetic-version",
      planRevision: 1, completionRevision: 0, catalogHash: hash } };
    await client.query("INSERT INTO courses VALUES (NULL), ($1)", ["https://www.ebsi.co.kr/"]);
    await client.query("INSERT INTO lessons VALUES ('synthetic-lesson', NULL, 'mock-video:synthetic-lesson')");
    await client.query("INSERT INTO learning_plan_versions VALUES ('synthetic-version','synthetic-plan',$1,$2,1,'create','{}','예시','{}')", [candidate, hash]);
    await client.query("INSERT INTO learning_plan_proposals VALUES ('synthetic-owner','synthetic-plan',$1,$2,'confirmed','synthetic-version',$3)", [basis, input, result]);
    const catalog = await inspectLegacyCatalogAccess(client);
    assert.equal(catalog.courseUrls.verifiedPublic, 1);
    assert.equal(catalog.playbackTargets.seedMock, 1);
    requireSafeLegacyCatalogAccess(catalog);
    assert.deepEqual(await inspectLegacyPlanIntegrity(client), { versions: 1, proposals: 1, confirmed: 1 });
    await client.query("UPDATE learning_plan_proposals SET student_id='different-owner'");
    await assert.rejects(inspectLegacyPlanIntegrity(client), LegacyPlanPreflightError);
    await client.query("UPDATE lessons SET playback_target_id='unknown:synthetic'");
    const rejected = await inspectLegacyCatalogAccess(client);
    assert.equal(rejected.playbackTargets.rejected, 1);
    assert.throws(() => requireSafeLegacyCatalogAccess(rejected));
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await pool.end();
  }
});
