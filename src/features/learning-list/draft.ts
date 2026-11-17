import type { SourceAccessInput, SourceDraft, SourceIssue, SourceItemDraft, SourceMetadataInput } from "./types";

export function emptyDraft(): SourceDraft { return { title: "", subjectCode: "", orderConfirmed: false, items: [] }; }

/** 전송용 메타데이터에서 주소 키를 분리한다. 원래 입력은 바꾸지 않는다. */
export function metadataOnlyDraft(draft: SourceDraft): SourceMetadataInput {
  const withoutAddress = (source: SourceDraft["source"]) => {
    if (!source) return source;
    const { url: _url, ...metadata } = source; return metadata;
  };
  return { ...draft, ...(draft.source === undefined ? {} : { source: withoutAddress(draft.source) }),
    ...(draft.items === undefined ? {} : { items: draft.items.map(item => ({ ...item,
      ...(item.source === undefined ? {} : { source: withoutAddress(item.source) }) })) }) };
}

/** 입력 검증 전의 순서와 주소를 그대로 보존하고, 빈 주소는 전송하지 않는다. */
export function draftAccess(draft: SourceDraft): SourceAccessInput | undefined {
  const present = (url: unknown) => url !== undefined && url !== null && (typeof url !== "string" || url.trim() !== "");
  const sourceUrl = draft.source?.url;
  const items = (draft.items ?? []).filter(item => present(item.source?.url))
    .map(item => ({ sequence: item.sequence, url: item.source?.url }));
  return present(sourceUrl) || items.length ? { ...(present(sourceUrl) ? { sourceUrl } : {}), ...(items.length ? { items } : {}) } : undefined;
}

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
