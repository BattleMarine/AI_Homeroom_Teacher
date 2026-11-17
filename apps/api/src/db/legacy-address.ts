import { isVerifiedPublicSourceUrl } from "../learning-source/learning-source.public-url.js";

/** 판별 불가능한 값은 버리지 않는다. 실행 비밀의 판정은 명시적인 인증 정보에 한정한다. */
export function classifyLegacyAddress(value: unknown): { kind: "empty" | "private" | "unknown" } | { kind: "public"; url: string } {
  if (value === undefined || value === null || value === "") return { kind: "empty" };
  if (typeof value !== "string") return { kind: "unknown" };
  if (isVerifiedPublicSourceUrl(value)) return { kind: "public", url: value.trim() };
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol)) return { kind: "unknown" };
    const secret = /^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|session(?:id|_id)?|auth(?:orization)?|signature|sig|jwt|credential|password|secret|x-amz-signature|x-goog-signature)$/i;
    if (parsed.username || parsed.password || [...parsed.searchParams].some(([key, v]) => secret.test(key) && !!v.trim())) return { kind: "private" };
  } catch { /* 알 수 없는 형식은 차단한다. */ }
  return { kind: "unknown" };
}
