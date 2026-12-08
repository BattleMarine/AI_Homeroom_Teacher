import type { FastifyInstance, FastifyReply } from "fastify";
import type { LearningPlanStudentDirectory } from "../db/learning-plan-student-directory.js";
import { LearningPlanRepositoryError } from "../learning-plan/learning-plan.repository.js";
import { StudentBindingError, studentBindingTokenField, type StudentBinding } from "../llm-chat/student-binding.js";
import { normalizeLearningSourceDraft } from "./learning-source.normalize.js";
import { hashLearningSourceMetadataDraft, projectLearningPlanSourceMetadata } from "./learning-source.metadata.js";
import { normalizeLearningSourceAccess, normalizeLearningSourceAccessReplacement } from "./learning-source.access.js";
import { LearningPlanInputError } from "../learning-plan/learning-plan.calendar.js";
import { publicSourceUrlIssues } from "./learning-source.public-url.js";
import type { CourseCatalogRepository } from "../course-catalog/course-catalog.types.js";
import { courseCatalogAccessView, type CourseCatalogAccessRepository } from "../course-catalog/course-catalog.access.js";
import { LearningSourceAccessError } from "./learning-source.access.postgres-repository.js";
import { createLearningSourceReview } from "./learning-source.review.js";
import { LearningSourceRepositoryError, type LearningSourceIssue, type LearningSourceRepository } from "./learning-source.types.js";
import { legacySourceDraftHash } from "../db/legacy-plan-fingerprints.js";
import { legacyLearningSourceRequestSchema, learningSourceRegistrationRequestFingerprint } from "./learning-source.registration-request.js";

type Dependencies = { binding: StudentBinding; directory?: LearningPlanStudentDirectory; repository?: LearningSourceRepository;
  catalog?: CourseCatalogRepository; catalogAccess?: CourseCatalogAccessRepository };
type Body = { bindingToken?: unknown; draft?: unknown; reviewToken?: unknown; idempotencyKey?: unknown; duplicateConfirmation?: unknown;
  metadataOnly?: unknown; access?: unknown; expectedRevision?: unknown; sourceId?: unknown; versionId?: unknown };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const allowed = (v: unknown, keys: string[]) => record(v) && Object.keys(v).every((key) => keys.includes(key));
