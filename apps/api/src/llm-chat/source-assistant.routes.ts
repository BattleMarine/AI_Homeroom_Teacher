import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { LearningPlanStudentDirectory } from "../db/learning-plan-student-directory.js";
import { StudentBindingError, studentBindingTokenSchema, type StudentBinding } from "./student-binding.js";
import { ChatError, withChatDeadline, type ChatService, type ChatMessage } from "./llm-chat.js";
import { reserveChatRequest } from "./chat-budget.js";
import { matches, type PlanService, type Schema, type ToolExecution } from "./learning-plan-tools.js";
import { describeStudyFacts, type StudyFacts } from "./learning-study-facts.js";
import { presentTodayTime, type TodayTimeDisplayFacts } from "./today-time-presentation.js";
import { createSourcePlanToolSession, candidateGetSchema, sourceDraftRequestSchema } from "./source-plan-tools.js";
import { candidateQuerySchema, sourceDraftSchema, prepareLearningSourceDraft, type LearningSourceCandidates } from "../learning-source/learning-source.candidates.js";
import { LearningPlanInputError } from "../learning-plan/learning-plan.calendar.js";
import { LearningPlanRepositoryError, type LearningPlanRepository } from "../learning-plan/learning-plan.repository.js";
import { withProposalRequestId } from "../learning-plan/learning-plan.proposal-boundary.js";
import { sourcePlanWire } from "../learning-plan/learning-plan.source-routes.js";
import { consultationMemo, consultationRequestSchema, createPlanConsultations, emptyConsultationState, validatedConsultationState,
  type ConsultationAnswer, type ConsultationState } from "./plan-consultation.js";
import { createProposalGate } from "./tool-input-error.js";
import { ConsultationRepositoryError, type ConsultationRepository, type ConsultationScope } from "../db/consultation-repository.js";
import type { LearningPlanSourceSelection } from "../learning-plan/learning-plan.repository.js";

