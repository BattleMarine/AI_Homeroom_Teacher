// 격리 Chrome에 확장을 설치하고 MOCA 문서와 HTTP 계약만 합성 입력으로 제공한다.
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);

const moca = "https://moca.ajou.ac.kr";
const lessonPath = "/member/rl/module/info/view.do";
const externalPage = "https://example.invalid/lecture";
const launcher = "#ai-homeroom-pocket-launcher";
const host = "iframe#ai-homeroom-pocket-host";
const studentId = "pocket-fixture-student";
const otherStudentId = "pocket-fixture-other-student";
const fixtureError = "합성 계획 조회 오류";
const userListTitle = "사용자가 입력한 합성 목록";
const duplicateTitle = "다른 이름의 동일한 선택 강의";
const subjectCode = "MOCA";
const lessonTitle = "선택할 합성 MOCA 첫 강의";
const secondLessonTitle = "선택할 합성 MOCA 다음 강의";
const requestLine = "등록한 목록으로 오늘 계획을 제안해줘.";
const requestFollowup = "첫 번째 학습을 먼저 보여줘.";
const requestText = requestLine + "\n" + requestFollowup;
const assistantAnswer = "등록한 목록으로 오늘 10분 계획을 제안했어요.\n"
  + "지금은 학생이 확인할 수 있도록 계획의 영향 범위를 설명하고 있어요.\n".repeat(28);
const fixtureChatError = "가상 응답 오류. 다시 전송할 수 있습니다.";
const unsent = "아직 보내지 않은 합성 질문";
const date = "2026-12-08";
const metadata = { providerId: null, providerName: null, externalId: null };
const mocaMetadata = { providerId: "ajou-moca", providerName: "아주 MOCA", externalId: null };
const duplicateConfirmation = { active: "a".repeat(64), hidden: "b".repeat(64) };
const cookieMarker = "MOCA_BROWSER_PRIVATE_FIXTURE";
const outlineMarkers = ["미선택 합성 MOCA 원본 제목", "MOCA-ONLY-progress-8675309",
  "https://moca.ajou.ac.kr/fixture-original-link", "MOCA_ONLY_HTML_DATA", cookieMarker, "UNSELECTED_ROW_ID_27013"];
const startPoint = { mode: "from-start", positionSeconds: 0 };
const selectedDraftItems = [{ title: lessonTitle, sequence: 1, durationSeconds: 240, startPoint },
  { title: secondLessonTitle, sequence: 2, durationSeconds: 360, startPoint }];
const resumedDraftItems = selectedDraftItems.map((row, index) => ({ ...row, startPoint: { mode: "resume", positionSeconds: [41, 119][index] } }));

const lecture = `<!doctype html><html lang="ko"><meta charset="utf-8"><title>격리 가상 MOCA 모듈</title>
<style>body{margin:0}video{display:block;width:100%;height:55vh;background:#172b3b}</style>
<video controls aria-label="가상 영상"></video><button type="button">가상 영상 설정</button>
<section data-raw-marker="${outlineMarkers[3]}"><h2>목차 3</h2>
<article><h3><a href="${outlineMarkers[2]}?fixture=1">${lessonTitle}</a></h3><p>4분 00초</p><p>진도율 17% ${outlineMarkers[1]}</p></article>
<article data-row-key="${outlineMarkers[5]}"><h3><a href="${outlineMarkers[2]}?fixture=2">${outlineMarkers[0]}</a></h3><p>24분 17초</p><p>진도율 25%</p></article>
<article><h3><a href="${outlineMarkers[2]}?fixture=3">${secondLessonTitle}</a></h3><p>6분 00초</p><p>진도율 33%</p></article></section></html>`;

const userDraft = { title: userListTitle, subjectCode, source: mocaMetadata, orderConfirmed: true,
  items: selectedDraftItems.map(row => ({ ...row, source: metadata })) };
const duplicateDraft = { ...userDraft, title: duplicateTitle, items: resumedDraftItems.map(row => ({ ...row, source: metadata })) };
const registeredSource = { kind: "user", ownerStudentId: studentId, sourceId: "pocket-user-source", versionId: "pocket-user-version",
  versionNumber: 1, title: userListTitle, subjectCode, source: mocaMetadata,
  items: userDraft.items.map((row, index) => ({ ...row, itemId: "pocket-user-item-" + (index + 1) })) };
const separatelyRegistered = { ...registeredSource, ...duplicateDraft, sourceId: "pocket-separate-source", versionId: "pocket-separate-version",
  items: duplicateDraft.items.map((row, index) => ({ ...row, itemId: "pocket-separate-item-" + (index + 1) })) };
const selectedSource = { kind: "user", sourceId: registeredSource.sourceId, versionId: registeredSource.versionId };
const nextVersion = { ...registeredSource, versionId: "pocket-user-version-2", versionNumber: 2 };
const nextSelection = { ...selectedSource, versionId: nextVersion.versionId };
const unchanged = { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, sourceHash: "a".repeat(64) };
const items = registeredSource.items.map((row, index) => ({ itemKey: "fixture-item-" + (index + 1),
  courseId: registeredSource.sourceId, lessonId: row.itemId, subjectCode, durationSeconds: row.durationSeconds, startPoint: row.startPoint,
  reference: { ...selectedSource, itemId: row.itemId } }));
const assignments = items.map((item, index) => ({ itemKey: item.itemKey, segmentKey: "fixture-today-" + (index + 1),
  date, order: index, durationSeconds: item.durationSeconds, startOffsetSeconds: 0, endOffsetSeconds: item.durationSeconds,
  remainingSeconds: item.durationSeconds, lessonTitle: registeredSource.items[index].title, courseTitle: userListTitle }));
const day = { date, totalSeconds: 600, spentSeconds: 0, remainingSeconds: 600, scheduledSeconds: 600, remainingScheduledSeconds: 600 };
const candidate = { format: "sources-v1", items, assignments, sourceSnapshots: [registeredSource], catalogSnapshot: [],
  normalizedDays: [{ date, capacitySeconds: 600 }], conditions: { startDate: date, deadlineDate: date, availableSecondsPerDay: 600, dateOverrides: [] } };
const snapshot = { plan: { studentId },
  basis: { ...unchanged, planId: "fixture-plan", currentVersionId: "fixture-plan-version", planRevision: 1 },
  version: { versionNumber: 1, candidate }, learningView: { todayDate: date,
    items: items.map((item, index) => ({ ...item, lessonTitle: registeredSource.items[index].title, courseTitle: userListTitle,
      positionSeconds: 0, remainingSeconds: item.durationSeconds, completed: false, metadataMissing: false })),
    assignments, days: [day], today: { ...day, inPlanPeriod: true, assignments } } };

async function until(check, description) {
  for (let tries = 0; tries < 140; tries++) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw new Error("확인 시간 초과: " + description);
}

