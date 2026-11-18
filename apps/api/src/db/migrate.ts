import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { getDatabaseConfig } from "../config.js";
import { createDatabaseClient } from "./client.js";
import { applyMigrationStep } from "./migration-step.js";
import { freshDatabaseProof } from "./migration-bootstrap.js";
import { readValidatedMigrationHistory } from "./migration-history.js";

const migrationDirectoryUrl = new URL("./migrations/", import.meta.url);

async function migrate() {
  const database = createDatabaseClient(getDatabaseConfig().connectionString);
  try {
    const appliedNames: string[] = [];
    await database.withTransaction(async (client) => {
      await client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
      await client.query("SET LOCAL search_path = public, pg_temp");
      // 동일 표준 명령의 빈 상태 판정부터 이력 기록까지 직렬화한다.
      await client.query("SELECT pg_catalog.pg_advisory_xact_lock(1195659842, 1296650068)");
      const freshProof = await freshDatabaseProof(client);
      const fileNames = (await readdir(fileURLToPath(migrationDirectoryUrl)))
        .filter((fileName) => fileName.endsWith(".sql"))
        .sort();
      const applied = await readValidatedMigrationHistory(client, fileNames);
      await client.query(`
        CREATE TABLE IF NOT EXISTS app_schema_migrations (
          id varchar(255) PRIMARY KEY,
          applied_at timestamptz NOT NULL
        )
      `);
      for (const fileName of fileNames) {
        if (applied.has(fileName)) continue;
        await applyMigrationStep(client, fileName, await readFile(new URL(fileName, migrationDirectoryUrl), "utf8"), undefined, freshProof);
        appliedNames.push(fileName);
      }
    });
    for (const fileName of appliedNames) console.log(`마이그레이션 적용: ${fileName}`);
  } finally {
    await database.close();
  }
}

await migrate();
