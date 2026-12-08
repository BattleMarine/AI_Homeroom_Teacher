// API 대역 UI 검사이며 실제 제공사·DB를 호출하지 않는다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.R3_PLAYWRIGHT_MODULE);
async function main() {
  const browser = await chromium.launch({ executablePath: process.env.R3_BROWSER_EXE, headless: true });
  try {
    const page = await browser.newPage(); let created, confirms = 0, chatFailure = false, hasPlan = false, recorded = false, rejectRecord = false, progressConflict = "", readsFail = false;
    const progressBodies = []; let candidateCalls = 0, chatCalls = 0, reviewCalls = 0, accessCalls = 0;
    const pageErrors = []; page.on("pageerror", error => pageErrors.push(error.message));
    const basis = { planId: null, currentVersionId: null, planRevision: 0, completionRevision: 0, sourceHash: "a".repeat(64) };
    const catalog = { kind: "catalog", subjectCode: "수학", courseId: "same-id" };
    const user = { kind: "user", sourceId: "same-id", versionId: "version" };
    const metadata = { providerId: null, providerName: "다른 제공처", externalId: null };
    const source = { snapshotSchema: "metadata-v1", kind: "user", sourceId: user.sourceId, versionId: user.versionId, versionNumber: 1, ownerStudentId: "가상학생", visibility: "private",
      title: "개인 목록", subjectCode: "수학", source: metadata, items: [{ itemId: "user-item", title: "개인 강의", sequence: 0, durationSeconds: 120, source: metadata }], metadataHash: "b".repeat(64) };
    const lessons = Array.from({ length: 130 }, (_, index) => ({ id: `lesson-${index}`, courseId: "same-id", sequence: index,
      lectureNumber: index + 1, title: `공개 강의 ${index + 1} 매우 긴 강의 제목과 학습 단원 설명을 포함한 실제에 가까운 날짜별 예정 구간`, lessonType: "lecture", duration: { display: "2분", seconds: 120 }, sourceUrl: null }));
    const items = [...lessons.map(lesson => ({ itemKey: `item-${lesson.id}`, courseId: "same-id", lessonId: lesson.id, subjectCode: "수학", durationSeconds: 120 })),
      { itemKey: "personal", courseId: "user:same-id:version", lessonId: "user:user-item", subjectCode: "수학", durationSeconds: 120, reference: { kind: "user", sourceId: "same-id", versionId: "version", itemId: "user-item" } }];
    const assignments = items.map((item, index) => ({ itemKey: item.itemKey, segmentKey: `segment-${index}`, date: "2026-10-30", order: index,
      courseId: item.courseId, lessonId: item.lessonId, subjectCode: item.subjectCode, startOffsetSeconds: 0, endOffsetSeconds: 120, durationSeconds: 120 }));
    const candidate = { format: "sources-v1", sourceSnapshots: [source], catalogSnapshot: [{ subjectCode: "수학", catalog: {
      course: { id: "same-id", title: "공개 강좌", provider: { id: "provider-id", name: "공개 제공처" }, sourceUrl: null }, lessons } }],
      items, assignments, normalizedDays: [{ date: "2026-10-30", capacitySeconds: 3600 }],
      conditions: { startDate: "2026-10-30", deadlineDate: "2026-11-30", availableSecondsPerDay: 3600, dateOverrides: [] } };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (!path.startsWith("/api/")) return route.continue();
      const body = route.request().method() === "POST" ? route.request().postDataJSON() : {};
      const reply = json => route.fulfill({ json });
      if (path === "/api/llm-chat/students") return reply({ students: [{ studentId: "가상학생", hasLearningPlan: false }, { studentId: "다른학생", hasLearningPlan: false }] });
      if (path === "/api/llm-chat/bind") return reply({ studentId: body.studentId, bindingToken: "fixture-token", expiresAt: "later" });
      if (path === "/api/learning-source-reviews") { reviewCalls++; return reply({}); }
      if (path === "/api/learning-sources/same-id/versions/version/access/query") {
        accessCalls++; if (accessCalls === 1) return route.fulfill({ status: 503, json: { code: "SOURCE_ACCESS_UNAVAILABLE" } });
        return reply({ access: { revision: 1, sourceUrl: null, items: [{ itemId: "user-item", url: "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123" }] } });
      }
      if (path === "/api/learning-sources/catalogs/same-id/access/query") return reply({ access: { sourceUrl: null, items: [] } });
      if (path === "/api/learning-sources/candidates/query") { candidateCalls++; return reply({ candidates: [
        { selection: catalog, title: "같은 이름", subjectCode: "수학", providerName: "공개 제공처", visibility: "public", itemCount: 1, totalDurationSeconds: 120 },
        { selection: user, title: "같은 이름", subjectCode: "수학", providerName: "다른 제공처", visibility: "private", itemCount: 1, totalDurationSeconds: 120 },
      ] }); }
      if (path === "/api/source-learning-plans/messages") chatCalls++;
      if (path === "/api/source-learning-plans/messages" && chatFailure) return route.fulfill({ status: 502, json: { message: "설명 실패", stateChanged: false,
        toolResults: [{ kind: "error", code: "SUBJECT_COURSE_MISMATCH", message: "과목을 확인해주세요.", field: "subjectCode", nextAction: "정정", retryable: true, stateChanged: false }],
        proposalCards: ["error-one", "error-two"].map(proposalId => ({ kind: "proposed", proposal: { proposalId, studentId: "가상학생", expectedBasis: basis }, candidate,
          diff: { affectedDates: [], changedSegmentKeys: [] }, warnings: [] })),
        sourceDraftCards: ["보존된 초안", "두 번째 보존 초안"].map(title => ({ draft: { title, items: [] }, issues: [], requiresOrderConfirmation: true })) } });
      if (path === "/api/source-learning-plans/messages") return reply({ message: { role: "assistant", content: "초안을 확인해주세요." },
        toolResults: [{ kind: "error", code: "INVALID_SOURCE", message: "선택을 확인해주세요.", issues: [{ field: "source", message: "원본 확인" }], nextAction: "정정", retryable: true, stateChanged: false }], proposalCards: [],
        sourceDraftCards: [{ draft: { title: "대화 초안", subjectCode: "수학", orderConfirmed: false, items: [{ title: "강의", sequence: 0 }] },
          issues: [{ rowIndex: 0, field: "durationSeconds", code: "MISSING", message: "시간을 입력해주세요." }], requiresOrderConfirmation: true }] });
      if (path === "/api/source-learning-plans/proposals/create") {
        created = body;
        return reply({ kind: "proposed", proposal: { proposalId: "proposal", expectedBasis: basis }, candidate,
          diff: { affectedDates: [], changedSegmentKeys: [] }, warnings: [] });
      }
      if (path === "/api/source-learning-plans/proposals/proposal/confirm") { confirms++; assert.deepEqual(body.expectedBasis, basis); hasPlan = true; return reply({ replayed: false }); }
      if (path === "/api/source-learning-plans/current") {
        if (readsFail) return route.fulfill({ status: 503, json: { code: "DATABASE_UNAVAILABLE", message: "계획 조회 실패" } });
        if (!hasPlan) return route.fulfill({ status: 404, json: { code: "LEARNING_PLAN_NOT_FOUND", message: "없음" } });
        const day = { date: "2026-10-30", totalSeconds: 3600, spentSeconds: 0, remainingSeconds: 3600, scheduledSeconds: 120, remainingScheduledSeconds: 120 };
        const recordItem = { ...items.at(-1), lessonTitle: "개인 강의", courseTitle: "개인 목록", metadataMissing: false, completed: false,
          feedbackSubmitted: false, positionSeconds: recorded ? 35 : 0, remainingSeconds: recorded ? 85 : 120 };
        return reply({ plan: { studentId: "가상학생" }, basis: { ...basis, planId: "plan", currentVersionId: "version", planRevision: 1 },
          version: { versionNumber: 1, candidate }, learningView: { todayDate: day.date, items: [recordItem], assignments: [], days: [day], today: { ...day, inPlanPeriod: true, assignments: [] } } });
      }
      if (path === "/api/source-learning-plans/progress") {
        progressBodies.push(body);
        if (progressConflict) return route.fulfill({ status: 409, json: { code: progressConflict, message: `기록 충돌 ${progressConflict}` } });
        if (rejectRecord) return route.fulfill({ status: 422, json: { code: "INVALID_PROGRESS", message: "기록 입력 거절" } });
        if (!recorded) { recorded = true; return route.fulfill({ status: 502, json: { code: "RESPONSE_LOST", message: "기록 응답 유실" } }); }
        return reply({ progress: { positionSeconds: 35 }, replayed: true });
      }
      if (path === "/api/source-learning-plans/proposals/rebalance") return reply({ kind: "proposed", proposal: { proposalId: "rebalance", expectedBasis: body.expectedBasis },
        candidate, diff: { affectedDates: ["2026-10-30"], changedSegmentKeys: ["segment-0"] }, warnings: ["확인 안내"] });
      throw new Error("예상하지 못한 요청: " + path);
    });
    await page.goto(process.env.R3_VERIFY_URL + "?view=lists", { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.getByLabel("학습할 학생").selectOption("가상학생");
    await page.setViewportSize({ width: 390, height: 844 });
    const unsafeUrl = "https://example.invalid/private?signature=fixture";
    await page.getByLabel("목록 링크 (선택)").fill(unsafeUrl);
    await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByText(/검증되지 않은 링크가 있어 전송하지 않았습니다/).waitFor();
    assert.equal(reviewCalls, 0); assert.equal(await page.getByLabel("목록 링크 (선택)").inputValue(), unsafeUrl);
    assert.equal((await page.getByRole("alert").allTextContents()).some(value => value.includes(unsafeUrl)), false);
    await page.getByLabel("목록 링크 (선택)").fill("");
    await page.getByLabel("후보 검색어").fill(unsafeUrl);
    await page.getByRole("button", { name: "후보 조회", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: /링크|주소/ }).waitFor(); assert.equal(candidateCalls, 0);
    await page.getByLabel("후보 검색어").fill("");
    await page.getByLabel("대화 메시지").fill(unsafeUrl);
    await page.getByRole("button", { name: "대화 보내기" }).click();
    await page.getByRole("alert").filter({ hasText: /링크|주소/ }).waitFor(); assert.equal(chatCalls, 0);
    assert.equal(await page.getByLabel("대화 메시지").inputValue(), unsafeUrl);
    await page.getByLabel("대화 메시지").fill("");
    const publicUrl = "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123";
    await page.getByLabel("대화 메시지").fill(publicUrl);
    await page.getByRole("button", { name: "대화 보내기" }).click();
    await page.getByRole("alert").filter({ hasText: /링크|주소/ }).waitFor(); assert.equal(chatCalls, 0);
    assert.equal(await page.getByLabel("대화 메시지").inputValue(), publicUrl);
    await page.getByLabel("대화 메시지").fill("");
    await page.getByRole("button", { name: "후보 조회", exact: true }).click();
    const publicCandidate = page.getByLabel(/같은 이름.*공개 제공처/); const privateCandidate = page.getByLabel(/같은 이름.*다른 제공처/);
    await publicCandidate.check(); await privateCandidate.check();
    await page.getByLabel("마감일", { exact: true }).fill("2026-11-30");
    await page.getByLabel("평소 하루 총시간(초)").fill("3600");
    await page.getByRole("button", { name: "계획 생성 제안" }).click();
    const proposalRegion = page.getByRole("region", { name: "계획 변경안" });
    await proposalRegion.waitFor();
    assert.equal(await proposalRegion.locator("details").evaluate(details => details.open), false);
    await proposalRegion.getByText("날짜별 변경 상세", { exact: true }).click();
    assert.equal(await proposalRegion.locator("li:visible").count(), 131);
    assert.deepEqual(created.sourceSelections, [catalog, user]); assert.equal(confirms, 0);
    await page.getByRole("button", { name: "변경안을 확인하고 적용" }).click();
    await page.getByText(/계획이 확정됐습니다/).waitFor(); assert.equal(confirms, 1);
    await page.getByText("공개 강좌 · 공개 제공처", { exact: true }).waitFor();
    await page.getByText("링크 없음 · 수동 기록 가능").waitFor();
    await page.getByText(/일부 학습 링크를 불러오지 못했습니다/).waitFor();
    assert.equal(await page.getByRole("button", { name: "전체 재편성 제안" }).isEnabled(), true);
    await page.getByRole("button", { name: "링크 다시 조회" }).click();
    await page.getByRole("link", { name: "학습 자료 열기" }).waitFor();
    await page.locator("#llm-record-item").selectOption("personal");
    await page.getByLabel("영상 처음부터 실제 도달 위치 (초)").fill("35");
    await page.getByLabel("이번 기록의 실제 사용시간 (초)").fill("20");
    await page.getByRole("button", { name: "진도·완료 기록 저장" }).click();
    await page.getByText(/기록 응답 유실/).waitFor();
    assert.equal(await page.getByLabel("학습할 학생").isDisabled(), true);
    assert.equal(await page.getByText("공개 강좌 · 공개 제공처", { exact: true }).count(), 1);
    await page.getByRole("button", { name: "같은 기록 재시도" }).click();
    await page.getByText(/기록을 저장했습니다/).waitFor();
    assert.deepEqual(progressBodies[0], progressBodies[1]);
    assert.notEqual(progressBodies[0].idempotencyKey, "");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.getByLabel("영상 처음부터 실제 도달 위치 (초)").fill("50");
    await page.getByLabel("이번 기록의 실제 사용시간 (초)").fill("10");
    rejectRecord = true;
    await page.getByRole("button", { name: "진도·완료 기록 저장" }).click();
    await page.getByText(/기록 입력 거절/).waitFor();
    await page.getByRole("button", { name: "거절된 기록을 종료하고 새 기록으로 수정" }).click();
    await page.getByLabel("이번 기록의 실제 사용시간 (초)").fill("11");
    rejectRecord = false;
    await page.getByRole("button", { name: "진도·완료 기록 저장" }).click();
    await page.waitForFunction(() => !document.querySelector("#llm-record-spent").disabled);
    assert.notEqual(progressBodies[2].idempotencyKey, progressBodies[3].idempotencyKey);
    assert.equal(progressBodies[3].spentSeconds, 11);
    await page.getByLabel("영상 처음부터 실제 도달 위치 (초)").fill("35");
    await page.getByLabel("이번 기록의 실제 사용시간 (초)").fill("0");
    progressConflict = "INVALID_STATE";
    await page.getByRole("button", { name: "진도·완료 기록 저장" }).click();
    await page.getByText(/기록 충돌 INVALID_STATE/).waitFor();
    await page.getByRole("button", { name: "거절된 기록을 종료하고 새 기록으로 수정" }).click();
    await page.getByLabel("영상 처음부터 실제 도달 위치 (초)").fill("55");
    progressConflict = "BASIS_CONFLICT";
    await page.getByRole("button", { name: "진도·완료 기록 저장" }).click();
    await page.getByText(/기록 충돌 BASIS_CONFLICT/).waitFor();
    const edit = page.getByRole("button", { name: "거절된 기록을 종료하고 새 기록으로 수정" });
    assert.equal(await edit.isDisabled(), true);
    readsFail = true;
    await page.getByRole("button", { name: "현재 계획 조회" }).click();
    await page.getByText(/계획 조회 실패/).waitFor();
    assert.equal(await edit.isDisabled(), true);
    readsFail = false;
    await page.getByRole("button", { name: "현재 계획 조회" }).click();
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(b => b.textContent.includes('거절된 기록을 종료') && !b.disabled));
    await edit.click();
    progressConflict = "IDEMPOTENCY_CONFLICT";
    await page.getByRole("button", { name: "진도·완료 기록 저장" }).click();
    await page.getByText(/기록 충돌 IDEMPOTENCY_CONFLICT/).waitFor();
    assert.equal(await edit.count(), 0);
    const conflictBody = progressBodies.at(-1);
    await page.getByRole("button", { name: "같은 기록 재시도" }).click();
    await page.getByText(/기록 충돌 IDEMPOTENCY_CONFLICT/).waitFor();
    assert.deepEqual(progressBodies.at(-1), conflictBody);
    progressConflict = "";
    await page.getByRole("button", { name: "같은 기록 재시도" }).click();
    await page.waitForFunction(() => !document.querySelector("#llm-record-spent").disabled);
    await page.setViewportSize({ width: 320, height: 700 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "전체 재편성 제안" }).click();
    await proposalRegion.waitFor();
    assert.equal(await proposalRegion.locator("details").evaluate(details => details.open), false);
    await proposalRegion.getByText("날짜별 변경 상세", { exact: true }).click();
    await proposalRegion.getByText("날짜별 배정 시간은 그대로입니다.", { exact: true }).waitFor();
    assert.equal(await proposalRegion.locator("li:visible").count(), 0);
    assert.deepEqual(pageErrors, []);
    await page.getByLabel("대화 메시지").fill("강의 목록을 초안으로 정리해줘");
    await page.getByRole("button", { name: "대화 보내기" }).click();
    await page.getByText("시간을 입력해주세요.").waitFor();
    await page.getByRole("button", { name: "초안을 입력란에서 정정하기" }).click();
    assert.equal(await page.getByLabel("목록 제목").inputValue(), "대화 초안");
    assert.equal(await page.getByLabel("명시된 학습 순서를 확인했습니다").isChecked(), false);
    chatFailure = true;
    await page.getByLabel("대화 메시지").fill("실패해도 보존할 입력");
    await page.getByRole("button", { name: "대화 보내기" }).click();
    await page.getByText(/대화 설명은 실패했습니다.*과목을 확인해주세요/).waitFor();
    assert.equal(await page.getByLabel("대화 메시지").inputValue(), "실패해도 보존할 입력");
    await page.getByText("보존된 초안", { exact: false }).waitFor();
    await page.getByText("두 번째 보존 초안", { exact: false }).waitFor();
    assert.equal(await page.getByRole("region", { name: "대화 목록 초안" }).count(), 3);
    assert.equal(await page.getByRole("region", { name: "다른 변경안" }).count(), 2);
    await page.getByRole("region", { name: "다른 변경안" }).first().getByRole("button", { name: "이 변경안 검토" }).click();
    assert.equal(await page.getByRole("region", { name: "다른 변경안" }).count(), 2);
    await page.getByLabel("학습할 학생").selectOption("다른학생");
    await page.waitForFunction(() => !document.querySelector('select').disabled);
    assert.equal(await page.getByLabel("대화 메시지").inputValue(), "");
    assert.equal(await page.getByRole("region", { name: "대화 목록 초안" }).count(), 0);
    assert.equal(await page.evaluate(() => localStorage.length), 0);
    console.log("후보 출처·동명 선택·혼합 제안·명시 확정·대화 초안 정정 통과 (API 대역)");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
