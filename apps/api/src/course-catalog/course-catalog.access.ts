import { LearningPlanInputError } from "../learning-plan/learning-plan.calendar.js";
import { containsSourceLink, isVerifiedPublicSourceUrl } from "../learning-source/learning-source.public-url.js";

/** 공개 접근 주소 전용 DTO. 편성 메타데이터·해시와 분리한다. */
export type CourseCatalogAccess = { sourceUrl: string | null; items: Array<{ itemId: string; url: string | null }> };
export type CourseCatalogAccessRepository = {
  /** 강좌 부재는 undefined, 주소 없는 강좌는 null/항목 목록을 반환한다. DB 오류는 전파한다. */
  readCourseAccess(courseId: string): Promise<CourseCatalogAccess | undefined>;
};

/** 서버가 확인한 공개 주소만 응답하며 개인/미확인 주소는 추정하거나 노출하지 않는다. */
export function courseCatalogAccessView(access: CourseCatalogAccess): CourseCatalogAccess {
  if (!access || !Array.isArray(access.items)) throw new LearningPlanInputError("INVALID_CATALOG_ACCESS", "공개 강좌 접근정보의 구조를 확인해주세요.");
  const ids = new Set<string>();
  const publicUrl = (value: unknown) => isVerifiedPublicSourceUrl(value) ? value.trim() : null;
  const items = access.items.map(item => {
    if (!item || typeof item.itemId !== "string" || !item.itemId.trim() || item.itemId !== item.itemId.trim() || ids.has(item.itemId)
      || containsSourceLink(item.itemId, false))
      throw new LearningPlanInputError("INVALID_CATALOG_ACCESS", "공개 강좌 접근 항목의 식별자를 확인해주세요.");
    ids.add(item.itemId);
    return { itemId: item.itemId, url: publicUrl(item.url) };
  });
  return { sourceUrl: publicUrl(access.sourceUrl), items };
}
