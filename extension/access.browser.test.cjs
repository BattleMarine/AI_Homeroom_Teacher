// 확장 UI의 API 대역 검사이며 설치된 확장이나 실제 서버를 사용하지 않는다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);
async function main() {
  const browser = await chromium.launch({ executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage(); let calls = 0, binds = 0;
    const course = { id: "course", title: "공개 강좌" };
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      const body = route.request().method() === "POST" ? route.request().postDataJSON() : {};
      const reply = (json, status = 200) => route.fulfill({ json, status });
      if (path === "/api/health") return reply({ status: "ok", service: "ai-homeroom-api" });
      if (path === "/api/course-catalogs") return reply({ courses: [course, { id: "empty", title: "주소 없는 강좌" }] });
      if (path === "/api/course-catalogs/course") return reply({ courseCatalog: { course, lessons: [{ id: "lesson", courseId: "course", title: "공개 강의" }] } });
      if (path === "/api/llm-chat/students") return reply({ students: [{ studentId: "fixture" }] });
      if (path === "/api/llm-chat/bind") { binds++; return reply({ studentId: "fixture", bindingToken: "token" }); }
      if (path === "/api/source-learning-plans/current") return reply({ code: "LEARNING_PLAN_NOT_FOUND" }, 404);
      if (path === "/api/course-catalogs/empty/access") return reply({ access: { sourceUrl: null, items: [] } });
      if (path === "/api/course-catalogs/course/access") {
        calls++; assert.equal(route.request().method(), "GET");
        if (calls === 1) return reply({ code: "SOURCE_ACCESS_UNAVAILABLE" }, 503);
        return reply({ access: { sourceUrl: "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S1", items: [{ itemId: "lesson", url: "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S2" }] } });
      }
      throw new Error("예상하지 못한 요청: " + path);
    });
    await page.goto(process.env.EXTENSION_TEST_PAGE, { waitUntil: "domcontentloaded" });
    await page.getByText("공개 강좌 둘러보기", { exact: true }).click();
    await page.getByRole("button", { name: "강의 목록 읽기" }).first().click();
    await page.getByText(/학습 링크를 불러오지 못했습니다/).waitFor();
    assert.equal(await page.getByRole("link", { name: "강의 페이지 열기" }).count(), 0);
    await page.getByRole("button", { name: "링크 다시 조회" }).first().click();
    const link = page.getByRole("link", { name: "강의 페이지 열기" }); await link.waitFor();
    assert.match(await link.getAttribute("href"), /courseId=S2$/); assert.equal(calls, 2);
    assert.match(await page.getByRole("link", { name: "강좌 페이지 열기" }).getAttribute("href"), /courseId=S1$/);
    await page.getByText("주소 없는 강좌").locator("..").getByText("링크 정보 없음").waitFor();
    assert.equal(binds, 0); assert.equal(await page.getByLabel("학생 선택", { exact: true }).inputValue(), "");
    console.log("학생 선택 없는 공개 링크·주소 없음·실패/재시도 통과 (API 대역)");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
