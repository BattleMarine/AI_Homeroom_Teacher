import type { PoolClient } from "pg";
import { assertLegacyTransitionTarget, transitionLegacyData, type LegacyTransitionTarget } from "./legacy-transition.js";
import { assertFreshDatabaseProof, type FreshDatabaseProof } from "./migration-bootstrap.js";

/** 호출자가 트랜잭션을 소유한다. SQL·데이터 전환·이력 기록은 함께 확정된다. */
export async function applyMigrationStep(client: PoolClient, fileName: string, sql: string, expectedTarget?: LegacyTransitionTarget, freshProof?: FreshDatabaseProof): Promise<boolean> {
  if (expectedTarget !== undefined && freshProof !== undefined) throw new Error("초기 설치와 명시적 전환 대상을 동시에 지정할 수 없습니다.");
  if ((await client.query("SELECT 1 FROM app_schema_migrations WHERE id=$1", [fileName])).rowCount) return false;
  if (fileName === "0012_metadata_transition.sql") {
    if (freshProof !== undefined) await assertFreshDatabaseProof(client, freshProof);
    else await assertLegacyTransitionTarget(client, expectedTarget);
  }
  await client.query(sql.replace(/^\uFEFF/, ""));
  if (fileName === "0012_metadata_transition.sql") {
    await transitionLegacyData(client, expectedTarget, freshProof);
    await client.query(`ALTER TABLE learning_plan_proposals ALTER COLUMN request_hash SET NOT NULL,
      ALTER COLUMN capability SET NOT NULL,
      VALIDATE CONSTRAINT learning_plan_proposals_capability_check,
      VALIDATE CONSTRAINT learning_plan_proposals_request_hash_check,
      VALIDATE CONSTRAINT learning_plan_proposals_receipt_check;
      ALTER TABLE learning_source_registration_keys ALTER COLUMN request_schema SET NOT NULL,
        VALIDATE CONSTRAINT learning_source_registration_keys_request_hash_check,
        VALIDATE CONSTRAINT learning_source_registration_keys_request_schema_check`);
  }
  await client.query("INSERT INTO app_schema_migrations (id, applied_at) VALUES ($1, now())", [fileName]);
  return true;
}
