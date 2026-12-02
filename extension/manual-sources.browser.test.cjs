// 실제 확장 설치/DB 검사가 아닌 일반 브라우저 API 대역 검사다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);
async function main() {
  // WSL 정적 대역에만 선택 적용한다. 설치판이나 실제 사이트에는 사용하지 않는다.
  const browser = await chromium.launch({ executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true,
    ...(process.env.EXTENSION_TEST_SECURE_ORIGIN ? { args: [`--unsafely-treat-insecure-origin-as-secure=${process.env.EXTENSION_TEST_SECURE_ORIGIN}`] } : {}) });
  try {
    const page = await browser.newPage(); const requests = []; const writes = []; let reviewCount = 0; let saved = false, holdQuery = false, releaseQuery;
    let queryStarted, queryFinished; const queryStartedPromise = new Promise(resolve => { queryStarted = resolve; });
    const queryFinishedPromise = new Promise(resolve => { queryFinished = resolve; });
    const metadata = value => ({ providerId: null, providerName: value?.providerName || null, externalId: null });
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname; const method = route.request().method();
      const body = method === "POST" ? route.request().postDataJSON() : null; requests.push({ path, method, body });
      const reply = (json, status = 200) => route.fulfill({ status, json });
      if (path === "/api/health") return reply({ status: "ok", service: "ai-homeroom-api" });
      if (path === "/api/course-catalogs") return reply({ courses: [] });
      if (path === "/api/llm-chat/students") return reply({ students: [{ studentId: "가상-A" }, { studentId: "가상-B" }] });
      if (path === "/api/llm-chat/bind") return reply({ studentId: body.studentId, bindingToken: `결속-${body.studentId}` });
      if (path === "/api/source-learning-plans/current") return reply({ code: "LEARNING_PLAN_NOT_FOUND", message: "계획 없음" }, 404);
      if (path === "/api/learning-sources/query") {
        const held = holdQuery && body.bindingToken === "결속-가상-A";
        if (held) { holdQuery = false; queryStarted(); await new Promise(resolve => { releaseQuery = resolve; }); }
        await reply({ sources: saved && body.bindingToken === "결속-가상-A" ? [{ kind: "user", ownerStudentId: "가상-A", title: "목록", subjectCode: "수학", sourceId: "source", versionId: "version" }] : [] }).catch(() => {});
        if (held) queryFinished(); return;
      }
      if (path === "/api/learning-source-reviews") {
        if (!body.draft.items?.[0]?.durationSeconds) return reply({ code: "INVALID_SOURCE_DRAFT", message: "입력 확인", issues: [{ rowIndex: 0, field: "durationSeconds", code: "REQUIRED", message: "시간을 입력해주세요." }] }, 422);
        reviewCount++; const draft = { ...body.draft, source: metadata(body.draft.source), items: body.draft.items.map(row => ({ ...row, source: metadata(row.source) })) };
        return reply({ kind: "reviewed", snapshotSchema: "metadata-v1", draft, metadataHash: "hash", reviewToken: `review-${reviewCount}`, stateChanged: false,
          duplicates: { status: "unidentified", matches: [], confirmation: null } });
      }
      if (path === "/api/learning-sources") {
        writes.push(body);
        if (writes.length === 1) { saved = true; return route.abort(); }
        if (writes.length === 2) return reply({ code: "REVIEW_CONFLICT", message: "목록을 다시 검토해주세요." }, 409);
        return reply({ kind: "registered", source: { sourceId: "source", versionId: "version", ownerStudentId: "가상-A" }, replayed: true, planChanged: false });
      }
      throw new Error("허용하지 않은 요청");
    });
    await page.goto(process.env.EXTENSION_TEST_PAGE, { waitUntil: "domcontentloaded" });
    const openLists = () => page.getByText("직접 학습 목록 등록·조회", { exact: true }).click();
    await page.getByLabel("학생 선택", { exact: true }).selectOption("가상-A");
    assert.equal(await page.getByLabel("목록 제목").isVisible(), false);
    await openLists();
    await page.getByLabel("목록 제목").fill("목록"); await page.getByLabel("과목 또는 분류").fill("수학");
    await page.getByLabel("목록 링크 (선택)").fill("https://user:pass@example.invalid/");
    await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByText(/검증되지 않은 링크가 있어 전송하지 않았습니다/).waitFor();
    assert.equal(requests.filter(request => request.path === "/api/learning-source-reviews").length, 0);
    await page.getByLabel("목록 링크 (선택)").fill("");
    const unsafeUrl = "https://example.invalid/stream?signature=fixture";
    await page.getByLabel("목록 링크 (선택)").fill(unsafeUrl);
    await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByText(/검증되지 않은 링크가 있어 전송하지 않았습니다/).waitFor();
    assert.equal(requests.filter(request => request.path === "/api/learning-source-reviews").length, 0);
    assert.equal(await page.getByLabel("목록 링크 (선택)").inputValue(), unsafeUrl);
    assert.equal((await page.getByRole("alert").allTextContents()).some(value => value.includes(unsafeUrl)), false);
    await page.getByLabel("목록 링크 (선택)").fill("");
    for (const userUrl of ["https://example.invalid/video?signature=fixture-user-a", "https://example.invalid/video?signature=fixture-user-b"]) {
      await page.getByLabel("목록 링크 (선택)").fill(userUrl);
      await page.getByRole("button", { name: "목록 검토", exact: true }).click();
      await page.getByText(/검증되지 않은 링크가 있어 전송하지 않았습니다/).waitFor();
      assert.equal(requests.filter(request => request.path === "/api/learning-source-reviews").length, 0);
      assert.equal((await page.getByRole("alert").allTextContents()).some(value => value.includes(userUrl)), false);
      await page.getByLabel("목록 링크 (선택)").fill("");
    }
    await page.getByRole("button", { name: "항목 추가" }).click();
    await page.getByLabel("강의 제목", { exact: true }).fill("강의"); await page.getByLabel("명시 순서").fill("1");
    await page.getByLabel("강의 링크 (선택)").fill("https://user:pass@example.invalid/");
    await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByText(/검증되지 않은 링크가 있어 전송하지 않았습니다/).waitFor();
    assert.equal(requests.filter(request => request.path === "/api/learning-source-reviews").length, 0);
    await page.getByLabel("강의 링크 (선택)").fill("");
    const verifiedUrl = "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123";
    await page.getByLabel("목록 링크 (선택)").fill(verifiedUrl);
    await page.getByLabel("명시된 학습 순서를 확인했습니다").check();
    await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByText("시간을 입력해주세요.").waitFor(); assert.equal(writes.length, 0);
    const initialReview = requests.filter(request => request.path === "/api/learning-source-reviews").at(-1).body;
    assert.equal("url" in initialReview.draft.source, false); assert.equal(initialReview.metadataOnly, true); assert.equal(initialReview.access.sourceUrl, verifiedUrl);
    await page.getByLabel("소요 시간(초)").fill("120");
    assert.equal(await page.getByLabel("명시된 학습 순서를 확인했습니다").isChecked(), false);
    await page.getByLabel("명시된 학습 순서를 확인했습니다").check();
    await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByRole("region", { name: "검토한 목록" }).waitFor(); assert.equal(writes.length, 0);
    await page.getByLabel("목록 출처 이름 (선택)").fill("직접 입력");
    assert.equal(await page.getByRole("region", { name: "검토한 목록" }).count(), 0);
    assert.equal(await page.getByLabel("명시된 학습 순서를 확인했습니다").isChecked(), false);
    await page.getByLabel("명시된 학습 순서를 확인했습니다").check(); await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByRole("button", { name: "검토한 목록 등록" }).click();
    await page.getByText(/등록 결과가 불명확하면/).waitFor();
    assert.equal(await page.getByLabel("목록 제목").isDisabled(), true);
    await page.getByLabel("학생 선택", { exact: true }).selectOption("가상-B");
    await openLists();
    await page.getByLabel("목록 제목").waitFor(); assert.equal(await page.getByLabel("목록 제목").inputValue(), "");
    await page.getByLabel("학생 선택", { exact: true }).selectOption("가상-A");
    await openLists();
    await page.getByRole("button", { name: "같은 목록 등록 재시도" }).click();
    await page.getByText(/목록을 다시 검토해주세요/).waitFor();
    await page.getByRole("button", { name: "같은 내용 다시 검토" }).click();
    await page.getByRole("button", { name: "같은 목록 등록 재시도" }).click();
    await page.getByText(/목록이 등록됐습니다/).waitFor();
    await page.getByRole("region", { name: "등록된 내 목록" }).getByText(/목록 · 수학/).waitFor();
    assert.equal(writes.length, 3);
    for (const retry of writes.slice(1)) { assert.equal(retry.idempotencyKey, writes[0].idempotencyKey); assert.deepEqual(retry.draft, writes[0].draft); assert.deepEqual(retry.access, writes[0].access); assert.equal(retry.bindingToken, writes[0].bindingToken); }
    assert.notEqual(writes[2].reviewToken, writes[0].reviewToken);
    assert.ok(requests.every(request => ["/api/health", "/api/course-catalogs", "/api/llm-chat/students", "/api/llm-chat/bind", "/api/learning-source-reviews", "/api/learning-sources", "/api/learning-sources/query", "/api/source-learning-plans/current"].includes(request.path)));
    await page.reload(); await page.getByLabel("학생 선택", { exact: true }).selectOption("가상-A");
    await openLists();
    await page.getByRole("button", { name: "내 등록 목록 다시 조회" }).click();
    await page.getByRole("region", { name: "등록된 내 목록" }).getByText(/목록 · 수학/).waitFor();
    assert.equal(await page.getByRole("button", { name: "같은 목록 등록 재시도" }).count(), 0);
    holdQuery = true; await page.getByRole("button", { name: "내 등록 목록 다시 조회" }).click(); await queryStartedPromise;
    await page.getByLabel("학생 선택", { exact: true }).selectOption("가상-B");
    await openLists();
    await page.getByRole("button", { name: "내 등록 목록 다시 조회" }).click();
    await page.getByText("등록된 목록이 없습니다.").waitFor(); releaseQuery(); await queryFinishedPromise;
    await page.getByLabel("목록 제목").fill("다른 학생 입력");
    assert.equal(await page.getByRole("region", { name: "등록된 내 목록" }).getByText(/목록 · 수학/).count(), 0);
    assert.equal(await page.getByLabel("목록 제목").inputValue(), "다른 학생 입력");
    console.log("직접 목록: 누락·순서·검토 무효화·동일 키·학생 격리·재조회 통과 (API 대역)");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
