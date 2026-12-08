export type ConsultationDelivery = { requestId: string; revision: number };
type Handle = { studentId: string; sourceId: string; versionId: string; id: string; delivery?: ConsultationDelivery };
const key = "study-consultation-handle";
let queue = Promise.resolve();
function serial<T>(operation: () => Promise<T>): Promise<T> {
  const result = queue.then(operation);
  queue = result.then(() => {}, () => {});
  return result;
}
function session() {
  return (globalThis as { chrome?: { storage?: { session?: { get(key: string): Promise<Record<string, unknown>>; set(value: Record<string, unknown>): Promise<void>; remove(key: string): Promise<void> } } } }).chrome?.storage?.session;
}
export function readConsultationHandle(): Promise<Handle | null> {
  return serial(async () => {
    const store = session();
    const value = store ? (await store.get(key))[key] : JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (!value || typeof value !== "object") return null;
    const item = value as Record<string, unknown>;
    const pending = item.delivery as Partial<ConsultationDelivery> | undefined;
    const delivery = pending && typeof pending.requestId === "string" && /^[a-f0-9-]{36}$/.test(pending.requestId) &&
      typeof pending.revision === "number" && Number.isSafeInteger(pending.revision) && pending.revision >= 0
      ? { requestId: pending.requestId, revision: pending.revision } : undefined;
    return [item.studentId, item.sourceId, item.versionId, item.id].every(v => typeof v === "string" && v.length > 0)
      ? { studentId: item.studentId as string, sourceId: item.sourceId as string, versionId: item.versionId as string, id: item.id as string,
        ...(delivery && { delivery }) } : null;
  });
}
export function writeConsultationHandle(value: Handle | null): Promise<void> {
  return serial(async () => {
    const store = session();
    if (store) { if (value) await store.set({ [key]: value }); else await store.remove(key); }
    else if (value) sessionStorage.setItem(key, JSON.stringify(value)); else sessionStorage.removeItem(key);
  });
}
