import { ChatApiError } from "./llm-chat.api";

/** 기록이 명시 거절된 경우만 별도 새 기록으로 수정할 수 있다. */
export function recordRejection(failure: unknown, kind: "progress" | "feedback") {
  if (!(failure instanceof ChatApiError)) return { rejected: false, needsRefresh: false };
  const progressConflict = kind === "progress" && failure.status === 409 &&
    (failure.code === "INVALID_STATE" || failure.code === "BASIS_CONFLICT");
  return { rejected: failure.status === 400 || failure.status === 422 || progressConflict,
    needsRefresh: progressConflict && failure.code === "BASIS_CONFLICT" };
}
