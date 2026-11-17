import type { FastifyInstance } from "fastify";
import { projectPublicSourceLinks, publicSourceUrlIssues } from "./learning-source.public-url.js";

/** 새 HTTP 입력과 직렬화된 응답만 처리한다. 저장본·편성 해시는 수정하지 않는다. */
export function registerSourceLinkPrivacy(app: FastifyInstance) {
  const apiPath = (url: string) => {
    try { return new URL(url, "http://privacy.invalid").pathname; } catch { return ""; }
  };
  app.addHook("preValidation", async (request, reply) => {
    const path = request.routeOptions.url?.startsWith("/api/") ? request.routeOptions.url : apiPath(request.url);
    if (!path.startsWith("/api/")) return;
    const sourceDraft = path === "/api/learning-source-reviews" || path === "/api/learning-sources";
    // 목록 검토는 기존 필수 오류와 링크 오류를 함께 반환한다.
    const body = sourceDraft && request.body && typeof request.body === "object" && !Array.isArray(request.body)
      ? Object.fromEntries(Object.entries(request.body).filter(([key]) => key !== "draft")) : request.body;
    const issues = [...publicSourceUrlIssues(body), ...publicSourceUrlIssues(request.query), ...publicSourceUrlIssues(request.params)];
    if (issues.length) return reply.code(422).send({ code: "PUBLIC_SOURCE_URL_REQUIRED", message: "개인·미검증 링크를 제거하고 다시 요청해주세요.", issues });
  });
  app.addHook("onSend", async (request, reply, payload) => {
    if (!(request.routeOptions.url?.startsWith("/api/") || apiPath(request.url).startsWith("/api/")) || typeof payload !== "string" || !String(reply.getHeader("content-type") ?? "").includes("application/json")) return payload;
    try {
      const original: unknown = JSON.parse(payload), projected = projectPublicSourceLinks(original);
      const changed = JSON.stringify(original) !== JSON.stringify(projected);
      // 표시 사본 표식은 메타데이터/후보 안에 넣지 않는다. 원문 hash를 표시 사본에서 재계산하지 않는다.
      if (changed && projected && typeof projected === "object" && !Array.isArray(projected))
        return JSON.stringify({ ...projected, metadataProjection: { schema: "metadata-display-v1", hashRepresentsStoredMetadata: true } });
      return JSON.stringify(projected);
    }
    catch { return payload; } // JSON 이외 미디어·스트림은 변경하지 않는다.
  });
}
