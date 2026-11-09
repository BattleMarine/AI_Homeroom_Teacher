// 테스트 응답은 브라우저 경계에서만 대체한다. 실제 DB·LLM은 호출하지 않는다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.R3_PLAYWRIGHT_MODULE);

async function main() {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    const assignment = { itemKey: "item", segmentKey: "segment", lessonId: "lesson", courseId: "course", subjectCode: "국어",
      date: "2026-10-13", order: 0, startOffsetSeconds: 0, endOffsetSeconds: 3000, durationSeconds: 3000,
      lessonTitle: "국어의 첫걸음", courseTitle: "국어 실전 과정", remainingSeconds: 3000, completed: false, lectureNumber: 1 };
    const day = { date: assignment.date, totalSeconds: 7200, spentSeconds: 0, scheduledSeconds: 3000, remainingSeconds: 7200, remainingScheduledSeconds: 3000 };
    const candidate = { conditions: { startDate: day.date, deadlineDate: "2026-11-12", availableSecondsPerDay: 7200, dateOverrides: [] },
      assignments: [assignment], items: [{ ...assignment }], catalogSnapshot: [{ subjectCode: "국어", catalog: {
        course: { id: "course", title: "국어 실전 과정", sourceUrl: "https://www.ebsi.co.kr/" },
        lessons: [{ id: "lesson", title: assignment.lessonTitle, sourceUrl: "javascript:alert(1)" }] } }] };
    const plan = { plan: { studentId: "student-one" }, basis: { planId: "plan", currentVersionId: "v1", planRevision: 1, completionRevision: 0 },
      version: { candidate, versionNumber: 1 }, assignments: [assignment], completions: [], progress: [], days: [day],
      learningView: { todayDate: day.date, days: [day], assignments: [assignment], today: { ...day, inPlanPeriod: true, assignments: [assignment] },
        items: [{ ...assignment, positionSeconds: 0, feedbackSubmitted: false, metadataMissing: false }] } };
    let readFails = false, noLinks = false, messages = 0, writes = 0;
    await page.route("**/api/**", route => {
      const path = new URL(route.request().url()).pathname;
      if (!path.startsWith("/api/")) return route.continue();
      const body = route.request().postDataJSON();
      const reply = (json, status = 200) => route.fulfill({ json, status });
      if (path.endsWith("/status")) return reply({ configured: true, toolsEnabled: true });
      if (path.endsWith("/students")) return reply({ students: [{ studentId: "student-one", hasLearningPlan: true }, { studentId: "student-two", hasLearningPlan: false }] });
      if (path.endsWith("/bind")) return reply({ studentId: body.studentId, bindingToken: body.studentId });
      if (path.endsWith("/current")) {
        if (readFails) return reply({ code: "UNAVAILABLE", message: "테스트 조회 실패" }, 503);
        if (body.bindingToken === "student-two") return reply({ code: "NOT_FOUND" }, 404);
        const snapshot = structuredClone(plan);
        if (noLinks) { snapshot.version.candidate.catalogSnapshot[0].catalog.course.sourceUrl = null;
          snapshot.version.candidate.catalogSnapshot[0].catalog.lessons[0].sourceUrl = null; }
        return reply(snapshot);
      }
      if (path.endsWith("/messages")) { messages++; return reply({ message: { role: "assistant", content: "서버에서 전달한 대화입니다." }, proposalCards: [], toolResults: [] }); }
      writes++; return reply({ code: "UNEXPECTED" }, 500);
    });
    await page.goto(process.env.R3_VERIFY_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.locator("#hr-student option[value='student-one']").waitFor({ state: "attached" }).catch(async error => {
      console.error(await page.locator(".hr-account, .hr-alert").allTextContents(), errors); throw error;
    });
    await page.locator("#hr-student").selectOption("student-one");
    const card = page.locator(".hr-today .hr-lesson").first();
    await card.waitFor();
    assert.match(await card.innerText(), /국어의 첫걸음/);
    await card.click();
    assert.equal(await page.locator("dialog").evaluate(element => element.open), true);
    assert.equal(await page.getByRole("link", { name: "강좌 페이지 열기" }).getAttribute("href"), "https://www.ebsi.co.kr/");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("dialog").evaluate(element => element.open), false);
    noLinks = true;
    await page.locator(".hr-account").getByRole("button", { name: "계획 다시 조회" }).click();
    await page.waitForFunction(() => !document.querySelector("#hr-student").disabled);
    await card.click();
    await page.getByText(/유효한 강의·강좌 링크가 없습니다/).waitFor();
    assert.equal(await page.getByRole("link", { name: /페이지 열기/ }).count(), 0);
    await page.getByRole("button", { name: "진도·완료·피드백 기록하기" }).click();
    await page.locator("#llm-record-item").waitFor();
    assert.equal(await page.locator("#llm-record-item").inputValue(), "item");
    await page.locator("#llm-input").fill("현재 계획을 설명해줘");
    await page.getByRole("button", { name: "보내기", exact: true }).click();
    await page.getByText("서버에서 전달한 대화입니다.", { exact: true }).waitFor();
    await page.getByRole("link", { name: "학습 여정", exact: true }).click();
    await page.getByRole("link", { name: "담임과 대화", exact: true }).click();
    await page.getByText("서버에서 전달한 대화입니다.", { exact: true }).waitFor();
    await page.getByRole("link", { name: "학습 여정", exact: true }).click();
    readFails = true;
    await page.locator(".hr-account").getByRole("button", { name: "계획 다시 조회" }).click();
    await page.getByRole("alert").waitFor();
    assert.match(await card.innerText(), /국어의 첫걸음/);
    readFails = false;
    await page.setViewportSize({ width: 390, height: 844 });
    if (process.env.R3_SCREENSHOT_PREFIX) await page.screenshot({ path: process.env.R3_SCREENSHOT_PREFIX + "-board-mobile.png", fullPage: true });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole("link", { name: "담임과 대화", exact: true }).click();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.locator("#hr-student").selectOption("student-two");
    await page.getByText("먼저 대화할 학생을 선택해주세요.").waitFor({ state: "hidden" });
    assert.equal(await page.getByText("서버에서 전달한 대화입니다.", { exact: true }).count(), 0);
    assert.equal(messages, 1); assert.equal(writes, 0); assert.deepEqual(errors, []);
    await page.goto(process.env.R3_VERIFY_URL + "?view=demo", { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.getByText(/기존 데모: 사전 정의된 추천 흐름/).waitFor();
    assert.equal(await page.getByRole("link", { name: "공통 후보 추천 보기" }).getAttribute("href"), "/?view=lists");
    console.log("PASS: 보드·채팅 상태 공유, 학생 격리, 팝업·Escape, 링크 부재의 수동 기록 진입, 안전한 원본 링크, 조회 실패 시 보존, 모바일 레이아웃. 실제 DB/LLM 호출 0건.");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
