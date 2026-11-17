import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { assertLegacyTransitionTarget, LegacyTransitionError } from "../src/db/legacy-transition.js";
import { applyMigrationStep } from "../src/db/migration-step.js";

function client(name: string, systemIdentifier: string) {
  const queries: string[] = [];
  const value = { queries, async query(sql: string) {
    queries.push(sql);
    if (sql.startsWith("SELECT 1 FROM app_schema_migrations")) return { rows: [], rowCount: 0 };
    if (sql.includes("pg_control_system()")) return { rows: [{ name, system_identifier: systemIdentifier }], rowCount: 1 };
    if (sql === "SELECT current_database() AS name") return { rows: [{ name }], rowCount: 1 };
    throw new Error("대상 확인 이전에 예상하지 못한 SQL이 실행됐습니다.");
  } };
  return value as unknown as PoolClient & { queries: string[] };
}

test("명시적 대상은 DB 이름과 시스템 식별자가 모두 일치해야 한다", async () => {
  const db = client("fixture_database", "12345678901234567890");
  await assert.doesNotReject(assertLegacyTransitionTarget(db, { database: "fixture_database", systemIdentifier: "12345678901234567890" }));
  await assert.rejects(assertLegacyTransitionTarget(db, { database: "other_database", systemIdentifier: "12345678901234567890" }), LegacyTransitionError);
  await assert.rejects(assertLegacyTransitionTarget(db, { database: "fixture_database", systemIdentifier: "12345678901234567891" }), LegacyTransitionError);
  await assert.rejects(assertLegacyTransitionTarget(db, { database: "fixture_database", systemIdentifier: "invalid" }), LegacyTransitionError);
});

test("일치하지 않는 명시적 대상에서는 마이그레이션 SQL보다 먼저 중단한다", async () => {
  const db = client("fixture_database", "123");
  await assert.rejects(applyMigrationStep(db, "0012_metadata_transition.sql", "SYNTHETIC DDL", { database: "other_database", systemIdentifier: "123" }), LegacyTransitionError);
  assert.ok(!db.queries.includes("SYNTHETIC DDL"));
});

test("무인수 호출은 명시적 테스트 DB 허용값 없이 실패한다", async () => {
  const previous = process.env.VERIFY_TOOLS_ALLOW_TEST_DATABASE;
  try {
    delete process.env.VERIFY_TOOLS_ALLOW_TEST_DATABASE;
    await assert.rejects(assertLegacyTransitionTarget(client("fixture_database", "123")), LegacyTransitionError);
  } finally {
    if (previous === undefined) delete process.env.VERIFY_TOOLS_ALLOW_TEST_DATABASE;
    else process.env.VERIFY_TOOLS_ALLOW_TEST_DATABASE = previous;
  }
});

test("무인수 호출은 지정된 전용 테스트 DB 이름만 허용한다", async () => {
  const oldAllow = process.env.VERIFY_TOOLS_ALLOW_TEST_DATABASE, oldUrl = process.env.TEST_DATABASE_URL;
  const name = `test_learning_plan_${"a".repeat(32)}`;
  try {
    process.env.VERIFY_TOOLS_ALLOW_TEST_DATABASE = "1";
    process.env.TEST_DATABASE_URL = `postgres://fixture@invalid/${name}`;
    await assert.doesNotReject(assertLegacyTransitionTarget(client(name, "123")));
    await assert.rejects(assertLegacyTransitionTarget(client(`test_learning_plan_${"b".repeat(32)}`, "123")), LegacyTransitionError);
  } finally {
    if (oldAllow === undefined) delete process.env.VERIFY_TOOLS_ALLOW_TEST_DATABASE; else process.env.VERIFY_TOOLS_ALLOW_TEST_DATABASE = oldAllow;
    if (oldUrl === undefined) delete process.env.TEST_DATABASE_URL; else process.env.TEST_DATABASE_URL = oldUrl;
  }
});
