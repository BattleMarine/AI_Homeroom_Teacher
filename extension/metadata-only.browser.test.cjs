// API 대역: 메타데이터 검토 사본과 미확정 등록을 검사한다. 실제 서버·DB 검사가 아니다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);
async function main() {
  // WSL 정적 대역에만 선택 적용한다. 설치판이나 실제 사이트에는 사용하지 않는다.
  const browser = await chromium.launch({ executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true,
    ...(process.env.EXTENSION_TEST_SECURE_ORIGIN ? { args: [`--unsafely-treat-insecure-origin-as-secure=${process.env.EXTENSION_TEST_SECURE_ORIGIN}`] } : {}) });
  try {
    const page = await browser.newPage(); const reviews = [], writes = [];
    const details = value => ({ providerId: value?.providerId ?? null, providerName: value?.providerName ?? null, externalId: value?.externalId ?? null, url: null });
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (!path.startsWith("/api/")) return route.continue();
      const body = route.request().method() === "POST" ? route.request().postDataJSON() : null;
      const reply = (json, status = 200) => route.fulfill({ status, json });
      if (path === "/api/health") return reply({ status: "ok", service: "ai-homeroom-api" });
      if (path === "/api/course-catalogs") return reply({ courses: [] });
      if (path === "/api/llm-chat/students") return reply({ students: [{ studentId: "fixture-A" }] });
      if (path === "/api/llm-chat/bind") return reply({ studentId: "fixture-A", bindingToken: "fixture-binding" });
      if (path === "/api/source-learning-plans/current") return reply({ code: "LEARNING_PLAN_NOT_FOUND", message: "계획 없음" }, 404);
      if (path === "/api/learning-sources/query") return reply({ sources: [] });
      if (path === "/api/learning-source-reviews") {
        reviews.push(body); return reply({ kind: "reviewed", snapshotSchema: "metadata-v1", draft: { ...body.draft, source: { ...details(body.draft.source), url: undefined },
          items: body.draft.items.map(item => ({ ...item, source: { ...details(item.source), url: undefined } })) }, metadataHash: "metadata-hash", reviewToken: "review", stateChanged: false,
          duplicates: { status: "unidentified", matches: [], confirmation: null } });
      }
      if (path === "/api/learning-sources") {
        writes.push(body); if (writes.length === 1 || writes.length === 3) return route.abort();
        return reply({ kind: "registered", source: { sourceId: "source", versionId: "version", ownerStudentId: "fixture-A" }, replayed: true, planChanged: false });
      }
      throw new Error("허용하지 않은 경로");
    });
    const web = process.env.EXTENSION_TEST_MODE === "web";
    await page.goto(process.env.EXTENSION_TEST_PAGE + (web ? "?view=lists" : ""), { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.getByLabel(web ? "학습할 학생" : "학생 선택", { exact: !web }).selectOption("fixture-A");
    if (!web) await page.getByText("직접 학습 목록 등록·조회", { exact: true }).click();
    await page.getByLabel("목록 제목").fill("직접 입력 목록"); await page.getByLabel("과목 또는 분류").fill("수학");
    const hiddenLink = "https://example.invalid/video?signature=fixture";
    await page.getByLabel("목록 링크 (선택)").fill(hiddenLink); await page.getByRole("button", { name: "항목 추가" }).click();
    await page.getByLabel("강의 제목", { exact: true }).fill("첫 강의"); await page.getByLabel("명시 순서").fill("1");
    await page.getByLabel("소요 시간(초)").fill("120"); await page.getByLabel("강의 링크 (선택)").fill(hiddenLink);
    await page.getByLabel("명시된 학습 순서를 확인했습니다").check();
    await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByText(/검증되지 않은 링크가 있어 전송하지 않았습니다/).waitFor(); assert.equal(reviews.length, 0);
    await page.getByRole("button", { name: "주소 제외하고 메타데이터만 검토" }).click();
    await page.getByText(/주소를 제외한 검토 사본입니다/).waitFor(); assert.equal(reviews.length, 1);
    assert.equal(reviews[0].metadataOnly, true); assert.equal("url" in reviews[0].draft.source, false); assert.equal("url" in reviews[0].draft.items[0].source, false);
    assert.equal(JSON.stringify(reviews[0]).includes(hiddenLink), false); assert.equal(reviews[0].draft.items[0].durationSeconds, 120);
    assert.equal(await page.getByLabel("목록 링크 (선택)").inputValue(), hiddenLink);
    assert.equal(await page.getByLabel("강의 링크 (선택)").inputValue(), hiddenLink);
    await page.getByRole("button", { name: "검토한 목록 등록" }).click();
    await page.getByRole("button", { name: "같은 목록 등록 재시도" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "주소 제외하고 메타데이터만 검토" }).count(), 0);
    await page.getByRole("button", { name: "같은 목록 등록 재시도" }).click(); await page.getByText(/목록이 등록됐습니다/).waitFor();
    assert.equal(writes.length, 2); assert.deepEqual(writes[0].draft, reviews[0].draft); assert.deepEqual(writes[1].draft, writes[0].draft);
    assert.equal(writes[0].metadataOnly, true); assert.equal(writes[1].metadataOnly, true);
    assert.equal(writes[0].idempotencyKey, writes[1].idempotencyKey); assert.equal(JSON.stringify(writes).includes(hiddenLink), false);
    assert.equal(await page.getByLabel("목록 링크 (선택)").inputValue(), hiddenLink);
    const publicLink = "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123";
    const itemLink = "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S456";
    await page.getByLabel("목록 제목").fill("1. Introduction");
    await page.getByLabel("목록 링크 (선택)").fill(publicLink); await page.getByLabel("강의 링크 (선택)").fill(itemLink);
    await page.getByLabel("명시된 학습 순서를 확인했습니다").check();
    await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByRole("button", { name: "검토한 목록 등록" }).waitFor();
    assert.equal(reviews.length, 2); assert.equal(reviews[1].metadataOnly, true);
    assert.equal(reviews[1].draft.title, "1. Introduction");
    assert.equal("url" in reviews[1].draft.source, false); assert.equal("url" in reviews[1].draft.items[0].source, false);
    assert.deepEqual(reviews[1].access, { sourceUrl: publicLink, items: [{ sequence: 1, url: itemLink }] });
    assert.equal(await page.getByLabel("목록 링크 (선택)").inputValue(), publicLink);
    await page.getByRole("button", { name: "검토한 목록 등록" }).click();
    await page.getByRole("button", { name: "같은 목록 등록 재시도" }).click();
    await page.getByText(/목록이 등록됐습니다/).waitFor();
    assert.deepEqual(writes[2], writes[3]); assert.deepEqual(writes[2].draft, reviews[1].draft); assert.deepEqual(writes[2].access, reviews[1].access);
    assert.equal(writes[2].metadataOnly, true); assert.ok(writes[2].idempotencyKey);
    console.log("분리 검토·원본 입력·주소 제외·유실 후 동일 사본/키 통과 (API 대역)");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
