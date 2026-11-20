// API 대역 검사. 실제 DB·사이트·모델은 사용하지 않는다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.R3_PLAYWRIGHT_MODULE);
async function main() {
  const browser = await chromium.launch({ executablePath: process.env.R3_BROWSER_EXE, headless: true,
    ...(process.env.R3_TEST_SECURE_ORIGIN ? { args: [`--unsafely-treat-insecure-origin-as-secure=${process.env.R3_TEST_SECURE_ORIGIN}`] } : {}) });
  try {
    const page = await browser.newPage(); let completed = false, feedback = false, lose = true, alreadyAnswered = false; const writes = [];
    const basis = { planId: "p", currentVersionId: "v", planRevision: 1, completionRevision: 0, sourceHash: "hash" };
    const day = { date: "2026-11-20", totalSeconds: 300, spentSeconds: 0, remainingSeconds: 300, scheduledSeconds: 120, remainingScheduledSeconds: 120 };
    const item = () => ({ itemKey: "item", lessonId: "lesson", courseId: "course", subjectCode: "math", durationSeconds: 120,
      lessonTitle: "가상 강의", courseTitle: "가상 강좌", lectureNumber: 1, metadataMissing: false, positionSeconds: completed ? 120 : 0,
      remainingSeconds: completed ? 0 : 120, completed, completedAt: completed ? "now" : null, feedbackSubmitted: feedback, feedback: null, feedbackSubmittedAt: null });
    const candidate = { sourceSnapshots: [], catalogSnapshot: [{ subjectCode: "math", catalog: { course: { id: "course", title: "가상 강좌" }, lessons: [{ id: "lesson", title: "가상 강의" }] } }],
      items: [{ itemKey: "item", courseId: "course", lessonId: "lesson", durationSeconds: 120 }], assignments: [], normalizedDays: [],
      conditions: { startDate: day.date, deadlineDate: day.date, availableSecondsPerDay: 300, dateOverrides: [] } };
    const plan = () => ({ plan: { studentId: "student" }, basis, version: { versionNumber: 1, candidate }, learningView: { todayDate: day.date,
      items: [item()], assignments: [], days: [day], today: { ...day, inPlanPeriod: true, assignments: [] },
      reviewSuggestions: completed ? [{ itemKey: "item", startOffsetSeconds: 30, endOffsetSeconds: 60 }] : [] } });
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname; const body = route.request().method() === "POST" ? route.request().postDataJSON() : {};
      const reply = (json, status = 200) => route.fulfill({ json, status });
      if (path === "/api/llm-chat/students") return reply({ students: [{ studentId: "student" }] });
      if (path === "/api/llm-chat/bind") return reply({ studentId: "student", bindingToken: "token" });
      if (path === "/api/source-learning-plans/current") return reply(plan());
      if (path === "/api/learning-sources/catalogs/course/access/query") return reply({ access: { sourceUrl: null, items: [] } });
      if (path === "/api/source-learning-plans/progress") { writes.push({ path, body }); completed = true; if (alreadyAnswered) feedback = true;
        if (lose) { lose = false; return route.abort(); } return reply({ progress: { positionSeconds: 120 }, replayed: true }); }
      if (path === "/api/source-learning-plans/feedback") { writes.push({ path, body }); feedback = true; return reply({ completion: {}, replayed: false }); }
      throw new Error("예상하지 못한 요청");
    });
    async function start() {
      await page.goto(process.env.R3_VERIFY_URL + "?view=lists", { waitUntil: "domcontentloaded" });
      await page.getByLabel("학습할 학생").selectOption("student"); await page.getByRole("button", { name: "현재 계획 조회" }).click();
      await page.locator("#llm-record-item").selectOption("item"); await page.getByLabel("강의 전체를 실제로 끝까지 수강했습니다").check();
      await page.getByLabel("이번 기록의 실제 사용시간 (초)").fill("20"); await page.getByRole("button", { name: "진도·완료 기록 저장" }).click();
      await page.getByRole("button", { name: "같은 기록 재시도" }).click(); await page.getByText(/선택 사항인 이해도·집중도/).waitFor();
      assert.deepEqual(writes.at(-1).body, writes.at(-2).body);
      assert.equal(await page.locator("#llm-feedback-item").inputValue(), "item");
    }
    await start(); await page.getByRole("button", { name: "피드백 건너뛰기" }).click();
    assert.equal(await page.locator("#llm-feedback-item").inputValue(), "");
    assert.equal(writes.filter(row => row.path.endsWith("feedback")).length, 0);
    await page.getByRole("button", { name: "현재 계획 조회" }).click();
    await page.waitForFunction(() => !document.querySelector("#llm-feedback-item").disabled);
    assert.equal(await page.getByRole("button", { name: "피드백 건너뛰기" }).count(), 0);
    await page.locator("#llm-feedback-item").selectOption("item");
    assert.equal(await page.locator("#llm-feedback-item").inputValue(), "item");
    const count = writes.length; await page.getByRole("button", { name: "이 구간 복습 선택" }).click();
    await page.getByText(/0분 30초 ~ 1분 00초/).waitFor();
    assert.equal(writes.length, count); await page.getByText(/영상에서 해당 구간을 직접 찾아주세요/).waitFor();
    completed = false; feedback = false; lose = true; await start();
    await page.getByLabel("이해도 (1~5)").selectOption("3"); await page.getByLabel("집중도 (1~5)").selectOption("4");
    await page.getByRole("button", { name: "첫 피드백 저장" }).click();
    await page.waitForFunction(() => !document.querySelector("#llm-feedback-understanding").disabled);
    assert.equal(writes.filter(row => row.path.endsWith("feedback")).length, 1);
    assert.equal(await page.getByRole("button", { name: "피드백 건너뛰기" }).count(), 0);
    completed = false; feedback = false; lose = false; alreadyAnswered = true;
    await page.goto(process.env.R3_VERIFY_URL + "?view=lists", { waitUntil: "domcontentloaded" });
    await page.getByLabel("학습할 학생").selectOption("student"); await page.getByRole("button", { name: "현재 계획 조회" }).click();
    await page.locator("#llm-record-item").selectOption("item"); await page.getByLabel("강의 전체를 실제로 끝까지 수강했습니다").check();
    await page.getByLabel("이번 기록의 실제 사용시간 (초)").fill("20"); await page.getByRole("button", { name: "진도·완료 기록 저장" }).click();
    await page.getByText(/기록을 저장했습니다/).waitFor(); await page.waitForFunction(() => !document.querySelector("#llm-feedback-understanding").disabled);
    assert.equal(await page.getByRole("button", { name: "피드백 건너뛰기" }).count(), 0);
    assert.equal(writes.filter(row => row.path.endsWith("feedback")).length, 1);
    console.log("완료 응답 유실 동일 재시도·피드백 건너뛰기/저장·복습 선택 무쓰기 통과 (API 대역)");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
