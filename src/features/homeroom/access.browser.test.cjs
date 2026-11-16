// 실제 DB·모델을 호출하지 않는 API 대역 검사다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.R3_PLAYWRIGHT_MODULE);
async function main() {
  const browser = await chromium.launch({ executablePath: process.env.R3_BROWSER_EXE, headless: true });
  try {
    const page = await browser.newPage(); let accessMode = "failure"; let calls = 0;
    const assignment = { itemKey: "item", segmentKey: "segment", lessonId: "lesson", courseId: "course", subjectCode: "math", date: "2026-11-17", order: 0, startOffsetSeconds: 0, endOffsetSeconds: 120, durationSeconds: 120, lessonTitle: "검사 강의", courseTitle: "검사 강좌", remainingSeconds: 120, completed: false };
    const day = { date: "2026-11-17", totalSeconds: 300, spentSeconds: 0, remainingSeconds: 300, scheduledSeconds: 120, remainingScheduledSeconds: 120 };
    const plan = studentId => ({ plan: { studentId }, basis: { planId: "p", currentVersionId: "v", planRevision: 1, completionRevision: 0, catalogHash: "hash" },
      version: { versionNumber: 1, candidate: { conditions: { deadlineDate: "2026-11-30", startDate: day.date, availableSecondsPerDay: 300, dateOverrides: [] },
        items: [], assignments: [assignment], catalogSnapshot: [{ subjectCode: "math", catalog: { course: { id: "course", title: "검사 강좌", sourceUrl: "https://www.ebsi.co.kr/legacy" }, lessons: [{ id: "lesson", title: "검사 강의", sourceUrl: "https://www.ebsi.co.kr/legacy" }] } }] } },
      learningView: { todayDate: day.date, items: [], assignments: [assignment], days: [day], today: { ...day, inPlanPeriod: true, assignments: [assignment] } } });
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      const body = route.request().method() === "POST" ? route.request().postDataJSON() : {};
      const reply = (json, status = 200) => route.fulfill({ json, status }).catch(() => {});
      if (path === "/api/llm-chat/status") return reply({ configured: true, toolsEnabled: true });
      if (path === "/api/llm-chat/students") return reply({ students: [{ studentId: "A" }, { studentId: "B" }] });
      if (path === "/api/llm-chat/bind") return reply({ studentId: body.studentId, bindingToken: "token-" + body.studentId, expiresAt: "later" });
      if (path === "/api/llm-chat/current") return reply(plan(body.bindingToken.slice(-1)));
      if (path === "/api/learning-sources/catalogs/course/access/query") {
        calls++;
        if (accessMode === "failure") return reply({ code: "SOURCE_ACCESS_UNAVAILABLE" }, 503);
        if (body.bindingToken === "token-A" && accessMode === "slow") await new Promise(resolve => setTimeout(resolve, 800));
        return reply({ access: { sourceUrl: null, items: [{ itemId: "lesson", url: `https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=${body.bindingToken.endsWith("A") ? "S1" : "S2"}` }] } });
      }
      throw new Error("예상하지 못한 요청: " + path);
    });
    await page.goto(process.env.R3_VERIFY_URL, { waitUntil: "domcontentloaded" });
    await page.getByLabel("학습할 학생").selectOption("A");
    await page.getByText(/일부 학습 링크를 불러오지 못했습니다/).waitFor();
    await page.getByRole("button", { name: /검사 강의/ }).first().click();
    await page.getByText(/현재 이용할 수 있는 학습 링크가 없습니다/).waitFor();
    assert.equal(await page.getByRole("link", { name: /학습 페이지 열기/ }).count(), 0);
    assert.equal(await page.getByRole("button", { name: /진도·완료·피드백 기록하기/ }).isEnabled(), true);
    await page.getByRole("button", { name: "팝업 닫기" }).click();
    accessMode = "slow"; await page.getByRole("button", { name: "링크 다시 조회" }).click();
    await page.waitForFunction(() => true); await page.getByLabel("학습할 학생").selectOption("B");
    await page.getByRole("button", { name: /검사 강의/ }).first().click();
    const link = page.getByRole("link", { name: /학습 페이지 열기/ }); await link.waitFor();
    assert.match(await link.getAttribute("href"), /courseId=S2$/);
    await page.waitForTimeout(1000); assert.match(await link.getAttribute("href"), /courseId=S2$/);
    assert.ok(calls >= 3);
    console.log("홈 링크 실패 격리·재시도·학생 전환 지연 응답 격리 통과 (API 대역)");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
