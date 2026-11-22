// 격리 확장 프로필·API 대역 검사. 실제 사용자 프로필·DB·제공사를 사용하지 않는다.
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const { mkdtemp, cp, readFile, writeFile, rm } = require("node:fs/promises");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);
async function main() {
  if (!process.env.EXTENSION_TEST_BUILD) throw new Error("격리 확장 빌드가 필요합니다.");
  const dir = await mkdtemp(path.join(os.tmpdir(), "homeroom-reminder-card-"));
  let context;
  try {
    await cp(path.resolve(process.env.EXTENSION_TEST_BUILD), dir, { recursive: true });
    const manifestPath = path.join(dir, "manifest.json"); const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.deepEqual(manifest.optional_permissions, ["notifications"]);
    // 권한 팝업 대신 이 격리 사본에만 승인된 알림 권한을 설정한다.
    manifest.permissions.push("notifications"); delete manifest.optional_permissions; await writeFile(manifestPath, JSON.stringify(manifest));
    context = await chromium.launchPersistentContext("", { executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true,
      ignoreDefaultArgs: ["--disable-extensions"], args: ["--enable-unsafe-extension-debugging"] });
    let response = "normal"; const requests = [];
    await context.route("**/api/**", async route => {
      const pathname = new URL(route.request().url()).pathname; requests.push(pathname);
      const reply = (json, status = 200) => route.fulfill({ json, status });
      if (pathname === "/api/health") return reply({ status: "ok", service: "ai-homeroom-api" });
      if (pathname === "/api/course-catalogs") return reply({ courses: [] });
      if (pathname === "/api/llm-chat/students") return reply({ students: [{ studentId: "fixture" }] });
      if (pathname === "/api/llm-chat/bind") return reply({ studentId: "fixture", bindingToken: "fixture" });
      if (pathname === "/api/source-learning-plans/current") return reply({ code: "LEARNING_PLAN_NOT_FOUND", message: "계획 없음" }, 404);
      if (pathname === "/api/source-learning-plans/messages") return reply({ message: { role: "assistant", content: `대역 응답 ${response}` },
        proposalCards: [], sourceDraftCards: [], toolResults: response === "normal" ? [{ tool: "suggest_local_reminder", kind: "local-reminder", delayMinutes: 30 }] : [] });
      throw new Error("허용하지 않은 요청");
    });
    const cdp = await context.browser().newBrowserCDPSession(); const { id } = await cdp.send("Extensions.loadUnpacked", { path: dir });
    const page = await context.newPage(); await page.goto(`chrome-extension://${id}/index.html`);
    await page.getByLabel("학생 선택", { exact: true }).selectOption("fixture");
    const input = page.getByLabel("대화 메시지"); const send = page.getByRole("button", { name: "대화 보내기" });
    const alarm = () => page.evaluate(async () => (await chrome.alarms.get("study-reminder"))?.scheduledTime ?? null);
    const card = page.getByRole("region", { name: "담임 알림 제안" });
    async function speak(text) { await input.fill(text); await send.click(); await page.getByText(`대역 응답 ${response}`).last().waitFor(); }
    await speak("30분 뒤에 알려줘"); await card.getByRole("button", { name: "30분 뒤 알림 예약" }).waitFor();
    assert.equal(await alarm(), null); await card.getByRole("button", { name: "30분 뒤 알림 예약" }).click();
    await card.getByText("알림을 예약했습니다.").waitFor(); assert.ok((await alarm()) > Date.now());
    await card.getByRole("button", { name: "알림 끄기" }).click(); await card.getByText("알림을 껐습니다.").waitFor(); assert.equal(await alarm(), null);
    for (const [kind, text] of [["unsupported", "지원하지 않는 알림"], ["cancel", "알림 취소"], ["negative", "알리지 마"]]) {
      response = kind; await speak(text); assert.equal(await card.count(), 0); assert.equal(await alarm(), null);
      assert.equal(await page.getByRole("button", { name: /분 뒤 알림 예약/ }).count(), 0);
    }
    assert.equal(requests.filter(entry => /\/(?:confirm|progress|feedback)$/.test(entry)).length, 0);
    console.log("격리 Chrome·API 대역: 카드 제안만으로 예약 없음, 명시 클릭 예약·취소, 카드 없는 응답 예약 없음 통과");
  } finally {
    await context?.close();
    const root = path.resolve(os.tmpdir()), target = path.resolve(dir);
    if (path.dirname(target) === root && path.basename(target).startsWith("homeroom-reminder-card-")) await rm(target, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
