// 일반 Edge의 API 대역 검사다. 확장 설치·워커·DB·실제 서버 재시작 검증을 대신하지 않는다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);
async function main() {
  const browser = await chromium.launch({ executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage(); const calls = []; const errors = [];
    let generation = 0, expired = false, currentFailure = "", listFailure = false, hold = false, release, started, finished, registrations = 0, serverStored = false;
    let startedPromise = new Promise(resolve => { started = resolve; });
    let finishedPromise = new Promise(resolve => { finished = resolve; });
    const meta = { providerId: null, providerName: null, externalId: null, url: null };
    const source = { kind: "user", sourceId: "source-a", versionId: "version-a", versionNumber: 1, ownerStudentId: "fixture-A", title: "저장된 원본", subjectCode: "수학", source: meta, items: [] };
    const candidate = { format: "sources-v1", sourceSnapshots: [source], catalogSnapshot: [], items: [], assignments: [],
      normalizedDays: [{ date: "2026-11-09", capacitySeconds: 3600 }], conditions: { startDate: "2026-11-09", deadlineDate: "2026-12-01", availableSecondsPerDay: 3600, dateOverrides: [] } };
    const day = { date: "2026-11-09", totalSeconds: 3600, spentSeconds: 0, remainingSeconds: 3600, scheduledSeconds: 0, remainingScheduledSeconds: 0 };
    const plan = { plan: { studentId: "fixture-A" }, basis: { planId: "plan-a", currentVersionId: "plan-version", planRevision: 1, completionRevision: 0, sourceHash: "a".repeat(64) },
      version: { versionNumber: 7, candidate }, learningView: { todayDate: day.date, items: [], assignments: [], days: [day], today: { ...day, inPlanPeriod: true, assignments: [] } } };
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname; const method = route.request().method(); const body = method === "POST" ? route.request().postDataJSON() : null;
      calls.push({ path, method, body }); const reply = (json, status = 200) => route.fulfill({ status, json });
      if (path === "/api/health") return reply({ status: "ok", service: "ai-homeroom-api" });
      if (path === "/api/course-catalogs") return reply({ courses: [] });
      if (path === "/api/llm-chat/students") return reply({ students: [{ studentId: "fixture-A" }, { studentId: "fixture-B" }] });
      if (path === "/api/llm-chat/bind") { generation++; expired = false; return reply({ studentId: body.studentId, bindingToken: `${body.studentId}-${generation}` }); }
      if (path === "/api/learning-sources/query") {
        if (listFailure) return reply({ code: "UNAVAILABLE", message: "원본 조회 실패" }, 503);
        return reply({ sources: body.bindingToken.startsWith("fixture-A-") ? [source, ...(serverStored ? [{ ...source, sourceId: "source-new", versionId: "version-new", title: "대역에 저장된 새 원본" }] : [])] : [] });
      }
      if (path === "/api/learning-source-reviews") { const { url: _url, ...identity } = meta; return reply({ kind: "reviewed", snapshotSchema: "metadata-v1", draft: { ...body.draft, source: identity,
        items: body.draft.items.map(row => ({ ...row, source: identity })) }, metadataHash: "hash", reviewToken: "review", stateChanged: false,
        duplicates: { status: "unidentified", matches: [], confirmation: null } }); }
      if (path === "/api/learning-sources") { registrations++; serverStored = true; return route.abort(); }
      if (path === "/api/learning-sources/source-a/versions/version-a/access/query") return reply({ code: "SOURCE_ACCESS_UNAVAILABLE", message: "링크 조회 실패" }, 503);
      if (path === "/api/source-learning-plans/current") {
        if (hold && body.bindingToken.startsWith("fixture-A-")) { hold = false; started(); await new Promise(resolve => { release = resolve; });
          await reply(plan).catch(() => {}); finished(); return; }
        if (body.bindingToken.startsWith("fixture-B-")) return reply({ code: "LEARNING_PLAN_NOT_FOUND", message: "계획 없음" }, 404);
        if (expired) return reply({ code: "STUDENT_BINDING_INVALID", message: "학생 연결이 만료됐습니다." }, 401);
        if (currentFailure === "network") return route.abort();
        if (currentFailure === "503") return reply({ code: "UNAVAILABLE", message: "계획 조회 실패" }, 503);
        return reply(plan);
      }
      throw new Error(`예상하지 못한 요청 경로: ${path}`);
    });
    const select = page.getByLabel("학생 선택", { exact: true });
    const openLists = () => page.getByText("직접 학습 목록 등록·조회", { exact: true }).click();
    const openPlans = async () => {
      const summary = page.getByText("계획 도구·수동 학습 기록", { exact: true });
      await summary.waitFor();
      if (!(await summary.evaluate(element => element.parentElement.open))) await summary.click();
    };
    const changePaths = () => calls.filter(call => ["/api/learning-source-reviews", "/api/learning-sources", "/api/source-learning-plans/messages", "/api/source-learning-plans/progress", "/api/source-learning-plans/feedback"].includes(call.path) || call.path.includes("/proposals/"));
    await page.goto(process.env.EXTENSION_TEST_PAGE, { waitUntil: "domcontentloaded" });
    await select.locator("option[value='fixture-A']").waitFor({ state: "attached" });
    await page.waitForLoadState("networkidle");
    assert.equal(calls.filter(call => call.method === "POST").length, 0);
    await select.selectOption("fixture-A");
    await openPlans();
    await page.getByText("서버 계획 버전 7").waitFor();
    await openLists();
    await page.getByRole("button", { name: "내 등록 목록 다시 조회" }).click();
    await page.getByRole("region", { name: "등록된 내 목록" }).getByText(/저장된 원본/).waitFor();
    await page.getByLabel("목록 제목").fill("닫으면 사라지는 입력");
    await page.getByLabel("대화 메시지").fill("전송하지 않은 대화");
    assert.equal(changePaths().length, 0);
    const beforeReload = calls.length;
    await page.reload({ waitUntil: "domcontentloaded" });
    await select.locator("option[value='fixture-A']").waitFor({ state: "attached" });
    await page.waitForLoadState("networkidle");
    assert.equal(await select.inputValue(), "");
    assert.equal(calls.slice(beforeReload).filter(call => call.method === "POST").length, 0);
    assert.equal(await page.getByText("닫으면 사라지는 입력").count(), 0);
    assert.equal(await page.getByText("전송하지 않은 대화").count(), 0);
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    await select.selectOption("fixture-A"); await openPlans(); await page.getByText("서버 계획 버전 7").waitFor();
    await openLists();
    assert.equal(await page.getByLabel("목록 제목").inputValue(), ""); assert.equal(await page.getByLabel("대화 메시지").inputValue(), "");
    await page.getByRole("button", { name: "내 등록 목록 다시 조회" }).click();
    await page.getByRole("region", { name: "등록된 내 목록" }).getByText(/저장된 원본/).waitFor();
    listFailure = true; await page.getByRole("button", { name: "내 등록 목록 다시 조회" }).click();
    await page.getByText(/원본 조회 실패/).waitFor();
    assert.equal(await page.getByRole("region", { name: "등록된 내 목록" }).getByText(/저장된 원본/).count(), 1);
    listFailure = false;
    for (const failure of ["503", "network"]) {
      currentFailure = failure; await page.getByRole("button", { name: "현재 계획 조회" }).click();
      await page.getByRole("alert").filter({ hasText: failure === "503" ? "계획 조회 실패" : "서버 연결 또는 응답" }).waitFor();
      assert.equal(await page.getByText("서버 계획 버전 7").count(), 1);
      assert.equal(await page.getByRole("button", { name: "전체 재편성 제안" }).isDisabled(), true);
      assert.equal(await page.getByRole("button", { name: "대화 보내기" }).isDisabled(), true);
      currentFailure = ""; await page.getByRole("button", { name: "현재 계획 조회" }).click();
      await page.waitForFunction(() => !document.querySelector('.llm-chat textarea').disabled);
    }
    expired = true; await page.getByRole("button", { name: "현재 계획 조회" }).click();
    await page.getByText(/학생 연결이 만료됐습니다/).waitFor();
    assert.equal(await page.getByText("서버 계획 버전 7").count(), 1);
    assert.equal(await page.getByRole("button", { name: "전체 재편성 제안" }).isDisabled(), true);
    const beforeBind = generation; await page.getByRole("button", { name: "같은 학생 다시 연결" }).click();
    await page.waitForFunction(() => !document.querySelector("#manual-student").disabled);
    assert.ok(generation > beforeBind);
    await openPlans();
    await page.getByRole("button", { name: "현재 계획 조회" }).click();
    await page.waitForFunction(() => !document.querySelector('.llm-chat textarea').disabled);
    assert.equal(calls.filter(call => call.path === "/api/source-learning-plans/current").at(-1).body.bindingToken, `fixture-A-${generation}`);
    hold = true; await page.getByRole("button", { name: "현재 계획 조회" }).click(); await startedPromise;
    await select.selectOption("fixture-B"); await openPlans(); await page.getByRole("button", { name: "등록 목록 조회" }).waitFor();
    release(); await finishedPromise;
    assert.equal(await page.getByText("서버 계획 버전 7").count(), 0);
    assert.equal(await page.getByText("저장된 원본", { exact: false }).count(), 0);
    assert.equal(changePaths().length, 0);
    await select.selectOption("fixture-A"); await openPlans(); await page.getByText("서버 계획 버전 7").waitFor();
    await openLists();
    await page.getByLabel("목록 제목").fill("대역 새 원본"); await page.getByLabel("과목 또는 분류").fill("과목");
    await page.getByRole("button", { name: "항목 추가" }).click(); await page.getByLabel("강의 제목", { exact: true }).fill("대역 강의");
    await page.getByLabel("명시 순서").fill("1"); await page.getByLabel("소요 시간(초)").fill("60");
    await page.getByLabel("명시된 학습 순서를 확인했습니다").check(); await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByRole("button", { name: "검토한 목록 등록" }).click(); await page.getByText(/등록 결과가 불명확하면/).waitFor();
    assert.equal(registrations, 1); const writesBeforeRemount = changePaths().length;
    await page.reload({ waitUntil: "domcontentloaded" }); await select.locator("option[value='fixture-A']").waitFor({ state: "attached" });
    await page.waitForLoadState("networkidle"); assert.equal(changePaths().length, writesBeforeRemount);
    await select.selectOption("fixture-A"); await openPlans(); await page.getByText("서버 계획 버전 7").waitFor();
    await openLists();
    await page.getByRole("button", { name: "내 등록 목록 다시 조회" }).click();
    await page.getByRole("region", { name: "등록된 내 목록" }).getByText(/대역에 저장된 새 원본/).waitFor();
    assert.equal(registrations, 1); assert.equal(changePaths().length, writesBeforeRemount);
    assert.equal(await page.getByRole("button", { name: "같은 목록 등록 재시도" }).count(), 0); assert.deepEqual(errors, []);
    console.log("패널 재마운트·명시 조회·401 재결속·503/연결 오류 보존·지연 응답 격리·응답 유실 후 자동 재전송 없음 통과 (API 대역)");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
