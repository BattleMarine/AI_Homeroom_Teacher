// 설치용 번들을 사용하되 페이지, Chrome API, 서버 응답은 격리된 대역으로 제공한다.
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);

const moduleUrl = "https://moca.ajou.ac.kr/member/rl/module/info/view.do";
const panelUrl = "https://panel.test/index.html";
const lessonTitle = "이어 들을 합성 강의";
const dates = { startDate: "2026-12-01", deadlineDate: "2026-12-03" };
const item = { itemKey: "resume-item", durationSeconds: 2400, lessonTitle, courseTitle: "합성 계획 강좌", subjectCode: "정보" };
const segment = { itemKey: item.itemKey, segmentKey: "today-segment", date: "2026-12-02", order: 0, durationSeconds: 900,
  startOffsetSeconds: 600, endOffsetSeconds: 1500, lessonTitle, courseTitle: item.courseTitle, remainingSeconds: 600 };
const day = { date: segment.date, totalSeconds: 3600, spentSeconds: 0, remainingSeconds: 3600, scheduledSeconds: 900, remainingScheduledSeconds: 600 };
const plan = { plan: { studentId: "A" }, basis: { planId: "fixture-plan", currentVersionId: "fixture-version", planRevision: 1, completionRevision: 1, sourceHash: "a".repeat(64) },
  version: { versionNumber: 1, candidate: { items: [item], assignments: [segment], catalogSnapshot: [], sourceSnapshots: [], normalizedDays: [{ date: day.date, capacitySeconds: 3600 }],
    conditions: { ...dates, availableSecondsPerDay: 3600, dateOverrides: [] } } },
  learningView: { todayDate: day.date, items: [{ ...item, positionSeconds: 900, remainingSeconds: 1500, completed: false, metadataMissing: false, feedbackSubmitted: false }],
    assignments: [segment], days: [day], today: { ...day, inPlanPeriod: true, assignments: [segment] } } };
