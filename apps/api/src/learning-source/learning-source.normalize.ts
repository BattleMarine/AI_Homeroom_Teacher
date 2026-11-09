import { createHash } from "node:crypto";
import { canonicalLearningPlanJson } from "../learning-plan/learning-plan.catalog-basis.js";
import type { LearningSourceDraft, LearningSourceIssue, SourceMetadata } from "./learning-source.types.js";

export function normalizeLearningSourceDraft(value: unknown): { kind: "valid"; draft: LearningSourceDraft; contentHash: string } | { kind: "invalid"; issues: LearningSourceIssue[] } {
  const issues: LearningSourceIssue[] = [];
  const issue = (field: string, code: string, rowIndex?: number) => issues.push({ ...(rowIndex === undefined ? {} : { rowIndex }), field, code, message: `${field} 값을 확인해주세요.` });
  const obj = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
  const requiredText = (v: unknown, field: string, max: number, row?: number) => {
    const result = typeof v === "string" ? v.trim() : "";
    if (!result || result.length > max) issue(field, "INVALID_TEXT", row);
    return result;
  };
  const metadata = (v: unknown, row?: number): SourceMetadata => {
    const source = obj(v); const result: SourceMetadata = { providerId: null, providerName: null, externalId: null, url: null };
    for (const key of ["providerId", "providerName", "externalId", "url"] as const) {
      const raw = source[key];
      if (raw === undefined || raw === null) continue;
      if (typeof raw !== "string") { issue(`source.${key}`, "INVALID_TEXT", row); continue; }
      const text = raw.trim(); if (!text) continue;
      if (text.length > (key === "url" ? 2048 : 200)) { issue(`source.${key}`, "INVALID_TEXT", row); continue; }
      if (key === "url") { try { if (!["http:", "https:"].includes(new URL(text).protocol)) throw new Error(); } catch { issue("source.url", "INVALID_URL", row); continue; } }
      result[key] = text;
    }
    return result;
  };
  const root = obj(value);
  const title = requiredText(root.title, "title", 500);
  const subjectCode = requiredText(root.subjectCode, "subjectCode", 100);
  if (root.orderConfirmed !== true) issue("orderConfirmed", "ORDER_NOT_CONFIRMED");
  const inputItems = Array.isArray(root.items) ? root.items : [];
  if (inputItems.length < 1 || inputItems.length > 1000) issue("items", "INVALID_ITEMS");
  const seen = new Set<number>();
  const items = inputItems.map((value, rowIndex) => {
    const row = obj(value); const rowTitle = requiredText(row.title, "title", 500, rowIndex);
    const sequence = row.sequence; const duration = row.durationSeconds;
    if (!Number.isSafeInteger(sequence) || (sequence as number) < 0 || (sequence as number) > 100000) issue("sequence", "INVALID_SEQUENCE", rowIndex);
    else if (seen.has(sequence as number)) issue("sequence", "DUPLICATE_SEQUENCE", rowIndex); else seen.add(sequence as number);
    if (!Number.isSafeInteger(duration) || (duration as number) < 1 || (duration as number) > 2147483647) issue("durationSeconds", "INVALID_DURATION", rowIndex);
    return { title: rowTitle, sequence: sequence as number, durationSeconds: duration as number, source: metadata(row.source, rowIndex) };
  });
  const source = metadata(root.source);
  if (issues.length) return { kind: "invalid", issues };
  const total = items.reduce((sum, item) => sum + item.durationSeconds, 0);
  if (!Number.isSafeInteger(total)) { issue("items", "UNSAFE_DURATION_TOTAL"); return { kind: "invalid", issues }; }
  const draft: LearningSourceDraft = { title, subjectCode, orderConfirmed: true, source, items: items.sort((a, b) => a.sequence - b.sequence) };
  return { kind: "valid", draft, contentHash: hashLearningSourceDraft(draft) };
}
export function hashLearningSourceDraft(draft: LearningSourceDraft): string {
  return createHash("sha256").update(canonicalLearningPlanJson(draft)).digest("hex");
}
