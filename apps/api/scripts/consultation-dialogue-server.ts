import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import type { ConsultationState } from "../src/llm-chat/plan-consultation.js";
import { dialogueModel, dialogueToday } from "./consultation-dialogue-fixtures.js";
import { importDialogueSource } from "./consultation-dialogue-source.js";

const database = new URL(process.env.TEST_DATABASE_URL!);
assert.equal(database.hostname, "127.0.0.1");
assert.match(database.pathname, /^\/test_learning_plan_[a-f0-9]{32}$/);
assert.equal(database.href, process.env.DATABASE_URL);
const relay = new URL(process.env.CONSULTATION_DIALOGUE_RELAY!);
assert.equal(relay.hostname, "127.0.0.1");

const [{ buildApp }, { createPostgresConsultationRepository }, { createPostgresLearningPlanStudentDirectory },
  { createPostgresLearningPlanRepository }, { createPostgresLearningSourceRepository }, { createChatService }] = await Promise.all([
  importDialogueSource<typeof import("../src/app.js")>("app.ts"),
  importDialogueSource<typeof import("../src/db/consultation-repository.js")>("db/consultation-repository.ts"),
  importDialogueSource<typeof import("../src/db/learning-plan-student-directory.js")>("db/learning-plan-student-directory.ts"),
  importDialogueSource<typeof import("../src/learning-plan/learning-plan.postgres-repository.js")>("learning-plan/learning-plan.postgres-repository.ts"),
  importDialogueSource<typeof import("../src/learning-source/learning-source.postgres-repository.js")>("learning-source/learning-source.postgres-repository.ts"),
  importDialogueSource<typeof import("../src/llm-chat/llm-chat.js")>("llm-chat/llm-chat.ts"),
]);

const wallClock = Date;
const baseline = wallClock.parse(`${dialogueToday}T12:00:00+09:00`);
const started = wallClock.now();
const alignedClock = process.env.CONSULTATION_DIALOGUE_REQUIRE_ALIGNED_CLOCK === "1";
const configuredOffset = process.env.CONSULTATION_DIALOGUE_CLOCK_OFFSET_SECONDS ?? "";
const offset = alignedClock ? Number(configuredOffset) : 0;
if (alignedClock) assert.ok(/^-?\d+$/.test(configuredOffset) && Number.isSafeInteger(offset * 1000), "격리 PostgreSQL clock offset이 필요합니다.");
const now = () => alignedClock ? wallClock.now() + offset * 1000 : baseline + wallClock.now() - started;
globalThis.Date = new Proxy(wallClock, {
  construct(target, args, newTarget) { return Reflect.construct(target, args.length ? args : [now()], newTarget); },
  get(target, name, receiver) { return name === "now" ? now : Reflect.get(target, name, receiver); },
});

const pool = new Pool({ connectionString: database.href });
const databaseClock = (await pool.query<{ name: string; seoul_date: string }>(`SELECT current_database() AS name,
  to_char(clock_timestamp() AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD') AS seoul_date`)).rows[0];
assert.equal(databaseClock.name, database.pathname.slice(1));
const { seoulToday } = await importDialogueSource<typeof import("../src/learning-plan/learning-plan.calendar.js")>("learning-plan/learning-plan.calendar.ts");
let injectTimeout = false;
const applicationClock = () => ({ seoulDate: seoulToday(), utc: new Date().toISOString() });
process.on("message", (message: { timeout?: boolean; clockSample?: boolean }) => {
  if (message?.clockSample === true) { process.send?.({ clockSample: true, ...applicationClock() }); return; }
  if (message?.timeout !== true) return;
  injectTimeout = true;
  process.send?.({ armed: true });
});
const chatService = createChatService({
  config: () => ({ apiKey: "relay-only", model: dialogueModel, baseUrl: "https://example.invalid" }),
  fetch: async (_url, init) => {
    if (injectTimeout) {
      injectTimeout = false;
      // 요청 한 건을 제공사 전송 직전의 타임아웃으로 끝낸다.
      const timeout = AbortSignal.timeout(350);
      await delay(500, undefined, { signal: timeout }).catch(() => { throw timeout.reason; });
    }
    return fetch(relay, { method: "POST", headers: { "content-type": "application/json" }, body: init?.body,
      signal: init?.signal });
  },
});
const app = buildApp({ chatService, learningSourceRepository: createPostgresLearningSourceRepository(pool),
  learningPlanRepository: createPostgresLearningPlanRepository(pool),
  learningPlanStudentDirectory: createPostgresLearningPlanStudentDirectory(pool),
  consultationRepository: createPostgresConsultationRepository<ConsultationState>(pool) });
await app.listen({ port: 0, host: "127.0.0.1" });
const address = app.server.address();
assert.ok(address && typeof address === "object");
process.send?.({ port: address.port, ...applicationClock(), databaseSeoulDate: databaseClock.seoul_date, model: dialogueModel });
process.on("disconnect", async () => { await app.close(); await pool.end(); process.exit(0); });
