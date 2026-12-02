// 테스트 빌드·가상 Chrome API·API 대역 검사. 실제 설치 확장이나 사이트를 사용하지 않는다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);
async function main() {
  const browser = await chromium.launch({ executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true,
    ...(process.env.EXTENSION_TEST_SECURE_ORIGIN ? { args: [`--unsafely-treat-insecure-origin-as-secure=${process.env.EXTENSION_TEST_SECURE_ORIGIN}`] } : {}) });
  try {
    const page = await browser.newPage(); const writes = [];
    assert.ok(process.env.EXTENSION_TEST_VIDEO_URL, "격리된 테스트 영상 주소가 필요합니다.");
    await page.addInitScript(fixture => {
      window.fixtureTabUrl = fixture; window.fixtureReads = 0;
      Object.defineProperty(window, "chrome", { value: { tabs: { async query() { return [{ id: 7, url: window.fixtureTabUrl }]; } },
        scripting: { async executeScript() { window.fixtureReads++; return [{ result: 35 }]; } } }, configurable: true });
    }, process.env.EXTENSION_TEST_VIDEO_URL);
    const day = { date: "2026-11-20", totalSeconds: 300, spentSeconds: 0, remainingSeconds: 300, scheduledSeconds: 0, remainingScheduledSeconds: 0 };
    const item = { itemKey: "item", lessonId: "lesson", courseId: "course", subjectCode: "math", durationSeconds: 120, lessonTitle: "가상 강의", courseTitle: "가상 강좌",
      lectureNumber: 1, metadataMissing: false, positionSeconds: 0, remainingSeconds: 120, completed: false, completedAt: null, feedbackSubmitted: false, feedback: null, feedbackSubmittedAt: null };
    const candidate = { sourceSnapshots: [], catalogSnapshot: [], items: [], assignments: [], normalizedDays: [], conditions: { startDate: day.date, deadlineDate: day.date, availableSecondsPerDay: 300, dateOverrides: [] } };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname; const reply = (json, status = 200) => route.fulfill({ json, status });
      if (path === "/api/health") return reply({ status: "ok", service: "ai-homeroom-api" });
      if (path === "/api/course-catalogs") return reply({ courses: [] });
      if (path === "/api/llm-chat/students") return reply({ students: [{ studentId: "student" }] });
      if (path === "/api/llm-chat/bind") return reply({ studentId: "student", bindingToken: "token" });
      if (path === "/api/source-learning-plans/current") return reply({ plan: { studentId: "student" }, basis: { planId: "p", currentVersionId: "v", planRevision: 1, completionRevision: 0, sourceHash: "h" },
        version: { candidate, versionNumber: 1 }, learningView: { todayDate: day.date, items: [item], assignments: [], days: [day], today: { ...day, inPlanPeriod: true, assignments: [] } } });
      if (path === "/api/source-learning-plans/progress") { writes.push(route.request().postDataJSON()); return reply({ progress: {}, replayed: false }); }
      throw new Error("예상하지 못한 요청");
    });
    await page.goto(process.env.EXTENSION_TEST_PAGE, { waitUntil: "domcontentloaded" });
    await page.getByLabel("학생 선택", { exact: true }).selectOption("student");
    await page.getByText("계획 도구·수동 학습 기록", { exact: true }).click();
    await page.locator("#llm-record-item").selectOption("item");
    assert.equal(await page.evaluate(() => window.fixtureReads), 0);
    if (process.env.EXTENSION_EXPECT_DISABLED === "1") {
      assert.equal(await page.getByRole("button", { name: "테스트 영상 위치 읽기" }).count(), 0);
      assert.equal(writes.length, 0); console.log("일반 빌드는 영상 읽기 비활성 통과 (API 대역)"); return;
    }
    await page.getByRole("button", { name: "테스트 영상 위치 읽기" }).click();
    await page.getByText(/읽은 위치 후보 35초/).waitFor(); assert.equal(writes.length, 0);
    assert.equal(await page.locator("#llm-record-position").inputValue(), ""); assert.equal(await page.locator("#llm-record-spent").inputValue(), "");
    await page.getByRole("button", { name: "위치 후보 거절" }).click(); assert.equal(await page.locator("#llm-record-position").inputValue(), "");
    await page.getByRole("button", { name: "테스트 영상 위치 읽기" }).click(); await page.getByRole("button", { name: "위치 후보 사용" }).click();
    assert.equal(await page.locator("#llm-record-position").inputValue(), "35"); await page.locator("#llm-record-position").fill("34");
    assert.equal(await page.locator("#llm-record-spent").inputValue(), ""); assert.equal(writes.length, 0);
    await page.evaluate(() => { window.fixtureTabUrl = "https://unrelated.invalid/"; });
    await page.getByRole("button", { name: "테스트 영상 위치 읽기" }).click(); await page.getByText(/테스트 영상 위치를 확인하지 못했습니다/).waitFor();
    assert.equal(await page.evaluate(() => window.fixtureReads), 2); assert.equal(writes.length, 0);
    console.log("테스트 영상 후보 명시 읽기·거절·수정·사용시간 미추정·타 사이트 차단 통과 (API 대역)");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
