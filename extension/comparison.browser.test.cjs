// 분리된 임시 Chrome 프로필만 사용한다. 기본은 API 대역이고 LIVE=1은 통합 전용 서버를 사용한다.
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);
const target = process.env.EXTENSION_COMPARE_MODE ?? "sidebar";
const live = process.env.EXTENSION_COMPARE_LIVE === "1";
const student = process.env.EXTENSION_COMPARE_STUDENT ?? "fixture-student";
const extensionDir = process.env.EXTENSION_COMPARE_DIR;
const apiOrigin = process.env.EXTENSION_COMPARE_API_ORIGIN;
if (!extensionDir || !["sidebar", "floating"].includes(target)) throw new Error("비교 빌드 경로 또는 방식이 올바르지 않습니다.");
if (live && !/^source-plan-test-[0-9a-f-]{36}$/.test(student)) throw new Error("전용 가상 학생만 사용할 수 있습니다.");
if (live && (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(apiOrigin ?? "") || Number(new URL(apiOrigin).port) > 65535)) throw new Error("전용 루프백 API origin이 필요합니다.");
const question = "그래프 순회에서 방문 표시를 왜 하나요?";
const request = "오늘은 30분만 할게. 오늘 총 공부시간만 30분으로 바꾸는 제안을 보여줘.";
async function main() {
  const context = await chromium.launchPersistentContext("", { executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true,
    viewport: { width: 1280, height: 900 }, ignoreDefaultArgs: ["--disable-extensions"], args: ["--enable-unsafe-extension-debugging"] });
  try {
    const page = await context.newPage(); const writes = []; let blockedRequests = 0;
    page.on("request", entry => { const url = new URL(entry.url());
      if (entry.method() === "POST" && url.pathname.startsWith("/api/") && /\/(?:confirm|progress|feedback)$/.test(url.pathname)) writes.push(url.pathname); });
    if (live) await context.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.protocol === "chrome-extension:" || (url.origin === apiOrigin && url.pathname.startsWith("/api/"))) return route.continue();
      blockedRequests++; return route.abort();
    });
    if (!live) {
      const basis = { planId: "plan", currentVersionId: "version", planRevision: 1, completionRevision: 0, sourceHash: "h" };
      const candidate = { format: "sources-v1", sourceSnapshots: [], catalogSnapshot: [], items: [], assignments: [], normalizedDays: [],
        conditions: { startDate: "2026-11-20", deadlineDate: "2026-11-30", availableSecondsPerDay: 3600, dateOverrides: [] } };
      const day = { date: "2026-11-20", totalSeconds: 3600, spentSeconds: 0, remainingSeconds: 3600, scheduledSeconds: 0, remainingScheduledSeconds: 0 };
      await context.route("**/api/**", async route => {
        const url = new URL(route.request().url()); const method = route.request().method(); const body = method === "POST" ? route.request().postDataJSON() : {};
        const reply = (json, status = 200) => route.fulfill({ json, status });
        if (url.pathname === "/api/health") return reply({ status: "ok", service: "ai-homeroom-api" });
        if (url.pathname === "/api/course-catalogs") return reply({ courses: [] });
        if (url.pathname === "/api/llm-chat/students") return reply({ students: [{ studentId: student }] });
        if (url.pathname === "/api/llm-chat/bind") return reply({ studentId: student, bindingToken: "fixture" });
        if (url.pathname === "/api/source-learning-plans/current") return reply({ plan: { studentId: student }, basis, version: { candidate, versionNumber: 1 },
          learningView: { todayDate: day.date, items: [], assignments: [], days: [day], today: { ...day, inPlanPeriod: true, assignments: [] } } });
        if (url.pathname === "/api/source-learning-plans/messages") return reply({ message: { role: "assistant", content: "확인했습니다." },
          proposalCards: body.messages.at(-1).content === request ? [{ kind: "proposed", proposal: { proposalId: "proposal", studentId: student, expectedBasis: basis }, candidate, diff: {}, warnings: [] }] : [],
          sourceDraftCards: [], toolResults: [] });
        return reply({ code: "UNEXPECTED", message: "예상하지 못한 요청" }, 500);
      });
    }
    const cdp = await context.browser().newBrowserCDPSession();
    const { id } = await cdp.send("Extensions.loadUnpacked", { path: path.resolve(extensionDir) });
    await page.goto(`chrome-extension://${id}/comparison.html`);
    await page.getByRole("button", { name: "비교 실험 시작" }).click();
    await page.getByRole("button", { name: target === "sidebar" ? "사이드패널 모사" : "접이식 담임 모사" }).click();
    const video = page.getByLabel("실험 영상");
    await page.waitForFunction(() => { const v = document.querySelector("video"); return v && !v.paused && v.readyState >= 2; });
    await page.getByLabel("학생 선택", { exact: true }).selectOption(student);
    const input = page.getByLabel("대화 메시지"); const send = page.getByRole("button", { name: "대화 보내기" });
    await input.fill(question); const questionStart = Date.now(); await send.click();
    await page.getByRole("log", { name: "학습 목록 대화 내용" }).getByText(question).waitFor();
    await page.getByRole("log", { name: "학습 목록 대화 내용" }).locator("p").filter({ hasText: "담임:" }).last().waitFor({ timeout: 75000 });
    await page.waitForFunction(() => !document.querySelector('textarea')?.disabled, null, { timeout: 75000 });
    const questionMs = Date.now() - questionStart;
    await input.fill(request); const draft = await input.inputValue();
    const bounds = await page.evaluate(() => {
      const v = document.querySelector("video").getBoundingClientRect(); const a = document.querySelector(".compare-assistant").getBoundingClientRect();
      const overlap = (x, y) => Math.max(0, Math.min(x.right, y.right) - Math.max(x.left, y.left)) * Math.max(0, Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top));
      const controls = { left: v.left, right: v.right, top: Math.max(v.top, v.bottom - 48), bottom: v.bottom };
      const point = document.elementFromPoint(v.right - 30, v.bottom - 24);
      return { video: { x: v.x, y: v.y, width: v.width, height: v.height }, assistant: { x: a.x, y: a.y, width: a.width, height: a.height },
        videoOverlapPx2: overlap(v, a), controlStripOverlapPx2: overlap(controls, a), controlPointCoveredByAssistant: !!point?.closest(".compare-assistant") };
    });
    const before = await video.evaluate(v => v.currentTime); await page.getByRole("button", { name: "담임 최소화" }).click();
    const reopen = page.getByRole("button", { name: "담임 다시 열기" }); await reopen.waitFor();
    assert.equal(await reopen.evaluate(el => document.activeElement === el), true); await page.waitForTimeout(600);
    const minimizedBounds = await page.evaluate(() => { const v = document.querySelector("video").getBoundingClientRect(), a = document.querySelector(".compare-assistant").getBoundingClientRect();
      return { width: a.width, height: a.height, videoOverlapPx2: Math.max(0, Math.min(v.right, a.right) - Math.max(v.left, a.left)) * Math.max(0, Math.min(v.bottom, a.bottom) - Math.max(v.top, a.top)) }; });
    const after = await video.evaluate(v => v.currentTime); assert.ok(after > before, "최소화 중 영상이 계속 재생되어야 합니다.");
    const clickStart = Date.now(); await reopen.click(); await input.waitFor(); const clickReopenMs = Date.now() - clickStart; assert.equal(await input.inputValue(), draft);
    await page.getByRole("button", { name: "담임 최소화" }).click(); await reopen.waitFor();
    const keyboardStart = Date.now(); await page.keyboard.press("Enter"); await input.waitFor(); const keyboardReopenMs = Date.now() - keyboardStart; assert.equal(await input.inputValue(), draft);
    assert.equal(await page.getByRole("button", { name: "담임 최소화" }).evaluate(el => document.activeElement === el), true);
    assert.equal(await page.getByRole("log", { name: "학습 목록 대화 내용" }).getByText(question).count(), 1);
    const proposalStart = Date.now(); await send.click();
    await page.getByRole("button", { name: "변경안을 확인하고 적용" }).waitFor({ timeout: 75000 });
    const proposalMs = Date.now() - proposalStart; assert.deepEqual(writes, []); assert.equal(blockedRequests, 0);
    const result = { mode: target, surface: "extension-origin-simulation", api: live ? "live" : "stub", viewport: { width: 1280, height: 900 },
      bounds, minimizedBounds, questionMs, proposalMs, clickReopenMs, keyboardReopenMs, playbackAdvancedSeconds: after - before, clickAndKeyboardReopened: true, draftAndConversationPreserved: true, confirmationClicked: false };
    console.log(JSON.stringify(result));
  } finally { await context.close(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
