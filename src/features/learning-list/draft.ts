import type { SourceDraft, SourceIssue, SourceItemDraft } from "./types";

export function emptyDraft(): SourceDraft { return { title: "", subjectCode: "", orderConfirmed: false, items: [] }; }

// 행 편집은 순서 확인을 취소하며, 배열 위치에서 sequence를 추측하지 않는다.
export function addRow(draft: SourceDraft, row: SourceItemDraft = {}): SourceDraft {
  return { ...draft, orderConfirmed: false, items: [...(draft.items ?? []), { ...row }] };
}
export function updateRow(draft: SourceDraft, index: number, row: SourceItemDraft): SourceDraft {
  if (!draft.items || index < 0 || index >= draft.items.length || !Number.isInteger(index)) return draft;
  return { ...draft, orderConfirmed: false, items: draft.items.map((old, i) => i === index ? { ...row } : old) };
}
export function removeRow(draft: SourceDraft, index: number): SourceDraft {
  if (!draft.items || index < 0 || index >= draft.items.length || !Number.isInteger(index)) return draft;
  return { ...draft, orderConfirmed: false, items: draft.items.filter((_, i) => i !== index) };
}

// 서버의 행 번호는 정렬 전 요청 배열의 인덱스다.
export function issuesByField(issues: SourceIssue[]) {
  const list: Record<string, SourceIssue[]> = {};
  const rows: Record<number, Record<string, SourceIssue[]>> = {};
  for (const issue of issues) {
    const fields = issue.rowIndex === undefined ? list : (rows[issue.rowIndex] ??= {});
    (fields[issue.field] ??= []).push(issue);
  }
  return { list, rows };
}
