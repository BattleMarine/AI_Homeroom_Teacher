import { LearningPlanInputError } from "../learning-plan/learning-plan.calendar.js";
import { isVerifiedPublicSourceUrl, publicSourceUrlIssues } from "./learning-source.public-url.js";
import type { LearningSourceAccessInput, LearningSourceAccessReplacement } from "./learning-source.types.js";

export function normalizeLearningSourceAccess(value: unknown): LearningSourceAccessInput | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["sourceUrl", "items"].includes(key)))
    throw new LearningPlanInputError("INVALID_SOURCE_ACCESS", "공개 접근정보 형식을 확인해주세요.");
  const input = value as Record<string, unknown>;
  const url = (value: unknown): string | null => {
    if (value === null || value === "") return null;
    if (!isVerifiedPublicSourceUrl(value)) throw new LearningPlanInputError("PUBLIC_SOURCE_URL_REQUIRED", "검증된 공개 접근 주소만 사용할 수 있습니다.");
    return value.trim();
  };
  const result: LearningSourceAccessInput = {};
  if (Object.hasOwn(input, "sourceUrl")) result.sourceUrl = url(input.sourceUrl);
  if (input.items !== undefined) {
    if (!Array.isArray(input.items) || input.items.length > 1000) throw new LearningPlanInputError("INVALID_SOURCE_ACCESS", "항목 접근정보를 확인해주세요.");
    const seen = new Set<number>();
    result.items = input.items.map(item => {
      if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some(key => !["sequence", "url"].includes(key)) ||
        !Number.isSafeInteger(item.sequence) || item.sequence < 0 || seen.has(item.sequence)) throw new LearningPlanInputError("INVALID_SOURCE_ACCESS", "항목 접근정보의 명시 순서를 확인해주세요.");
      seen.add(item.sequence); return { sequence: item.sequence, url: url(item.url) };
    });
  }
  if (publicSourceUrlIssues(result).length) throw new LearningPlanInputError("INVALID_SOURCE_ACCESS", "공개 접근정보를 확인해주세요.");
  return result;
}
export function normalizeLearningSourceAccessReplacement(value: unknown): LearningSourceAccessReplacement {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["sourceUrl", "items"].includes(key)))
    throw new LearningPlanInputError("INVALID_SOURCE_ACCESS", "공개 접근정보 교체 형식을 확인해주세요.");
  const input = value as Record<string, any>;
  if (!Object.hasOwn(input, "sourceUrl") || !Array.isArray(input.items) || input.items.length > 1000)
    throw new LearningPlanInputError("INVALID_SOURCE_ACCESS", "주소와 항목 목록을 명시해주세요.");
  const seen = new Set<string>();
  const rows = input.items.map((item: any, sequence: number) => {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some(key => !["itemId", "url"].includes(key)) ||
      typeof item.itemId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.itemId) || seen.has(item.itemId.toLowerCase()))
      throw new LearningPlanInputError("INVALID_SOURCE_ACCESS", "항목의 실제 식별자를 확인해주세요.");
    seen.add(item.itemId.toLowerCase()); return { sequence, url: item.url };
  });
  const normalized = normalizeLearningSourceAccess({ sourceUrl: input.sourceUrl, items: rows })!;
  return { sourceUrl: normalized.sourceUrl ?? null, items: normalized.items!.map((item, index) => ({ itemId: input.items[index].itemId.toLowerCase(), url: item.url })) };
}