const durations = ["32분 04초", "24분 47초", "52분 57초", "35분 08초", "30분 03초", "16분 12초", "17분 47초"];
const percentages = [100, 100, 48, 0, 7, 0, null];
const outlineTitles = durations.map((_, index) => `로컬 전용 목차 ${index + 1}강`);
const navButton = (panel, name) => panel.getByRole("navigation", { name: "담임 화면" }).getByRole("button", { name, exact: true });

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.EXTENSION_TEST_BROWSER });
  try {
    const ctx = await browser.newContext({ serviceWorkers: "block" });
    const api = [];
    const unexpected = [];
    const session = {};
    const sessionWrites = [];
    const issued = new Map();
    let outlineReads = 0;
    let targets = ["A", "B"];
    let currentError = 0;
    await ctx.route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.href === moduleUrl) return route.fulfill({ contentType: "text/html; charset=utf-8", body: '<h2>목차 7</h2>' + durations.map((duration, index) =>
        `<article><h3><a>${outlineTitles[index]}</a></h3><span>${duration}</span><div>진도율 ${percentages[index] === null ? "미확인" : `${percentages[index]}%`}</div></article>`).join("") });
      if (url.origin === "https://panel.test" && /^\/(index\.html|assets\/[\w.-]+|pocket-art\/(?:robot|graph)\.svg)$/.test(url.pathname)) {
        return route.fulfill({ path: path.join(process.env.EXTENSION_TEST_BUILD || path.join(__dirname, "dist"), url.pathname.slice(1)) });
      }
      if (url.hostname === "127.0.0.1" && url.pathname.startsWith("/api/")) {
        const body = request.postDataJSON();
        api.push({ path: url.pathname, body });
        const reply = (json, status = 200) => route.fulfill({ json, status });
        switch (url.pathname) {
          case "/api/health": return reply({ status: "ok", service: "ai-homeroom-api" });
          case "/api/course-catalogs": return reply({ courses: [] });
          case "/api/llm-chat/students": return reply({ students: targets.map(studentId => ({ studentId })) });
          case "/api/llm-chat/bind": {
            const token = `fixture-token-${issued.size + 1}`;
            assert.ok(targets.includes(body.studentId));
            assert.deepEqual(body, { studentId: body.studentId });
            issued.set(token, body.studentId);
            return reply({ studentId: body.studentId, bindingToken: token });
          }
          case "/api/source-learning-plans/current": {
            assert.equal(body.bindingToken, [...issued.keys()].at(-1), "이전 결속 토큰으로 계획을 조회하지 않습니다.");
            const student = issued.get(body.bindingToken);
            assert.ok(student, "현재 패널에서 발급받은 토큰으로 조회합니다.");
            if (student === "B") return reply({ code: "LEARNING_PLAN_NOT_FOUND", message: "계획 없음" }, 404);
            if (currentError) return reply({ code: "INTERNAL_ERROR", message: "대역 계획 조회 실패" }, currentError);
            return reply(plan);
          }
          case "/api/source-learning-plans/messages":
            return reply({ message: { role: "assistant", content: "확인 응답" }, toolResults: [], proposalCards: [], sourceDraftCards: [] });
        }
      }
      unexpected.push(url.pathname);
      return route.abort();
    });
    const tab = await ctx.newPage();
    await tab.goto(moduleUrl);

    async function openPanel() {
      const panel = await ctx.newPage();
      panel.setDefaultTimeout(10000);
      await panel.exposeFunction("runOutlineFixture", source => {
        outlineReads++;
        return tab.evaluate(`(${source})()`);
      });
      await panel.exposeFunction("readSessionFixture", key => Object.hasOwn(session, key) ? { [key]: session[key] } : {});
      await panel.exposeFunction("writeSessionFixture", entries => {
        sessionWrites.push(entries);
        Object.assign(session, entries);
      });
      await panel.exposeFunction("removeSessionFixture", key => { delete session[key]; });
      await panel.addInitScript(url => {
        globalThis.chrome.tabs = { query: async () => [{ id: 1, url }] };
        globalThis.chrome.scripting = { executeScript: async ({ func }) => [{ result: await globalThis.runOutlineFixture(func.toString()) }] };
        globalThis.chrome.storage = { session: {
          async get(key) {
            const result = await globalThis.readSessionFixture(key);
            globalThis.fixtureSessionRead = true;
            return result;
          },
          set: globalThis.writeSessionFixture,
          remove: globalThis.removeSessionFixture,
        } };
      }, moduleUrl);
      await panel.goto(panelUrl);
      await navButton(panel, "목차").waitFor();
      return panel;
    }

    async function checkToday(panel) {
      const next = panel.getByRole("region", { name: "오늘 학습 보드" });
      await next.getByText(lessonTitle, { exact: true }).waitFor();
      await next.getByText(/이 강의의 오늘 남은 분량\s*10분/).waitFor();
      await next.getByText("15분 00초", { exact: true }).waitFor();
      await panel.getByRole("region", { name: "MOCA 목차" }).waitFor({ state: "hidden" });
      return next;
    }

    let panel = await openPanel();
    const student = panel.getByLabel("학생 선택", { exact: true });
    await student.waitFor();
    assert.equal(await student.inputValue(), "");
    assert.equal(issued.size, 0);
    assert.equal(api.filter(entry => entry.path.endsWith("/current")).length, 0);
    assert.equal(outlineReads, 0);
    await student.selectOption("A");
    const next = await checkToday(panel);
    await next.getByRole("button", { name: "들은 분량 기록" }).click();
    await panel.waitForFunction(key => document.querySelector("#llm-record-item")?.value === key, item.itemKey);
    assert.equal(await panel.getByLabel("기록할 강의", { exact: true }).inputValue(), item.itemKey);
    await navButton(panel, "담임 채팅").click();
    const composer = panel.getByLabel("담임에게 할 말");
    await panel.waitForFunction(() => document.activeElement === document.querySelector("#msg"));

    await navButton(panel, "목차").click();
    const outline = panel.getByRole("region", { name: "MOCA 목차" });
    const read = outline.getByRole("button", { name: "현재 목차 읽기" });
    const boxes = outline.getByRole("checkbox");
    const summary = outline.getByText(/^선택 \d+강 · 합산/);
    assert.equal(outlineReads, 0);
    const beforeRead = api.length;
    await read.click();
    await boxes.last().waitFor();
    assert.equal(await boxes.count(), 7);
    assert.equal(await outline.locator("input:checked").count(), 7);
    assert.match(await summary.innerText(), /선택 7강 · 합산 208분 58초/);
    assert.match(await summary.innerText(), /예상 잔여 미확인 1강 · 확인된 강의 잔여 약 105분/);
    assert.match(await outline.getByRole("listitem").first().innerText(), /MOCA 진도 100% · 예상 잔여 0분/);
    assert.match(await outline.getByRole("listitem").last().innerText(), /MOCA 진도 미확인/);
    assert.match(await outline.getByRole("listitem").nth(2).innerText(), /MOCA 진도 48% · 예상 잔여 약 30분/);
    await boxes.last().uncheck();
    assert.match(await summary.innerText(), /선택 6강 · 합산 191분 11초/);
    assert.match(await summary.innerText(), /예상 잔여 약 105분/);
    await boxes.nth(2).uncheck();
    assert.match(await summary.innerText(), /선택 5강 · 합산 138분 14초/);
    assert.match(await summary.innerText(), /예상 잔여 약 80분/);
    await boxes.nth(2).check();
    assert.match(await summary.innerText(), /선택 6강 · 합산 191분 11초/);
    assert.match(await summary.innerText(), /예상 잔여 약 105분/);
    assert.equal(api.length, beforeRead);
    await navButton(panel, "담임 채팅").click();
    await composer.fill("오늘 계획 상담");
    await panel.getByRole("button", { name: "메시지 보내기" }).click();
    await panel.getByRole("log").getByText("확인 응답").waitFor();
    const firstToken = api.find(entry => entry.path.endsWith("/current")).body.bindingToken;
    assert.deepEqual(api.find(entry => entry.path.endsWith("/messages")).body,
      { bindingToken: firstToken, messages: [{ role: "user", content: "오늘 계획 상담" }], localReminder: true });
    await navButton(panel, "목차").click();
    assert.equal(await boxes.last().isChecked(), false);
    assert.match(await summary.innerText(), /선택 6강/);
    const beforeEdits = api.length;
    for (const box of await boxes.all()) await box.uncheck();
    assert.match(await summary.innerText(), /선택 0강 · 합산 0분 0초/);
    assert.match(await summary.innerText(), /예상 잔여 0분/);
    assert.equal(await outline.getByRole("button", { name: "선택 완료" }).isEnabled(), false);
    await boxes.last().check();
    assert.match(await summary.innerText(), /선택 1강 · 합산 17분 47초/);
    assert.match(await summary.innerText(), /예상 잔여 미확인 1강$/);
    await read.click();
    await boxes.last().waitFor();
    assert.equal(await outline.locator("input:checked").count(), 7);
    assert.equal(api.length, beforeEdits);
    assert.deepEqual(await panel.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
    await panel.close();

    panel = await openPanel();
    await checkToday(panel);
    assert.deepEqual([...issued.values()], ["A", "A"], "재열면 이전에 선택한 학생만 새로 결속합니다.");
    const reopenedToken = api.filter(entry => entry.path.endsWith("/current")).at(-1).body.bindingToken;
    assert.notEqual(reopenedToken, firstToken);
    await navButton(panel, "목차").click();
    await panel.getByRole("button", { name: "현재 목차 읽기" }).waitFor();
    assert.equal(await panel.getByRole("region", { name: "MOCA 목차" }).getByRole("checkbox").count(), 0);
    assert.equal(outlineReads, 2);
    await panel.close();

    currentError = 500;
    panel = await openPanel();
    const board = panel.getByRole("region", { name: "오늘 학습 보드" });
    await board.getByRole("button", { name: "보드 다시 조회" }).waitFor();
    await panel.getByText(/대역 계획 조회 실패/).first().waitFor();
    assert.equal(await board.getByText(/아직 계획이 없습니다/).count(), 0);
    assert.equal(await navButton(panel, "담임 채팅").isVisible(), true);
    currentError = 0;
    await board.getByRole("button", { name: "보드 다시 조회" }).click();
    await checkToday(panel);
    await panel.getByText("학생 연결", { exact: true }).click();
    await panel.getByLabel("학생 선택", { exact: true }).selectOption("B");
    await board.getByText(/아직 계획이 없습니다/).waitFor();
    assert.equal(await board.getByText(lessonTitle, { exact: true }).count(), 0);
    assert.equal(await panel.getByText(/대역 계획 조회 실패/).count(), 0);
    await navButton(panel, "내 목록").click();
    await panel.getByRole("region", { name: "내 학습 목록" }).getByRole("button", { name: "목록 직접 입력" }).click();
    await panel.getByLabel("목록 제목").waitFor();
    await panel.close();

    targets = ["A"];
    panel = await openPanel();
    await panel.waitForFunction(() => globalThis.fixtureSessionRead === true);
    const availableStudent = panel.getByLabel("학생 선택", { exact: true });
    await availableStudent.locator('option[value="A"]').waitFor({ state: "attached" });
    assert.equal(await availableStudent.inputValue(), "");
    assert.deepEqual([...issued.values()], ["A", "A", "A", "B"], "학생 목록에서 사라진 학생의 연결을 복구하지 않습니다.");
    assert.ok(sessionWrites.length >= 2);
    for (const entry of sessionWrites) {
      const values = Object.values(entry);
      assert.equal(values.length, 1);
      assert.ok(["A", "B"].includes(values[0]), "세션에는 학생 선택만 저장합니다.");
    }
    assert.doesNotMatch(JSON.stringify(sessionWrites), /fixture-token-/);
    for (const entry of api.filter(entry => entry.path.endsWith("/current"))) {
      assert.deepEqual(entry.body, { bindingToken: entry.body.bindingToken });
    }
    assert.deepEqual(await panel.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
    for (const title of outlineTitles) assert.ok(!JSON.stringify({ api, sessionWrites }).includes(title), "목차 제목이 API나 저장소로 전송되지 않았습니다.");
    assert.deepEqual(unexpected, []);
    await ctx.close();
    console.log("오늘 이어 듣기·세션 재연결, 404와 조회 실패, MOCA 목차 온디맨드·미전송·초기화 확인");
  } finally { await browser.close(); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
