import type { FastifyInstance } from "fastify";
import { studentBindingTokenField } from "../llm-chat/student-binding.js";
import { projectPublicSourceLinks, publicSourceUrlIssues } from "./learning-source.public-url.js";

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function declaresStudentBinding(bodySchema: unknown) {
  if (!isRecord(bodySchema) || !Array.isArray(bodySchema.required) || !bodySchema.required.includes("bindingToken") || !isRecord(bodySchema.properties)) return false;
  const field = bodySchema.properties.bindingToken;
  return isRecord(field) && field.$comment === studentBindingTokenField.$comment;
}

/** 새 HTTP 입력과 직렬화된 응답만 처리한다. 저장본·편성 해시는 수정하지 않는다. */
export function registerSourceLinkPrivacy(app: FastifyInstance) {
  const apiPath = (url: string) => {
    try { return new URL(url, "http://privacy.invalid").pathname; } catch { return ""; }
  };
  app.addHook("preValidation", async (request, reply) => {
    const path = request.routeOptions.url?.startsWith("/api/") ? request.routeOptions.url : apiPath(request.url);
    if (!path.startsWith("/api/")) return;
    const sourceDraft = path === "/api/learning-source-reviews" || path === "/api/learning-sources";
    const bound = declaresStudentBinding(request.routeOptions.schema?.body);
    // 목록 검토는 기존 필수 오류와 링크 오류를 함께 반환한다.
    // 학생 결속 토큰은 해당 라우트의 서명·만료 검증으로 넘긴다.
    const body = (sourceDraft || bound) && isRecord(request.body)
      ? Object.fromEntries(Object.entries(request.body).filter(([key, value]) => !(sourceDraft && key === "draft") &&
        !(bound && key === "bindingToken" && typeof value === "string"))) : request.body;
    const issues = [...publicSourceUrlIssues(body), ...publicSourceUrlIssues(request.query), ...publicSourceUrlIssues(request.params)];
    if (issues.length) return reply.code(422).send({ code: "PUBLIC_SOURCE_URL_REQUIRED", message: "개인·미검증 링크를 제거하고 다시 요청해주세요.", issues });
  });
  app.addHook("onSend", async (request, reply, payload) => {
    if (!(request.routeOptions.url?.startsWith("/api/") || apiPath(request.url).startsWith("/api/")) || typeof payload !== "string" || !String(reply.getHeader("content-type") ?? "").includes("application/json")) return payload;
    try {
      let original: unknown = JSON.parse(payload);
      let issuedToken: string | undefined;
      if (request.method === "POST" && request.routeOptions.url === "/api/llm-chat/bind" && reply.statusCode === 200 &&
        isRecord(original) && typeof original.bindingToken === "string") {
        const { bindingToken, ...data } = original;
        issuedToken = bindingToken;
        original = data;
      }
      const projected = projectPublicSourceLinks(original);
      if (!isRecord(projected)) return JSON.stringify(projected);
      const changed = JSON.stringify(original) !== JSON.stringify(projected);
      const response = issuedToken === undefined ? projected : { ...projected, bindingToken: issuedToken };
      // 표시 사본 표식은 메타데이터/후보 안에 넣지 않는다. 원문 hash를 표시 사본에서 재계산하지 않는다.
      if (changed) return JSON.stringify({ ...response, metadataProjection: { schema: "metadata-display-v1", hashRepresentsStoredMetadata: true } });
      return JSON.stringify(response);
    }
    catch { return payload; } // JSON 이외 미디어·스트림은 변경하지 않는다.
  });
}
