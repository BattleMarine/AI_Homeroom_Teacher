import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** 학생·정규화 해시·만료를 서버 프로세스 내 서명으로 결속한다. */
export function createLearningSourceReview(now: () => number = Date.now) {
  const secret = randomBytes(32);
  const sign = (payload: string) => createHmac("sha256", secret).update(payload).digest();
  return {
    issue(studentId: string, contentHash: string) {
      const expiresAt = now() + 30 * 60 * 1000;
      const payload = Buffer.from(JSON.stringify({ studentId, contentHash, expiresAt })).toString("base64url");
      return { reviewToken: `${payload}.${sign(payload).toString("base64url")}`, expiresAt: new Date(expiresAt).toISOString() };
    },
    verify(token: string, studentId: string, contentHash: string) {
      if (typeof token !== "string" || token.length > 2000 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return false;
      const [payload, signature] = token.split("."); const actual = Buffer.from(signature, "base64url"); const expected = sign(payload);
      if (actual.length !== expected.length || actual.toString("base64url") !== signature || !timingSafeEqual(actual, expected)) return false;
      try { const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
        return data.studentId === studentId && data.contentHash === contentHash && Number.isSafeInteger(data.expiresAt) && data.expiresAt > now();
      } catch { return false; }
    },
  };
}
