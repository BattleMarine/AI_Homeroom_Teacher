import type { FastifyInstance } from "fastify";
import type { LearningPlanStudentDirectory } from "../db/learning-plan-student-directory.js";
import { StudentBindingError, studentBindingTokenSchema, type StudentBinding } from "./student-binding.js";
import { ChatError, withChatDeadline, type ChatService, type ChatMessage } from "./llm-chat.js";
import { reserveChatRequest } from "./chat-budget.js";
import { matches, type PlanService, type Schema } from "./learning-plan-tools.js";
import { createSourcePlanToolSession, candidateGetSchema, sourceDraftRequestSchema } from "./source-plan-tools.js";
import { candidateQuerySchema, sourceDraftSchema, prepareLearningSourceDraft, type LearningSourceCandidates } from "../learning-source/learning-source.candidates.js";
import { LearningPlanInputError } from "../learning-plan/learning-plan.calendar.js";
import { LearningPlanRepositoryError } from "../learning-plan/learning-plan.repository.js";
import { sourcePlanWire } from "../learning-plan/learning-plan.source-routes.js";
import { consultationRequestSchema, createPlanConsultations } from "./plan-consultation.js";
import { createProposalGate } from "./tool-input-error.js";

const empty: Schema = { type: "object", properties: {}, additionalProperties: false };
const messagesSchema: Schema = { type: "object", properties: { messages: { type: "array", minItems: 1, maxItems: 31, items: { type: "object", required: ["role", "content"], additionalProperties: false,
  properties: { role: { type: "string", enum: ["user", "assistant"] }, content: { type: "string", minLength: 1, maxLength: 16000 } } } },
  draftContext: sourceDraftSchema, localReminder: {type:"boolean"}, consultation: consultationRequestSchema }, required: ["messages"], additionalProperties: false };
export function registerSourceAssistantRoutes(app: FastifyInstance, deps: { binding: StudentBinding; directory?: LearningPlanStudentDirectory;
  candidates?: LearningSourceCandidates; service?: PlanService; chat: ChatService }) {
  const openConsultation = createPlanConsultations();
  function endpoint(url: string, inputSchema: Schema, action: (studentId: string, input: Record<string, any>) => Promise<unknown> | unknown) {
    const schema: Schema = { ...inputSchema, properties: { ...inputSchema.properties, bindingToken: studentBindingTokenSchema }, required: ["bindingToken", ...(inputSchema.required ?? [])] };
    app.post<{ Body: Record<string, any> }>(url, { bodyLimit: 1048576, schema: { body: schema }, preValidation: async (request, reply) => {
      if (!matches(schema, request.body)) return reply.code(400).send({ code: "INVALID_REQUEST", message: "요청의 필드·타입·크기를 확인해주세요." });
    } }, async (request, reply) => {
      if (!deps.directory || !deps.candidates || !deps.service) return reply.code(503).send({ code: "LEARNING_SOURCE_STORAGE_UNAVAILABLE", message: "공통 원본 저장 기반이 필요합니다." });
      try {
        const { bindingToken, ...body } = request.body;
        const studentId = deps.binding.verify(bindingToken); await deps.directory.assertStudentExists(studentId);
        return sourcePlanWire(await action(studentId, body));
      } catch (error) {
        if (error instanceof StudentBindingError) return reply.code(401).send({ code: error.code, message: error.message });
        if (error instanceof ChatError) return reply.code(error.status).send(sourcePlanWire({ code: error.code, message: error.message, ...(error.details ?? {}) }));
        if (error instanceof LearningPlanInputError) return reply.code(422).send({ code: error.code, message: error.message });
        if (error instanceof LearningPlanRepositoryError) return reply.code(error.code === "NOT_FOUND" ? 404 : error.code === "INVALID_CANDIDATE" ? 422 : 409).send({ code: error.code, message: error.message });
        return reply.code(500).send({ code: "LEARNING_SOURCE_INTERNAL_ERROR", message: "원본·대화 요청을 처리하지 못했습니다. 마지막 정상 상태를 유지해주세요." });
      }
    });
  }
  endpoint("/api/learning-sources/candidates/query", candidateQuerySchema, async (student, input) => ({ candidates: await deps.candidates!.query(student, input) }));
  endpoint("/api/learning-sources/candidates/get", candidateGetSchema, async (student, input) => ({ source: await deps.candidates!.get(student, input.selection) }));
  endpoint("/api/learning-sources/candidates/recommend", candidateQuerySchema, async (student, input) => ({ candidates: await deps.candidates!.query(student, input), placementComputed: false }));
  endpoint("/api/learning-source-drafts", sourceDraftRequestSchema, (_student, input) => prepareLearningSourceDraft(input.draft));
  endpoint("/api/source-learning-plans/messages", messagesSchema, async (student, input) => {
    const messages = input.messages as ChatMessage[];
    if (messages.length % 2 !== 1 || messages.some((m,i) => m.role !== (i%2 ? "assistant" : "user") || !m.content.trim() || (m.role === "user" && m.content.length > 4000)) || messages.reduce((sum,m) => sum+m.content.length,0)>60000)
      throw new ChatError("INVALID_CHAT_HISTORY", 400, "대화 순서와 길이를 확인해주세요.");
    const proposalGate = createProposalGate();
    const baseSession = createSourcePlanToolSession(student, deps.service!, deps.candidates!, input.draftContext, input.localReminder === true, messages, proposalGate, input.consultation !== undefined);
    const consultation = input.consultation && openConsultation(student, input.consultation, messages, deps.service!, baseSession, proposalGate);
    const release = reserveChatRequest(deps.chat); if (!release) throw new ChatError("CHAT_BUSY", 429, "대화 요청이 많습니다. 잠시 후 다시 시도해주세요.");
    try { const startedAt = Date.now(); const signal = AbortSignal.timeout(60000);
      const result = await withChatDeadline(deps.chat.complete(messages, consultation?.session ?? baseSession, { signal, startedAt }), signal);
      return consultation ? { ...result, consultation: consultation.finish() } : result;
    } finally { release(); }
  });
}
