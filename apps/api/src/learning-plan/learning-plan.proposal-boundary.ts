import { AsyncLocalStorage } from "node:async_hooks";

const boundary = new AsyncLocalStorage<{ entered: boolean }>();
const requestIdentity = new AsyncLocalStorage<string>();
/** 호출자에게만 저장 진입을 알린다. 저장 동작·트랜잭션·판정에는 관여하지 않는다. */
export function markProposalSaveEntry() { const current = boundary.getStore(); if (current) current.entered = true; }
export function observeProposalSave<T>(state: { entered: boolean }, action: () => Promise<T>): Promise<T> { return boundary.run(state, action); }

/** 호출자가 학생·상담·목록 버전·기준 revision으로 결속한 제안 ID를 전달한다. */
export function withProposalRequestId<T>(id: string, action: () => Promise<T>): Promise<T> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))
    throw new Error("상담 제안의 요청 식별자가 유효하지 않습니다.");
  return requestIdentity.run(id, action);
}
export function proposalRequestId(): string | undefined { return requestIdentity.getStore(); }