async function readNativeNavigation(cdp, targetId, checkComposer) {
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: false });
  let sequence = 0;
  async function read(expression) {
    const id = ++sequence;
    return new Promise((accept, reject) => {
      function done(error, value) {
        clearTimeout(timeout);
        cdp.off("Target.receivedMessageFromTarget", received);
        if (error) reject(error);
        else accept(value);
      }
      function received(packet) {
        if (packet.sessionId !== sessionId) return;
        const response = JSON.parse(packet.message);
        if (response.id !== id) return;
        done(response.error && Error(response.error.message), response.result?.result?.value);
      }
      const timeout = setTimeout(() => done(Error("네이티브 화면 응답 시간 초과")), 5000);
      cdp.on("Target.receivedMessageFromTarget", received);
      cdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true } }) })
        .catch(error => done(error));
    });
  }
  try {
    const nav = await until(() => read("(() => { const nav=document.querySelector('nav[aria-label=\"담임 화면\"]');"
      + "return nav && {tabs:[...nav.querySelectorAll('button')].map(button=>button.getAttribute('aria-label')),text:document.body.innerText}; })()"),
      "MOCA 네이티브 사이드패널의 새 내비게이션");
    if (!checkComposer) return nav;
    await read("document.querySelector('nav button[aria-label=\"담임 채팅\"]').click()");
    const composer = await until(() => read("(() => { const field=document.querySelector('#msg'); const scroll=document.querySelector('.chat-scroll');"
      + "if(!field || !scroll || field.disabled) return null;"
      + "const newChat=[...document.querySelectorAll('#chat button')].find(button=>button.textContent.trim()==='새 대화');"
      + "if(field.value){ if(newChat && !newChat.disabled) newChat.click(); return null; }"
      + "return {gap:innerHeight-field.closest('form').getBoundingClientRect().bottom,inputOutsideScroll:!scroll.contains(field),empty:document.querySelector('#log')?.children.length===0}; })()"),
      "MOCA 네이티브 빈 채팅의 하단 입력창");
    assert.ok(composer.empty && composer.inputOutsideScroll && composer.gap >= -1 && composer.gap <= 85);
    return { ...nav, composer };
  } finally {
    await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

function fixtureApi() {
  const calls = [];
  const unexpected = [];
  const tokens = [];
  let currentError = true;
  let reviewedInput;
  let savedSource = false;
  let separatelySaved = false;
  let hiddenSource = false;
  let failRemoval = true;
  let proposal = false;
  let activePlan = null;
  let publishedSource = registeredSource;
  let otherStudentToken;
  const heldChat = [];
  const heldSelection = [];
  const heldReplies = new Set();
  const consultationReplies = [];
  const consultations = new Map();
  function holdReply(queue, status) {
    let release;
    const wait = new Promise(done => { release = done; });
    const response = { status, wait, release };
    queue.push(response);
    heldReplies.add(response);
    return release;
  }

  async function serve(request, response) {
    const route = new URL(request.url, "http://127.0.0.1").pathname;
    const reply = (value, status = 200) => response.writeHead(status, {
      "Content-Type": "application/json", "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    }).end(JSON.stringify(value));
    try {
      if (request.method === "OPTIONS") return reply({});
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const wire = Buffer.concat(chunks).toString("utf8");
      const body = wire ? JSON.parse(wire) : null;
      calls.push({ path: route, method: request.method, body });
      const received = JSON.stringify(request.headers) + wire + request.url;
      for (const marker of outlineMarkers) assert.ok(!received.includes(marker) && !received.includes(encodeURIComponent(marker)), "MOCA 원문이 API에 전달되었습니다.");
      if (route === "/api/health") return reply({ status: "ok", service: "ai-homeroom-api" });
      if (route === "/api/llm-chat/students") return reply({ students: [{ studentId }, { studentId: otherStudentId }] });
      if (route === "/api/llm-chat/bind") {
        assert.ok([studentId, otherStudentId].includes(body?.studentId));
        const token = "fixture-binding-" + (tokens.length + 1);
        tokens.push(token);
        if (body.studentId === otherStudentId) otherStudentToken = token;
        return reply({ studentId: body.studentId, bindingToken: token });
      }
      assert.ok(tokens.includes(body?.bindingToken), "가상 학생 결속이 필요합니다.");
      if (route === "/api/source-learning-plans/current") {
        assert.deepEqual(body, { bindingToken: body.bindingToken });
        if (currentError) return reply({ code: "INTERNAL_ERROR", message: fixtureError }, 500);
        return activePlan && body.bindingToken !== otherStudentToken ? reply(activePlan) : reply({ code: "LEARNING_PLAN_NOT_FOUND", message: "계획 없음" }, 404);
      }
      if (route === "/api/learning-source-reviews") {
        assert.equal(body.metadataOnly, true);
        assert.equal(Object.hasOwn(body, "access"), false);
        const duplicate = body.draft.title === duplicateTitle;
        assert.equal(savedSource, duplicate);
        assert.deepEqual(activePlan, duplicate ? snapshot : null);
        assert.deepEqual(body.draft, { title: duplicate ? duplicateTitle : userListTitle, subjectCode, orderConfirmed: true,
          source: mocaMetadata, items: duplicate ? resumedDraftItems : selectedDraftItems });
        reviewedInput = body.draft;
        const matches = duplicate ? [{ sourceId: registeredSource.sourceId, versionId: registeredSource.versionId, title: userListTitle,
          matchedBy: { course: false, items: [], sameComposition: true }, ...(hiddenSource && { hidden: true }), startPointsDiffer: true }] : [];
        return reply({ kind: "reviewed", snapshotSchema: "metadata-v1", draft: duplicate ? duplicateDraft : userDraft,
          metadataHash: "fixture-hash", reviewToken: duplicate ? "fixture-duplicate-review" : "fixture-review", stateChanged: false,
          duplicates: { status: "unidentified", matches, confirmation: duplicate ? duplicateConfirmation[hiddenSource ? "hidden" : "active"] : null } });
      }
      if (route === "/api/learning-source-reviews/restore") {
        assert.equal(hiddenSource, true);
        assert.deepEqual(activePlan, snapshot);
        assert.deepEqual(body, { bindingToken: body.bindingToken, reviewToken: "fixture-duplicate-review", draft: duplicateDraft,
          sourceId: registeredSource.sourceId, versionId: registeredSource.versionId });
        hiddenSource = false;
        return reply({ restored: true });
      }
      if (route === "/api/learning-sources") {
        if (body.draft.title === duplicateTitle) {
          assert.equal(savedSource, true);
          assert.equal(separatelySaved, false);
          assert.deepEqual(activePlan, snapshot);
          assert.deepEqual(body, { bindingToken: body.bindingToken, draft: reviewedInput, reviewToken: "fixture-duplicate-review",
            idempotencyKey: body.idempotencyKey, metadataOnly: true, duplicateConfirmation: duplicateConfirmation[hiddenSource ? "hidden" : "active"] });
          assert.ok(typeof body.idempotencyKey === "string" && body.idempotencyKey);
          separatelySaved = true;
          return reply({ kind: "registered", source: separatelyRegistered, replayed: false, planChanged: false }, 201);
        }
        assert.equal(savedSource, false);
        assert.equal(activePlan, null);
        assert.equal(body.reviewToken, "fixture-review");
        assert.equal(body.metadataOnly, true);
        assert.equal(Object.hasOwn(body, "access"), false);
        assert.deepEqual(body.draft, reviewedInput);
        assert.ok(typeof body.idempotencyKey === "string" && body.idempotencyKey);
        savedSource = true;
        return reply({ kind: "registered", source: registeredSource, replayed: false, planChanged: false });
      }
      if (route === "/api/learning-sources/query") {
        assert.deepEqual(body, { bindingToken: body.bindingToken });
        return reply({ sources: [
          ...(savedSource && !hiddenSource ? [publishedSource] : []), ...(separatelySaved ? [separatelyRegistered] : []),
        ] });
      }
      if (route === "/api/learning-sources/pocket-user-source/hide") {
        assert.equal(savedSource, true);
        assert.deepEqual(body, { bindingToken: body.bindingToken });
        hiddenSource = true;
        return reply({ hidden: true });
      }
      if (route === "/api/learning-sources/pocket-user-source/versions/pocket-user-version/query") {
        assert.equal(savedSource, true);
        assert.deepEqual(body, { bindingToken: body.bindingToken });
        if (hiddenSource) return reply({ code: "NOT_FOUND", message: "숨긴 목록" }, 404);
        return reply({ source: registeredSource });
      }
      if (route === "/api/learning-sources/pocket-user-source/versions/pocket-user-version-2/query") {
        assert.equal(publishedSource, nextVersion);
        assert.deepEqual(body, { bindingToken: body.bindingToken });
        return reply({ source: nextVersion });
      }
      if (route === "/api/learning-sources/pocket-user-source/versions/pocket-user-version/access/query") {
        return reply({ access: { sourceUrl: null, items: items.map(item => ({ itemId: item.reference.itemId, url: null })) } });
      }
      if (route === "/api/source-learning-plans/messages") {
        if (consultationReplies.length) {
          const { expectedMessages, expectedConsultation, message, consultation, otherStudent, expired, studyFacts, todayTimePresentation, toolResults = [] } = consultationReplies.shift();
          assert.deepEqual(activePlan, snapshot);
          assert.equal(body.bindingToken === otherStudentToken, otherStudent === true);
          assert.deepEqual(body.messages, expectedMessages);
          if (expectedConsultation) {
            assert.deepEqual(body.consultation.selection, expectedConsultation.selection);
            assert.match(body.consultation.id, /^[0-9a-f-]{36}$/);
            assert.equal(body.consultation.revision, consultations.get(body.consultation.id)?.revision ?? 0);
          } else assert.equal(body.consultation, undefined);
          if (expired) return reply({ code: "CONSULTATION_EXPIRED", message: "가상 상담 만료" }, 409);
          let current;
          if (consultation) {
            const previous = consultations.get(body.consultation.id);
            current = { id: body.consultation.id, revision: body.consultation.revision + 1, conditions: consultation.adopted ?? previous?.conditions ?? {},
              displayed: consultation.displayed ?? (consultation.estimate ? [{ estimate: consultation.estimate }] : previous?.displayed ?? []),
              question: consultation.question, dateBasis: consultation.dateBasis, confirmation: consultation.confirmation, comparison: consultation.comparison };
            consultations.set(current.id, current);
          }
          return reply({ message: { role: "assistant", content: message }, ...(current && { consultation: current }), ...(studyFacts && { studyFacts }), ...(todayTimePresentation !== undefined && { todayTimePresentation }),
            proposalCards: [], toolResults, sourceDraftCards: [], stateChanged: false });
        }
        assert.equal(savedSource, true);
        assert.equal(activePlan, null);
        assert.equal(proposal, false);
        assert.equal(Object.hasOwn(body, "draftContext"), false);
        assert.deepEqual(body.messages, [{ role: "user", content: requestText }]);
        assert.deepEqual(body.consultation.selection, selectedSource);
        assert.match(body.consultation.id, /^[0-9a-f-]{36}$/);
        const held = heldChat.shift();
        assert.ok(held, "명시 전송당 대기 중인 합성 응답은 하나여야 합니다.");
        await held.wait;
        heldReplies.delete(held);
        if (held.status !== 200) return reply({ code: "FIXTURE_CHAT_FAILURE", message: fixtureChatError }, held.status);
        proposal = true;
        const current = { id: body.consultation.id, revision: body.consultation.revision + 1, conditions: {}, displayed: [] };
        consultations.set(current.id, current);
        return reply({ message: { role: "assistant", content: assistantAnswer }, consultation: current,
          proposalCards: [{ kind: "proposed", proposal: { proposalId: "fixture-proposal", studentId, expectedBasis: unchanged },
            candidate, diff: { affectedDates: [date], addedSourceIds: [registeredSource.sourceId] }, warnings: [] }],
          toolResults: [], sourceDraftCards: [], stateChanged: false });
      }
      if (route === "/api/source-learning-plans/consultations/resume") {
        const saved = consultations.get(body.id);
        if (!saved) return reply({ code: "CONSULTATION_NOT_FOUND", message: "상담 없음" }, 404);
        return reply({ consultation: saved });
      }
      if (route === "/api/source-learning-plans/consultations/answer") {
        const previous = consultations.get(body.id);
        assert.notEqual(body.bindingToken, otherStudentToken);
        assert.deepEqual(body.selection, selectedSource);
        assert.equal(body.revision, previous.revision);
        assert.equal(body.questionId, previous.confirmation.id);
        assert.deepEqual(body.answer, { kind: "accept", date: "2026-12-23" });
        assert.deepEqual(activePlan, snapshot);
        const current = { ...previous, revision: previous.revision + 1, question: undefined, confirmation: undefined,
          conditions: { ...previous.conditions, deadlineDate: "2026-12-23" }, dateBasis: { baseDate: date, days: 15, mode: "after", deadlineDate: "2026-12-23" } };
        consultations.set(current.id, current);
        return reply({ message: { role: "assistant", content: "12월 23일까지를 목표로 초안을 이어갈게요." }, consultation: current,
          proposalCards: [], toolResults: [], sourceDraftCards: [], stateChanged: false });
      }
      if (route === "/api/source-learning-plans/consultations/select-option") {
        const previous = consultations.get(body.id);
        assert.deepEqual(Object.keys(body).sort(), ["bindingToken", "comparisonId", "id", "optionId", "revision", "selection"]);
        assert.notEqual(body.bindingToken, otherStudentToken);
        assert.deepEqual(body.selection, nextSelection);
        assert.ok(previous?.comparison);
        assert.deepEqual(activePlan, snapshot);
        const held = heldSelection.shift();
        if (held) { await held.wait; heldReplies.delete(held); }
        if (body.revision !== previous.revision || body.comparisonId !== previous.comparison.id)
          return reply({ code: "CONSULTATION_COMPARISON_STALE", message: "이전 비교" }, 409);
        const picked = previous.displayed.find(option => option.optionId === body.optionId);
        assert.ok(picked && previous.comparison.selectedOptionId !== picked.optionId);
        const current = { ...previous, revision: previous.revision + 1, conditions: picked.estimate.conditions,
          comparison: { ...previous.comparison, selectedOptionId: picked.optionId } };
        consultations.set(current.id, current);
        return reply({ consultation: current, stateChanged: false });
      }
      if (route === "/api/source-learning-plans/proposals/fixture-proposal/confirm") {
        assert.ok(proposal);
        assert.equal(activePlan, null);
        assert.deepEqual(body, { bindingToken: body.bindingToken, expectedBasis: unchanged });
        activePlan = snapshot;
        return reply({ replayed: false });
      }
      if (route === "/api/source-learning-plans/proposals/remove-source") {
        assert.deepEqual(activePlan, snapshot);
        assert.deepEqual(body, { bindingToken: body.bindingToken, expectedBasis: snapshot.basis, selection: selectedSource });
        if (failRemoval) { failRemoval = false; return reply({ kind: "not-plannable", code: "INSUFFICIENT_CAPACITY" }); }
        return reply({ kind: "proposed", proposal: { proposalId: "fixture-removal", studentId, expectedBasis: { ...snapshot.basis, sourceHash: "b".repeat(64) } },
          candidate: { ...candidate, sourceSnapshots: [], items: [], assignments: [] }, diff: { removedSourceIds: [registeredSource.sourceId] }, warnings: [] });
      }
      unexpected.push(route);
      return reply({ message: "예상하지 못한 합성 요청" }, 404);
    } catch (error) {
      unexpected.push(route + " " + error.message);
      return reply({ message: "합성 계약 검사 실패" }, 500);
    }
  }
  function releasePending() { for (const held of heldReplies) held.release(); }
  return { serve, calls, unexpected, tokens, holdChat: status => holdReply(heldChat, status),
    holdSelection: () => holdReply(heldSelection, 200), releasePending, plan: () => activePlan, sourceSaved: () => savedSource,
    advanceComparison(id) {
      const current = consultations.get(id);
      const next = { ...current, revision: current.revision + 1, comparison: { ...current.comparison, id: current.comparison.id + "-updated" } };
      consultations.set(id, next);
      return next;
    },
    expectConsultation: step => consultationReplies.push(step), publishNextVersion: () => { publishedSource = nextVersion; },
    allowCurrent: () => { currentError = false; }, count: path => calls.filter(call => call.path === path).length };
}

async function main() {
  const port = Number(process.env.EXTENSION_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535 && process.env.EXTENSION_TEST_BUILD);
  const build = resolve(process.env.EXTENSION_TEST_BUILD);
  const manifest = JSON.parse(readFileSync(resolve(build, "manifest.json"), "utf8"));
  const contentScripts = manifest.content_scripts ?? [];
  assert.equal(contentScripts.length, 1);
  assert.deepEqual(contentScripts[0].matches, [moca + "/*"]);
  assert.deepEqual(contentScripts[0].js, ["pocket-launcher.js"]);
  assert.ok(contentScripts[0].world === undefined || contentScripts[0].world === "ISOLATED");
  assert.ok(!contentScripts[0].all_frames);
  assert.ok((manifest.web_accessible_resources ?? []).every(entry => entry.matches.every(match => match === moca + "/*")));
  assert.doesNotMatch(readFileSync(resolve(build, "pocket-launcher.js"), "utf8"),
    /\b(?:fetch|XMLHttpRequest|readOutline)\b|\.(?:innerHTML|outerHTML|innerText)\b/);
  const origin = "http://127.0.0.1:" + port;
  const fixture = fixtureApi();
  const server = createServer(fixture.serve);
  await new Promise((done, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", done); });
  let context;
  try {
    const headless = process.env.EXTENSION_TEST_POCKET_HEADLESS === "1";
    context = await chromium.launchPersistentContext("", { executablePath: process.env.EXTENSION_TEST_BROWSER,
      headless, viewport: headless ? { width: 1280, height: 900 } : null, ignoreDefaultArgs: ["--disable-extensions"],
      args: ["--enable-unsafe-extension-debugging", "--window-size=1280,900"] });
    context.setDefaultTimeout(12000);
    await context.addCookies([{ name: "fixture-moca", value: cookieMarker, url: moca, secure: true }]);
    await context.route(/^https?:\/\//, route => {
      const url = new URL(route.request().url());
      if (url.origin === origin && url.pathname.startsWith("/api/")) return route.continue();
      if (url.origin === moca && url.pathname === lessonPath) {
        const noResponse = '<script>const watcher=new MutationObserver(()=>{const frame=document.querySelector("iframe#ai-homeroom-pocket-host");'
          + 'if(frame){watcher.disconnect();frame.src="about:blank";document.documentElement.dataset.pocketNoResponse="true";}});'
          + 'watcher.observe(document.documentElement,{childList:true,subtree:true});</script>';
        return route.fulfill({ contentType: "text/html; charset=utf-8", body: url.searchParams.has("no-response") ? lecture + noResponse : lecture });
      }
      if (url.href === externalPage || url.hostname === "moca.ajou.ac.kr.example.invalid") {
        return route.fulfill({ contentType: "text/html; charset=utf-8", body: "<h1>MOCA 바깥 가상 페이지</h1>" });
      }
      return route.abort();
    });
    const cdp = await context.browser().newBrowserCDPSession();
    const { id } = await cdp.send("Extensions.loadUnpacked", { path: build });
    const extensionOrigin = "chrome-extension://" + id;
    await until(() => context.serviceWorkers().some(worker => worker.url().startsWith(extensionOrigin)), "설치한 확장의 서비스 워커");
    const targets = async () => (await cdp.send("Target.getTargets", { filter: [{}] })).targetInfos;
    const pocket = page => page.frameLocator(host);
    const open = async page => {
      await page.bringToFront();
      await page.locator(launcher).click();
      await pocket(page).getByText("AI 담임", { exact: true }).first().waitFor();
    };
    async function verifyFallback() {
      const page = await context.newPage();
      await page.goto(moca + lessonPath + "?no-response=1");
      await page.bringToFront();
      await page.locator(launcher).click();
      await page.waitForFunction(() => document.documentElement.dataset.pocketNoResponse === "true");
      const fallback = page.getByRole("button", { name: "AI 담임 사이드패널 열기" });
      await fallback.waitFor();
      await fallback.click();
      const target = await until(async () => (await targets()).find(target => target.url === extensionOrigin + "/index.html"), "무응답 폴백의 네이티브 사이드패널");
      const native = await readNativeNavigation(cdp, target.targetId, !!fixture.plan());
      assert.deepEqual(native.tabs, ["오늘", "담임 채팅", "내 목록", "목차"]);
      assert.doesNotMatch(native.text, /EBSi|공개 강좌 둘러보기|학생·목록·계획 관리/);
      await page.close();
      return native.composer ?? null;
    }
    if (process.env.EXTENSION_TEST_POCKET_FALLBACK_ONLY === "1") {
      await verifyFallback();
      assert.deepEqual(fixture.unexpected, []);
      console.log(JSON.stringify({ chrome: (await cdp.send("Browser.getVersion")).product, fallback: true, providerCalls: 0 }));
      return;
    }

    for (const url of [externalPage, "https://moca.ajou.ac.kr.example.invalid/lecture"]) {
      const offsite = await context.newPage();
      await offsite.goto(url);
      assert.equal(await offsite.locator(launcher).count(), 0);
      assert.equal(await offsite.locator(host).count(), 0);
      await offsite.close();
    }
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(moca + lessonPath + "?fixture=active");
    const other = await context.newPage();
    await other.goto(moca + lessonPath + "?fixture=unopened");
    const firstLauncher = page.locator(launcher);
    await firstLauncher.waitFor();
    await other.locator(launcher).waitFor();
    assert.equal(await firstLauncher.evaluate(node => node instanceof HTMLButtonElement), true);
    assert.equal(await page.locator(host).count(), 0);
    assert.equal(await other.locator(host).count(), 0);
    await firstLauncher.evaluate(node => node.click());
    await delay(250);
    assert.equal(await page.locator(host).count(), 0);
    assert.equal(fixture.calls.length, 0, "첫 신뢰 클릭 전 API 요청이 없어야 합니다.");
    await other.evaluate(url => {
      const iframe = document.createElement("iframe");
      iframe.id = "fixture-unapproved";
      iframe.src = url;
      document.body.append(iframe);
    }, extensionOrigin + "/pocket.html");
    const unapproved = await until(() => other.frames().find(frame => frame.url() === extensionOrigin + "/pocket.html"), "승인되지 않은 포켓 문서");
    await unapproved.waitForLoadState("load");
    assert.equal(await unapproved.locator("#root").innerHTML(), "");
    assert.equal(fixture.calls.length, 0);
    const widthBefore = await page.evaluate(() => innerWidth);
    await open(page);
    const frame = pocket(page);
    assert.equal(await other.locator(host).count(), 0);
    assert.equal(await page.evaluate(() => innerWidth), widthBefore);
    assert.equal(await page.locator(host).evaluate(node => node.contentDocument === null), true);
    const frameUrl = new URL(await page.locator(host).getAttribute("src"));
    assert.equal(frameUrl.protocol + "//" + frameUrl.host, extensionOrigin);
    assert.equal(frameUrl.pathname, "/pocket.html");
    if (process.env.EXTENSION_TEST_POCKET_ACTIVATION_ONLY === "1") {
      assert.deepEqual(fixture.unexpected, []);
      console.log(JSON.stringify({ chrome: (await cdp.send("Browser.getVersion")).product, trustedActivation: true, viewport: widthBefore, providerCalls: 0 }));
      return;
    }

    const nav = frame.getByRole("navigation", { name: "담임 화면" });
    const todayTab = nav.getByRole("button", { name: /오늘/ });
    const chatTab = nav.getByRole("button", { name: /담임 채팅/ });
    const today = frame.getByRole("region", { name: "오늘 학습 보드" });
    async function verifyNoLegacy() {
      for (const target of await frame.getByText(/EBSi|공개 강좌 둘러보기|학생·목록·계획 관리/).all()) {
        assert.equal(await target.isVisible(), false, "Pocket에 기존 관리 영역이 노출되었습니다.");
      }
      assert.equal(await frame.getByRole("button", { name: /현재 목차 읽기/ }).count(), 0);
    }
    async function appShell() {
      await today.getByRole("heading", { name: "오늘의 학습" }).waitFor();
      await todayTab.waitFor();
      await chatTab.waitFor();
      assert.equal(await todayTab.getAttribute("aria-current"), "page");
      await verifyNoLegacy();
    }
    async function capture(name) {
      if (process.env.EXTENSION_TEST_POCKET_SCREENSHOT === "1") {
        await page.locator(host).screenshot({ path: resolve(__dirname, "../apps/api/test-results/moca-pocket-selected-" + name + ".png") });
      }
    }
    await appShell();
    const student = frame.getByLabel("학생 선택", { exact: true });
    assert.equal(await student.inputValue(), "");
    await student.selectOption(studentId);
    await frame.getByText(fixtureError, { exact: false }).first().waitFor();
    await appShell();
    assert.equal(await frame.getByText(/아직 계획이 없습니다/).count(), 0);
    fixture.allowCurrent();
    await today.getByRole("button", { name: "보드 다시 조회" }).click();
    await frame.getByText(/아직 계획이 없습니다/).waitFor();
    await appShell();
    assert.equal(fixture.plan(), null);

    const countReview = () => fixture.count("/api/learning-source-reviews");
    const countRegister = () => fixture.count("/api/learning-sources");
    const countMessages = () => fixture.count("/api/source-learning-plans/messages");
    const countConfirm = () => fixture.count("/api/source-learning-plans/proposals/fixture-proposal/confirm");
    const countCurrent = () => fixture.count("/api/source-learning-plans/current");

    await nav.getByRole("button", { name: /목차/ }).click();
    const outline = frame.getByRole("region", { name: "MOCA 목차" });
    const beforeOutline = fixture.calls.length;
    await outline.getByRole("button", { name: "현재 목차 읽기" }).click();
    await outline.getByRole("checkbox", { name: outlineMarkers[0] }).uncheck();
    const first = outline.getByRole("checkbox", { name: lessonTitle });
    await first.uncheck();
    await first.check();
    await outline.getByText(/선택 2강 · 합산 10분/).waitFor();
    await outline.getByRole("button", { name: "선택 완료" }).click();
    assert.equal(fixture.calls.length, beforeOutline, "목차 열람과 선택·해제·선택 완료에서는 API에 전송하지 않습니다.");
    await outline.getByRole("button", { name: "목록 직접 입력" }).click();
    const direct = frame.getByRole("region", { name: "내 학습 목록" });
    assert.equal(await direct.getByLabel("목록 제목", { exact: true }).inputValue(), "", "직접 입력에 MOCA 원문을 복사하지 않습니다.");
    for (const label of ["강의 제목", "학습 순서", "길이 (초)"]) {
      for (const input of await direct.getByLabel(label, { exact: true }).all()) assert.equal(await input.inputValue(), "");
    }
    assert.equal(fixture.calls.length, beforeOutline, "빈 직접 입력 열기는 로컬 동작입니다.");
    const startOptions = outline.getByRole("group", { name: "학습 시작 방식" });
    const resumeMode = startOptions.getByRole("button", { name: "남은 부분부터", exact: true });
    const fromStartMode = startOptions.getByRole("button", { name: "처음부터", exact: true });
    const planButton = outline.getByRole("button", { name: "선택한 강의로 계획 만들기" });
    assert.equal(await planButton.isEnabled(), false);
    for (const mode of [resumeMode, fromStartMode]) {
      assert.equal(await mode.getAttribute("type"), "button");
      assert.equal(await mode.getAttribute("aria-pressed"), "false");
    }
    const originalFrameWidth = await page.locator(host).evaluate(async iframe => {
      const oldWidth = iframe.style.width;
      iframe.style.width = "280px";
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      return oldWidth;
    });
    const left = await resumeMode.boundingBox();
    const right = await fromStartMode.boundingBox();
    assert.ok(left && right && left.x + left.width < right.x);
    assert.equal(left.y, right.y);
    assert.equal(left.height, right.height);
    await page.locator(host).evaluate((iframe, width) => { iframe.style.width = width; }, originalFrameWidth);
    await resumeMode.press("Enter");
    assert.equal(await resumeMode.getAttribute("aria-pressed"), "true");
    assert.equal(await fromStartMode.getAttribute("aria-pressed"), "false");
    await fromStartMode.click();
    assert.equal(await fromStartMode.getAttribute("aria-pressed"), "true");
    assert.equal(await resumeMode.getAttribute("aria-pressed"), "false");
    assert.equal(fixture.calls.length, beforeOutline, "시작 방식 선택 자체는 계획을 만들거나 전송하지 않습니다.");
    await planButton.click();
    const prepare = frame.getByRole("region", { name: "선택 강의 계획 준비" });
    await prepare.getByText("선택한 강의 2개 확인", { exact: true }).click();
    await prepare.getByText("1 · " + lessonTitle + " · 원래 길이 240초 · 처음부터", { exact: true }).waitFor();
    await prepare.getByText("2 · " + secondLessonTitle + " · 원래 길이 360초 · 처음부터", { exact: true }).waitFor();
    assert.equal(await prepare.getByText(outlineMarkers[0], { exact: false }).count(), 0);
    await prepare.getByLabel("목록 제목", { exact: true }).fill(userListTitle);
    await prepare.getByText("분류: MOCA (기본 분류)", { exact: true }).waitFor();
    assert.equal(countReview(), 0);
    assert.equal(countRegister(), 0);
    await prepare.getByRole("button", { name: "선택 강의 검토", exact: true }).click();
    await prepare.getByText("검토한 목록", { exact: true }).waitFor();
    assert.equal(countReview(), 1);
    assert.equal(countRegister(), 0);
    assert.equal(fixture.plan(), null);
    await prepare.getByRole("button", { name: "검토한 선택 강의 등록", exact: true }).click();
    await prepare.getByText(/목록이 등록됐습니다/).waitFor();
    assert.equal(countRegister(), 1);
    assert.equal(fixture.sourceSaved(), true);
    assert.equal(fixture.plan(), null);
    assert.equal(countConfirm(), 0);

    await prepare.getByRole("button", { name: "등록 목록으로 담임 상담", exact: true }).click();
    await frame.getByText(new RegExp("첨부된 목록.*" + userListTitle)).waitFor();
    assert.equal(countMessages(), 0);
    const field = frame.getByRole("textbox", { name: /담임에게 할 말|대화 메시지/ });
    const chatLog = frame.getByRole("log", { name: "담임 대화" });
    const userBubble = chatLog.locator(".user");
    const teacherBubble = chatLog.locator(".teacher");
    const chatScroll = frame.locator(".chat-scroll");
    const awaiting = frame.getByRole("status").getByText("답변을 기다리고 있어요.", { exact: true });
    const send = frame.getByRole("button", { name: "메시지 보내기", exact: true });
    const composerPosition = () => field.evaluate(input => {
      const form = input.closest("form");
      const scroll = document.querySelector(".chat-scroll");
      return { bottom: input.getBoundingClientRect().bottom, formGap: innerHeight - form.getBoundingClientRect().bottom,
        inputOutsideScroll: !!scroll && !scroll.contains(input) };
    });
    function fixedComposer(expected, actual) {
      assert.equal(actual.inputOutsideScroll, true);
      assert.ok(actual.formGap >= -1 && actual.formGap <= 85, "입력창은 프레임 하단 범위에 머물러야 합니다.");
      assert.ok(Math.abs(actual.bottom - expected.bottom) <= 1 && Math.abs(actual.formGap - expected.formGap) <= 1,
        "메시지 추가나 새 대화로 입력창의 하단 좌표가 달라졌습니다.");
    }
    assert.equal(await chatLog.locator("p").count(), 0);
    const emptyComposer = await composerPosition();
    fixedComposer(emptyComposer, emptyComposer);
    await field.fill(requestLine);
    await field.press("End");
    await field.press("Shift+Enter");
    assert.equal(await field.inputValue(), requestLine + "\n");
    assert.equal(countMessages(), 0);
    await field.fill(requestText);
    await field.evaluate(input => {
      const enter = attributes => input.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", code: "Enter", bubbles: true, cancelable: true, ...attributes,
      }));
      enter({ isComposing: true });
      enter({ keyCode: 229 });
      enter({ repeat: true });
    });
    await delay(100);
    assert.equal(countMessages(), 0, "조합·229·반복 Enter는 전송하지 않습니다.");
    assert.equal(await field.inputValue(), requestText);

    const failFirst = fixture.holdChat(503);
    await field.press("Enter");
    await until(() => countMessages() === 1, "첫 Enter 전송 한 건");
    await awaiting.waitFor();
    assert.equal(await userBubble.count(), 1);
    assert.equal(await userBubble.innerText(), requestText);
    assert.equal(await teacherBubble.count(), 0);
    assert.equal(await field.inputValue(), "");
    assert.equal(await field.evaluate(input => input.readOnly), true);
    assert.equal(await send.isDisabled(), true);
    await field.press("Enter");
    await send.evaluate(button => button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
    await delay(100);
    assert.equal(countMessages(), 1, "응답 대기 중 입력과 클릭은 추가 요청을 만들지 않습니다.");
    fixedComposer(emptyComposer, await composerPosition());
    failFirst();
    await frame.getByRole("alert").filter({ hasText: fixtureChatError }).waitFor();
    assert.equal(await frame.getByRole("alert").filter({ hasText: fixtureChatError }).count(), 1);
    await awaiting.waitFor({ state: "hidden" });
    assert.equal(await userBubble.count(), 0);
    assert.equal(await field.inputValue(), requestText);
    assert.equal(await field.evaluate(input => input.readOnly), false);
    assert.equal(await send.isEnabled(), true);
    assert.equal(countMessages(), 1, "실패 직후 자동 재전송이 없어야 합니다.");

    const succeedRetry = fixture.holdChat(200);
    await send.evaluate(button => {
      const form = button.closest("form");
      button.click();
      form.querySelector("textarea").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
      form.dispatchEvent(new SubmitEvent("submit", { submitter: button, bubbles: true, cancelable: true }));
    });
    await until(() => countMessages() === 2, "명시 재시도 한 건");
    assert.equal(await userBubble.count(), 1);
    await awaiting.waitFor();
    await delay(100);
    assert.equal(countMessages(), 2, "같은 이벤트 순서의 클릭·Enter·제출은 한 번만 전송합니다.");
    succeedRetry();
    await frame.getByText(/오늘 10분 계획을 제안했어요/).waitFor();
    await awaiting.waitFor({ state: "hidden" });
    assert.equal(await userBubble.count(), 1);
    assert.equal(await userBubble.innerText(), requestText);
    assert.equal(await teacherBubble.count(), 1);
    assert.equal(await field.inputValue(), "");
    const shown = await chatLog.innerText();
    for (const marker of [selectedSource.sourceId, selectedSource.versionId, "첨부한 내 등록 목록:"]) {
      assert.ok(!shown.includes(marker), "학생 말풍선에는 첨부 식별자를 표시하지 않습니다.");
    }
    assert.equal(await chatTab.getAttribute("aria-current"), "page");
    const overflow = await chatScroll.evaluate(element => element.scrollHeight - element.clientHeight);
    assert.ok(overflow > 80, "긴 답변이 들어오면 대화 영역에 실제 스크롤이 생겨야 합니다.");
    fixedComposer(emptyComposer, await composerPosition());
    await chatScroll.evaluate(element => { element.scrollTop = 0; });
    await chatScroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
    assert.ok(await chatScroll.evaluate(element => element.scrollTop) > 0);
    fixedComposer(emptyComposer, await composerPosition());
    await capture("chat");
    assert.equal(countMessages(), 2);
    assert.equal(fixture.plan(), null);
    assert.equal(countConfirm(), 0);
    const readsBeforeConfirm = countCurrent();
    await frame.getByRole("button", { name: /이대로 적용|변경안을 확인하고 적용/ }).click();
    await today.getByText(lessonTitle, { exact: true }).waitFor();
    assert.equal(countConfirm(), 1);
    assert.equal(countCurrent(), readsBeforeConfirm + 1);
    assert.deepEqual(fixture.plan(), snapshot);
    assert.equal(await todayTab.getAttribute("aria-current"), "page");
    await capture("today");

    await chatTab.click();
    await frame.getByRole("button", { name: "새 대화", exact: true }).click();
    assert.equal(await chatLog.locator("p").count(), 0);
    fixedComposer(emptyComposer, await composerPosition());
    await field.fill(unsent);
    await frame.getByRole("button", { name: "담임 접고 수강하기" }).click();
    await frame.locator("#launcher").press("Enter");
    assert.equal(await field.inputValue(), unsent);
    assert.equal(countMessages(), 2);
    const storage = await field.evaluate(() => chrome.storage.session.get(null));
    assert.doesNotMatch(JSON.stringify(storage), /fixture-binding-|MOCA_ONLY_HTML_DATA/);
    await page.reload();
    await page.locator(launcher).waitFor();
    assert.equal(await page.locator(host).count(), 0);
    const readsBeforeReopen = countCurrent();
    await open(page);
    await today.getByText(lessonTitle, { exact: true }).waitFor();
    assert.equal(countCurrent(), readsBeforeReopen + 1);
    assert.equal(fixture.tokens.length, 2);
    assert.equal(fixture.calls.findLast(call => call.path.endsWith("/current")).body.bindingToken, fixture.tokens.at(-1));
    await chatTab.click();
    await until(async () => await field.inputValue() === unsent, "새 iframe에서 같은 학생의 대화 초안 복구");
    const sourcesTab = nav.getByRole("button", { name: "내 목록", exact: true });
    const list = frame.getByRole("region", { name: "내 학습 목록", exact: true });
    const hidePath = "/api/learning-sources/pocket-user-source/hide";
    const restorePath = "/api/learning-source-reviews/restore";
    const versionPath = "/api/learning-sources/pocket-user-source/versions/pocket-user-version/query";
    const listPath = "/api/learning-sources/query";
    const removalPath = "/api/source-learning-plans/proposals/remove-source";
    const registerDuplicate = prepare.getByRole("button", { name: "검토한 선택 강의 등록", exact: true });
    async function openDuplicateReview() {
      await nav.getByRole("button", { name: /목차/ }).click();
      const cancel = prepare.getByRole("button", { name: "선택 취소", exact: true });
      if (await cancel.isVisible()) await cancel.click();
      const beforeRead = fixture.calls.length;
      await outline.getByRole("button", { name: "현재 목차 읽기" }).click();
      await outline.getByRole("checkbox", { name: outlineMarkers[0] }).uncheck();
      await outline.getByRole("button", { name: "선택 완료" }).click();
      await resumeMode.click();
      await planButton.click();
      await prepare.getByLabel("목록 제목", { exact: true }).fill(duplicateTitle);
      assert.equal(fixture.calls.length, beforeRead, "제공처가 고정돼 있어도 목차 열람과 선택은 전송하지 않습니다.");
      await prepare.getByRole("button", { name: "선택 강의 검토", exact: true }).click();
      const duplicateArea = prepare.getByRole("region", { name: "기존 목록 중복 확인", exact: true });
      await duplicateArea.getByText(/같은 구성/).first().waitFor();
      assert.equal(await registerDuplicate.isDisabled(), true, "같은 구성에서는 별도 등록 확인 전에 저장할 수 없습니다.");
      return duplicateArea;
    }
    async function useExisting(duplicateArea) {
      const usePreviousStart = duplicateArea.getByRole("button", { name: "기존 시작 기준으로 사용", exact: true });
      await usePreviousStart.waitFor();
      await duplicateArea.getByText(/시작 기준이 이번 입력과 다릅니다/).waitFor();
      await duplicateArea.getByText(`${lessonTitle} · 순서 1 · 240초 · 처음부터`, { exact: true }).waitFor();
      assert.deepEqual(fixture.plan(), snapshot);
      await usePreviousStart.click();
      await frame.getByText(new RegExp("첨부된 목록.*" + userListTitle)).waitFor();
      assert.equal(await field.inputValue(), unsent);
      assert.equal(countRegister(), 1);
      assert.equal(countMessages(), 2);
      assert.equal(countConfirm(), 1);
      assert.deepEqual(fixture.plan(), snapshot);
    }

    const activeDuplicate = await openDuplicateReview();
    const versionReads = fixture.count(versionPath);
    await activeDuplicate.getByRole("button", { name: "기존 목록 상세 확인", exact: true }).click();
    await useExisting(activeDuplicate);
    assert.equal(fixture.count(versionPath), versionReads + 1);
    assert.equal(fixture.count(restorePath), 0);

    await sourcesTab.click();
    await list.getByRole("button", { name: "등록 목록 조회" }).click();
    await list.getByRole("button", { name: "이 목록 첨부" }).click();
    await frame.getByText(new RegExp("첨부된 목록.*" + userListTitle)).waitFor();
    assert.equal(await field.inputValue(), unsent);
    await sourcesTab.click();
    const hide = list.getByRole("button", { name: "내 목록에서만 숨기기" });
    await hide.click();
    const scope = list.getByRole("group", { name: `${userListTitle} · 2강` });
    await scope.getByText(/계획과 수강 기록은 그대로 유지/).waitFor();
    await scope.getByRole("button", { name: "숨기기 취소" }).press("Escape");
    await scope.waitFor({ state: "hidden" });
    assert.equal(fixture.count(hidePath), 0);
    await hide.click();
    const listReads = fixture.count("/api/learning-sources/query");
    const priorPlanReads = countCurrent();
    await scope.getByRole("button", { name: "숨기기 확인" }).click();
    await list.getByText(/목록을 숨겼습니다/).waitFor();
    await list.getByText("등록된 목록이 없습니다.", { exact: true }).waitFor();
    assert.equal(fixture.count(hidePath), 1);
    assert.equal(fixture.count("/api/learning-sources/query"), listReads + 1);
    assert.equal(countCurrent(), priorPlanReads);
    assert.deepEqual(fixture.plan(), snapshot);
    await chatTab.click();
    assert.equal(await frame.getByText(new RegExp("첨부된 목록.*" + userListTitle)).count(), 0);
    assert.equal(await field.inputValue(), unsent);
    await todayTab.click();
    await today.getByText("현재 계획에 포함된 목록", { exact: true }).click();
    await today.getByRole("button", { name: "계획에서 빼기 제안" }).click();
    await today.getByRole("alert").filter({ hasText: /기한으로는 남은 강의를 배정할 수 없어요/ }).waitFor();
    assert.equal(fixture.count(removalPath), 1);
    assert.deepEqual(fixture.plan(), snapshot);
    await today.getByRole("button", { name: "계획에서 빼기 제안" }).click();
    const removalCard = frame.locator('[aria-label="계획 변경안"]');
    await removalCard.getByText(`계획에서 제외 ${userListTitle} · 2강`, { exact: true }).waitFor();
    await removalCard.getByText("평소 하루 한도 10분 유지", { exact: true }).waitFor();
    await removalCard.getByText("오늘 총한도 10분 유지", { exact: true }).waitFor();
    assert.equal(await removalCard.locator("details").evaluate(element => element.open), false);
    assert.equal(fixture.count(removalPath), 2);
    assert.equal(countConfirm(), 1);
    assert.deepEqual(fixture.plan(), snapshot);
    await removalCard.getByRole("button", { name: "기존 계획 유지" }).click();
    await removalCard.waitFor({ state: "hidden" });
    await today.getByText(lessonTitle, { exact: true }).waitFor();
    assert.deepEqual(fixture.plan(), snapshot);

    const hiddenDuplicate = await openDuplicateReview();
    const originalVersionReads = fixture.count(versionPath);
    assert.equal(await hiddenDuplicate.getByRole("button", { name: "기존 목록 상세 확인", exact: true }).count(), 0);
    await hiddenDuplicate.getByRole("button", { name: "숨김 해제", exact: true }).click();
    assert.equal(fixture.count(restorePath), 0, "복원 확인을 열어도 저장 요청은 없습니다.");
    assert.equal(fixture.count(versionPath), originalVersionReads);
    const beforeRestoredList = fixture.count(listPath);
    await hiddenDuplicate.getByRole("button", { name: "숨김 해제 확인", exact: true }).click();
    await until(() => fixture.count(listPath) > beforeRestoredList && fixture.count(versionPath) > originalVersionReads, "숨김 해제 후 등록 목록과 원본 버전의 재조회");
    await useExisting(hiddenDuplicate);
    assert.equal(fixture.count(restorePath), 1);
    await sourcesTab.click();
    await list.getByRole("button", { name: "등록 목록 조회" }).click();
    await list.getByText(userListTitle, { exact: true }).waitFor();

    const separate = await openDuplicateReview();
    await separate.getByRole("button", { name: "기존 목록과 별도 원본 등록 확인", exact: true }).click();
    assert.equal(countRegister(), 1, "별도 등록 확인만으로는 목록을 저장하지 않습니다.");
    await registerDuplicate.click();
    await prepare.getByText(/목록이 등록됐습니다/).waitFor();
    assert.equal(countRegister(), 2);
    assert.deepEqual(fixture.plan(), snapshot);
    const nativeComposer = await verifyFallback();
    assert.equal(countRegister(), 2);
    assert.equal(countMessages(), 2);
    assert.equal(countConfirm(), 1);

    const initialConsultations = countMessages();
    const estimateText = "평소 하루 10분, 주말은 쉬고 하루 최대 1강이면 며칠 걸려?";
    const questionText = "이 기준을 상담 초안에 넣어줘.";
    const dateText = "15일 뒤인 23일까지.";
    const firstReply = "이 조건으로 기간을 계산했어요.";
    const question = "마감일을 언제로 할까요?";
    const questionReply = "계획을 만들려면 언제까지 마치고 싶나요?";
    const acceptedReply = "12월 23일까지를 목표로 초안을 이어갈게요.";
    const conditions = { availableSecondsPerDay: 600, restWeekdays: [6, 7], maxItemsPerDay: 1 };
    const estimate = { kind: "estimated", completionDate: "2026-12-09", studyDayCount: 2, calendarDayCount: 2,
      totalDurationSeconds: 600, conditions: { ...conditions, startDate: date, dateOverrides: [{ date, totalSeconds: 300 }] } };
    const estimateCards = frame.getByRole("region", { name: "공부 기간 견적", exact: true });
    const adoptedCards = frame.locator('details[aria-label="상담 초안 조건"]');
    const firstOption = frame.getByRole("button", { name: "첫 번째 안 선택", exact: true });
    const secondOption = frame.getByRole("button", { name: "두 번째 안 선택", exact: true });
    const turn = (content, role = "user") => ({ role, content });
    let useKeyboard = false;
    async function activate(button) {
      if (!useKeyboard) return button.click();
      await button.waitFor();
      await until(() => button.isEnabled(), "키보드로 선택할 수 있는 버튼");
      await button.press("Enter");
    }
    async function selectConsultationSource(versionNumber) {
      await activate(sourcesTab);
      await activate(list.getByRole("button", { name: "등록 목록 조회" }));
      await activate(list.locator("article").filter({ hasText: userListTitle }).getByRole("button", { name: "이 목록 첨부", exact: true }));
      await frame.getByText(`첨부된 목록: ${userListTitle} · 버전 ${versionNumber}`, { exact: false }).waitFor();
    }
    async function consultationTurn(step) {
      const index = countMessages();
      const previousReplies = await teacherBubble.count();
      fixture.expectConsultation(step);
      await field.fill(step.expectedMessages.at(-1).content);
      await field.press("Enter");
      await until(() => countMessages() === index + 1, "상담 전송 한 건");
      await teacherBubble.nth(previousReplies).filter({ hasText: step.displayMessage ?? step.message }).waitFor();
      assert.equal(await field.inputValue(), "");
      assert.equal(countConfirm(), 1);
      assert.deepEqual(fixture.plan(), snapshot);
    }

    await selectConsultationSource(1);
    await frame.getByRole("button", { name: "새 대화", exact: true }).click();
    await selectConsultationSource(1);
    const capacityText = "이 기한에 가능한가요?";
    const capacityReply = "남은 강의는 2시간, 가용 시간은 1시간 35분이며 최소 25분이 더 필요해요.";
    await consultationTurn({ expectedMessages: [turn(capacityText)], expectedConsultation: { selection: selectedSource },
      message: capacityReply, studyFacts: { kind: "capacity", reason: "INSUFFICIENT_CAPACITY", remainingSeconds: 7200, availableSeconds: 5700, minimumAdditionalSeconds: 1500, deadlineAlternative: "2026-12-23" }, consultation: {},
      toolResults: [{ tool: "consult_learning_plan", kind: "not-plannable", code: "INSUFFICIENT_CAPACITY", message: "시간 부족: 1500초가 추가로 필요합니다." }, { tool: "other", kind: "not-plannable", code: "OTHER_CONSTRAINT", message: "별도 안내는 유지됩니다." }] });
    const factsCards = frame.locator('details[aria-label="서버 계산 근거"]');
    assert.equal(await factsCards.count(), 1);
    assert.equal(await factsCards.first().evaluate(element => element.open), false);
    await factsCards.first().locator(":scope > summary").click();
    await factsCards.first().getByText("최소 추가 시간 하한", { exact: true }).waitFor();
    await factsCards.first().getByText("25분", { exact: true }).waitFor();
    await factsCards.first().getByText("2026-12-23", { exact: true }).waitFor();
    assert.equal(await frame.getByText("시간 부족: 1500초가 추가로 필요합니다.").count(), 0);
    await frame.getByText("별도 안내는 유지됩니다.", { exact: true }).waitFor();
    await frame.getByRole("button", { name: "새 대화", exact: true }).click();
    await selectConsultationSource(1);
    const todayInput = "오늘은 총 5분만 할게요. 그래프도 설명해줘요.";
    const independentAnswer = "그래프는 정점과 간선으로 이루어져요.";
    const shownTodayReply = "이미 10분을 공부했고, 요청한 오늘 총시간은 5분이에요. 남은 가용 시간은 0분입니다. 오늘 배정은 0분이며 아직 확정되지 않았어요.";
    const canonicalReply = `${shownTodayReply}\n\n${independentAnswer}`;
    await consultationTurn({ expectedMessages: [turn(todayInput)], expectedConsultation: { selection: selectedSource }, message: canonicalReply, displayMessage: shownTodayReply,
      todayTimePresentation: { content: shownTodayReply, independentAnswer, spentSeconds: 600, requestedSeconds: 300, availableSeconds: 0, assignedSeconds: 0 }, consultation: {},
      toolResults: [{ tool: "propose_rebalance_plan", kind: "proposed", message: "오늘 배정 관련 별도 문구" }, { tool: "read_current_plan", kind: "read", message: "별도 개념 안내를 유지합니다." }] });
    await chatLog.getByText(`별도 질문 답변 · ${independentAnswer}`, { exact: true }).waitFor();
    assert.equal(await chatLog.getByText(canonicalReply, { exact: true }).count(), 0);
    assert.equal(await frame.getByText("오늘 배정 관련 별도 문구", { exact: true }).count(), 0);
    await frame.getByText("별도 개념 안내를 유지합니다.", { exact: true }).waitFor();
    const followupText = "다시 설명해줘요.";
    const rawFollowupReply = "원문 응답이 그대로 보입니다.";
    await consultationTurn({ expectedMessages: [turn(todayInput), turn(canonicalReply, "assistant"), turn(followupText)], expectedConsultation: { selection: selectedSource },
      message: rawFollowupReply, todayTimePresentation: { content: "   " }, consultation: {} });
    await chatLog.getByText(rawFollowupReply, { exact: true }).waitFor();
    await frame.getByRole("button", { name: "새 대화", exact: true }).click();
    await selectConsultationSource(1);
    await consultationTurn({ expectedMessages: [turn(estimateText)], expectedConsultation: { selection: selectedSource },
      message: firstReply, consultation: { token: "fixture-consultation-one", estimate } });
    await estimateCards.getByText("2026-12-09", { exact: true }).waitFor();
    await estimateCards.getByText("학습일 2일 · 전체 2일", { exact: true }).waitFor();
    await estimateCards.getByText("토·일", { exact: true }).waitFor();
    await estimateCards.getByText("1강 · 이어보기 포함", { exact: true }).waitFor();
    await estimateCards.getByText("날짜별 시간 예외 1건", { exact: true }).click();
    await estimateCards.getByText(`${date} · 5분`, { exact: true }).waitFor();
    assert.equal(await adoptedCards.count(), 0, "견적 조건이 상담 초안 채택으로 표시되면 안 됩니다.");
    assert.equal(await firstOption.count(), 0, "견적 한 건에는 비교 선택 기능이 없습니다.");
    assert.equal(await secondOption.count(), 0);
    assert.equal(await frame.getByRole("button", { name: "이대로 적용", exact: true }).count(), 0);
    assert.equal(await frame.getByRole("button", { name: /네, .*로/ }).count(), 0);

    await selectConsultationSource(1);
    const throughQuestion = [turn(estimateText), turn(firstReply, "assistant"), turn(questionText)];
    await consultationTurn({ expectedMessages: throughQuestion, expectedConsultation: { selection: selectedSource, token: "fixture-consultation-one" },
      message: questionReply, consultation: { token: "fixture-consultation-two", question, adopted: conditions,
        confirmation: { id: "fixture-question", field: "deadlineDate", dates: ["2026-12-23"], expiresAt: new Date(Date.now() + 60000).toISOString() } },
      toolResults: [{ message: question }, { message: "목록은 유지됩니다." }] });
    await chatLog.getByText(questionReply, { exact: true }).waitFor();
    assert.equal(await frame.getByRole("region", { name: "조건 확인" }).count(), 0);
    assert.equal(await frame.getByText(question, { exact: true }).count(), 0);
    await frame.getByText("목록은 유지됩니다.", { exact: true }).waitFor();
    assert.equal(await adoptedCards.first().evaluate(element => element.open), false);
    await adoptedCards.first().locator(":scope > summary").click();
    await adoptedCards.first().getByText("계획 적용 전", { exact: true }).waitFor();
    await field.fill(unsent);
    const answerButton = frame.getByRole("button", { name: "네, 12월 23일로", exact: true });
    await answerButton.dblclick();
    await chatLog.getByText(acceptedReply, { exact: true }).waitFor();
    assert.equal(fixture.count("/api/source-learning-plans/consultations/answer"), 1);
    assert.equal(await field.inputValue(), unsent);
    assert.deepEqual(fixture.plan(), snapshot);
    assert.equal(countConfirm(), 1);
    await field.fill("");
    await frame.getByText(`기간 기준 ${date} · 15일 뒤 · 마감 2026-12-23`, { exact: true }).waitFor();

    const savedHandle = (await context.serviceWorkers()[0].evaluate(() => chrome.storage.session.get(null)))["study-consultation-handle"];
    assert.deepEqual(Object.keys(savedHandle).sort(), ["id", "sourceId", "studentId", "versionId"]);
    assert.doesNotMatch(JSON.stringify(savedHandle), /fixture-binding|평소 하루|2026-12/);
    fixture.publishNextVersion();
    const priorResumeCount = fixture.count("/api/source-learning-plans/consultations/resume");
    await page.reload();
    await page.locator(launcher).waitFor();
    await open(page);
    await today.getByText(lessonTitle, { exact: true }).waitFor();
    await until(() => fixture.count("/api/source-learning-plans/consultations/resume") > priorResumeCount, "정확 목록 버전 상담 복구");
    // 새로 연 화면에서 키보드로 복구된 상담에 접근할 수 있어야 한다.
    useKeyboard = true;
    await activate(chatTab);
    await until(async () => await chatTab.getAttribute("aria-current") === "page", "재열기 후 채팅 탭");
    const restoredAttachment = frame.getByRole("button", { name: "첨부 해제", exact: true });
    await restoredAttachment.waitFor({ timeout: 5000 });
    assert.match(await restoredAttachment.locator("..").innerText(), /사용자가 입력한 합성 목록 · 버전 1/);
    await estimateCards.getByText("2026-12-09", { exact: true }).waitFor();
    assert.equal(await adoptedCards.evaluate(element => element.open), false);
    await adoptedCards.locator(":scope > summary").press("Enter");
    await adoptedCards.getByText("2026-12-23", { exact: true }).waitFor();
    assert.ok(fixture.calls.some(call => call.path === "/api/source-learning-plans/consultations/resume" && call.body.id === savedHandle.id));
    await consultationTurn({ expectedMessages: [turn("안녕")], expectedConsultation: { selection: selectedSource },
      message: "다시 만나 반가워요.", consultation: {} });
    await estimateCards.getByText("2026-12-09", { exact: true }).waitFor();

    await selectConsultationSource(2);
    assert.equal(await estimateCards.count(), 0);
    assert.equal(await adoptedCards.count(), 0);
    assert.ok((await chatLog.innerText()).includes("다시 만나 반가워요."), "이전 말풍선은 보관합니다.");
    const freshEstimate = token => ({ expectedMessages: [turn(estimateText)], expectedConsultation: { selection: nextSelection },
      message: firstReply, consultation: { token, estimate } });
    await consultationTurn(freshEstimate("fixture-consultation-new-version"));
    await activate(frame.getByRole("button", { name: "첨부 해제", exact: true }));
    assert.equal(await estimateCards.count(), 0);
    await consultationTurn({ expectedMessages: [turn("안녕")], message: "반가워요." });

    await selectConsultationSource(2);
    await consultationTurn(freshEstimate("fixture-consultation-before-reset"));
    await activate(frame.getByRole("button", { name: "새 대화", exact: true }));
    assert.equal(await chatLog.locator("p").count(), 0);
    assert.equal(await estimateCards.count(), 0);
    await selectConsultationSource(2);
    await consultationTurn(freshEstimate("fixture-consultation-before-student-switch"));
    const expiredInput = "그 조건으로 상담을 이어가고 싶어요.";
    fixture.expectConsultation({ expectedMessages: [turn(estimateText), turn(firstReply, "assistant"), turn(expiredInput)],
      expectedConsultation: { selection: nextSelection, token: "fixture-consultation-before-student-switch" }, expired: true });
    await field.fill(expiredInput);
    await field.press("Enter");
    await frame.getByRole("alert").getByText(/상담이 만료됐습니다/).waitFor();
    assert.equal(await field.inputValue(), expiredInput);
    assert.equal(await send.isDisabled(), true);
    const afterExpiryCount = countMessages();
    await field.press("Enter");
    await delay(100);
    assert.equal(countMessages(), afterExpiryCount, "만료된 상담은 자동 재시도하거나 다시 보내지 않습니다.");
    await activate(frame.getByRole("button", { name: "새 대화", exact: true }));
    assert.equal(await field.inputValue(), expiredInput);
    assert.equal(await chatLog.locator("p").count(), 0);
    await selectConsultationSource(2);
    await consultationTurn({ expectedMessages: [turn(expiredInput)], expectedConsultation: { selection: nextSelection },
      message: question, consultation: { token: "fixture-consultation-after-expiry", question } });

    const compareText = "하루 10분과 5분 두 안을 알려줘.";
    const comparisonId = "fixture-comparison";
    const firstOptionId = "fixture-first-option";
    const secondOptionId = "fixture-second-option";
    await consultationTurn({ expectedMessages: [turn(expiredInput), turn(question, "assistant"), turn(compareText)],
      expectedConsultation: { selection: nextSelection }, message: "두 가지 조건을 비교했어요.",
      consultation: { comparison: { id: comparisonId }, displayed: [{ estimate, optionId: firstOptionId },
        { estimate: { ...estimate, completionDate: "2026-12-10", studyDayCount: 3, calendarDayCount: 3,
          conditions: { ...estimate.conditions, availableSecondsPerDay: 300 } }, optionId: secondOptionId }] } });
    const handle = fixture.calls.findLast(call => call.path.endsWith("/messages")).body.consultation;
    const selectPath = "/api/source-learning-plans/consultations/select-option";
    const resumePath = "/api/source-learning-plans/consultations/resume";
    await firstOption.waitFor();
    await secondOption.waitFor();
    await field.fill(unsent);
    const releaseSelection = fixture.holdSelection();
    await secondOption.evaluate(button => { button.click(); button.click(); });
    await until(() => fixture.count(selectPath) === 1, "두 번 눌러도 비교 선택 요청 한 건");
    assert.equal(await firstOption.isDisabled(), true);
    assert.equal(await secondOption.isDisabled(), true);
    assert.equal(await field.inputValue(), unsent);
    assert.equal(await frame.getByRole("button", { name: "이대로 적용", exact: true }).count(), 0);
    const firstSelection = fixture.calls.findLast(call => call.path === selectPath);
    assert.deepEqual(firstSelection.body, { bindingToken: firstSelection.body.bindingToken, id: handle.id, selection: nextSelection,
      revision: handle.revision + 1, comparisonId, optionId: secondOptionId });
    releaseSelection();
    await until(async () => await secondOption.getAttribute("aria-pressed") === "true", "두 번째 안이 상담 조건으로 채택됨");
    await frame.getByText("상담 조건 · 하루 5분", { exact: true }).waitFor();
    assert.equal(await secondOption.isDisabled(), true);
    assert.equal(await adoptedCards.evaluate(element => element.open), false);

    const latest = fixture.advanceComparison(handle.id);
    const beforeStaleResume = fixture.count(resumePath);
    await activate(firstOption);
    await frame.getByRole("alert").getByText(/비교가 바뀌었거나 만료/).waitFor();
    await until(() => fixture.count(resumePath) === beforeStaleResume + 1, "오래된 비교는 현재 상담만 다시 읽음");
    assert.equal(fixture.count(selectPath), 2, "오래된 비교 선택은 자동으로 다시 실행하지 않습니다.");
    await activate(firstOption);
    await until(async () => await firstOption.getAttribute("aria-pressed") === "true", "최신 비교의 첫 번째 안으로 변경");
    const newSelection = fixture.calls.findLast(call => call.path === selectPath);
    assert.equal(newSelection.body.revision, latest.revision);
    assert.equal(newSelection.body.comparisonId, latest.comparison.id);
    assert.equal(newSelection.body.optionId, firstOptionId);
    assert.equal(await field.inputValue(), unsent);
    assert.equal(countConfirm(), 1);
    assert.deepEqual(fixture.plan(), snapshot);

    await activate(frame.locator(".student-settings > summary"));
    await frame.getByLabel("학생 선택", { exact: true }).selectOption(otherStudentId);
    await until(async () => await teacherBubble.count() === 0 && await field.count() === 1, "새 학생의 빈 상담");
    assert.equal(await estimateCards.count(), 0);
    assert.equal(await adoptedCards.count(), 0);
    assert.equal(await firstOption.count(), 0);
    assert.equal(await secondOption.count(), 0);
    assert.equal(await frame.getByRole("button", { name: "첨부 해제", exact: true }).count(), 0);
    await consultationTurn({ expectedMessages: [turn("안녕")], message: "새로운 상담이에요.", otherStudent: true });
    assert.equal(countMessages(), initialConsultations + 14);
    const afterConsultationStorage = await context.serviceWorkers()[0].evaluate(() => chrome.storage.session.get(null));
    assert.doesNotMatch(JSON.stringify(afterConsultationStorage), /fixture-consultation-/);
    assert.deepEqual(fixture.unexpected, []);
    assert.ok(!fixture.calls.some(call => JSON.stringify(call).includes(unsent)));
    console.log(JSON.stringify({ chrome: (await cdp.send("Browser.getVersion")).product, trustedActivation: true, viewport: widthBefore,
      emptyErrorStates: true, reviewed: countReview(), registered: countRegister(), messages: countMessages(),
      failedMessageRestored: true, oneRetry: true, composerGap: emptyComposer.formGap, chatOverflow: overflow, nativeComposerGap: nativeComposer?.gap ?? null,
      confirms: countConfirm(), confirmedPlanReads: 1, restoredDraft: true, fallback: true, listHidden: true,
      removalProposals: fixture.count(removalPath), reusedExistingComposition: true, restoredHiddenComposition: true,
      separatelyRegisteredComposition: true, restoredConsultationWithKeyboard: true,
      consultationMessages: countMessages() - initialConsultations, comparisonSelections: fixture.count(selectPath), providerCalls: 0 }));
  } finally {
    fixture.releasePending();
    try { await context?.close(); }
    finally { await new Promise(done => server.close(done)); }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
