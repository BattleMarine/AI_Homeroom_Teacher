import { LearningPlanInputError } from "../learning-plan/learning-plan.calendar.js";
import { LearningPlanRepositoryError } from "../learning-plan/learning-plan.repository.js";
import { observeProposalSave } from "../learning-plan/learning-plan.proposal-boundary.js";
import type { Schema, ToolExecution } from "./learning-plan-tools.js";
import { matches } from "./learning-plan-tools.js";

export type SafeToolIssue = { field: string; code: string; message: string };
export class RecoverableToolInputError extends LearningPlanInputError {
  constructor(public readonly issues: SafeToolIssue[]) { super("INVALID_TOOL_ARGUMENTS", "허용된 도구의 필수 필드·타입·범위를 확인해주세요."); }
}
const protectedKeys = new Set(["studentId", "ownerStudentId", "bindingToken", "expectedBasis", "planId", "apiKey", "password", "sql", "token"]);
export function hasProtectedToolFields(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return Array.isArray(value) ? value.some(hasProtectedToolFields) : Object.entries(value).some(([key, entry]) => protectedKeys.has(key) || hasProtectedToolFields(entry));
}
/** 원본 값·허용값·대상 식별자를 포함하지 않는 최소 스키마 진단이다. */
export function toolSchemaIssues(schema: Schema, value: unknown, field = "arguments"): SafeToolIssue[] {
  if (matches(schema, value)) return [];
  const fail = (code: string): SafeToolIssue[] => [{ field, code, message: "이 필드의 필수 여부·타입·범위를 확인해주세요." }];
  if (schema.anyOf) return fail("INVALID_VALUE");
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return fail("INVALID_TYPE");
    const row = value as Record<string, unknown>; const issues: SafeToolIssue[] = [];
    for (const key of schema.required ?? []) if (!Object.hasOwn(row, key) && issues.length < 12) issues.push({ field: field === "arguments" ? key : `${field}.${key}`, code: "REQUIRED", message: "필수 필드를 지정해주세요." });
    for (const [key, entry] of Object.entries(row)) {
      const child = Object.hasOwn(schema.properties ?? {}, key) ? schema.properties![key] : undefined;
      // 알 수 없는 키 이름도 응답에 복사하지 않는다.
      const childIssues = child ? toolSchemaIssues(child, entry, field === "arguments" ? key : `${field}.${key}`) : fail("ADDITIONAL_FIELD");
      issues.push(...childIssues.slice(0, 12 - issues.length));
    }
    return issues.length ? issues : fail("INVALID_VALUE");
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return fail("INVALID_TYPE");
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) return fail("INVALID_LENGTH");
    const issues: SafeToolIssue[] = [];
    // 입력 항목 수가 아니라 반환하는 진단 수만 제한한다.
    for (const [index, entry] of value.entries()) {
      const childIssues = toolSchemaIssues(schema.items!, entry, `${field}[${index}]`);
      issues.push(...childIssues.slice(0, 12 - issues.length));
    }
    return issues.length ? issues : fail("INVALID_VALUE");
  }
  const valid = schema.type === "string" ? typeof value === "string" && value.length >= (schema.minLength ?? 0) && value.length <= (schema.maxLength ?? Infinity) && (!schema.pattern || new RegExp(schema.pattern).test(value))
    : schema.type === "integer" ? typeof value === "number" && Number.isSafeInteger(value) && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity)
    : schema.type === "boolean" ? typeof value === "boolean" : schema.type === "null" && value === null;
  return valid && (!schema.enum || schema.enum.includes(value)) ? [] : fail("INVALID_VALUE");
}
const fields: Record<string,string> = {
  INVALID_TOOL_ARGUMENTS: "arguments", INVALID_SELECTION_MODE: "selectionMode", SUBJECT_COURSE_MISMATCH: "selections",
  DUPLICATE_COURSE_ID: "selections", DUPLICATE_SOURCE_SELECTION: "sourceSelections", INVALID_SOURCE_SELECTION: "sourceSelections",
  INVALID_DATE: "date", INVALID_DATE_RANGE: "deadlineDate", INVALID_TIME: "availableSecondsPerDay", INVALID_DATE_OVERRIDE: "dateOverrides",
  DUPLICATE_MOVE: "moves", UNKNOWN_SEGMENT: "moves", INVALID_CANDIDATE_QUERY: "query", INVALID_DRAFT_CONTEXT: "draft",
};
export function safeToolFailure(tool: string, error: unknown, unsafe = false, selectionField = "selections"): ToolExecution | undefined {
  if (!(error instanceof LearningPlanInputError) && !(error instanceof LearningPlanRepositoryError)) return undefined;
  if (!Object.hasOwn(fields, error.code) && !["NOT_FOUND", "BASIS_CONFLICT", "CATALOG_CONFLICT", "PROPOSAL_EXPIRED", "INVALID_STATE", "INVALID_CANDIDATE", "IDEMPOTENCY_CONFLICT", "PLAN_FORMAT_UNSUPPORTED", "PROPOSAL_LIMIT", "SOURCE_CONTENT_CHANGED", "SOURCE_HIDDEN", "CATALOG_ITEM_CHANGED", "REENROLLMENT_SELECTION_REQUIRED"].includes(error.code)) return undefined;
  const retryable = !unsafe && error instanceof LearningPlanInputError && Object.hasOwn(fields, error.code);
  const issues = !unsafe && error instanceof RecoverableToolInputError ? error.issues : undefined;
  const result = { tool, kind: "error", code: error.code,
    message: retryable ? "도구 입력이 거절되었습니다. 확인된 정보로 필드를 정정하거나 사용자에게 질문해주세요." : "안전하게 계속할 수 없습니다. 현재 상태를 다시 확인한 뒤 새 요청으로 진행해주세요.",
    ...(issues ? { issues } : retryable ? { field: error.code === "SUBJECT_COURSE_MISMATCH" ? selectionField : fields[error.code] } : {}),
    nextAction: retryable ? "correct-confirmed-input-or-ask-user" : "stop-and-refresh", retryable, stateChanged: false as const };
  return { modelResult: result, result };
}
export function createProposalGate() {
  let blocked = false;
  return { get blocked() { return blocked; },
    async run<T extends { kind: string }>(action: () => Promise<T>): Promise<T> {
      if (blocked) throw new LearningPlanInputError("PROPOSAL_LIMIT", "이미 제안했거나 저장 결과가 불명확합니다.");
      const state = { entered: false };
      try { const result = await observeProposalSave(state, action); if (result.kind === "proposed") blocked = true; return result; }
      finally { if (state.entered) blocked = true; }
    },
  };
}
