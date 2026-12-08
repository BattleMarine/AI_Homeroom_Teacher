import { strict as assert } from "node:assert";
import { LearningListController } from "./controller.ts";
import { LearningListError, validDuplicates } from "./api.ts";
import { addRow, updateRow, removeRow, metadataOnlyDraft, draftAccess, issuesByField } from "./draft.ts";

async function main() {
  const details = { providerId: null, providerName: null, externalId: null };
  const duplicates = { status: "unidentified", matches: [], confirmation: null };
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
      return { kind: "reviewed", draft: normalized, metadataHash: "hash", reviewToken: `review-${reviews}`, expiresAt: "later", stateChanged: false, duplicates };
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
  const privateLink = "https://example.invalid/private?signature=fixture";
  controller.setDraft({ ...draft, source: { url: privateLink } }); await controller.review();
  assert.equal(reviews, 0); assert.equal(controller.getState().draft.source.url, privateLink);
  assert.equal(controller.getState().issues[0].field, "source.url"); assert.ok(!controller.getState().error.includes(privateLink));
  controller.setDraft({ ...draft, items: [{ ...draft.items[0], source: { url: privateLink } }] }); await controller.review();
  assert.equal(reviews, 0); assert.equal(controller.getState().issues[0].rowIndex, 0);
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
  late({ kind: "reviewed", draft: normalized, metadataHash: "late", reviewToken: "late", expiresAt: "later", stateChanged: false, duplicates });
  await pending; assert.equal(controller.getState()?.review, null);
  controller.selectStudent({ studentId: "student-a", bindingToken: "binding-a" });
  assert.equal(controller.getState()?.review, null);
  let releaseRegister;
  const secondCalls = [];
  const secondApi = { ...api, async review() { return { kind: "reviewed", draft: normalized, metadataHash: "hash",
    reviewToken: "token", expiresAt: "later", stateChanged: false, duplicates }; },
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
  const match = { sourceId: "source", versionId: "version", title: "기존 목록", matchedBy: { course: true, items: [] } };
  const initialDup = { status: "checked", matches: [match], confirmation: "confirm-a" };
  const changedDup = { status: "checked", matches: [match], confirmation: "confirm-b" };
  assert.equal(validDuplicates({ status: "checked", matches: [], confirmation: null }), true);
  assert.equal(validDuplicates({ status: "unidentified", matches: [], confirmation: null }), true);
  assert.equal(validDuplicates({ status: "unidentified", matches: [match], confirmation: "confirm-a" }), true);
  assert.equal(validDuplicates({ status: "unidentified", matches: [match], confirmation: null }), false);
  const duplicateCalls = [];
  const duplicateApi = { ...api,
    async review() { return { kind: "reviewed", draft: normalized, metadataHash: "hash", reviewToken: "review", expiresAt: "later", stateChanged: false, duplicates: initialDup }; },
    async register(token, sent, reviewToken, key, _signal, confirmation) { duplicateCalls.push({ token, sent, key, confirmation });
      if (duplicateCalls.length === 1) throw new Error("응답 유실");
      if (duplicateCalls.length === 2) throw new LearningListError(409, "SOURCE_DUPLICATE_CONFIRMATION_REQUIRED", "기존 목록을 확인해주세요.", [], changedDup);
      return { ...stored, replayed: false }; } };
  const duplicate = new LearningListController(duplicateApi, () => "duplicate-key");
  duplicate.selectStudent({ studentId: "student-a", bindingToken: "binding-a" }); duplicate.setDraft(draft); await duplicate.review();
  await duplicate.register(); assert.equal(duplicateCalls.length, 0);
  assert.equal(duplicate.confirmDuplicate(), true); await duplicate.register();
  assert.equal(duplicate.getState().attempt.duplicateConfirmation, "confirm-a");
  assert.equal(duplicate.confirmDuplicate(), false); assert.equal(duplicate.cancelReview(), false);
  await duplicate.register(); assert.equal(duplicate.getState().needsDuplicateReconfirmation, true);
  assert.equal(duplicate.getState().attempt.duplicateConfirmation, "confirm-a");
  assert.equal(duplicate.confirmDuplicate(), true); await duplicate.register();
  assert.equal(duplicateCalls.length, 3); assert.equal(duplicateCalls[0].key, duplicateCalls[2].key);
  assert.deepEqual(duplicateCalls[0].sent, duplicateCalls[2].sent);
  assert.equal(duplicateCalls[0].confirmation, "confirm-a"); assert.equal(duplicateCalls[1].confirmation, "confirm-a");
  assert.equal(duplicateCalls[2].confirmation, "confirm-b");
  const mocaProvider = { ...details, providerId: "ajou-moca", providerName: "아주 MOCA" };
  const mocaDraft = { ...normalized, source: mocaProvider };
  const prior = { ...stored.source, source: mocaProvider };
  const composition = { ...match, matchedBy: { course: false, items: [], sameComposition: true }, startPointsDiffer: true };
  assert.equal(validDuplicates({ ...initialDup, matches: [{ ...match, hidden: true }] }), false);
  assert.equal(validDuplicates({ ...initialDup, matches: [{ ...composition, hidden: true }] }), true);
  let hidden = true, restoreCalls = 0, registerCalls = 0, releaseRestore;
  const restoreApi = { ...api,
    async review() { return { kind: "reviewed", draft: mocaDraft, metadataHash: "moca-hash", reviewToken: hidden ? "hidden" : "visible",
      stateChanged: false, duplicates: { ...initialDup, matches: [hidden ? { ...composition, hidden: true } : composition],
        confirmation: hidden ? "confirm-hidden" : "confirm-visible" } }; },
    async restore(token, reviewToken, sent, sourceId, versionId) {
      assert.deepEqual({ token, reviewToken, sent, sourceId, versionId },
        { token: "binding-a", reviewToken: "hidden", sent: mocaDraft, sourceId: prior.sourceId, versionId: prior.versionId });
      restoreCalls++;
      if (restoreCalls === 2) await new Promise(resolve => { releaseRestore = resolve; });
      hidden = false;
      return { restored: true };
    },
    async query() { return { sources: hidden ? [] : [prior] }; },
    async queryVersion(_token, sourceId, versionId) {
      assert.deepEqual([sourceId, versionId], [prior.sourceId, prior.versionId]);
      return { source: prior };
    },
    async register(_token, _sent, reviewToken, _key, _signal, confirmation) {
      registerCalls++;
      assert.deepEqual([reviewToken, confirmation], ["visible", "confirm-visible"]);
      return stored;
    },
  };
  const restore = new LearningListController(restoreApi, () => "separate-key");
  restore.selectStudent({ studentId: "student-a", bindingToken: "binding-a" });
  restore.setDraft(mocaDraft); await restore.review();
  assert.equal(restoreCalls, 0);
  assert.equal(await restore.restoreDuplicate(prior.sourceId, "other-version"), null);
  assert.deepEqual(await restore.restoreDuplicate(prior.sourceId, prior.versionId), { source: prior, sources: [prior] });
  assert.equal(restore.getState().review.reviewToken, "visible");
  await restore.register(); assert.equal(registerCalls, 0);
  assert.equal(restore.confirmDuplicate(), true); await restore.register(); assert.equal(registerCalls, 1);
  hidden = true; restore.setDraft(mocaDraft); await restore.review();
  const pendingRestore = restore.restoreDuplicate(prior.sourceId, prior.versionId);
  restore.selectStudent({ studentId: "student-b", bindingToken: "binding-b" });
  releaseRestore(); assert.equal(await pendingRestore, null); assert.equal(restore.getState().restored, null);
  restore.selectStudent({ studentId: "student-a", bindingToken: "binding-a" });
  assert.equal(restore.getState().review, null); assert.equal(restore.getState().restored, null);
  const originalWithLinks = { ...draft, source: { providerId: "provider", url: privateLink },
    items: [{ ...draft.items[0], source: { externalId: "item-id", url: privateLink } }] };
  const stripped = metadataOnlyDraft(originalWithLinks);
  assert.equal(draftAccess({ source: { url: "  " }, items: [{ source: { url: " " } }] }), undefined);
  assert.equal("url" in stripped.source, false); assert.equal("url" in stripped.items[0].source, false);
  assert.equal(originalWithLinks.source.url, privateLink); assert.equal(stripped.items[0].durationSeconds, 120);
  const metadataReviews = [], metadataWrites = [];
  const metadataApi = { ...api,
    async review(_token, sent) { metadataReviews.push(structuredClone(sent)); return { kind: "reviewed", draft: normalized,
      metadataHash: "metadata-hash", reviewToken: `review-${metadataReviews.length}`, expiresAt: "later", stateChanged: false, duplicates }; },
    async register(_token, sent, _reviewToken, key) { metadataWrites.push({ sent: structuredClone(sent), key });
      if (metadataWrites.length === 1) throw new Error("응답 유실"); return { ...stored, replayed: true }; } };
  const metadata = new LearningListController(metadataApi, () => "metadata-key");
  metadata.selectStudent({ studentId: "student-a", bindingToken: "binding-a" }); metadata.setDraft(originalWithLinks);
  await metadata.review(); assert.equal(metadataReviews.length, 0);
  await metadata.review({ metadataOnly: true }); assert.deepEqual(metadataReviews[0], stripped);
  assert.equal(metadata.getState().draft.source.url, privateLink); assert.equal(metadata.getState().metadataOnlyReview, true);
  await metadata.register(); assert.deepEqual(metadataWrites[0].sent, stripped);
  const savedAttempt = metadata.getState().attempt; await metadata.review({ metadataOnly: true });
  assert.deepEqual(metadata.getState().attempt, savedAttempt); assert.equal(metadataReviews.length, 1);
  await metadata.review(); await metadata.register(); assert.deepEqual(metadataWrites[1], metadataWrites[0]);
  const publicLink = "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123";
  const publicItem = "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S456";
  const withPublicLinks = { ...draft, title: "1. Introduction", source: { url: publicLink },
    items: [{ ...draft.items[0], source: { url: publicItem } }] };
  const capturedReviews = [], capturedWrites = [];
  const splitApi = { ...api,
    async review(_token, sent, _signal, metadataOnly, access) { capturedReviews.push({ sent: structuredClone(sent), metadataOnly, access: structuredClone(access) });
      return { kind: "reviewed", draft: normalized, metadataHash: "metadata-hash", reviewToken: "token", stateChanged: false, duplicates }; },
    async register(_token, sent, _review, key, _signal, confirmation, metadataOnly, access) {
      capturedWrites.push({ sent: structuredClone(sent), key, confirmation, metadataOnly, access: structuredClone(access) });
      if (capturedWrites.length === 1) throw new Error("응답 유실"); return { ...stored, replayed: true }; } };
  const split = new LearningListController(splitApi, () => "split-key");
  split.selectStudent({ studentId: "student-a", bindingToken: "binding-a" }); split.setDraft(withPublicLinks); await split.review();
  assert.equal(capturedReviews[0].metadataOnly, true); assert.equal(capturedReviews[0].sent.title, "1. Introduction");
  assert.equal("url" in capturedReviews[0].sent.source, false); assert.equal("url" in capturedReviews[0].sent.items[0].source, false);
  assert.deepEqual(capturedReviews[0].access, { sourceUrl: publicLink, items: [{ sequence: 4, url: publicItem }] });
  assert.equal(split.getState().draft.source.url, publicLink); await split.register();
  split.selectStudent({ studentId: "student-b", bindingToken: "binding-b" });
  split.selectStudent({ studentId: "student-a", bindingToken: "binding-a" }); await split.review(); await split.register();
  assert.deepEqual(capturedReviews[1], capturedReviews[0]); assert.deepEqual(capturedWrites[1], capturedWrites[0]);
  assert.deepEqual(capturedWrites[0].access, capturedReviews[0].access); assert.equal(capturedWrites[0].metadataOnly, true);
  // 이미 고정된 구형 요청은 새 계약으로 바꾸지 않는다.
  const legacy = new LearningListController(splitApi, () => "unused-key");
  legacy.selectStudent({ studentId: "student-a", bindingToken: "binding-a" });
  legacy.states.get("student-a").attempt = { draft: structuredClone(withPublicLinks), idempotencyKey: "legacy-key", metadataOnly: false };
  await legacy.review(); await legacy.register();
  assert.deepEqual(capturedReviews.at(-1).sent, withPublicLinks); assert.equal(capturedReviews.at(-1).metadataOnly, false);
  assert.equal(capturedReviews.at(-1).access, undefined); assert.deepEqual(capturedWrites.at(-1).sent, withPublicLinks);
  assert.equal(capturedWrites.at(-1).key, "legacy-key"); assert.equal(capturedWrites.at(-1).metadataOnly, false); assert.equal(capturedWrites.at(-1).access, undefined);
  const blockedLegacy = new LearningListController({ ...splitApi, async register() {
    throw new LearningListError(422, "ACCESS_SEPARATION_REQUIRED", "구형 입력 거부");
  } });
  blockedLegacy.selectStudent({ studentId: "student-a", bindingToken: "binding-a" });
  const originalAttempt = { draft: structuredClone(withPublicLinks), idempotencyKey: "legacy-key", metadataOnly: false };
  blockedLegacy.states.get("student-a").attempt = structuredClone(originalAttempt);
  await blockedLegacy.review(); await blockedLegacy.register();
  assert.deepEqual(blockedLegacy.getState().attempt, originalAttempt); assert.match(blockedLegacy.getState().error, /등록 목록을 직접 조회/);
  for (const failure of [new Error("검토 응답 유실"), new LearningListError(422, "ACCESS_SEPARATION_REQUIRED", "구형 검토 거절")]) {
    let reviewCount = 0; const retryWrites = [];
    const retryApi = { ...api,
      async review() { reviewCount++; if (reviewCount === 2) throw failure;
        return { kind: "reviewed", draft: normalized, metadataHash: "hash", reviewToken: `token-${reviewCount}`, stateChanged: false, duplicates }; },
      async register(_token, sent, token, key, _signal, _confirmation, metadataOnly, access) {
        retryWrites.push({ sent: structuredClone(sent), token, key, metadataOnly, access: structuredClone(access) });
        if (retryWrites.length === 1) throw new Error("등록 응답 유실"); return { ...stored, replayed: true }; } };
    const retry = new LearningListController(retryApi, () => "frozen-key");
    retry.selectStudent({ studentId: "student-a", bindingToken: "binding-a" }); retry.setDraft(withPublicLinks);
    await retry.review(); await retry.register();
    const savedReview = retry.getState().review, savedInput = retry.getState().reviewInput, savedAccess = retry.getState().reviewAccess, savedAttempt = retry.getState().attempt;
    await retry.review();
    assert.deepEqual(retry.getState().review, savedReview); assert.deepEqual(retry.getState().reviewInput, savedInput);
    assert.deepEqual(retry.getState().reviewAccess, savedAccess); assert.deepEqual(retry.getState().attempt, savedAttempt);
    await retry.register(); assert.deepEqual(retryWrites[1], retryWrites[0]);
  }
  let legacyRetry;
  const legacyPreserved = new LearningListController({ ...api,
    async review() { throw new LearningListError(422, "ACCESS_SEPARATION_REQUIRED", "구형 검토 거절"); },
    async register(_binding, sent, token, key, _signal, _confirmation, metadataOnly, access) {
      legacyRetry = { sent: structuredClone(sent), token, key, metadataOnly, access }; return { ...stored, replayed: true }; } });
  legacyPreserved.selectStudent({ studentId: "student-a", bindingToken: "binding-a" });
  const legacyState = legacyPreserved.states.get("student-a");
  legacyState.attempt = structuredClone(originalAttempt); legacyState.reviewInput = structuredClone(withPublicLinks);
  legacyState.review = { kind: "reviewed", draft: normalized, metadataHash: "hash", reviewToken: "legacy-token", stateChanged: false, duplicates };
  await legacyPreserved.review(); assert.match(legacyPreserved.getState().error, /등록 목록을 직접 조회/);
  await legacyPreserved.register(); assert.deepEqual(legacyRetry, { sent: withPublicLinks, token: "legacy-token", key: "legacy-key", metadataOnly: false, access: undefined });
  let replacingReviews = 0; const replacedWrites = [];
  const replacing = new LearningListController({ ...api,
    async review() { replacingReviews++; return { kind: "reviewed", draft: normalized, metadataHash: "hash", reviewToken: `new-${replacingReviews}`, stateChanged: false, duplicates }; },
    async register(_token, sent, token, key, _signal, _confirmation, metadataOnly, access) {
      replacedWrites.push({ sent: structuredClone(sent), token, key, metadataOnly, access: structuredClone(access) });
      if (replacedWrites.length === 1) throw new Error("등록 응답 유실"); return { ...stored, replayed: true }; } }, () => "frozen-key");
  replacing.selectStudent({ studentId: "student-a", bindingToken: "binding-a" }); replacing.setDraft(withPublicLinks);
  await replacing.review(); await replacing.register(); await replacing.review(); await replacing.register();
  assert.equal(replacedWrites[0].token, "new-1"); assert.equal(replacedWrites[1].token, "new-2");
  assert.deepEqual({ ...replacedWrites[0], token: null }, { ...replacedWrites[1], token: null });
  console.log("목록 검토 수정·오류 위치·응답 유실 동일 키·재검토·학생 전환 격리 통과");
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
