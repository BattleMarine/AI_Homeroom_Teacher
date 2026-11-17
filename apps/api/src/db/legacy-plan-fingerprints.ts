import { createHash } from "node:crypto";
import type { LearningPlanCatalogSelection } from "../learning-plan/learning-plan.types.js";
import type { LegacyUserLearningSource } from "./legacy-types.js";

// 기존 DB 원형의 검증 규약이다. 신규 런타임 해시 규약과 함께 변경하지 않는다.
export function canonicalLegacyJson(value: unknown): string {
  const active = new Set<object>();
  function visit(node: unknown): string {
    if (node === null || typeof node === "boolean" || typeof node === "string") return JSON.stringify(node);
    if (typeof node === "number" && Number.isFinite(node)) return JSON.stringify(node);
    if (typeof node !== "object" || active.has(node)) throw new Error("유효한 JSON 값이 필요합니다.");
    active.add(node);
    try {
      if (Array.isArray(node)) {
        for (let index = 0; index < node.length; index++) if (!Object.hasOwn(node, index)) throw new Error("희소 배열은 허용하지 않습니다.");
        return `[${node.map(visit).join(",")}]`;
      }
      if (Object.getPrototypeOf(node) !== Object.prototype && Object.getPrototypeOf(node) !== null) throw new Error("단순 JSON 객체가 필요합니다.");
      return `{${Object.keys(node).sort().map(key => `${JSON.stringify(key)}:${visit((node as Record<string, unknown>)[key])}`).join(",")}}`;
    } finally { active.delete(node); }
  }
  return visit(value);
}

const digest = (value: unknown) => createHash("sha256").update(canonicalLegacyJson(value)).digest("hex");
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function legacyCatalogHash(snapshot: readonly LearningPlanCatalogSelection[]): string {
  const ordered = snapshot.map(({ subjectCode, catalog }) => ({ subjectCode,
    catalog: { course: catalog.course, lessons: [...catalog.lessons].sort((a, b) => a.sequence - b.sequence) } }))
    .sort((a, b) => compare(a.catalog.course.id, b.catalog.course.id) || compare(a.subjectCode, b.subjectCode));
  return digest(ordered);
}

/** 최초 목록 정규화의 입력 규칙을 별도로 고정한다. 실패 시 값을 출력하지 않는다. */
export function legacySourceContentHash(source: LegacyUserLearningSource): string {
  const text = (v: unknown, max: number): string => {
    if (typeof v !== "string" || !v.trim() || v.trim().length > max) throw new Error("기존 원본이 유효하지 않습니다.");
    return v.trim();
  };
  const identity = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) value = {};
    const source = value as Record<string, unknown>;
    const result: { providerId: string | null; providerName: string | null; externalId: string | null; url: string | null } =
      { providerId: null, providerName: null, externalId: null, url: null };
    for (const key of ["providerId", "providerName", "externalId", "url"] as const) {
      const raw = source[key];
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== "string") throw new Error("기존 원본이 유효하지 않습니다.");
      const value = raw.trim();
      if (!value) continue;
      if (value.length > (key === "url" ? 2048 : 200)) throw new Error("기존 원본이 유효하지 않습니다.");
      if (key === "url") {
        try { if (!["http:", "https:"].includes(new URL(value).protocol)) throw new Error(); }
        catch { throw new Error("기존 원본이 유효하지 않습니다."); }
      }
      result[key] = value;
    }
    return result;
  };
  if (!Array.isArray(source.items) || source.items.length < 1 || source.items.length > 1000) throw new Error("기존 원본이 유효하지 않습니다.");
  const seen = new Set<number>();
  const items = source.items.map(item => {
    if (!Number.isSafeInteger(item.sequence) || item.sequence < 0 || item.sequence > 100000 || seen.has(item.sequence)
      || !Number.isSafeInteger(item.durationSeconds) || item.durationSeconds < 1 || item.durationSeconds > 2147483647)
      throw new Error("기존 원본이 유효하지 않습니다.");
    seen.add(item.sequence);
    return { title: text(item.title, 500), sequence: item.sequence, durationSeconds: item.durationSeconds, source: identity(item.source) };
  }).sort((a, b) => a.sequence - b.sequence);
  if (!Number.isSafeInteger(items.reduce((sum, item) => sum + item.durationSeconds, 0))) throw new Error("기존 원본이 유효하지 않습니다.");
  return digest({ title: text(source.title, 500), subjectCode: text(source.subjectCode, 100), orderConfirmed: true, source: identity(source.source), items });
}

/** 옛 등록 요청의 전체 원형 지문을 재계산한다. 과거 원규약만 검사하며 신규 등록 기준이 아니다. */
export function legacySourceDraftHash(value: unknown): string {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || (value as { orderConfirmed?: unknown }).orderConfirmed !== true)
      throw new Error();
    return legacySourceContentHash(value as LegacyUserLearningSource);
  } catch { throw new Error("기존 등록 요청의 원형을 확인할 수 없습니다."); }
}

export function legacyPlanSourceHash(sources: readonly LegacyUserLearningSource[], catalogs: readonly LearningPlanCatalogSelection[] = []): string {
  const seen = new Set<string>();
  const sourceSnapshots = sources.map(source => {
    if (source.kind !== "user" || seen.has(source.sourceId) || legacySourceContentHash(source) !== source.contentHash)
      throw new Error("기존 원본이 유효하지 않습니다.");
    seen.add(source.sourceId);
    const ids = new Set<string>();
    for (const item of source.items) {
      if (!item.itemId || ids.has(item.itemId)) throw new Error("기존 원본이 유효하지 않습니다.");
      ids.add(item.itemId);
    }
    return { ...structuredClone(source), items: [...source.items].map(item => structuredClone(item)).sort((a, b) => a.sequence - b.sequence) };
  }).sort((a, b) => a.sourceId.localeCompare(b.sourceId) || a.versionId.localeCompare(b.versionId));
  const catalogSnapshot = catalogs.map(({ subjectCode, catalog }) => ({ subjectCode,
    catalog: { course: catalog.course, lessons: [...catalog.lessons].sort((a, b) => a.sequence - b.sequence) } }))
    .sort((a, b) => a.catalog.course.id.localeCompare(b.catalog.course.id));
  return digest(catalogs.length ? { format: "sources-v1", catalogSnapshot, sourceSnapshots } : sourceSnapshots);
}
