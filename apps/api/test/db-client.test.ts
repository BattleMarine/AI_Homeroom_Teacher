import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { createDatabaseClient } from "../src/db/client.js";

test("서버용 DB 클라이언트는 ORM을 지연 로드하고 기존 db 접근은 같은 인스턴스를 유지", async () => {
  const require = createRequire(import.meta.url), modulePath = require.resolve("drizzle-orm/node-postgres");
  assert.equal(require.cache[modulePath], undefined);
  const client = createDatabaseClient("postgresql://placeholder:placeholder@invalid.invalid/placeholder");
  let connectionAttempts = 0;
  client.pool.query = (() => { connectionAttempts++; throw new Error("검사에서 실제 DB 쿼리는 허용하지 않습니다."); }) as typeof client.pool.query;
  client.pool.connect = (() => { connectionAttempts++; throw new Error("검사에서 실제 DB 연결은 허용하지 않습니다."); }) as typeof client.pool.connect;
  try {
    assert.equal(require.cache[modulePath], undefined);
    const db = client.db; assert.ok(db); assert.equal(client.db,db); assert.ok(require.cache[modulePath]);
    assert.equal(connectionAttempts,0);
  } finally {await client.close();}
});
