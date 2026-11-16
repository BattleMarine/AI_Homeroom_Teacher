import type { SourceDraft, SourceIssue } from "../../src/features/learning-list/types";
import { isVerifiedPublicSourceUrl } from "../../apps/api/src/learning-source/learning-source.public-url";

export type EbsiPageDraft = {
  usagePermission: "unconfirmed";
  completeness: "unknown" | "partial";
  observedRows: number;
  draft: SourceDraft;
  issues: SourceIssue[];
};

/** 조사된 상세 페이지 구조의 오프라인 변환기다. 탭 읽기·권한 요청·저장은 수행하지 않는다. */
export function readEbsiCoursePage(document: Document, expectedCourseId: string, pageUrl: string): EbsiPageDraft {
  const issues: SourceIssue[] = [];
  const issue = (field: string, code: string, message: string, rowIndex?: number) => {
    issues.push({ field, code, message, ...(rowIndex === undefined ? {} : { rowIndex }) });
  };
  let courseId: string | null = null;
  try {
    const url = new URL(pageUrl);
    if (isVerifiedPublicSourceUrl(pageUrl) && url.pathname === "/ebs/lms/lmsx/retrieveSbjtDtl.ebs") courseId = url.searchParams.get("courseId");
  } catch { /* 주소 원문은 결과나 오류에 복사하지 않는다. */ }
  const draft: SourceDraft = { orderConfirmed: false, source: { providerId: "ebsi", providerName: "EBSi" }, items: [] };
  if (!/^S[0-9]+$/.test(expectedCourseId) || courseId !== expectedCourseId) {
    issue("source.externalId", "COURSE_CONTEXT_CHANGED", "선택한 강좌와 현재 문서가 일치하지 않습니다.");
    return { usagePermission: "unconfirmed", completeness: "unknown", observedRows: 0, draft, issues };
  }
  draft.source = { ...draft.source, externalId: courseId };
  const title = document.querySelector("div.tit_wrap > h2.tit")?.textContent?.trim();
  if (title) draft.title = title;
  else issue("title", "MISSING_TITLE", "강좌 제목을 확인하지 못했습니다.");
  const rows = [...document.querySelectorAll("div.board_list2.type1.board_series_list li.tbody")];
  if (!rows.length || rows.length > 1000) {
    issue("items", "UNSUPPORTED_LIST", "현재 문서의 강의 목록 범위를 확인하지 못했습니다.");
    return { usagePermission: "unconfirmed", completeness: "unknown", observedRows: rows.length, draft, issues };
  }
  const ids = new Set<string>();
  draft.items = rows.map((row, rowIndex) => {
    const titleNode = row.querySelector("p.title");
    const rowTitle = titleNode ? [...titleNode.childNodes].filter(node => node.nodeType === 3).map(node => node.textContent ?? "").join(" ").replace(/\s+/g, " ").trim() : "";
    if (!rowTitle) issue("title", "MISSING_TITLE", "강의 제목을 확인하지 못했습니다.", rowIndex);
    const timeNodes = [...row.querySelectorAll("p.info > span")].filter(node => node.textContent?.includes("강의시간"));
    const time = timeNodes.length === 1 ? /^강의시간\s*(\d+):([0-5]\d)$/.exec(timeNodes[0].textContent?.trim() ?? "") : null;
    const durationSeconds = time ? Number(time[1]) * 60 + Number(time[2]) : null;
    const validDuration = durationSeconds !== null && Number.isSafeInteger(durationSeconds) && durationSeconds > 0 && durationSeconds <= 2147483647;
    if (!validDuration) {
      issue("durationSeconds", "MISSING_DURATION", "강의 전체 시간을 확인하지 못했습니다.", rowIndex);
    }
    const link = row.querySelector("a.donut_play")?.getAttribute("href")?.trim();
    const match = link ? /^javascript:\s*popupLectureMedia\(\s*(['"])(LS[0-9]+)\1\s*\)\s*;?$/.exec(link) : null;
    const externalId = match?.[2];
    if (!externalId) issue("source.externalId", "MISSING_LECTURE_ID", "강의 식별자를 확인하지 못했습니다.", rowIndex);
    else if (ids.has(externalId)) issue("source.externalId", "DUPLICATE_LECTURE_ID", "강의 식별자가 중복됩니다.", rowIndex);
    if (externalId) ids.add(externalId);
    return { title: rowTitle || undefined, sequence: rowIndex + 1,
      durationSeconds: validDuration ? durationSeconds : undefined,
      source: { providerId: "ebsi", ...(externalId ? { externalId } : {}) } };
  });
  issue("items", "COMPLETENESS_UNKNOWN", "표시 강수와 오리엔테이션 포함 범위의 독립된 전체 기준이 없어 전체 목록으로 등록할 수 없습니다.");
  return { usagePermission: "unconfirmed", completeness: issues.some(entry => entry.code !== "COMPLETENESS_UNKNOWN") ? "partial" : "unknown", observedRows: rows.length, draft, issues };
}
