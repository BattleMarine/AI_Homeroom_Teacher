import type { FastifyInstance } from "fastify";
import { createLearningPlanService, CurrentLearningPlanNotFoundError } from "./learning-plan.service.js";
import { LearningPlanRepositoryError, type LearningPlanBasis, type LearningPlanRepository } from "./learning-plan.repository.js";
import { LearningPlanInputError } from "./learning-plan.calendar.js";
import type { StudentBinding } from "../llm-chat/student-binding.js";
import { StudentBindingError, studentBindingTokenSchema } from "../llm-chat/student-binding.js";
import type { LearningPlanStudentDirectory } from "../db/learning-plan-student-directory.js";
import * as schemas from "./learning-plan.schemas.js";
import { buildLearningPlanView } from "../llm-chat/learning-plan-view.js";

const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });
const id = { type: "string", minLength: 1, maxLength: 200 };
export const sourceSelectionSchema = { anyOf: [object({ kind: { enum: ["user"], type: "string" }, sourceId: id, versionId: id }, ["kind", "sourceId", "versionId"]),
  object({ kind: { enum: ["catalog"], type: "string" }, subjectCode: id, courseId: id }, ["kind", "subjectCode", "courseId"])] };
const selection = { type: "array", maxItems: 100, items: sourceSelectionSchema };
const { catalogHash, ...basisFields } = schemas.learningPlanBasisSchema.properties;
const sourceBasis = object({ ...basisFields, sourceHash: catalogHash }, ["planId", "currentVersionId", "planRevision", "completionRevision", "sourceHash"]);
export function sourceBoundSchema(schema: { properties: Record<string, unknown>; required: string[] }, source = false) {
  const { studentId, selections, expectedBasis, ...properties } = schema.properties;
  return object({ bindingToken: studentBindingTokenSchema, ...properties,
    ...(expectedBasis ? { expectedBasis: sourceBasis } : {}), ...(source ? { sourceSelections: selection } : {}) },
    ["bindingToken", ...schema.required.filter((key) => !["studentId", "selections"].includes(key)), ...(schema.required.includes("selections") && source ? ["sourceSelections"] : [])]);
}
const bound = sourceBoundSchema;
/** 개인 경로의 wire에서만 내부 카탈로그 해시 슬롯 이름을 원본 해시로 바꾼다. */
export function sourcePlanWire(value: unknown): unknown {
  const record = (entry: unknown): entry is Record<string, unknown> => !!entry && typeof entry === "object" && !Array.isArray(entry);
  if (!record(value)) return value;
  const renameHash = (entry: Record<string, unknown>) => {
    const { catalogHash, ...rest } = entry;
    return { ...rest, ...(catalogHash === undefined ? {} : { sourceHash: catalogHash }) };
  };
  return { ...value,
    ...(Array.isArray(value.proposalCards) ? { proposalCards: value.proposalCards.map(sourcePlanWire) } : {}),
    ...(record(value.basis) ? { basis: renameHash(value.basis) } : {}),
    ...(record(value.version) ? { version: renameHash(value.version) } : {}),
    ...(record(value.proposal) && record(value.proposal.expectedBasis)
      ? { proposal: { ...value.proposal, expectedBasis: renameHash(value.proposal.expectedBasis) } } : {}),
  };
}
export function registerSourceLearningPlanRoutes(app: FastifyInstance, deps: { binding: StudentBinding; directory?: LearningPlanStudentDirectory; repository?: LearningPlanRepository }) {
  const service = deps.repository ? createLearningPlanService(deps.repository, undefined, "sources-v1") : undefined;
  function endpoint(suffix: string, schema: object, action: (input: any, params: Record<string,string>) => Promise<unknown>) {
    app.post<{ Body: any; Params: Record<string,string> }>(`/api/source-learning-plans${suffix}`, { schema: { body: schema } }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!service || !deps.directory) return reply.code(503).send({ code: "LEARNING_PLAN_STORAGE_UNAVAILABLE", message: "학습 계획 저장 기반이 필요합니다." });
      try {
        const { bindingToken, ...body } = request.body as Record<string, any>;
        const studentId = deps.binding.verify(bindingToken); await deps.directory.assertStudentExists(studentId);
        if (body.expectedBasis) { const { sourceHash, ...basis } = body.expectedBasis; body.expectedBasis = { ...basis, catalogHash: sourceHash } satisfies LearningPlanBasis; }
        const result = await action({ ...body, studentId }, request.params);
        if ((result as { kind?: string })?.kind === "conflict") reply.code(409);
        return sourcePlanWire(result);
      } catch (error) {
        if (error instanceof StudentBindingError) return reply.code(401).send({ code: error.code, message: error.message });
        if (suffix === "/current" && error instanceof CurrentLearningPlanNotFoundError) return reply.code(404).send({ code: "LEARNING_PLAN_NOT_FOUND", message: error.message });
        if (error instanceof LearningPlanInputError) return reply.code(422).send({ code: error.code, message: error.message });
        if (error instanceof LearningPlanRepositoryError) return reply.code(error.code === "NOT_FOUND" ? 404 : error.code === "INVALID_CANDIDATE" ? 422 : 409).send({ code: error.code, message: error.message });
        return reply.code(500).send({ code: "LEARNING_PLAN_INTERNAL_ERROR", message: "학습 계획 요청에 실패했습니다. 마지막 정상 상태를 유지하고 재시도해주세요." });
      }
    });
  }
  const current = (studentId: string) => service!.read({ studentId });
  endpoint("/estimate", bound(schemas.learningPlanEstimateSchema, true), (input) => service!.estimate({ ...input, selections: [] }));
  endpoint("/proposals/create", bound(schemas.learningPlanCreateSchema, true), (input) => service!.create({ ...input, selections: [] }));
  endpoint("/current", bound(schemas.learningPlanQuerySchema), async (input) => {
    const read = await service!.read(input); return { ...read, learningView: buildLearningPlanView(read) };
  });
  endpoint("/proposals/rebalance", bound(schemas.learningPlanRebalanceSchema, true), async (input) => {
    const read = await current(input.studentId); return service!.rebalance({ ...input, planId: read.plan!.planId });
  });
  endpoint("/proposals/remove-source", object({ bindingToken: studentBindingTokenSchema, expectedBasis: sourceBasis, selection: sourceSelectionSchema },
    ["bindingToken", "expectedBasis", "selection"]), async (input) => {
    const read = await current(input.studentId);
    return service!.rebalance({ studentId: input.studentId, planId: read.plan!.planId, expectedBasis: input.expectedBasis }, { excludeSelection: input.selection });
  });
  endpoint("/proposals/adjust", bound(schemas.learningPlanAdjustSchema), async (input) => {
    const read = await current(input.studentId); return service!.adjust({ ...input, planId: read.plan!.planId });
  });
  endpoint("/proposals/:proposalId/confirm", bound(schemas.learningPlanConfirmSchema), (input, params) => service!.confirm({ ...input, proposalId: params.proposalId }));
  endpoint("/progress", bound(schemas.learningPlanProgressSchema), async (input) => {
    const read = await current(input.studentId); return service!.recordProgress({ ...input, planId: read.plan!.planId });
  });
  endpoint("/feedback", bound(schemas.learningPlanFeedbackRequestSchema), async (input) => {
    const read = await current(input.studentId); return service!.feedback({ ...input, planId: read.plan!.planId });
  });
}
