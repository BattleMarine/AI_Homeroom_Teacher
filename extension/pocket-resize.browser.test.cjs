// 격리 Chrome에서 실제 확장을 설치하고 합성 페이지와 루프백 API만 사용한다.
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { resolve } = require("node:path");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);

const moca = "https://moca.ajou.ac.kr";
const host = "#ai-homeroom-pocket-host";
const studentId = "resize-fixture-student";
const draft = "아직 보내지 않은 창 크기 시험 메시지";
const messagesPath = "/api/source-learning-plans/messages";

async function main() {
  const port = Number(process.env.EXTENSION_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535 && process.env.EXTENSION_TEST_BUILD);
  const origin = "http://127.0.0.1:" + port;
  const calls = [];
  const unexpected = [];
  const server = createServer(async (request, response) => {
    const path = new URL(request.url, origin).pathname;
    const reply = (body, status = 200) => response.writeHead(status, { "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" }).end(JSON.stringify(body));
    if (request.method === "OPTIONS") return reply({});
    calls.push(path);
    if (path === "/api/llm-chat/students") return reply({ students: [{ studentId }] });
    if (path === "/api/llm-chat/bind") return reply({ studentId, bindingToken: "resize-fixture-token" });
    if (path === "/api/learning-sources/query") return reply({ sources: [] });
    if (path === "/api/source-learning-plans/current") return reply({ code: "LEARNING_PLAN_NOT_FOUND", message: "계획 없음" }, 404);
    unexpected.push(path);
    return reply({ code: "UNEXPECTED_FIXTURE_ROUTE", message: "예상하지 못한 합성 요청" }, 404);
  });
  await new Promise((done, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", done); });
  let context;
  try {
    context = await chromium.launchPersistentContext("", { executablePath: process.env.EXTENSION_TEST_BROWSER,
      headless: process.env.EXTENSION_TEST_POCKET_HEADLESS === "1", viewport: { width: 1280, height: 900 },
      ignoreDefaultArgs: ["--disable-extensions"], args: ["--enable-unsafe-extension-debugging", "--window-size=1280,900"] });
    context.setDefaultTimeout(10000);
    await context.route(/^https?:\/\//, route => {
      const url = new URL(route.request().url());
      if (url.origin === origin && url.pathname.startsWith("/api/")) return route.continue();
      if (url.origin === moca && url.pathname === "/resize-fixture") return route.fulfill({ contentType: "text/html; charset=utf-8", body: "<!doctype html><title>합성 MOCA</title><main>합성 수강 화면</main>" });
      return route.abort();
    });
    const cdp = await context.browser().newBrowserCDPSession();
    await cdp.send("Extensions.loadUnpacked", { path: resolve(process.env.EXTENSION_TEST_BUILD) });
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(moca + "/resize-fixture");
    await page.bringToFront();
    await page.getByRole("button", { name: "AI 담임 열기" }).click();
    const frame = page.frameLocator(host);
    const expand = frame.getByRole("button", { name: "담임 창 확대" });
    const shrink = frame.getByRole("button", { name: "담임 창 축소" });
    const editor = frame.getByRole("textbox", { name: /담임에게 할 말|대화 메시지/ });
    const chat = frame.getByRole("button", { name: "담임 채팅" });
    const bounds = () => page.locator(host).boundingBox();
    const waitForWidth = width => page.waitForFunction(({ host, width }) => Math.round(document.querySelector(host)?.getBoundingClientRect().width) === width, { host, width });
    const hasFocus = locator => locator.evaluate(node => new Promise(resolve => requestAnimationFrame(() => resolve(node === node.ownerDocument.activeElement))));
    await expand.waitFor();
    const compact = await bounds();
    await frame.getByLabel("학생 선택").selectOption(studentId);
    await chat.click();
    await editor.fill(draft);
    const countBeforeResize = calls.length;

    await expand.click();
    await waitForWidth(620);
    const wide = await bounds();
    assert.ok(wide.width > compact.width && wide.height > compact.height);
    assert.equal(await hasFocus(shrink), true);
    assert.equal(await chat.getAttribute("aria-current"), "page");
    assert.equal(await editor.inputValue(), draft);
    await shrink.press("Enter");
    await waitForWidth(compact.width);
    assert.equal(await hasFocus(expand), true);
    assert.equal(await editor.inputValue(), draft);

    await expand.press("Space");
    await waitForWidth(620);
    await shrink.press("Escape");
    await waitForWidth(220);
    const launcher = frame.locator("#launcher");
    assert.equal(await hasFocus(launcher), true);
    await launcher.press("Enter");
    await waitForWidth(620);
    assert.equal(await chat.getAttribute("aria-current"), "page");
    assert.equal(await editor.inputValue(), draft);

    const narrow = { width: 262, height: 335 };
    await page.setViewportSize(narrow);
    await waitForWidth(narrow.width - 20);
    async function withinViewport(locator) {
      const box = await locator.boundingBox();
      assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= narrow.width && box.y + box.height <= narrow.height);
    }
    for (const target of [page.locator(host), shrink, chat, frame.getByRole("button", { name: "담임 접고 수강하기" })]) await withinViewport(target);
    await editor.focus();
    await withinViewport(editor);
    await shrink.click();
    await withinViewport(expand);
    await expand.press("Enter");
    await withinViewport(shrink);
    assert.equal(await editor.inputValue(), draft);
    await frame.getByRole("button", { name: "담임 접고 수강하기" }).click();
    await launcher.click();
    assert.equal(await editor.inputValue(), draft);
    await page.setViewportSize({ width: 1280, height: 900 });
    await waitForWidth(620);
    assert.equal(calls.includes(messagesPath), false);
    assert.equal(calls.length, countBeforeResize, "크기 변경·접기·재열기에서 API를 다시 호출하면 안 됩니다.");
    assert.deepEqual(unexpected, []);
    console.log(JSON.stringify({ chrome: (await cdp.send("Browser.getVersion")).product, compact, wide, narrow, sentMessages: 0 }));
  } finally {
    await context?.close();
    await new Promise(done => server.close(done));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
