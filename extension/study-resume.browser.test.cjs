// 검증기가 만든 전용 DB와 루프백 API만 사용한다.
const assert = require("node:assert/strict");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);

async function main() {
  const [buildDir, origin, student, multipleStudent, requestText] = process.argv.slice(2);
  assert.match(buildDir.replaceAll("\\", "/"), /^extension\/node_modules\/\.cache\/verify-resume-[A-Za-z0-9]+$/);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/);
  assert.ok(Number(new URL(origin).port) <= 65535);
  for (const id of [student, multipleStudent]) assert.match(id, /^source-plan-test-[0-9a-f-]{36}$/);
  assert.notEqual(student, multipleStudent);
  assert.ok(requestText);

  const replies = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const checkpoint = async marker => {
    console.log(marker);
    assert.equal((await replies.next()).value, "ok");
  };
  const context = await chromium.launchPersistentContext("", {
    executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true,
    ignoreDefaultArgs: ["--disable-extensions"], args: ["--enable-unsafe-extension-debugging"],
  });
  context.setDefaultTimeout(12_000);
  const writes = [], currentTokens = [], boundStudents = [];
  let blocked = 0;
  try {
    await context.route(/^https?:\/\//, route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin || !url.pathname.startsWith("/api/")) {
        blocked++;
        return route.abort();
      }
      if (route.request().method() === "POST") {
        if (url.pathname === "/api/llm-chat/bind") boundStudents.push(route.request().postDataJSON().studentId);
        if (url.pathname === "/api/source-learning-plans/current") currentTokens.push(route.request().postDataJSON().bindingToken);
        if (/\/(?:messages|confirm|progress|feedback)$/.test(url.pathname)) writes.push(url.pathname.split("/").at(-1));
        assert.ok(!url.pathname.includes("/proposals/") || url.pathname.endsWith("/confirm"), "브라우저의 계획 도구 우회 호출");
      }
      return route.continue();
    });
    const cdp = await context.browser().newBrowserCDPSession();
    const { id } = await cdp.send("Extensions.loadUnpacked", { path: path.resolve(buildDir) });
    const openPanel = async () => {
      const page = await context.newPage();
      await page.goto(`chrome-extension://${id}/index.html`);
      return page;
    };
    const todayBoard = page => page.getByRole("region", { name: "오늘 학습 보드" });
    const nextStudy = page => todayBoard(page).getByRole("article", { name: "오늘 이어 듣기" });
    const confirmCard = page => page.getByRole("region", { name: "계획 변경안" });
    const selectStudent = page => page.getByLabel("학생 선택", { exact: true });
    const checkCard = async (page, currentMinutes, remainingMinutes) => {
      const card = nextStudy(page);
      await card.getByRole("heading", { name: "40분 이어 듣기 강의" }).waitFor();
      await card.getByText(new RegExp(`실제 수강 위치 ${currentMinutes}분 00초`)).waitFor();
      if (remainingMinutes !== undefined) await card.getByText(new RegExp(`이 강의의 오늘 남은 분량 ${remainingMinutes}분`)).waitFor();
      return card;
    };
    const focusOnCard = page => page.waitForFunction(() =>
      document.activeElement === document.querySelector('article[aria-label="오늘 이어 듣기"]'));
    const composer = page => page.getByLabel("대화 메시지");
    const prepareMessage = async page => {
      await nextStudy(page).getByRole("button", { name: "오늘은 시간이 부족해", exact: true }).click();
      assert.equal(await composer(page).inputValue(), "오늘은 시간이 부족해요.");
      assert.ok(await composer(page).evaluate(field => field === document.activeElement));
      await composer(page).fill(requestText);
    };
    const sendMessage = async page => {
      await page.getByRole("button", { name: "대화 보내기" }).click();
      const proposal = confirmCard(page);
      await proposal.getByText(/오늘 총한도: 현재 30분 → 변경 후 10분/).waitFor();
      return proposal;
    };
    const reopen = async (page, currentMinutes, remainingMinutes) => {
      const before = currentTokens.at(-1);
      const priorBinds = boundStudents.length;
      await page.close();
      const next = await openPanel();
      await checkCard(next, currentMinutes, remainingMinutes);
      assert.equal(await selectStudent(next).inputValue(), student);
      assert.deepEqual(boundStudents.slice(priorBinds), [student]);
      assert.ok(currentTokens.at(-1) && currentTokens.at(-1) !== before);
      const session = await next.evaluate(() => chrome.storage.session.get(null));
      assert.equal(session["study-session-student"], student);
      assert.equal(session["study-chat-draft"]?.text ?? "", "");
      assert.equal(JSON.stringify(session).includes(currentTokens.at(-1)), false);
      return next;
    };
    let page = await openPanel();
    await selectStudent(page).selectOption(student);
    const initial = await checkCard(page, 15);
    const initialText = await initial.innerText();
    await todayBoard(page).getByText(/오늘 총한도 30분 · 실제 사용 0분/).waitFor();

    await prepareMessage(page);
    assert.deepEqual(writes, []);
    await checkpoint("DRAFT");
    const first = await sendMessage(page);
    assert.deepEqual(writes, ["messages"]);
    await checkpoint("FIRST_PROPOSED");
    await first.getByRole("button", { name: "이번 변경안 적용하지 않기" }).click();
    await confirmCard(page).waitFor({ state: "hidden" });
    await focusOnCard(page);
    assert.equal(await nextStudy(page).innerText(), initialText);
    page = await reopen(page, 15);
    assert.equal(await nextStudy(page).innerText(), initialText);
    assert.deepEqual(writes, ["messages"]);
    await checkpoint("DISMISSED");

    await prepareMessage(page);
    const second = await sendMessage(page);
    assert.deepEqual(writes, ["messages", "messages"]);
    await checkpoint("SECOND_PROPOSED");
    await second.getByRole("button", { name: "변경안을 확인하고 적용" }).click();
    await confirmCard(page).waitFor({ state: "hidden" });
    await checkCard(page, 15, 10);
    await todayBoard(page).getByText(/오늘 총한도 10분 · 실제 사용 0분/).waitFor();
    await focusOnCard(page);
    assert.deepEqual(writes, ["messages", "messages", "confirm"]);
    await checkpoint("CONFIRMED");

    await nextStudy(page).getByRole("button", { name: "들은 분량 기록" }).click();
    await page.getByLabel("기록할 강의", { exact: true }).waitFor();
    await page.getByLabel("영상 처음부터 실제 도달 위치 (초)").fill("1140");
    await page.getByLabel("이번 기록의 실제 사용시간 (초)").fill("240");
    assert.deepEqual(writes, ["messages", "messages", "confirm"]);
    await checkpoint("RECORD_OPENED");
    await page.getByRole("button", { name: "진도·완료 기록 저장" }).click();
    await checkCard(page, 19, 6);
    await todayBoard(page).getByText(/오늘 총한도 10분 · 실제 사용 4분 · 오늘 가용 잔여 시간 6분 · 오늘 전체 배정 잔여 6분/).waitFor();
    assert.deepEqual(writes, ["messages", "messages", "confirm", "progress"]);
    await checkpoint("RECORDED");
    page = await reopen(page, 19, 6);
    await todayBoard(page).getByText(/오늘 총한도 10분 · 실제 사용 4분/).waitFor();
    assert.deepEqual(writes, ["messages", "messages", "confirm", "progress"]);
    await checkpoint("REOPENED");

    await selectStudent(page).selectOption(multipleStudent);
    await nextStudy(page).getByRole("heading", { name: "오늘 첫 번째 가상 강의" }).waitFor();
    await nextStudy(page).getByText(/이 강의의 오늘 남은 분량 9분/).waitFor();
    await todayBoard(page).getByText(/오늘 가용 잔여 시간 30분 · 오늘 전체 배정 잔여 16분/).waitFor();
    await todayBoard(page).getByText(/오늘 두 번째 가상 강의/).waitFor();
    assert.deepEqual(writes, ["messages", "messages", "confirm", "progress"]);
    assert.equal(blocked, 0);
    await checkpoint("MULTIPLE");
  } finally {
    await context.close();
  }
}

main().catch(error => {
  const location = error instanceof Error ? error.stack?.match(/study-resume\.browser\.test\.cjs:\d+:\d+/)?.[0] : undefined;
  console.error("격리 Chrome 이어 듣기 검사 실패", location ?? "");
  process.exitCode = 1;
}).finally(() => process.stdin.destroy());