const memoScopeSchema: Schema = { type: "object", additionalProperties: false, required: ["id", "selection"], properties: {
  id: { type: "string", pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$" },
  selection: candidateGetSchema.properties!.selection,
} };
const memoTurnSchema: Schema = { ...memoScopeSchema, required: ["id", "selection", "revision"],
  properties: { ...memoScopeSchema.properties, revision: { type: "integer", minimum: 0, maximum: 2_147_483_646 } } };
const keyedMemoTurnSchema: Schema = { ...memoTurnSchema, properties: { ...memoTurnSchema.properties, requestId: memoScopeSchema.properties!.id } };
const requestStatusSchema: Schema = { ...keyedMemoTurnSchema, required: [...keyedMemoTurnSchema.required!, "requestId"] };
const memoComparisonSchema: Schema = { ...memoTurnSchema, required: [...memoTurnSchema.required!, "comparisonId", "optionId"],
  properties: { ...memoTurnSchema.properties, comparisonId: memoScopeSchema.properties!.id, optionId: memoScopeSchema.properties!.id } };
const memoAnswerSchema: Schema = { ...memoTurnSchema, required: [...memoTurnSchema.required!, "questionId", "answer"],
  properties: { ...memoTurnSchema.properties, questionId: memoScopeSchema.properties!.id, answer: { anyOf: [
    { type: "object", additionalProperties: false, required: ["kind", "date"], properties: {
      kind: { type: "string", enum: ["accept"] }, date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    } },
    { type: "object", additionalProperties: false, required: ["kind"], properties: { kind: { type: "string", enum: ["revise"] } } },
  ] } } };
const messagesSchema: Schema = { type: "object", properties: { messages: { type: "array", minItems: 1, maxItems: 31, items: { type: "object", required: ["role", "content"], additionalProperties: false,
  properties: { role: { type: "string", enum: ["user", "assistant"] }, content: { type: "string", minLength: 1, maxLength: 16000 } } } },
  draftContext: sourceDraftSchema, localReminder: {type:"boolean"}, consultation: { anyOf: [keyedMemoTurnSchema, consultationRequestSchema] } }, required: ["messages"], additionalProperties: false };
function consultationScope(studentId: string, input: { id: string; selection: LearningPlanSourceSelection }): ConsultationScope {
  if (input.selection.kind !== "user") throw new ChatError("CONSULTATION_ATTACHMENT_REQUIRED", 400, "등록한 목록의 정확한 버전을 첨부해주세요.");
  return { studentId, id: input.id, sourceId: input.selection.sourceId, versionId: input.selection.versionId };
}
function answerReceipt(execution: ToolExecution) {
  const { result, card } = execution;
  const content = result.message ?? (card ? "정한 조건으로 계획을 제안했어요. 변경안을 검토해주세요." : "상담 조건에 반영했어요.");
  return renderFacts({ message: { role: "assistant" as const, content }, toolResults: [result], proposalCards: card ? [card] : [],
    ...(execution.studyFacts && { studyFacts: execution.studyFacts }),
    ...(execution.todayTimeDisplay && { todayTimeDisplay: execution.todayTimeDisplay }), sourceDraftCards: [], stateChanged: false as const });
}
function renderFacts<T extends { message: ChatMessage; studyFacts?: StudyFacts; todayTimeDisplay?: TodayTimeDisplayFacts; independentTodayAnswer?: string }>(reply: T) {
  const { todayTimeDisplay, independentTodayAnswer, ...body } = reply;
  if (body.studyFacts) return { ...body, message: { ...body.message, content: describeStudyFacts(body.studyFacts) } };
  if (todayTimeDisplay) {
    const summary = presentTodayTime(todayTimeDisplay);
    return { ...body, message: { ...body.message, content: independentTodayAnswer ? `${summary.content}\n\n${independentTodayAnswer}` : summary.content },
      todayTimePresentation: { ...summary, ...(independentTodayAnswer && { independentAnswer: independentTodayAnswer }) } };
  }
  return body;
}
const recoveryCopy = {
  unknown: "이 요청이 처리됐는지 아직 확인할 수 없어요. 입력은 남겨 두고 요청 상태를 다시 확인할 수 있어요.",
  processing: "이 요청이 아직 처리 중이에요. 다시 보내기 전에 잠시 후 상태를 확인해주세요.",
  processed: "이 상담 요청이 처리된 것을 확인했어요. 현재 상담 조건을 다시 불러왔어요.",
  pending: "이 요청의 제안 한 건을 찾았어요. 적용하기 전에 변경안을 확인해주세요.",
  expired: "이 요청의 제안은 유효 시간이 지났어요. 현재 상태에서 새로 상담해주세요.",
  confirmed: "이 요청의 제안은 이미 적용됐어요.",
  invalidated: "이 요청의 제안은 계획이나 학습 기록의 기준이 달라져 적용할 수 없어요. 현재 상태에서 다시 계산해주세요.",
};
function proposalRequestId(scope: ConsultationScope, revision: number, requestId: string) {
  const bytes = createHash("sha256").update(JSON.stringify(["consultation-proposal", scope.studentId, scope.id, scope.sourceId, scope.versionId, revision, requestId])).digest();
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.subarray(0, 16).toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
export function registerSourceAssistantRoutes(app: FastifyInstance, deps: { binding: StudentBinding; directory?: LearningPlanStudentDirectory;
  candidates?: LearningSourceCandidates; service?: PlanService; chat: ChatService; consultations?: ConsultationRepository<ConsultationState>;
  recoverProposal?: LearningPlanRepository["readProposalForRecovery"] }) {
  const openConsultation = createPlanConsultations();
  const inFlight = new Set<string>();
  function memoRepository() {
    if (!deps.consultations) throw new ChatError("CONSULTATION_STORAGE_UNAVAILABLE", 503, "상담 메모 저장소를 사용할 수 없습니다.");
    return deps.consultations;
  }
  async function requestStatus(scope: ConsultationScope, revision: number, requestId: string, fingerprint?: string) {
    const memo = await memoRepository().load(scope);
    const state = memo && validatedConsultationState(memo.state);
    const received = state?.lastRequest?.id === requestId && state.lastRequest.baseRevision === revision ? state.lastRequest : undefined;
    if (received && fingerprint && received.fingerprint !== fingerprint) throw new ChatError("CONSULTATION_REQUEST_CHANGED", 409,
      "같은 요청 식별자로 다른 내용을 보낼 수 없습니다. 최근 상담 상태를 확인해주세요.");
    const id = proposalRequestId(scope, revision, requestId);
    const recovery = await deps.recoverProposal?.({ studentId: scope.studentId, proposalId: id });
    const status = recovery?.status ?? (received ? "processed" : inFlight.has(id) ? "processing" : "unknown");
    return { status, proposalCards: recovery?.status === "pending" ? [recovery.card] : [],
      message: { role: "assistant" as const, content: recoveryCopy[status] }, sourceDraftCards: [], toolResults: [], stateChanged: false as const,
      ...(memo && state && { consultation: { id: scope.id, revision: memo.revision, ...consultationMemo(state) } }) };
  }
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
        if (error instanceof ConsultationRepositoryError) {
          if (error.code === "NOT_FOUND") return reply.code(404).send({ code: "CONSULTATION_NOT_FOUND", message: "이 목록의 상담 메모를 찾지 못했습니다." });
          if (error.code === "BUSY") return reply.code(409).send({ code: "CONSULTATION_BUSY", message: "같은 상담의 다른 요청이 처리 중입니다. 대화 내용을 확인한 뒤 다시 보내주세요." });
          return reply.code(409).send({ code: "CONSULTATION_STALE", message: "상담 메모가 바뀌었습니다. 최근 조건을 다시 확인해주세요." });
        }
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
  endpoint("/api/source-learning-plans/consultations/resume", memoScopeSchema, async (student, input) => {
    const scope = consultationScope(student, { id: input.id, selection: input.selection });
    const current = await memoRepository().load(scope);
    if (!current) throw new ChatError("CONSULTATION_NOT_FOUND", 404, "이 목록의 상담 메모를 찾지 못했습니다.");
    return { consultation: { id: scope.id, revision: current.revision, ...consultationMemo(validatedConsultationState(current.state)) } };
  });
  endpoint("/api/source-learning-plans/consultations/request-status", requestStatusSchema, (student, input) =>
    requestStatus(consultationScope(student, { id: input.id, selection: input.selection }), input.revision, input.requestId));
  endpoint("/api/source-learning-plans/consultations/select-option", memoComparisonSchema, async (student, input) => {
    const scope = consultationScope(student, { id: input.id, selection: input.selection });
    return memoRepository().exclusive(scope, input.revision, async (current, save) => {
      if (!current) throw new ChatError("CONSULTATION_COMPARISON_STALE", 409, "현재 표시된 두 견적에서 다시 선택해주세요.");
      const gate = createProposalGate();
      const session = createSourcePlanToolSession(student, deps.service!, deps.candidates!, undefined, false, [], gate, true);
      const consultation = openConsultation(student, { selection: input.selection }, [], deps.service!, session, gate,
        validatedConsultationState(current.state), current.revision);
      const changed = consultation.selectComparisonOption(input.comparisonId, input.optionId);
      const { state } = consultation.finish();
      const stored = changed ? await save(state) : current;
      return { consultation: { id: scope.id, revision: stored.revision, ...consultationMemo(stored.state) }, stateChanged: false };
    });
  });
  endpoint("/api/source-learning-plans/consultations/answer", memoAnswerSchema, async (student, input) => {
    const scope = consultationScope(student, { id: input.id, selection: input.selection });
    return memoRepository().exclusive(scope, input.revision, async (current, save) => {
      if (!current) throw new ChatError("CONSULTATION_QUESTION_STALE", 409, "응답할 확인 질문이 없습니다.");
      const proposalGate = createProposalGate();
      const baseSession = createSourcePlanToolSession(student, deps.service!, deps.candidates!, undefined, false, [], proposalGate, true);
      const consultation = openConsultation(student, { selection: input.selection }, [], deps.service!, baseSession, proposalGate,
        validatedConsultationState(current.state), current.revision);
      const execution = await consultation.answerConfirmation(input.questionId, input.answer as ConsultationAnswer);
      const { state, question } = consultation.finish();
      const { revision } = await save(state);
      return { ...answerReceipt(execution),
        consultation: { id: scope.id, revision, ...consultationMemo(state), ...(question && { question }) } };
    });
  });
  endpoint("/api/source-learning-plans/messages", messagesSchema, async (student, input) => {
    const messages = input.messages as ChatMessage[];
    if (messages.length % 2 !== 1 || messages.some((m,i) => m.role !== (i%2 ? "assistant" : "user") || !m.content.trim() || (m.role === "user" && m.content.length > 4000)) || messages.reduce((sum,m) => sum+m.content.length,0)>60000)
      throw new ChatError("INVALID_CHAT_HISTORY", 400, "대화 순서와 길이를 확인해주세요.");
    const proposalGate = createProposalGate();
    const baseSession = createSourcePlanToolSession(student, deps.service!, deps.candidates!, input.draftContext, input.localReminder === true, messages, proposalGate, input.consultation !== undefined);
    const complete = async (session: typeof baseSession) => {
      const release = reserveChatRequest(deps.chat);
      if (!release) throw new ChatError("CHAT_BUSY", 429, "대화 요청이 많습니다. 잠시 후 다시 시도해주세요.");
      const startedAt = Date.now();
      const signal = AbortSignal.timeout(60_000);
      try { return renderFacts(await withChatDeadline(deps.chat.complete(messages, session, { signal, startedAt }), signal)); }
      finally { release(); }
    };
    const request = input.consultation;
    if (!request) {
      const result = await complete(baseSession);
      const targetQuestion = result.toolResults.find(item => item.code === "SOURCE_TARGET_UNCONFIRMED")?.message;
      return targetQuestion && !result.proposalCards.length ? { ...result, message: { role: "assistant", content: targetQuestion } } : result;
    }
    if (request.id !== undefined) {
      const scope = consultationScope(student, request);
      const requestId = request.requestId as string | undefined;
      const fingerprint = createHash("sha256").update(JSON.stringify([messages, input.localReminder, input.draftContext])).digest("hex");
      const id = requestId && proposalRequestId(scope, request.revision, requestId);
      if (requestId) {
        const previous = await requestStatus(scope, request.revision, requestId, fingerprint);
        if (previous.status !== "unknown") return previous;
        if (id && inFlight.has(id)) return { ...previous, status: "processing", message: { role: "assistant", content: recoveryCopy.processing } };
      }
      if (id) inFlight.add(id);
      try { return await memoRepository().exclusive(scope, request.revision, async (current, save) => {
        const consultation = openConsultation(student, { selection: request.selection }, messages, deps.service!, baseSession, proposalGate,
          current ? validatedConsultationState(current.state) : emptyConsultationState(), current?.revision ?? 0);
        const execute = async () => {
          const direct = await consultation.answerLatest();
          return direct ? answerReceipt(direct) : complete(consultation.session);
        };
        const result = await (id ? withProposalRequestId(id, execute) : execute());
        const { state, question } = consultation.finish();
        if (requestId) state.lastRequest = { id: requestId, baseRevision: request.revision, fingerprint };
        const stored = await save(validatedConsultationState(state));
        return { ...result, consultation: { id: scope.id, revision: stored.revision, ...consultationMemo(state), ...(question && { question }) } };
      }); } catch (error) {
        if (!requestId || !(error instanceof ConsultationRepositoryError) || error.code === "NOT_FOUND") throw error;
        if (id) inFlight.delete(id);
        const recovered = await requestStatus(scope, request.revision, requestId, fingerprint);
        if (recovered.status !== "unknown") return recovered;
        throw error;
      } finally { if (id) inFlight.delete(id); }
    }
    const consultation = openConsultation(student, request, messages, deps.service!, baseSession, proposalGate);
    const result = await complete(consultation.session);
    const { state: _state, ...legacyReceipt } = consultation.finish();
    return { ...result, consultation: legacyReceipt };
  });
}
