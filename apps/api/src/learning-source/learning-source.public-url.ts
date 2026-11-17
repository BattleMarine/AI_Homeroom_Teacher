/** 브라우저·서버 공통 정책. 공개 출처 문법 확인이며 수집·저장 이용 허락을 뜻하지 않는다. */
export function isVerifiedPublicSourceUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const text = value.trim();
  return /^https:\/\/(?:www\.)?ebsi\.co\.kr\/?$/.test(text) ||
    /^https:\/\/(?:www\.)?ebsi\.co\.kr\/ebs\/lms\/lmsx\/retrieveSbjtDtl\.ebs\?courseId=S[0-9]+$/.test(text);
}

/** 인코딩은 검사에만 사용한다. 입력·저장본을 디코딩하거나 공개 주소로 고쳐 쓰지 않는다. */
function inspectionText(value: string): string {
  let text = value.normalize("NFKC");
  for (let n = 0; n < 12; n++) {
    const next = text.replace(/\\u([0-9a-f]{4})|\\x([0-9a-f]{2})/gi, (_all, u, x) => String.fromCharCode(parseInt(u ?? x, 16)))
      .replace(/&#(?:x([0-9a-f]+)|([0-9]+));?/gi, (_all, hex, dec) => {
        const point = parseInt(hex ?? dec, hex ? 16 : 10); return point <= 0x10ffff ? String.fromCodePoint(point) : "";
      }).replace(/&(colon|sol|bsol|period|amp);/gi, (_all, name: string) => ({ colon: ":", sol: "/", bsol: "\\", period: ".", amp: "&" })[name.toLowerCase()]! )
      .replace(/%([0-9a-f]{2})/gi, (_all, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (next === text) break;
    text = next;
    if (n === 11) return "https://unverified.invalid"; // 과도한 중첩 인코딩을 추정 허용하지 않는다.
  }
  return text.replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, "").replace(/\\/g, "/");
}
export function containsSourceLink(value: string, bareDomains = true): boolean {
  const text = inspectionText(value);
  const network = /(?:[a-z][a-z0-9+.-]{0,30}:\/\/|https?:|ftp:|wss?:|file:|javascript:|data:|\/\/)/i;
  const domain = /(?:www\.|\b(?:[a-z0-9-]{1,63}\.){1,6}[a-z]{2,63}(?:[\/:?#]|\b))/i;
  const link = (text: string) => network.test(text.replace(/\s/g, "")) || (bareDomains && domain.test(text));
  // 공백 제거본은 명시적 scheme 검사에만 쓴다. '1. Introduction'을 도메인으로 만들지 않는다.
  if (link(text)) return true;
  // 흔한 base64/base64url 포장도 검사한다. 임의 바이너리를 외부로 보내 해석하지 않는다.
  return (text.match(/[A-Za-z0-9_+-]{16,}={0,2}/g) ?? []).some(token => {
    try { return link(inspectionText(atob(token.replace(/-/g, "+").replace(/_/g, "/")))); } catch { return false; }
  });
}

export type PublicSourceUrlIssue = { rowIndex?: number; field: string; code: string; message: string };
const message = "검증된 비개인 공개 출처 주소만 사용할 수 있습니다. 링크를 제거하거나 공개 강좌 주소를 확인해주세요.";
const knownFields = new Set(["draft", "draftContext", "title", "subjectCode", "source", "items", "providerId", "providerName", "externalId", "url", "sourceUrl", "messages", "content", "role", "feedback", "comment", "weakConcepts", "query", "reason"]);
const opaqueFields = new Set(["bindingToken", "reviewToken", "confirmation", "duplicateConfirmation", "idempotencyKey", "sourceId", "versionId", "itemId", "itemKey", "segmentKey", "courseId", "studentId", "ownerStudentId", "planId", "currentVersionId", "proposalId", "catalogHash", "sourceHash", "contentHash", "providerId", "externalId", "id", "tool_call_id", "name", "model", "field"]);
const opaque = (key: string, value: string) => opaqueFields.has(key) && /^[A-Za-z0-9_.:\[\]-]+$/.test(value) && !containsSourceLink(value, false);
/** 표시 사본도 동일한 프로토콜 식별자 예외를 사용하되 실제 scheme/실행 주소는 허용하지 않는다. */
export const isOpaqueSourceProtocolText = opaque;
/** 값·사용자 지정 키를 오류에 복제하지 않고 전체 입력을 검사한다. */
export function publicSourceUrlIssues(value: unknown, path = "", rowIndex?: number): PublicSourceUrlIssue[] {
  const issues: PublicSourceUrlIssue[] = [];
  const visit = (entry: unknown, field: string, row?: number, depth = 0) => {
    if (depth > 64) { issues.push({ field: "input", code: "PUBLIC_SOURCE_URL_REQUIRED", message }); return; }
    if (typeof entry === "string") {
      const urlField = /(?:^|\.)(?:url|sourceUrl)$/.test(field);
      if (entry.trim() && ((urlField && !isVerifiedPublicSourceUrl(entry)) || (!urlField && containsSourceLink(entry)))) {
        let code = "PUBLIC_SOURCE_URL_REQUIRED";
        if (urlField) try { const parsed = new URL(entry); if (parsed.username || parsed.password) code = "URL_CREDENTIALS_NOT_ALLOWED"; } catch { /* 정적 거절 유지 */ }
        issues.push({ ...(row === undefined ? {} : { rowIndex: row }), field: field || "input", code, message });
      }
    } else if (Array.isArray(entry)) entry.forEach((item, index) => visit(item, field.endsWith("items") ? "" : field,
      field.endsWith("items") || field.endsWith("messages") ? index : row, depth + 1));
    else if (entry && typeof entry === "object") for (const [key, item] of Object.entries(entry)) {
      if (containsSourceLink(key)) issues.push({ field: "input", code: "PUBLIC_SOURCE_URL_REQUIRED", message });
      if (typeof item === "string" && opaque(key, item)) continue;
      visit(item, knownFields.has(key) ? (field ? `${field}.${key}` : key) : "input", row, depth + 1);
    }
  };
  visit(value, path, rowIndex);
  return issues;
}

const hidden = "[링크 비공개]";
/** 흔한 주소는 해당 구간만 숨긴다. 난독화가 남으면 해당 문자열만 보수적으로 숨긴다. */
export function redactLearningMetadataText(value: string): string {
  if (!containsSourceLink(value)) return value;
  const redacted = value.split(/(\s+)/).map(token => /%[0-9a-f]{2}|\\[ux][0-9a-f]{2}|&#|&(colon|sol|bsol|period);/i.test(token)
    && containsSourceLink(token) ? hidden : token).join("")
    .replace(/(?:[a-z][a-z0-9+.-]{0,30}:\/\/|https?:|ftp:|wss?:|file:|javascript:|data:|\/\/)[^\s<>"'\u3000]+/gi, hidden)
    .replace(/(?:www\.|\b(?:[a-z0-9-]{1,63}\.){1,6}[a-z]{2,63}(?:[\/:?#][^\s<>"']*)?)/gi, hidden)
    .split(/(\s+)/).map(token => containsSourceLink(token) ? hidden : token).join("");
  return containsSourceLink(redacted) ? hidden : redacted;
}

/** 저장본·hash는 그대로 두고 응답 사본만 보호한다. 모델에는 공개 링크도 불필요하다. */
export function projectPublicSourceLinks(value: unknown, model = false): unknown {
  if (typeof value === "string") {
    if (!containsSourceLink(value)) return value;
    if (model) try {
      const structured: unknown = JSON.parse(value);
      if (structured && typeof structured === "object") return JSON.stringify(projectPublicSourceLinks(structured, true));
    } catch { /* 평문 링크는 아래에서 고정 문구로 대체한다. */ }
    return !model && isVerifiedPublicSourceUrl(value) ? value : redactLearningMetadataText(value);
  }
  if (Array.isArray(value)) return value.map(item => projectPublicSourceLinks(item, model));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !model || !["url", "sourceUrl", "playbackTargetId", "access", "contentHash", "createdAt"].includes(key)).map(([key, item]) => [
    containsSourceLink(key) ? "redactedField" : key,
    typeof item === "string" && opaque(key, item) ? item :
      (key === "url" || key === "sourceUrl") && typeof item === "string" && (model || !isVerifiedPublicSourceUrl(item))
        ? null : projectPublicSourceLinks(item, model),
  ]));
  return value;
}
