// 실제 확장 설치·DB·LLM이 아닌 일반 브라우저 API 대역 검사.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);
async function main() {
  const browser = await chromium.launch({ executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage(); const calls = []; let confirmCount = 0, bConfirmCount = 0, currentError = "NOT_FOUND", currentStudent = "A", wrongOwner = true, failARead = false;
    const meta = { providerId: null, providerName: null, externalId: null, url: null };
    const personal = { kind: "user", sourceId: "private-id", versionId: "version-id", versionNumber: 1, ownerStudentId: "A", title: "새 목록", subjectCode: "국어", source: meta,
      items: [{ itemId: "personal-item", title: "개인 강의", sequence: 1, durationSeconds: 120, source: meta }] };
    const catalog = { subjectCode: "수학", catalog: { course: { id: "catalog-id", title: "기존 강좌", provider: { name: "기존 제공처" }, sourceUrl: null },
      lessons: [{ id: "lesson-id", title: "기존 강의", sourceUrl: null }] } };
    const item = { itemKey: "existing-item", courseId: "catalog-id", lessonId: "lesson-id", subjectCode: "수학", durationSeconds: 120 };
    const personalItem = { itemKey: "personal-key", courseId: "user:private-id:version-id", lessonId: "user:personal-item", subjectCode: "국어", durationSeconds: 120,
      reference: { kind: "user", sourceId: "private-id", versionId: "version-id", itemId: "personal-item" } };
    const assignment = { itemKey: item.itemKey, segmentKey: "segment", date: "2026-11-09", order: 0, durationSeconds: 120, startOffsetSeconds: 0, endOffsetSeconds: 120,
      lessonTitle: "기존 강의", remainingSeconds: 120 };
    const candidate = { catalogSnapshot: [catalog], items: [item], assignments: [assignment], normalizedDays: [{ date: assignment.date, capacitySeconds: 3600 }],
      conditions: { startDate: assignment.date, deadlineDate: "2026-12-31", availableSecondsPerDay: 3600, dateOverrides: [] } };
    const withPersonal = { ...candidate, format: "sources-v1", sourceSnapshots: [personal], items: [item, personalItem],
      assignments: [assignment, { ...assignment, itemKey: personalItem.itemKey, segmentKey: "personal-segment", order: 1 }] };
    const basis = { planId: "plan", currentVersionId: "current-version", planRevision: 1, completionRevision: 0, sourceHash: "a".repeat(64) };
    const day = { date: assignment.date, totalSeconds: 3600, spentSeconds: 0, remainingSeconds: 3600, scheduledSeconds: 120, remainingScheduledSeconds: 120 };
    const plan = { plan: { studentId: "A" }, basis, version: { versionNumber: 1, candidate }, learningView: { todayDate: day.date, items: [{ ...item,
      lessonTitle: "기존 강의", courseTitle: "기존 강좌", metadataMissing: false, completed: false, feedbackSubmitted: false, positionSeconds: 0, remainingSeconds: 120 }],
      assignments: [assignment], days: [day], today: { ...day, inPlanPeriod: true, assignments: [assignment] } } };
    let activePlan = plan;
    const proposal = { kind: "proposed", proposal: { proposalId: "proposal-id", studentId: "A", expectedBasis: basis },
      candidate: withPersonal, diff: { affectedDates: [assignment.date], changedSegmentKeys: ["segment"], addedSourceIds: [personal.sourceId] }, warnings: [] };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname; const method = route.request().method(); const body = method === "POST" ? route.request().postDataJSON() : null;
      calls.push({ path, method, body, credentials: route.request().headers().cookie, authorization: route.request().headers().authorization });
      const reply = (json, status = 200) => route.fulfill({ status, json });
      if (path === "/api/health") return reply({ status: "ok", service: "ai-homeroom-api" });
      if (path === "/api/course-catalogs") return reply({ courses: [] });
      if (path === "/api/llm-chat/students") return reply({ students: [{ studentId: "A" }, { studentId: "B" }] });
      if (path === "/api/llm-chat/bind") { currentStudent = body.studentId; return reply({ studentId: body.studentId, bindingToken: `token-${body.studentId}` }); }
      if (path === "/api/source-learning-plans/current") {
        if (body.bindingToken === "token-B") return reply({ code: currentError, message: "계획 조회 오류" }, currentError === "INTERNAL_ERROR" ? 500 : 404);
        if (failARead) return reply({ code: "INTERNAL_ERROR", message: "계획 조회 오류" }, 500);
        return reply(activePlan);
      }
      if (path === "/api/learning-sources/query") return reply({ sources: body.bindingToken === "token-A" ? [personal] : [{ ...personal, ownerStudentId: "B" }] });
      if (path === "/api/learning-sources/candidates/get") return reply({ source: personal });
      if (path.endsWith("/access/query")) return reply({ access: {sourceUrl:null,items:[]} });
      if (path === "/api/learning-sources/private-id/versions/version-id/query") return reply({ source: wrongOwner ? { ...personal, ownerStudentId: "B" } : personal });
      if (path === "/api/learning-sources/candidates/query") return reply({ candidates: body.bindingToken === "token-A" ? [
        { selection: { kind: "user", sourceId: "private-id", versionId: "version-id" }, title: "새 목록 후보", subjectCode: "국어", providerName: "직접 제공", visibility: "private", itemCount: 1, totalDurationSeconds: 120 },
        { selection: { kind: "catalog", subjectCode: "영어", courseId: "unapplied-id" }, title: "미적용 강좌", subjectCode: "영어", providerName: "다른 제공처", visibility: "public", itemCount: 1, totalDurationSeconds: 120 },
      ] : [{ selection: { kind: "catalog", subjectCode: "수학", courseId: "catalog-id" }, title: "공개 강좌", subjectCode: "수학", providerName: "공개 제공처", visibility: "public", itemCount: 1, totalDurationSeconds: 120 }] });
      if (path === "/api/source-learning-plans/proposals/rebalance") return reply(proposal);
      if (path === "/api/source-learning-plans/proposals/create") return reply({ ...proposal, proposal: { ...proposal.proposal, studentId: "B", expectedBasis: { ...basis, planId: null, currentVersionId: null, planRevision: 0 } } });
      if (path === "/api/source-learning-plans/proposals/proposal-id/confirm") { if (body.bindingToken === "token-B") { bConfirmCount++; return bConfirmCount === 1 ? reply({ code: "INVALID_REQUEST", message: "잘못된 요청" }, 422) : reply({ code: "REVISION_CONFLICT", message: "기준 변경" }, 409); } confirmCount++;
        activePlan = { ...plan, basis: { ...basis, currentVersionId: "added-version", planRevision: 2 }, version: { versionNumber: 2, candidate: withPersonal } };
        return confirmCount === 1 ? route.abort() : confirmCount === 2 ? reply({ code: "STUDENT_BINDING_INVALID", message: "학생 연결 만료" }, 401) : reply({ replayed: true }); }
      if (path === "/api/source-learning-plans/proposals/exclude-id/confirm") { activePlan = { ...plan, basis: { ...basis, currentVersionId: "excluded-version", planRevision: 3 },
        version: { versionNumber: 3, candidate: { ...candidate, format: "sources-v1", sourceSnapshots: [] } } }; return reply({ replayed: false }); }
      if (path === "/api/source-learning-plans/messages") return reply({ message: { role: "assistant", content: "서버 응답" },
        ...(body.consultation ? { consultation: { id: body.consultation.id, revision: body.consultation.revision + 1, conditions: {}, displayed: [] } } : {}),
        proposalCards: [{ ...proposal, candidate,
        proposal: { ...proposal.proposal, proposalId: body.bindingToken === "token-A" ? "exclude-id" : "extra-id", studentId: body.bindingToken === "token-A" ? "A" : "B",
          expectedBasis: body.bindingToken === "token-A" ? activePlan.basis : { ...basis, planId: null, currentVersionId: null, planRevision: 0 } } }], sourceDraftCards: [], toolResults: [] });
      if (path === "/api/source-learning-plans/progress") return reply({ progress: { positionSeconds: body.positionSeconds }, replayed: false });
      throw new Error("예상하지 못한 요청: " + path);
    });
    if (!process.env.EXTENSION_TEST_PAGE) await page.route("https://panel.test/**", route => {
      const asset = new URL(route.request().url()).pathname;
      return /^\/(index\.html|assets\/[\w.-]+)$/.test(asset) ? route.fulfill({path:require("node:path").join(process.env.EXTENSION_TEST_BUILD || require("node:path").join(__dirname,"dist"),asset.slice(1))}) : route.abort();
    });
    await page.goto(process.env.EXTENSION_TEST_PAGE || "https://panel.test/index.html", { waitUntil: "domcontentloaded" });
    await page.getByLabel("학생 선택", { exact: true }).selectOption("A");
    const planTools = page.getByText("계획 도구·수동 학습 기록", { exact: true });
    const planRegion = page.getByRole("region", { name: "개인 목록 계획" });
    const board=page.getByRole("region",{name:"오늘 학습 보드"});
    await board.getByText(/오늘 총한도/).waitFor();
    assert.equal(await planRegion.isVisible(), false);
    // 권한을 거절해도 조회와 진도 폼은 잠기지 않아야 한다.
    await page.evaluate(()=>{globalThis.chrome.permissions={request:async()=>false};});
    const reminderSettings = page.getByText("학습 알림 설정", { exact: true });
    assert.equal(await page.getByLabel("다음 알림 시각").isVisible(), false);
    await reminderSettings.focus(); await reminderSettings.press("Enter");
    await page.getByLabel("다음 알림 시각").fill("20:00");
    await page.getByRole("button",{name:"선택한 시각에 알림 예약"}).click();
    await page.getByText(/알림을 허용하지 않았습니다/).waitFor();
    await board.getByRole("button",{name:"들은 분량 기록",exact:true}).click();
    await planRegion.getByText(/서버 계획 버전/).waitFor();
    await page.waitForFunction(key=>document.querySelector("#llm-record-item")?.value===key,item.itemKey,{timeout:4000});
    assert.equal(await page.getByLabel("기록할 강의",{exact:true}).inputValue(),item.itemKey);
    assert.equal(calls.filter(entry=>entry.path.endsWith("/progress")).length,0);
    await board.getByRole("button",{name:"담임과 일정 조율"}).click();
    assert.ok(await page.getByLabel("대화 메시지").evaluate(el=>el===document.activeElement));
    const chatDraft = page.getByLabel("대화 메시지");
    await chatDraft.fill("먼저 남긴 초안");
    await board.getByRole("button", { name: "오늘은 시간이 부족해", exact: true }).click();
    assert.equal(await chatDraft.inputValue(), "먼저 남긴 초안");
    assert.ok(await chatDraft.evaluate(element => element === document.activeElement));
    assert.equal(calls.filter(entry => entry.path.endsWith("/messages")).length, 0);
    await chatDraft.fill("");
    await planRegion.getByRole("button", { name: "등록 목록 조회" }).click();
    await planRegion.getByRole("button", { name: "등록 목록 상세" }).click();
    await page.getByText(/학생의 원본·버전 응답이 일치하지 않습니다/).waitFor();
    assert.equal(await page.getByText(/개인 강의.*2분/).count(), 0);
    wrongOwner = false; await planRegion.getByRole("button", { name: "등록 목록 상세" }).click();
    await page.getByText(/개인 강의.*2분/).waitFor();
    await planRegion.getByLabel(/^새 목록 · 국어 · 버전/).check();
    await page.getByRole("button", { name: "후보 조회", exact: true }).click();
    const privateCandidate = planRegion.getByLabel(/새 목록 후보.*직접 제공/);
    const notApplied = planRegion.getByLabel(/미적용 강좌.*다른 제공처/);
    await privateCandidate.check();
    await planRegion.getByRole("button", { name: "전체 재편성 제안" }).click();
    await page.getByRole("region", { name: "계획 변경안" }).waitFor();
    await notApplied.check();
    const replan = calls.find(entry => entry.path.endsWith("/proposals/rebalance"));
    assert.deepEqual(replan.body.sourceSelections, [{ kind: "catalog", subjectCode: "수학", courseId: "catalog-id" }, { kind: "user", sourceId: "private-id", versionId: "version-id" }]);
    await page.getByRole("button", { name: "변경안을 확인하고 적용" }).click();
    await page.getByRole("button", { name: "같은 변경안 확정 재시도" }).waitFor();
    assert.equal(await planRegion.getByLabel(/^새 목록 · 국어 · 버전/).isChecked(), true);
    assert.equal(await privateCandidate.isChecked(), true);
    assert.equal(await page.locator("#manual-student").isDisabled(), true);
    failARead = true; await page.getByRole("button", { name: "현재 계획 조회" }).click();
    await page.getByText(/계획 조회 오류/).waitFor();
    assert.equal(await page.getByRole("button", { name: "같은 변경안 확정 재시도" }).isDisabled(), false);
    failARead = false;
    await page.getByRole("button", { name: "같은 변경안 확정 재시도" }).click();
    await page.getByText(/학생 연결이 만료됐습니다/).waitFor();
    assert.equal(await page.getByRole("button", { name: "같은 변경안 확정 재시도" }).isDisabled(), false);
    assert.equal(await planRegion.getByLabel(/^새 목록 · 국어 · 버전/).isChecked(), true);
    await page.getByRole("button", { name: "같은 변경안 확정 재시도" }).click();
    await page.getByText(/이미 확정된 변경안의 재시도 결과/).waitFor();
    const confirmations = calls.filter(entry => entry.path.endsWith("/proposal-id/confirm"));
    assert.deepEqual(confirmations[0].body, confirmations[1].body); assert.deepEqual(confirmations[0].body, confirmations[2].body);
    assert.equal(await planRegion.getByLabel(/^새 목록 · 국어 · 버전/).isChecked(), false);
    assert.equal(await privateCandidate.isChecked(), false); assert.equal(await notApplied.isChecked(), true);
    await notApplied.uncheck();
    await page.getByText("직접 학습 목록 등록·조회", { exact: true }).click();
    await page.getByRole("button",{name:"내 등록 목록 다시 조회"}).click();
    const consult = page.getByRole("button",{name:"이 목록으로 계획 상담",exact:true});
    await consult.waitFor();
    const beforeConsult = calls.length; await consult.click();
    await page.getByText(/첨부된 목록: 새 목록 · 버전 1 · 1강/).waitFor();
    assert.equal(calls.length,beforeConsult);
    await page.getByLabel("대화 메시지").fill("일정을 설명해주세요"); await page.getByRole("button", { name: "대화 보내기" }).click();
    await page.getByText("서버 응답").waitFor();
    const sent = calls.findLast(c => c.path.endsWith("/messages")).body;
    assert.deepEqual(sent.messages.at(-1), { role: "user", content: "일정을 설명해주세요" });
    assert.deepEqual(sent.consultation.selection, { kind:"user", sourceId: personal.sourceId, versionId: personal.versionId });
    assert.match(sent.consultation.id, /^[0-9a-f-]{36}$/);
    assert.equal(sent.consultation.revision, 0);
    failARead = true;
    await page.getByRole("button", { name: "변경안을 확인하고 적용" }).click();
    await page.getByText(/계획이 확정됐습니다/).waitFor();
    await page.getByText(/계획 조회 오류/).waitFor();
    await board.getByText(/마지막 조회 결과입니다/).waitFor();
    assert.equal(await board.getByRole("article", { name: "오늘 이어 듣기" }).evaluate(element => element === document.activeElement), false);
    await planRegion.getByText("서버 계획 버전 2", { exact: true }).waitFor();
    failARead = false;
    await board.getByRole("button", { name: "보드 다시 조회" }).click();
    await planRegion.getByText("서버 계획 버전 3", { exact: true }).waitFor();
    await page.getByRole("button", { name: "전체 재편성 제안" }).click();
    const laterReplan = calls.filter(entry => entry.path.endsWith("/proposals/rebalance")).at(-1);
    assert.deepEqual(laterReplan.body.sourceSelections, [{ kind: "catalog", subjectCode: "수학", courseId: "catalog-id" }]);
    await page.locator("#llm-record-item").selectOption("existing-item");
    await page.getByLabel("영상 처음부터 실제 도달 위치 (초)").fill("40");
    await page.getByLabel("이번 기록의 실제 사용시간 (초)").fill("40");
    await page.getByRole("button", { name: "진도·완료 기록 저장" }).click();
    await page.getByText(/기록을 저장했습니다/).waitFor();
    assert.equal(calls.filter(entry => entry.path.endsWith("/progress")).length, 1);
    await page.getByLabel("학생 선택", { exact: true }).selectOption("B");
    await page.getByText(/계획 조회 오류/).waitFor();
    await planTools.click();
    assert.equal(await page.getByRole("button", { name: "계획 생성 제안" }).isDisabled(), true);
    assert.equal(await page.getByText("서버 응답").count(), 0);
    currentError = "LEARNING_PLAN_NOT_FOUND";
    await page.getByRole("button", { name: "현재 계획 조회" }).click();
    await page.waitForFunction(() => !document.querySelector('.llm-chat textarea').disabled);
    await page.getByRole("button", { name: "등록 목록 조회", exact: true }).click();
    await planRegion.getByLabel(/^새 목록 · 국어 · 버전/).check();
    await page.getByRole("button", { name: "후보 조회", exact: true }).click();
    await planRegion.getByLabel(/공개 강좌.*공개 제공처/).check();
    await page.getByLabel("마감일", { exact: true }).fill("2026-12-31");
    await page.getByLabel("평소 하루 총시간(초)").fill("3600");
    await page.getByRole("button", { name: "계획 생성 제안" }).click();
    await page.getByRole("region", { name: "계획 변경안" }).waitFor();
    const create = calls.find(entry => entry.path.endsWith("/proposals/create"));
    assert.deepEqual(create.body.sourceSelections, [{ kind: "user", sourceId: "private-id", versionId: "version-id" }, { kind: "catalog", subjectCode: "수학", courseId: "catalog-id" }]);
    await page.getByLabel("대화 메시지").fill("다른 안을 보여줘"); await page.getByRole("button", { name: "대화 보내기" }).click();
    const other = page.getByRole("button", { name: "이 변경안 검토" }); await other.waitFor();
    for (const failure of ["NOT_FOUND", "INTERNAL_ERROR"]) {
      currentError = failure; await page.getByRole("button", { name: "현재 계획 조회" }).click();
      await page.getByText(/계획 조회 오류/).waitFor();
      await page.getByText("오늘 계획을 확인하지 못했습니다.").waitFor();
      assert.equal(await page.getByText("현재 등록된 개인 계획 없음").count(), 0);
      assert.equal(await page.getByRole("button", { name: "변경안을 확인하고 적용" }).isDisabled(), true);
      assert.equal(await other.isDisabled(), true);
      const countBefore = calls.length;
      await page.getByRole("button", { name: "변경안을 확인하고 적용" }).evaluate(button => { button.disabled = false; button.click(); button.disabled = true; });
      await other.evaluate(button => { button.disabled = false; button.click(); button.disabled = true; });
      assert.equal(calls.length, countBefore);
    }
    currentError = "LEARNING_PLAN_NOT_FOUND"; await page.getByRole("button", { name: "현재 계획 조회" }).click();
    await page.waitForFunction(() => !document.querySelector('.llm-chat textarea').disabled);
    await page.getByRole("button", { name: "변경안을 확인하고 적용" }).click();
    await page.getByText(/서버가 확정을 거절했습니다/).waitFor();
    assert.equal(await page.getByRole("button", { name: "변경안을 확인하고 적용" }).isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: "같은 변경안 확정 재시도" }).count(), 0);
    assert.equal(await planRegion.getByLabel(/^새 목록 · 국어 · 버전/).isChecked(), true);
    await page.getByRole("button", { name: "현재 계획 조회" }).click();
    await page.waitForFunction(() => !document.querySelector('.llm-chat textarea').disabled);
    await page.getByRole("button", { name: "변경안을 확인하고 적용" }).click();
    await page.getByText(/변경안이 오래됐습니다/).waitFor();
    assert.equal(await page.getByRole("button", { name: "변경안을 확인하고 적용" }).isDisabled(), true);
    assert.equal(currentStudent, "B"); assert.ok(calls.every(entry => !entry.credentials && !entry.authorization));
    console.log("공통 계획: 기존+신규 합집합·확정 동일 기준 재시도·학생 격리·404 구분 통과 (API 대역)");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
