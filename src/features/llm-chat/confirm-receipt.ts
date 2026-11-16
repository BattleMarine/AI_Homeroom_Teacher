/** 영수증은 현재 계획이 아니다. 재조회가 실패하면 마지막 정상 계획을 유지한다. */
export function metadataRepairReceipt(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const receipt = value as { replayed?: unknown; metadataUnavailable?: { code?: unknown } | null };
  return receipt.replayed === true && receipt.metadataUnavailable?.code === "METADATA_REPAIR_REQUIRED";
}

export const metadataRepairNotice = "이미 확정된 변경안의 재시도 결과입니다. 새로운 확정은 수행하지 않았으며 이전 메타데이터를 복구해야 합니다. 현재 계획을 다시 조회합니다.";
