// 일반 브라우저에서 API를 대역한 UI 검사이며 확장 설치 검증을 대신하지 않는다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);
async function main() {
  const browser = await chromium.launch({ executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage(); let failure = ""; let detailFailure = false; const methods = [];
    await page.route("**/api/**", async route => {
      methods.push(route.request().method());
      if (failure === "network") return route.abort();
      if (failure === "http") return route.fulfill({ status: 503, json: {} });
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/llm-chat/students")) return route.fulfill({ json: { students: [] } });
      if (failure === "invalid") return route.fulfill({ body: "invalid" });
      if (path.endsWith("/health")) return route.fulfill({ json: { status: "ok", service: "ai-homeroom-api" } });
      const course = { id: "course-1", title: "공개 강좌" };
      if (path.endsWith("/course-catalogs")) return route.fulfill({ json: { courses: [course] } });
      if (path.endsWith("/course-catalogs/course-1/access")) return route.fulfill({ json: { access: { sourceUrl: null,
        items: [{ itemId: "lesson-1", url: null }, { itemId: "lesson-2", url: "https://example.invalid/" }] } } });
      if (detailFailure) return route.fulfill({ status: 503, json: {} });
      return route.fulfill({ json: { courseCatalog: { course, lessons: [
        { id: "lesson-1", courseId: course.id, title: "첫 강의" },
        { id: "lesson-2", courseId: course.id, title: "둘째 강의" },
      ] } } });
    });
    await page.goto(process.env.EXTENSION_TEST_PAGE, { waitUntil: "domcontentloaded" });
    const catalogSettings = page.getByText("공개 강좌 둘러보기", { exact: true });
    assert.equal(await page.getByRole("button", { name: "강의 목록 읽기" }).isVisible(), false);
    await catalogSettings.focus(); await catalogSettings.press("Enter");
    await page.getByText("공개 강좌", { exact: true }).last().waitFor();
    await page.getByRole("button", { name: "강의 목록 읽기" }).click();
    await page.getByText("첫 강의", { exact: false }).waitFor();
    assert.ok(await page.getByText("링크 정보 없음").count() >= 2);
    assert.equal(await page.getByText("유효하지 않은 EBSi HTTPS 링크").count(), 1);
    detailFailure = true; await page.getByRole("button", { name: "선택 강좌 다시 읽기" }).click();
    await page.getByRole("alert").filter({ hasText: "HTTP 503" }).waitFor();
    assert.equal(await page.getByText("첫 강의", { exact: false }).count(), 1);
    detailFailure = false; await page.getByRole("button", { name: "선택 강좌 다시 읽기" }).click();
    await page.getByRole("alert").waitFor({ state: "hidden" });
    for (const [mode, message] of [["network", "서버에 연결하지 못했습니다"], ["http", "HTTP 503"], ["invalid", "서버 응답을 읽을 수 없습니다"]]) {
      failure = mode; await page.getByRole("button", { name: "연결 및 강좌 다시 읽기" }).click();
      await page.getByRole("alert").filter({ hasText: message }).waitFor();
      assert.equal(await page.getByText("첫 강의", { exact: false }).count(), 1);
    }
    failure = ""; await page.getByRole("button", { name: "연결 및 강좌 다시 읽기" }).click();
    await page.getByRole("alert").waitFor({ state: "hidden" });
    const siteSettings = page.getByText("강의 사이트 열기", { exact: true });
    assert.equal(await page.getByLabel("EBSi 강좌·강의 링크 직접 입력").isVisible(), false);
    await siteSettings.focus(); await siteSettings.press("Enter");
    await page.getByLabel("EBSi 강좌·강의 링크 직접 입력").fill("https://example.invalid/");
    await page.getByRole("button", { name: "입력한 링크 열기" }).click();
    await page.getByRole("alert").filter({ hasText: "올바른 HTTPS" }).waitFor();
    await page.getByLabel("EBSi 강좌·강의 링크 직접 입력").fill("https://www.ebsi.co.kr/");
    await page.context().route("https://www.ebsi.co.kr/**", route => route.fulfill({ body: "" }));
    const popupPromise = page.waitForEvent("popup"); await page.getByRole("button", { name: "입력한 링크 열기" }).click();
    const popup = await popupPromise; await popup.close();
    await page.getByRole("button", { name: "수강 화면으로 돌아가기" }).click();
    await page.getByRole("alert").filter({ hasText: "브라우저 패널의 닫기 버튼을 눌러주세요" }).waitFor();
    assert.ok(methods.length > 0 && methods.every(method => method === "GET"));
    console.log("패널 API 대역: 읽기·오류 구분·재시도·링크 검증 통과");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
