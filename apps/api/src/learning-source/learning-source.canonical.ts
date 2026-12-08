import { createHash } from "node:crypto";
import { canonicalLearningPlanJson } from "../learning-plan/learning-plan.catalog-basis.js";
import { LearningPlanInputError } from "../learning-plan/learning-plan.calendar.js";
import type { LearningSourceIssue, LearningSourceMetadataDraft, LearningSourceMetadataSnapshot, SourceIdentity } from "./learning-source.types.js";
import { isLearningStartPoint } from "./learning-source.start-point.js";

const forbiddenKeys = new Set(["url", "sourceUrl", "playbackTargetId", "access", "contentHash", "createdAt", "projectionSchema"]);
const invalid = () => new LearningPlanInputError("INVALID_SOURCE_METADATA", "학습 메타데이터의 구조·식별자·제목·순서·시간을 확인해주세요.");
const digest = (value: unknown) => createHash("sha256").update(canonicalLearningPlanJson(value)).digest("hex");

/** 저장용 구조 검사다. 원문 속 주소를 지우거나 외부 표시용 사본으로 바꾸지 않는다. */
export function assertCanonicalMetadataStructure(value: unknown): void {
  try {
    canonicalLearningPlanJson(value);
    const visit = (entry: unknown, depth: number) => {
      if (depth > 64) throw invalid();
      if (Array.isArray(entry)) entry.forEach(item => visit(item, depth + 1));
      else if (entry && typeof entry === "object") for (const [key, item] of Object.entries(entry)) {
        if (forbiddenKeys.has(key)) throw invalid();
        visit(item, depth + 1);
      }
    };
    visit(value, 0);
  } catch { throw invalid(); }
}

function object(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw invalid();
  return value as Record<string, unknown>;
}
function text(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw invalid();
  return value;
}
const normalizedText = (value: unknown, max: number, normalize: boolean) => text(normalize && typeof value === "string" ? value.trim() : value, max);
function identity(value: unknown, normalize: boolean): SourceIdentity {
  if (value === null || value === undefined) return { providerId: null, providerName: null, externalId: null };
  const input = object(value, ["providerId", "providerName", "externalId"]);
  return Object.fromEntries(["providerId", "providerName", "externalId"].map(key => {
    const raw = input[key];
    if (raw === undefined || raw === null || (normalize && typeof raw === "string" && !raw.trim())) return [key, null];
    return [key, normalizedText(raw, 200, normalize)];
  })) as SourceIdentity;
}
function draft(value: unknown, normalize: boolean): LearningSourceMetadataDraft {
  assertCanonicalMetadataStructure(value);
  const root = object(value, ["title", "subjectCode", "orderConfirmed", "source", "items"]);
  if (root.orderConfirmed !== true || !Array.isArray(root.items) || !root.items.length || root.items.length > 1000) throw invalid();
  const seen = new Set<number>();
  const items = root.items.map(value => {
    const row = object(value, ["title", "sequence", "durationSeconds", "source", "startPoint"]);
    const sequence = row.sequence, durationSeconds = row.durationSeconds;
    if (!Number.isSafeInteger(sequence) || (sequence as number) < 0 || (sequence as number) > 100000 || seen.has(sequence as number)
      || !Number.isSafeInteger(durationSeconds) || (durationSeconds as number) < 1 || (durationSeconds as number) > 2147483647) throw invalid();
    seen.add(sequence as number);
    const title = normalizedText(row.title, 500, normalize);
    const startPoint = isLearningStartPoint(row.startPoint, durationSeconds) ? row.startPoint : undefined;
    if (Object.hasOwn(row, "startPoint") && !startPoint) throw invalid();
    return { title, sequence: sequence as number, durationSeconds: durationSeconds as number,
      source: identity(row.source, normalize),
      ...(startPoint ? { startPoint: { mode: startPoint.mode, positionSeconds: startPoint.positionSeconds } } : {}) };
  }).sort((a, b) => a.sequence - b.sequence);
  if (!Number.isSafeInteger(items.reduce((sum, item) => sum + item.durationSeconds, 0))) throw invalid();
  const title = normalizedText(root.title, 500, normalize), subjectCode = normalizedText(root.subjectCode, 100, normalize);
  return { title, subjectCode,
    orderConfirmed: true, source: identity(root.source, normalize), items };
}

/** 새 입력 정규화다. HTTP 진입점의 별도 개인 주소 검사를 대신하지 않는다. */
export function canonicalLearningSourceDraft(value: unknown): LearningSourceMetadataDraft {
  return draft(value, true);
}
export function hashCanonicalLearningSourceDraft(value: unknown): string {
  return digest({ schema: "source-metadata-v1", draft: canonicalLearningSourceDraft(value) });
}

