import { strict as assert } from "node:assert";
import { LearningListController } from "./controller.ts";
import { LearningListError } from "./api.ts";
import { addRow, updateRow, removeRow, issuesByField } from "./draft.ts";

async function main() {
  const details = { providerId: null, providerName: null, externalId: null, url: null };
  const draft = { title: "내 목록", subjectCode: "수학", orderConfirmed: true,
    items: [{ title: "첫 강의", sequence: 4, durationSeconds: 120 }] };
  const normalized = { title: "내 목록", subjectCode: "수학", orderConfirmed: true, source: details,
    items: [{ title: "첫 강의", sequence: 4, durationSeconds: 120, source: details }] };
  const calls = [];
  let reviews = 0, shouldFail = true, late;
  let waitReview = false, stored;
  const api = {
    async review(_token, sent) {
      reviews++;
      if (waitReview) return new Promise(resolve => { late = resolve; });
      if (sent.title === "누락") throw new LearningListError(422, "INVALID_SOURCE_DRAFT", "입력 확인", [
        { rowIndex: 0, field: "durationSeconds", code: "REQUIRED", message: "시간이 필요합니다." },
        { field: "orderConfirmed", code: "REQUIRED", message: "순서를 확인해주세요." },
      ]);
      return { kind: "reviewed", draft: normalized, contentHash: "hash", reviewToken: `review-${reviews}`, expiresAt: "later", stateChanged: false };
    },
    async register(token, sent, reviewToken, key) {
      calls.push({ token, draft: structuredClone(sent), reviewToken, key });
      stored ??= { kind: "registered", source: { ...normalized, kind: "user", sourceId: "source", versionId: "version",
        versionNumber: 1, ownerStudentId: "student-a", visibility: "private", contentHash: "hash", createdAt: "now",
        items: [{ ...normalized.items[0], itemId: "item" }] }, replayed: false, planChanged: false };
      if (shouldFail) { shouldFail = false; throw new Error("응답 유실"); }
      return { ...stored, replayed: true };
    },
    async query() { return { sources: [] }; },
    async queryVersion() { throw new Error("사용하지 않음"); },
  };
  const controller = new LearningListController(api, () => "stable-key");
  const added = addRow(draft, { title: "시간 없음" });
  assert.equal(added.orderConfirmed, false); assert.equal(added.items[1].sequence, undefined);
  const edited = updateRow(added, 1, { title: "정정", sequence: 8, durationSeconds: "120" });
  assert.equal(edited.items[1].durationSeconds, "120");
  assert.deepEqual(removeRow(edited, 0).items, [edited.items[1]]);
  controller.selectStudent({ studentId: "student-a", bindingToken: "binding-a" });
  controller.setDraft(draft); await controller.review();
  assert.equal(controller.getState()?.review?.reviewToken, "review-1");
  controller.setDraft({ ...draft, title: "수정" });
  assert.equal(controller.getState()?.review, null);
  await controller.register(); assert.equal(calls.length, 0);
  controller.setDraft({ ...draft, title: "누락" }); await controller.review();
  const grouped = issuesByField(controller.getState().issues);
  assert.equal(grouped.rows[0].durationSeconds[0].code, "REQUIRED");
  assert.equal(grouped.list.orderConfirmed[0].code, "REQUIRED");
  controller.setDraft(draft); await controller.review(); await controller.register();
  assert.equal(controller.getState()?.attempt?.idempotencyKey, "stable-key");
  assert.equal(controller.setDraft({ ...draft, title: "다른 내용" }), false);
  controller.selectStudent({ studentId: "student-b", bindingToken: "binding-b" });
  assert.equal(controller.getState()?.draft.title, ""); assert.equal(controller.getState()?.attempt, null);
  controller.selectStudent({ studentId: "student-a", bindingToken: "binding-a-renewed" });
  assert.equal(controller.getState()?.attempt?.idempotencyKey, "stable-key");
  await controller.review(); await controller.register();
  assert.deepEqual(calls[0].draft, calls[1].draft); assert.equal(calls[0].key, calls[1].key);
  assert.notEqual(calls[0].reviewToken, calls[1].reviewToken);
  assert.equal(calls[1].token, "binding-a-renewed"); assert.equal(controller.getState()?.registered?.replayed, true);
  assert.equal(controller.getState()?.registered?.planChanged, false);
  controller.setDraft(draft); waitReview = true;
  const pending = controller.review();
  controller.selectStudent({ studentId: "student-b", bindingToken: "binding-b" });
  late({ kind: "reviewed", draft: normalized, contentHash: "late", reviewToken: "late", expiresAt: "later", stateChanged: false });
  await pending; assert.equal(controller.getState()?.review, null);
  controller.selectStudent({ studentId: "student-a", bindingToken: "binding-a" });
  assert.equal(controller.getState()?.review, null);
  let releaseRegister;
  const secondCalls = [];
  const secondApi = { ...api, async review() { return { kind: "reviewed", draft: normalized, contentHash: "hash",
    reviewToken: "token", expiresAt: "later", stateChanged: false }; },
    async register(token, sent, reviewToken, key) {
      secondCalls.push({ token, sent, reviewToken, key });
      if (secondCalls.length === 1) return new Promise(resolve => { releaseRegister = resolve; });
      return { ...stored, replayed: true };
    } };
  const second = new LearningListController(secondApi, () => "pending-key");
  second.selectStudent({ studentId: "student-a", bindingToken: "binding-a" });
  second.setDraft(draft); await second.review();
  const pendingRegistration = second.register();
  second.selectStudent({ studentId: "student-b", bindingToken: "binding-b" });
  releaseRegister(stored); await pendingRegistration;
  assert.equal(second.getState().registered, null);
  second.selectStudent({ studentId: "student-a", bindingToken: "binding-a" });
  assert.equal(second.getState().attempt.idempotencyKey, "pending-key");
  await second.register();
  assert.deepEqual(secondCalls[0], secondCalls[1]);
  assert.equal(second.getState().registered.replayed, true);
  console.log("목록 검토 수정·오류 위치·응답 유실 동일 키·재검토·학생 전환 격리 통과");
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
