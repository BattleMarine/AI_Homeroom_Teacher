import type { FastifyInstance, FastifyReply } from "fastify";
import type { LearningPlanStudentDirectory } from "../db/learning-plan-student-directory.js";
import { LearningPlanRepositoryError } from "../learning-plan/learning-plan.repository.js";
import { StudentBindingError, type StudentBinding } from "../llm-chat/student-binding.js";
import { normalizeLearningSourceDraft } from "./learning-source.normalize.js";
import { createLearningSourceReview } from "./learning-source.review.js";
import { LearningSourceRepositoryError, type LearningSourceRepository } from "./learning-source.types.js";

type Dependencies = { binding: StudentBinding; directory?: LearningPlanStudentDirectory; repository?: LearningSourceRepository };
type Body = { bindingToken?: unknown; draft?: unknown; reviewToken?: unknown; idempotencyKey?: unknown };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const allowed = (v: unknown, keys: string[]) => record(v) && Object.keys(v).every((key) => keys.includes(key));
function validShape(draft: unknown) {
  if (draft === undefined || draft === null) return true;
  if (!allowed(draft, ["title", "subjectCode", "orderConfirmed", "items", "source"])) return false;
  const sourceOk = (v: unknown) => v === undefined || v === null || allowed(v, ["providerId", "providerName", "externalId", "url"]);
  if (!sourceOk((draft as Record<string, unknown>).source)) return false;
  const items = (draft as Record<string, unknown>).items;
  return !Array.isArray(items) || items.every((item) => allowed(item, ["title", "sequence", "durationSeconds", "source"]) && sourceOk((item as Record<string, unknown>).source));
}
export function registerLearningSourceRoutes(app: FastifyInstance, deps: Dependencies) {
  const review = createLearningSourceReview();
  function failure(reply: FastifyReply, error: unknown) {
    if (error instanceof StudentBindingError) return reply.code(401).send({ code: error.code, message: error.message });
    if (error instanceof LearningSourceRepositoryError || error instanceof LearningPlanRepositoryError) {
      const status = error.code === "NOT_FOUND" ? 404 : error.code === "IDEMPOTENCY_CONFLICT" ? 409 : 422;
      return reply.code(status).send({ code: error.code, message: error.message });
    }
    return reply.code(500).send({ code: "LEARNING_SOURCE_INTERNAL_ERROR", message: "목록 요청을 처리하지 못했습니다." });
  }
  async function student(token: unknown) {
    const id = deps.binding.verify(token as string);
    if (!deps.directory) throw new Error("DIRECTORY_UNAVAILABLE");
    await deps.directory.assertStudentExists(id); return id;
  }
  const bodySchema = (required: string[], extra: string[]) => ({ type: "object", required, additionalProperties: false,
    properties: Object.fromEntries(["bindingToken", ...extra].map((key) => [key, {}])) });
  async function prepare(reply: FastifyReply, body: Body, needsRepository: boolean) {
    reply.header("Cache-Control", "no-store");
    if (!deps.directory || (needsRepository && !deps.repository)) { reply.code(503).send({ code: "LEARNING_SOURCE_STORAGE_UNAVAILABLE", message: "목록 저장 기반이 필요합니다." }); return undefined; }
    try { return await student(body.bindingToken); } catch (error) { failure(reply, error); return undefined; }
  }
  function validate(reply: FastifyReply, value: unknown) {
    if (!validShape(value)) { reply.code(400).send({ code: "INVALID_REQUEST", message: "지원하지 않는 목록 요청 형식입니다." }); return undefined; }
    const result = normalizeLearningSourceDraft(value);
    if (result.kind === "invalid") { reply.code(422).send({ code: "INVALID_SOURCE_DRAFT", message: "목록의 필수 정보를 확인해주세요.", issues: result.issues }); return undefined; }
    return result;
  }
  app.post<{ Body: Body }>("/api/learning-source-reviews", { bodyLimit: 1048576, schema: { body: bodySchema(["bindingToken"], ["draft"]) } }, async (request, reply) => {
    const owner = await prepare(reply, request.body, true); if (!owner) return;
    const input = validate(reply, request.body.draft); if (!input) return;
    return { kind: "reviewed", draft: input.draft, contentHash: input.contentHash, ...review.issue(owner, input.contentHash), stateChanged: false };
  });
  app.post<{ Body: Body }>("/api/learning-sources", { bodyLimit: 1048576, schema: { body: bodySchema(["bindingToken", "reviewToken", "idempotencyKey"], ["draft", "reviewToken", "idempotencyKey"]) } }, async (request, reply) => {
    const owner = await prepare(reply, request.body, true); if (!owner) return;
    if (typeof request.body.reviewToken !== "string" || typeof request.body.idempotencyKey !== "string" || !request.body.idempotencyKey.trim() || request.body.idempotencyKey.length > 200 || request.body.idempotencyKey !== request.body.idempotencyKey.trim()) return reply.code(400).send({ code: "INVALID_REQUEST", message: "검토 기준과 재시도 키를 확인해주세요." });
    const input = validate(reply, request.body.draft); if (!input) return;
    if (!review.verify(request.body.reviewToken, owner, input.contentHash)) return reply.code(409).send({ code: "REVIEW_CONFLICT", message: "목록을 다시 검토해주세요." });
    try { const result = await deps.repository!.register({ studentId: owner, draft: input.draft, contentHash: input.contentHash, idempotencyKey: request.body.idempotencyKey });
      return reply.code(result.replayed ? 200 : 201).send({ kind: "registered", ...result, planChanged: false });
    } catch (error) { return failure(reply, error); }
  });
  app.post<{ Body: Body }>("/api/learning-sources/query", { bodyLimit: 1048576, schema: { body: bodySchema(["bindingToken"], []) } }, async (request, reply) => {
    const owner = await prepare(reply, request.body, true); if (!owner) return;
    try { return { sources: await deps.repository!.listOwned({ studentId: owner }) }; } catch (error) { return failure(reply, error); }
  });
  app.post<{ Body: Body; Params: { sourceId: string; versionId: string } }>("/api/learning-sources/:sourceId/versions/:versionId/query", { bodyLimit: 1048576, schema: { body: bodySchema(["bindingToken"], []) } }, async (request, reply) => {
    const owner = await prepare(reply, request.body, true); if (!owner) return;
    try { const source = await deps.repository!.getOwnedVersion({ studentId: owner, ...request.params });
      if (!source) return reply.code(404).send({ code: "NOT_FOUND", message: "목록을 찾을 수 없습니다." }); return { source };
    } catch (error) { return failure(reply, error); }
  });
}
