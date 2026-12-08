// 격리 DB 검증 전용 서버. 모델은 고정 응답이며 네트워크 호출을 하지 않는다.
import assert from "node:assert/strict";
import { Pool } from "pg";
import { buildApp } from "../src/app.js";
import { createPostgresConsultationRepository } from "../src/db/consultation-repository.js";
import { createPostgresLearningPlanStudentDirectory } from "../src/db/learning-plan-student-directory.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createChatService } from "../src/llm-chat/llm-chat.js";
import type { ConsultationState } from "../src/llm-chat/plan-consultation.js";
import { seoulToday } from "../src/learning-plan/learning-plan.calendar.js";

const databaseUrl = new URL(process.env.TEST_DATABASE_URL ?? "");
assert.equal(databaseUrl.hostname, "127.0.0.1");
assert.match(databaseUrl.pathname, /^\/test_learning_plan_[a-f0-9]{32}$/);
const pool = new Pool({ connectionString: databaseUrl.href });
const actual = await pool.query<{ name: string }>("SELECT current_database() AS name");
assert.equal(actual.rows[0].name, databaseUrl.pathname.slice(1));
const yearEnd = seoulToday().slice(0, 4) + "-12-31";
const fixtureTurns = new Map<string, object | null>([
  ["하루 20분이면 얼마나 걸려?", { action: "estimate", changes: { availableSecondsPerDay: 1200 } }],
  ["광합성이 뭐야?", null],
  ["하루 20분과 30분을 비교해줘.", { action: "compare", alternatives: [
    { changes: { availableSecondsPerDay: 1200 } }, { changes: { availableSecondsPerDay: 1800 } },
  ] }],
  ["하루 0분이면 얼마나 걸려?", { action: "estimate", changes: { availableSecondsPerDay: 0 } }],
  ["그렇게 짜줘.", { action: "propose" }],
  ["첫 번째로 짜줘.", { action: "propose", basis: "displayed-first" }],
  ["15일 뒤까지", { action: "record-conditions", changes: { deadline: { mode: "after", days: 15 } } }],
  ["계획을 만들어줘", { action: "propose" }],
  ["하루 20분 정도?", { action: "estimate", changes: { availableSecondsPerDay: 1200 } }],
  ...["연말 안에는 끝내고 싶은데", "12월 말일까지로 해줘", "12월 31일."].map(content =>
    [content, { action: "record-conditions", changes: { deadline: yearEnd } }] as const),
]);
const chat = createChatService({ config: () => ({ apiKey: "test-only", model: "test-model", baseUrl: "https://example.invalid" }),
  fetch: async (_url, request) => {
    const body = JSON.parse(String(request?.body));
    const latest = body.messages.at(-1);
    const stop = (content: string) => Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
    if (latest.role === "tool") return stop("상담 결과를 확인해주세요.");
    assert.ok(fixtureTurns.has(latest.content));
    const input = fixtureTurns.get(latest.content);
    if (!input) return stop("빛을 이용해 양분을 만드는 과정이에요.");
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "call", type: "function",
      function: { name: "consult_learning_plan", arguments: JSON.stringify(input) } }] } }] });
  } });
const app = buildApp({ chatService: chat, learningSourceRepository: createPostgresLearningSourceRepository(pool),
  learningPlanRepository: createPostgresLearningPlanRepository(pool), learningPlanStudentDirectory: createPostgresLearningPlanStudentDirectory(pool),
  consultationRepository: createPostgresConsultationRepository<ConsultationState>(pool) });
await app.listen({ port: 0, host: "127.0.0.1" });
const address = app.server.address();
assert.ok(address && typeof address === "object");
process.send?.({ port: address.port });
process.on("disconnect", async () => { await app.close(); await pool.end(); process.exit(0); });
