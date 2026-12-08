import { appendFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

export type RoleAttemptMeta = {
  caseId: string;
  arm: "single" | "layered";
  stage: "single" | "intent" | "explain";
};

type Usage = {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  credits: number | null;
};
type Failure = "rate-limit" | "http-error" | "timeout" | "aborted" | "transport-error" | "invalid-json";
type FinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "function_call" | "other";
export type RoleAttempt = RoleAttemptMeta & {
  id: number;
  status: number | null;
  durationMs: number | null;
  headersMs: number | null;
  failure: Failure | null;
  finishReason: FinishReason | null;
  usage: Usage;
  usageReported: boolean;
};

export class RoleMeterLimitError extends Error {
  constructor(public code: "CASE_ATTEMPT_LIMIT" | "PROVIDER_ATTEMPT_LIMIT") {
    super(code);
    this.name = "RoleMeterLimitError";
  }
}

function reportedNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function responseMetadata(value: unknown) {
  const payload = value as {
    choices?: Array<{ finish_reason?: unknown }>;
    usage?: {
      prompt_tokens?: unknown;
      completion_tokens?: unknown;
      total_tokens?: unknown;
      prompt_tokens_details?: { cached_tokens?: unknown };
      completion_tokens_details?: { reasoning_tokens?: unknown };
      credits?: unknown;
    };
    credits?: unknown;
  } | null;
  const reported = payload?.usage;
  const usage: Usage = {
    promptTokens: reportedNumber(reported?.prompt_tokens),
    completionTokens: reportedNumber(reported?.completion_tokens),
    totalTokens: reportedNumber(reported?.total_tokens),
    cachedTokens: reportedNumber(reported?.prompt_tokens_details?.cached_tokens),
    reasoningTokens: reportedNumber(reported?.completion_tokens_details?.reasoning_tokens),
    credits: reportedNumber(reported?.credits ?? payload?.credits),
  };
  const reason = payload?.choices?.[0]?.finish_reason;
  const finishReason: FinishReason | null = reason == null ? null
    : reason === "stop" || reason === "tool_calls" || reason === "length"
      || reason === "content_filter" || reason === "function_call" ? reason : "other";
  return { usage, finishReason, usageReported: Object.values(usage).some(value => value !== null) };
}

function failureType(error: unknown, signal?: AbortSignal | null): Failure {
  if ((error instanceof Error && error.name === "TimeoutError")
      || (signal?.aborted && signal.reason?.name === "TimeoutError")) return "timeout";
  if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) return "aborted";
  return "transport-error";
}

const caseAttemptLimit = 6;

export function createRoleMeter(cap: number, tracePath: string, transport: typeof fetch = fetch) {
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > 200) throw new RangeError("제공사 호출 한도는 1~200입니다.");
  // 다른 실행의 장부를 덮어쓰거나 이어 쓰지 않는다.
  writeFileSync(tracePath, JSON.stringify({ event: "start", cap, caseAttemptLimit }) + "\n", {
    encoding: "utf8", flag: "wx", flush: true,
  });
  const attempts: RoleAttempt[] = [];
  const caseCounts = new Map<string, number>();
  const append = (entry: object) => appendFileSync(tracePath, JSON.stringify(entry) + "\n", { encoding: "utf8", flush: true });

  return {
    attempts,
    get remaining() { return cap - attempts.length; },
    async request(meta: RoleAttemptMeta, url: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
      const { caseId, arm, stage } = meta;
      const key = JSON.stringify([caseId, arm]);
      const count = caseCounts.get(key) ?? 0;
      if (attempts.length >= cap) throw new RoleMeterLimitError("PROVIDER_ATTEMPT_LIMIT");
      if (count >= caseAttemptLimit) throw new RoleMeterLimitError("CASE_ATTEMPT_LIMIT");
      init?.signal?.throwIfAborted();

      const id = attempts.length + 1;
      append({ event: "reserved", id, caseId, arm, stage, startedAt: new Date(Date.now()).toISOString() });
      const attempt: RoleAttempt = {
        id, caseId, arm, stage, status: null, durationMs: null, headersMs: null, failure: null, ...responseMetadata(null),
      };
      attempts.push(attempt);
      caseCounts.set(key, count + 1);
      const start = performance.now();
      try {
        const response = await transport(url, init);
        attempt.headersMs = Math.round(performance.now() - start);
        attempt.status = response.status;
        if (!response.ok) attempt.failure = response.status === 429 ? "rate-limit" : "http-error";
        try {
          Object.assign(attempt, responseMetadata(await response.clone().json()));
        } catch (error) {
          if (init?.signal?.aborted) attempt.failure = failureType(error, init.signal);
          else if (response.ok) attempt.failure = "invalid-json";
        }
        return response;
      } catch (error) {
        attempt.failure = failureType(error, init?.signal);
        throw error;
      } finally {
        attempt.durationMs = Math.round(performance.now() - start);
        append({ event: "finished", ...attempt });
      }
    },
  };
}
