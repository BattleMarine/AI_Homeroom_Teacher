import { AsyncLocalStorage } from "node:async_hooks";

const boundary = new AsyncLocalStorage<{ entered: boolean }>();
/** 호출자에게만 저장 진입을 알린다. 저장 동작·트랜잭션·판정에는 관여하지 않는다. */
export function markProposalSaveEntry() { const current = boundary.getStore(); if (current) current.entered = true; }
export function observeProposalSave<T>(state: { entered: boolean }, action: () => Promise<T>): Promise<T> { return boundary.run(state, action); }
