import { useEffect, useState } from "react";
import { isVerifiedPublicSourceUrl } from "../../../apps/api/src/learning-source/learning-source.public-url";
import type { chatRequest } from "../llm-chat/llm-chat.api";

export type AccessTarget = { kind: "user"; sourceId: string; versionId: string; itemIds: string[] }
  | { kind: "catalog"; courseId: string; itemIds: string[] };
type AccessValue = { sourceUrl: string | null; items: Array<{ itemId: string; url: string | null }> };
type AccessState = { status: "loading" | "error" | "ready"; value?: AccessValue };
export const accessKey = (target: AccessTarget) => JSON.stringify(target.kind === "user"
  ? ["user", target.sourceId, target.versionId] : ["catalog", target.courseId]);
const safeUrl = (value: unknown): string | null => isVerifiedPublicSourceUrl(value) ? value.trim() : null;

/** 접근 정보는 계획의 유효성이나 변경·기록 요청과 독립적으로 조회한다. */
export function useSourceAccess(binding: { studentId: string; bindingToken: string } | null | undefined,
  targets: AccessTarget[], request: typeof chatRequest) {
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ scope: string; entries: Record<string, AccessState> }>({ scope: "", entries: {} });
  const targetJson = JSON.stringify(targets);
  const scope = JSON.stringify([binding?.studentId ?? null, binding?.bindingToken ?? null, targetJson]);
  useEffect(() => {
    const controller = new AbortController();
    const entries: Record<string, AccessState> = {};
    const currentTargets = JSON.parse(targetJson) as AccessTarget[];
    for (const target of currentTargets) entries[accessKey(target)] = { status: "loading" };
    setResult({ scope, entries });
    if (binding) for (const target of currentTargets) {
      const key = accessKey(target);
      const path = target.kind === "user"
        ? `/api/learning-sources/${encodeURIComponent(target.sourceId)}/versions/${encodeURIComponent(target.versionId)}/access/query`
        : `/api/learning-sources/catalogs/${encodeURIComponent(target.courseId)}/access/query`;
      void request<{ access?: unknown }>(path, controller.signal, { bindingToken: binding.bindingToken }).then(data => {
        const access = data.access as Record<string, unknown> | null;
        if (!access || typeof access !== "object" || !(access.sourceUrl === null || typeof access.sourceUrl === "string") || !Array.isArray(access.items)) throw new Error("INVALID_ACCESS");
        const ids = new Set(target.itemIds); const seen = new Set<string>();
        const items = access.items.map((entry: unknown) => {
          if (!entry || typeof entry !== "object") throw new Error("INVALID_ACCESS");
          const item = entry as Record<string, unknown>;
          if (typeof item.itemId !== "string" || seen.has(item.itemId) || !(item.url === null || typeof item.url === "string")) throw new Error("INVALID_ACCESS");
          seen.add(item.itemId); return ids.has(item.itemId) ? { itemId: item.itemId, url: safeUrl(item.url) } : null;
        }).filter((item): item is { itemId: string; url: string | null } => item !== null);
        if (!controller.signal.aborted) setResult(current => current.scope === scope
          ? { ...current, entries: { ...current.entries, [key]: { status: "ready", value: { sourceUrl: safeUrl(access.sourceUrl), items } } } } : current);
      }).catch(() => { if (!controller.signal.aborted) setResult(current => current.scope === scope
        ? { ...current, entries: { ...current.entries, [key]: { status: "error" } } } : current); });
    }
    return () => controller.abort();
  }, [scope, targetJson, request, retry]);
  const entries = result.scope === scope ? result.entries : {};
  function link(target: AccessTarget, itemId?: string): string | null {
    if (itemId && !target.itemIds.includes(itemId)) return null;
    const value = entries[accessKey(target)]?.value;
    return (itemId ? value?.items.find(item => item.itemId === itemId)?.url : null) ?? value?.sourceUrl ?? null;
  }
  return { link, hasError: Object.values(entries).some(entry => entry.status === "error"), retry: () => setRetry(value => value + 1) };
}
