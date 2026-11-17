import { useEffect, useState } from "react";
import { readPublicCatalogAccess, type PublicCatalogAccess } from "./catalog";

type State = { status: "loading" | "ready" | "error"; value?: PublicCatalogAccess };
/** 공개 링크 조회는 학생 바인딩 및 계획·기록 요청과 독립적이다. */
export function usePublicCatalogAccess(courseIds: string[]) {
  const ids = JSON.stringify(courseIds);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ scope: string; entries: Record<string, State> }>({ scope: "", entries: {} });
  useEffect(() => {
    const abort = new AbortController(); const entries: Record<string, State> = Object.create(null);
    for (const id of JSON.parse(ids) as string[]) entries[id] = { status: "loading" };
    setResult({ scope: ids, entries });
    for (const id of Object.keys(entries)) void readPublicCatalogAccess(id, abort.signal).then(value => {
      if (!abort.signal.aborted) setResult(current => current.scope === ids ? { ...current, entries: { ...current.entries, [id]: { status: "ready", value } } } : current);
    }).catch(() => { if (!abort.signal.aborted) setResult(current => current.scope === ids ? { ...current, entries: { ...current.entries, [id]: { status: "error" } } } : current); });
    return () => abort.abort();
  }, [ids, retry]);
  return { entries: result.scope === ids ? result.entries : {}, retry: () => setRetry(value => value + 1) };
}