/** UI/도구의 필수 정보 보완용 진단. 실제 정규화·해시는 위의 단일 canonical 함수를 사용한다. */
export function normalizeCanonicalLearningSourceDraft(value: unknown):
  { kind: "valid"; draft: LearningSourceMetadataDraft; contentHash: string } | { kind: "invalid"; issues: LearningSourceIssue[] } {
  const issues: LearningSourceIssue[] = [];
  const issue = (field: string, code: string, rowIndex?: number) => issues.push({ ...(rowIndex === undefined ? {} : { rowIndex }),
    field, code, message: `${field} 값을 확인해주세요.` });
  const obj = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
  const requiredText = (v: unknown, field: string, max: number, row?: number) => {
    if (typeof v !== "string" || !v.trim() || v.trim().length > max) issue(field, "INVALID_TEXT", row);
  };
  const metadata = (value: unknown, row?: number) => {
    if (value === undefined || value === null) return;
    if (typeof value !== "object" || Array.isArray(value)) { issue("source", "INVALID_METADATA", row); return; }
    for (const [key, raw] of Object.entries(value)) {
      if (!["providerId", "providerName", "externalId"].includes(key)) { issue("source", "ACCESS_SEPARATION_REQUIRED", row); continue; }
      if (raw !== null && raw !== undefined && (typeof raw !== "string" || raw.trim().length > 200)) issue(`source.${key}`, "INVALID_TEXT", row);
    }
  };
  const root = obj(value);
  requiredText(root.title, "title", 500); requiredText(root.subjectCode, "subjectCode", 100);
  if (root.orderConfirmed !== true) issue("orderConfirmed", "ORDER_NOT_CONFIRMED");
  const items = Array.isArray(root.items) ? root.items : [];
  if (!items.length || items.length > 1000) issue("items", "INVALID_ITEMS");
  const sequences = new Set<number>();
  items.forEach((value, rowIndex) => {
    const row = obj(value); requiredText(row.title, "title", 500, rowIndex);
    if (!Number.isSafeInteger(row.sequence) || (row.sequence as number) < 0 || (row.sequence as number) > 100000) issue("sequence", "INVALID_SEQUENCE", rowIndex);
    else if (sequences.has(row.sequence as number)) issue("sequence", "DUPLICATE_SEQUENCE", rowIndex); else sequences.add(row.sequence as number);
    if (!Number.isSafeInteger(row.durationSeconds) || (row.durationSeconds as number) < 1 || (row.durationSeconds as number) > 2147483647) issue("durationSeconds", "INVALID_DURATION", rowIndex);
    if (Object.hasOwn(row, "startPoint") && !isLearningStartPoint(row.startPoint, row.durationSeconds)) issue("startPoint", "INVALID_START_POINT", rowIndex);
    metadata(row.source, rowIndex);
  });
  metadata(root.source);
  if (issues.length) return { kind: "invalid", issues };
  try {
    const draft = canonicalLearningSourceDraft(value);
    return { kind: "valid", draft, contentHash: hashCanonicalLearningSourceDraft(draft) };
  } catch { issue("input", "INVALID_METADATA"); return { kind: "invalid", issues }; }
}

/** 일회성 변환에도 쓰는 생성기. 이미 저장된 자유 텍스트는 trim/삭제하지 않는다. */
export function createCanonicalLearningSourceSnapshot(value: Omit<LearningSourceMetadataSnapshot, "snapshotSchema" | "metadataHash">): LearningSourceMetadataSnapshot {
  assertCanonicalMetadataStructure(value);
  object(value, ["kind", "sourceId", "versionId", "versionNumber", "ownerStudentId", "visibility", "title", "subjectCode", "source", "items"]);
  if (value.kind !== "user" || value.versionNumber !== 1 || value.visibility !== "private" || !Array.isArray(value.items)) throw invalid();
  for (const id of [value.sourceId, value.versionId, value.ownerStudentId]) if (text(id, 200) !== id.trim()) throw invalid();
  const ids = new Set<string>();
  for (const item of value.items) {
    object(item, ["itemId", "title", "sequence", "durationSeconds", "source", "startPoint"]);
    if (text(item.itemId, 200) !== item.itemId.trim() || ids.has(item.itemId)) throw invalid();
    ids.add(item.itemId);
  }
  const normalized = draft({ title: value.title, subjectCode: value.subjectCode, orderConfirmed: true, source: value.source,
    items: value.items.map(({ itemId: _id, ...item }) => item) }, false);
  const bySequence = new Map(value.items.map(item => [item.sequence, item.itemId]));
  const body = { snapshotSchema: "metadata-v1" as const, kind: "user" as const, sourceId: value.sourceId, versionId: value.versionId,
    versionNumber: 1 as const, ownerStudentId: value.ownerStudentId, visibility: "private" as const, title: normalized.title,
    subjectCode: normalized.subjectCode, source: normalized.source, items: normalized.items.map(item => ({ itemId: bySequence.get(item.sequence)!, ...item })) };
  return { ...body, metadataHash: digest(body) };
}

/** 새 저장 표현 하나만 받는다. 구형 해시/주소 DTO의 해석은 전환 모듈의 책임이다. */
export function canonicalLearningSourceSnapshot(value: LearningSourceMetadataSnapshot): LearningSourceMetadataSnapshot {
  if (value?.snapshotSchema !== "metadata-v1") throw invalid();
  const { snapshotSchema: _schema, metadataHash, ...body } = value;
  const result = createCanonicalLearningSourceSnapshot(body);
  const ordered = { ...value, items: [...value.items].sort((a, b) => a.sequence - b.sequence) };
  if (metadataHash !== result.metadataHash || canonicalLearningPlanJson(ordered) !== canonicalLearningPlanJson(result))
    throw new LearningPlanInputError("SOURCE_CONTENT_CHANGED", "원본 메타데이터의 실제 내용과 무결성 기준이 다릅니다.");
  return result;
}
