import type { drizzle } from "drizzle-orm/node-postgres";
import { createRequire } from "node:module";
import { Pool, type PoolClient } from "pg";

const require = createRequire(import.meta.url);

export type DatabaseClient = {
  pool: Pool;
  db: ReturnType<typeof drizzle>;
  close(): Promise<void>;
  check(): Promise<void>;
  withTransaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T>;
};

export function createDatabaseClient(connectionString: string): DatabaseClient {
  const pool = new Pool({ connectionString });
  let orm: ReturnType<typeof drizzle> | undefined;

  return {
    pool,
    // 서버 저장소는 pool만 사용한다. ORM을 실제로 요청할 때만 로드한다.
    get db() { return orm ??= (require("drizzle-orm/node-postgres") as { drizzle: typeof drizzle }).drizzle({ client: pool }); },
    async close() {
      await pool.end();
    },
    async check() {
      await pool.query("SELECT 1");
    },
    async withTransaction<T>(callback: (client: PoolClient) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await callback(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
