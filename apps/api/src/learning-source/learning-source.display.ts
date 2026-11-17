import { canonicalLearningPlanJson } from "../learning-plan/learning-plan.catalog-basis.js";
import { isOpaqueSourceProtocolText, redactLearningMetadataText } from "./learning-source.public-url.js";
export { redactLearningMetadataText } from "./learning-source.public-url.js";

export type LearningMetadataDisplay = { projectionSchema: "metadata-display-v1"; value: unknown };


/** source/catalog/candidate 메타데이터만의 외부 사본이다. version/header 등 외곽 응답에는 적용하지 않는다.
 * 이 envelope를 편성 hash나 저장에 사용하지 않는다. 식별자는 값에 실제 주소가 없는 경우 보존한다. */
export function projectLearningMetadataDisplay(value: unknown): LearningMetadataDisplay {
  canonicalLearningPlanJson(value);
  const visit = (entry: unknown): unknown => {
    if (typeof entry === "string") return redactLearningMetadataText(entry);
    if (Array.isArray(entry)) return entry.map(visit);
    if (entry && typeof entry === "object") return Object.fromEntries(Object.entries(entry)
      .filter(([key]) => !["url", "sourceUrl", "playbackTargetId", "access", "contentHash", "createdAt"].includes(key))
      .map(([key, item]) => [redactLearningMetadataText(key),
        typeof item === "string" && isOpaqueSourceProtocolText(key, item) ? item : visit(item)]));
    return entry;
  };
  return { projectionSchema: "metadata-display-v1", value: visit(value) };
}