function validShape(draft: unknown) {
  if (draft === undefined || draft === null) return true;
  if (!allowed(draft, ["title", "subjectCode", "orderConfirmed", "items", "source"])) return false;
  const sourceOk = (v: unknown) => v === undefined || v === null || allowed(v, ["providerId", "providerName", "externalId", "url"]);
  if (!sourceOk((draft as Record<string, unknown>).source)) return false;
  const items = (draft as Record<string, unknown>).items;
  return !Array.isArray(items) || items.every((item) => allowed(item, ["title", "sequence", "durationSeconds", "source", "startPoint"]) && sourceOk((item as Record<string, unknown>).source));
}
/** 새 요청만 검사해 저장된 원본의 정규화·해시 검증에는 영향을 주지 않는다. */
export function registerLearningSourceRoutes(app: FastifyInstance, deps: Dependencies) {
  const review = createLearningSourceReview();
  function failure(reply: FastifyReply, error: unknown) {
    if (error instanceof StudentBindingError) return reply.code(401).send({ code: error.code, message: error.message });
    if (error instanceof LearningPlanInputError) return reply.code(422).send({ code: error.code, message: error.message });
    if (error instanceof LearningSourceAccessError) return reply.code(error.code === "NOT_FOUND" ? 404 : error.code === "ACCESS_REVISION_CONFLICT" ? 409 : 422).send({ code: error.code, message: error.message });
    if (error instanceof LearningSourceRepositoryError || error instanceof LearningPlanRepositoryError) {
      const status = error.code === "NOT_FOUND" ? 404 : ["IDEMPOTENCY_CONFLICT", "SOURCE_DUPLICATE_CONFIRMATION_REQUIRED", "ACCESS_CONFLICT"].includes(error.code) ? 409 : 422;
      return reply.code(status).send({ code: error.code, message: error.message,
        ...(error instanceof LearningSourceRepositoryError && error.code === "SOURCE_DUPLICATE_CONFIRMATION_REQUIRED" && error.details
          ? { duplicates: error.details.duplicates } : {}) });
    }
    return reply.code(500).send({ code: "LEARNING_SOURCE_INTERNAL_ERROR", message: "목록 요청을 처리하지 못했습니다." });
  }
  async function student(token: unknown) {
    const id = deps.binding.verify(token as string);
    if (!deps.directory) throw new Error("DIRECTORY_UNAVAILABLE");
    await deps.directory.assertStudentExists(id); return id;
  }
  const bodySchema = (required: string[], extra: string[]) => ({ type: "object", required, additionalProperties: false,
    properties: { ...Object.fromEntries(extra.map((key) => [key, {}])), bindingToken: studentBindingTokenField } });
  async function prepare(reply: FastifyReply, body: Body, needsRepository: boolean) {
    reply.header("Cache-Control", "no-store");
    if (!deps.directory || (needsRepository && !deps.repository)) { reply.code(503).send({ code: "LEARNING_SOURCE_STORAGE_UNAVAILABLE", message: "목록 저장 기반이 필요합니다." }); return undefined; }
    try { return await student(body.bindingToken); } catch (error) { failure(reply, error); return undefined; }
  }
  function validate(reply: FastifyReply, value: unknown, metadataOnly?: unknown, accessValue?: unknown, allowLegacyRetry = false) {
    if (!validShape(value)) { reply.code(400).send({ code: "INVALID_REQUEST", message: "지원하지 않는 목록 요청 형식입니다." }); return undefined; }
    if (metadataOnly !== undefined && metadataOnly !== true) { reply.code(400).send({ code: "INVALID_REQUEST", message: "명시적인 메타데이터 입력 형식을 확인해주세요." }); return undefined; }
    const object = value as Record<string, any> | undefined;
    const suppliedUrl = (source: any) => !!source && Object.hasOwn(source, "url");
    const legacyFields = suppliedUrl(object?.source) || (Array.isArray(object?.items) && object.items.some((item: any) => suppliedUrl(item?.source)));
    const withoutUrl = (source: any) => {
      if (!source || typeof source !== "object" || Array.isArray(source)) return source;
      const { url: _url, ...identity } = source; return identity;
    };
    const metadataInput = legacyFields ? { ...object, ...(object && Object.hasOwn(object, "source") ? { source: withoutUrl(object.source) } : {}),
      items: Array.isArray(object?.items) ? object.items.map((item: any) => ({ ...item,
        ...(item && Object.hasOwn(item, "source") ? { source: withoutUrl(item.source) } : {}) })) : object?.items } : value;
    const result = normalizeLearningSourceDraft(metadataInput);
    const urlIssues: LearningSourceIssue[] = publicSourceUrlIssues(value);
    if (result.kind === "invalid" || urlIssues.length) {
      const issues = result.kind === "invalid" ? [...result.issues, ...urlIssues] : urlIssues;
      reply.code(422).send({ code: "INVALID_SOURCE_DRAFT", message: "목록의 필수 정보를 확인해주세요.", issues }); return undefined;
    }
    if (legacyFields && (metadataOnly === true || !allowLegacyRetry)) { reply.code(422).send({ code: "ACCESS_SEPARATION_REQUIRED", message: "메타데이터의 URL 필드를 제거하고 접근정보를 별도로 보내주세요. 기존 요청은 원문과 키를 유지한 채 결과 조회 또는 재검토 후 재시도해주세요." }); return undefined; }
    try {
      if (legacyFields && accessValue !== undefined) throw new LearningPlanInputError("ACCESS_SEPARATION_REQUIRED", "기존 원요청 재시도에 새 접근정보를 섞지 마세요.");
      const access = normalizeLearningSourceAccess(accessValue);
      // 최초 요청의 입력만 사용한다. 현재 저장 주소로 구형 지문을 추정하지 않는다.
      const hasStartPoint = result.draft.items.some(item => item.startPoint !== undefined);
      if (legacyFields && hasStartPoint) throw new LearningPlanInputError("ACCESS_SEPARATION_REQUIRED", "새 시작점은 주소가 분리된 등록 요청으로 제출해주세요.");
      const legacyRequestHash = hasStartPoint ? undefined : legacySourceDraftHash(value);
      return { ...result, metadata: result.draft, metadataHash: hashLearningSourceMetadataDraft(result.draft), access, legacyFields, legacyRequestHash };
    } catch (error) { failure(reply, error); return undefined; }
  }
  app.post<{ Body: Body }>("/api/learning-source-reviews", { bodyLimit: 1048576, schema: { body: bodySchema(["bindingToken"], ["draft", "metadataOnly", "access"]) } }, async (request, reply) => {
    const owner = await prepare(reply, request.body, true); if (!owner) return;
    const input = validate(reply, request.body.draft, request.body.metadataOnly, request.body.access); if (!input) return;
    if (!deps.repository!.findDuplicates) return reply.code(503).send({ code: "SOURCE_DUPLICATE_CHECK_UNAVAILABLE", message: "기존 목록 확인을 사용할 수 없습니다. 등록하지 말고 다시 시도해주세요." });
    try {
      const duplicates = await deps.repository!.findDuplicates({ studentId: owner, draft: input.draft, contentHash: input.contentHash });
      return { kind: "reviewed", snapshotSchema: "metadata-v1", draft: input.metadata, metadataHash: input.metadataHash,
        ...(input.access ? { access: input.access } : {}), ...review.issue(owner, input.metadataHash), duplicates, stateChanged: false };
    } catch (error) { return failure(reply, error); }
  });
  app.post<{ Body: Body }>("/api/learning-source-reviews/restore", { bodyLimit: 1048576,
    schema: { body: bodySchema(["bindingToken", "reviewToken", "draft", "sourceId", "versionId"], ["reviewToken", "draft", "sourceId", "versionId"]) } }, async (request, reply) => {
    const owner = await prepare(reply, request.body, true); if (!owner) return;
    const { reviewToken, draft, sourceId, versionId } = request.body;
    if (typeof reviewToken !== "string" || typeof sourceId !== "string" || typeof versionId !== "string" || !sourceId || !versionId)
      return reply.code(400).send({ code: "INVALID_REQUEST", message: "검토 기준과 복원할 목록 버전을 확인해주세요." });
    if (!deps.repository?.restoreDuplicate) return reply.code(503).send({ code: "SOURCE_VISIBILITY_UNAVAILABLE", message: "목록 숨김을 해제할 수 없습니다. 연결을 확인하고 다시 시도해주세요." });
    const input = validate(reply, draft, true); if (!input) return;
    if (!review.verify(reviewToken, owner, input.metadataHash))
      return reply.code(409).send({ code: "REVIEW_CONFLICT", message: "목록을 다시 검토한 뒤 숨김 해제할 항목을 선택해주세요." });
    try {
      const restored = await deps.repository.restoreDuplicate({ studentId: owner, draft: input.draft, contentHash: input.contentHash, sourceId, versionId });
      if (!restored) return reply.code(404).send({ code: "NOT_FOUND", message: "검토한 구성과 일치하는 목록 버전을 찾을 수 없습니다." });
      return { restored: true };
    } catch (error) { return failure(reply, error); }
  });
  app.post<{ Body: Body }>("/api/learning-sources", { bodyLimit: 1048576, schema: { body: bodySchema(["bindingToken", "reviewToken", "idempotencyKey"], ["draft", "reviewToken", "idempotencyKey", "duplicateConfirmation", "metadataOnly", "access"]) } }, async (request, reply) => {
    const owner = await prepare(reply, request.body, true); if (!owner) return;
    if (typeof request.body.reviewToken !== "string" || typeof request.body.idempotencyKey !== "string" || !request.body.idempotencyKey.trim() || request.body.idempotencyKey.length > 200 || request.body.idempotencyKey !== request.body.idempotencyKey.trim()) return reply.code(400).send({ code: "INVALID_REQUEST", message: "검토 기준과 재시도 키를 확인해주세요." });
    if (request.body.duplicateConfirmation !== undefined && (typeof request.body.duplicateConfirmation !== "string" || !/^[a-f0-9]{64}$/.test(request.body.duplicateConfirmation)))
      return reply.code(400).send({ code: "INVALID_REQUEST", message: "기존 목록 확인 기준을 다시 확인해주세요." });
    const input = validate(reply, request.body.draft, request.body.metadataOnly, request.body.access, true); if (!input) return;
    if (!review.verify(request.body.reviewToken, owner, input.metadataHash)) return reply.code(409).send({ code: "REVIEW_CONFLICT", message: "목록을 다시 검토해주세요." });
    try { const result = await deps.repository!.register({ studentId: owner, draft: input.draft, contentHash: input.contentHash, idempotencyKey: request.body.idempotencyKey,
      ...(input.access ? { access: input.access } : {}),
      requestFingerprint: input.legacyFields && input.legacyRequestHash !== undefined ? { requestSchema: legacyLearningSourceRequestSchema, requestHash: input.legacyRequestHash }
        : learningSourceRegistrationRequestFingerprint({ studentId: owner, draft: input.draft, access: input.access }),
      ...(input.legacyRequestHash === undefined ? {} : { legacyRequestHash: input.legacyRequestHash }),
      ...(request.body.duplicateConfirmation === undefined ? {} : { duplicateConfirmation: request.body.duplicateConfirmation as string }) });
      return reply.code(result.replayed ? 200 : 201).send({ kind: "registered", source: projectLearningPlanSourceMetadata(result.source), replayed: result.replayed, planChanged: false });
    } catch (error) { return failure(reply, error); }
  });
  app.post<{ Body: Body }>("/api/learning-sources/query", { bodyLimit: 1048576, schema: { body: bodySchema(["bindingToken"], []) } }, async (request, reply) => {
    const owner = await prepare(reply, request.body, true); if (!owner) return;
    try { return { sources: (await deps.repository!.listOwned({ studentId: owner })).map(projectLearningPlanSourceMetadata) }; } catch (error) { return failure(reply, error); }
  });
  app.post<{ Body: Body; Params: { sourceId: string } }>("/api/learning-sources/:sourceId/hide",
    { schema: { body: bodySchema(["bindingToken"], []) } }, async (request, reply) => {
      const owner = await prepare(reply, request.body, true); if (!owner) return;
      if (!deps.repository?.hideOwned) return reply.code(503).send({ code: "SOURCE_VISIBILITY_UNAVAILABLE", message: "목록을 숨길 수 없습니다. 연결을 확인하고 다시 시도해주세요." });
      try {
        if (!await deps.repository.hideOwned({ studentId: owner, sourceId: request.params.sourceId }))
          return reply.code(404).send({ code: "NOT_FOUND", message: "내 목록에서 해당 학습 목록을 찾을 수 없습니다." });
        return { hidden: true };
      } catch (error) { return failure(reply, error); }
    });
  app.post<{ Body: Body; Params: { sourceId: string; versionId: string } }>("/api/learning-sources/:sourceId/versions/:versionId/query", { bodyLimit: 1048576, schema: { body: bodySchema(["bindingToken"], []) } }, async (request, reply) => {
    const owner = await prepare(reply, request.body, true); if (!owner) return;
    try { const source = await deps.repository!.getOwnedVersion({ studentId: owner, ...request.params });
      if (!source) return reply.code(404).send({ code: "NOT_FOUND", message: "목록을 찾을 수 없습니다." }); return { source: projectLearningPlanSourceMetadata(source) };
    } catch (error) { return failure(reply, error); }
  });
  for (const operation of ["query", "replace"] as const) {
    app.post<{ Body: Body; Params: { sourceId: string; versionId: string } }>(`/api/learning-sources/:sourceId/versions/:versionId/access/${operation}`,
      { bodyLimit: 1048576, schema: { body: bodySchema(operation === "query" ? ["bindingToken"] : ["bindingToken", "expectedRevision", "access"],
        operation === "query" ? [] : ["expectedRevision", "access"]) } }, async (request, reply) => {
        const owner = await prepare(reply, request.body, true); if (!owner) return;
        if (!deps.repository?.readAccess || (operation === "replace" && !deps.repository.replaceAccess)) return reply.code(503).send({ code: "SOURCE_ACCESS_UNAVAILABLE", message: "강의 열기 정보를 읽지 못했습니다. 학습 계획과 수동 기록은 계속 사용할 수 있습니다." });
        try {
          if (operation === "query") return { access: await deps.repository.readAccess({ studentId: owner, ...request.params }) };
          if (!Number.isSafeInteger(request.body.expectedRevision) || (request.body.expectedRevision as number) < 0) throw new LearningPlanInputError("INVALID_SOURCE_ACCESS", "접근정보 revision을 확인해주세요.");
          const access = normalizeLearningSourceAccessReplacement(request.body.access);
          return { access: await deps.repository.replaceAccess!({ studentId: owner, ...request.params, expectedRevision: request.body.expectedRevision as number,
            access }) };
        } catch (error) { return failure(reply, error); }
      });
  }
  async function catalogAccess(courseId: string, reply: FastifyReply) {
    reply.header("Cache-Control", "no-store");
    if (!deps.catalogAccess) return reply.code(503).send({ code: "SOURCE_ACCESS_UNAVAILABLE", message: "공개 강좌의 열기 정보를 조회할 수 없습니다." });
    try {
      const access = await deps.catalogAccess.readCourseAccess(courseId);
      if (!access) return reply.code(404).send({ code: "NOT_FOUND", message: "공개 강좌를 찾을 수 없습니다." });
      return { access: courseCatalogAccessView(access) };
    } catch {
      return reply.code(503).send({ code: "SOURCE_ACCESS_UNAVAILABLE", message: "공개 강좌의 열기 정보를 읽지 못했습니다. 학습 계획과 수동 기록은 계속 사용할 수 있습니다." });
    }
  }
  // 기존 공개 카탈로그의 학생 선택 전 열기를 보존한다. 접근 저장소는 bound 조회와 같다.
  app.get<{ Params: { courseId: string } }>("/api/course-catalogs/:courseId/access", async (request, reply) => catalogAccess(request.params.courseId, reply));
  app.post<{ Body: Body; Params: { courseId: string } }>("/api/learning-sources/catalogs/:courseId/access/query",
    { schema: { body: bodySchema(["bindingToken"], []) } }, async (request, reply) => {
      const owner = await prepare(reply, request.body, false); if (!owner) return;
      return catalogAccess(request.params.courseId, reply);
    });
}
