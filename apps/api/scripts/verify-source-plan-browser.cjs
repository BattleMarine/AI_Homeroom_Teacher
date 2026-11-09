const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { resolve } = require("node:path");
const { createInterface } = require("node:readline");
const { isDeepStrictEqual } = require("node:util");
const { chromium } = require(process.env.SOURCE_PLAN_PLAYWRIGHT_MODULE);
const prepareStartedAt = Date.now();
const manager = spawn("wsl.exe", ["-d", "Ubuntu", "--cd", resolve(__dirname, ".."), "bash", "-ic",
  "MINDLOGIC_API_KEY= LLM_MODEL= node --env-file=../../.env.learning-plan-test.local --import tsx scripts/source-plan-browser-session.ts"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
let serial = 0, readyResolve, readyReject, closedResolve;
const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
const closed = new Promise(resolve => { closedResolve = resolve; });
const pending = new Map(), checks = [];
const startupMs = {};
let browser, page, stage = "현재 API 빌드 준비", fixtureCleaned = false, failure = false;
let readinessTimer = setTimeout(() => readyReject(new Error("빌드 준비 제한 시간")), 60000).unref();
const lines = createInterface({ input: manager.stdout });
manager.stderr.on("data", () => { /* 원문 환경/서버 로그를 공개 출력하지 않는다. */ });
lines.on("line", line => {
  try {
    const message = JSON.parse(line);
    if (message.phase === "api-built" && !failure) {
      startupMs.buildPreparation = Date.now() - prepareStartedAt;
      stage = "검증 서버와 프론트 준비";
      clearTimeout(readinessTimer);
      // API 20초와 프론트 10초의 개별 기준은 자식에서 검사한다. 부모는 준비 응답까지 기다린다.
      readinessTimer = setTimeout(() => readyReject(new Error("서버·프론트 준비 응답 제한 시간")), 35000).unref();
    } else if (message.ready) {
      startupMs.api = message.apiStartupMs;
      startupMs.frontend = message.frontendStartupMs;
      readyResolve(message);
    }
    else if (message.fatal) readyReject(new Error("검증 환경 준비 실패"));
    else if (message.closed) { fixtureCleaned = message.fixtureCleaned; closedResolve(); }
    else if (pending.has(message.id)) { const entry = pending.get(message.id); pending.delete(message.id); clearTimeout(entry.timer); message.error ? entry.reject(new Error(message.error)) : entry.resolve(message.result); }
  } catch { /* 셸 초기화 출력 제외 */ }
});
manager.on("error", () => readyReject(new Error("검증 프로세스 시작 실패")));
manager.stdin.on("error", () => readyReject(new Error("검증 프로세스 입력 종료")));
manager.on("exit", () => { readyReject(new Error("검증 프로세스 종료")); for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error("검증 프로세스 종료")); } pending.clear(); closedResolve(); });
function command(name, input) { return new Promise((resolve, reject) => { const id = ++serial; const timer = setTimeout(() => { pending.delete(id); reject(new Error("검증 명령 시간 초과")); }, 30000);
  pending.set(id, { resolve, reject, timer }); manager.stdin.write(JSON.stringify({ id, command: name, input }) + "\n"); }); }
function datePlus(date, days) { const value = new Date(date + "T00:00:00Z"); value.setUTCDate(value.getUTCDate() + days); return value.toISOString().slice(0, 10); }
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
(async () => {
  const environment = await ready.finally(() => clearTimeout(readinessTimer));
  browser = await chromium.launch({ executablePath: process.env.SOURCE_PLAN_BROWSER_EXE, headless: true });
  const context = await browser.newContext(); page = await context.newPage(); page.setDefaultTimeout(15000);
  let pageErrors = 0;
  page.on("pageerror", () => { pageErrors++; });
  const visit = async () => {
    for (let attempt = 0; ; attempt++) {
      try { return await page.goto(environment.origin + "/?view=lists"); }
      catch (error) { if (attempt >= 10) throw error; await new Promise(resolve => setTimeout(resolve, 500)); }
    }
  };
  const select = async index => { await page.getByLabel("학습할 학생").selectOption(environment.students[index]); await page.getByLabel("목록 제목", { exact: true }).waitFor(); };
  const press = async label => { const button = page.getByRole("button", { name: label, exact: true }); await button.waitFor(); await button.click(); };
  const assertMobileWidth = async () => {
    const widths = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth }));
    assert.ok(widths.document <= widths.viewport, `모바일 가로 넘침 (${widths.document}px / ${widths.viewport}px)`);
  };
  stage = "입력·누락 정정·검토·등록";
  await visit(); stage = "학생 선택"; await select(0); stage = "목록 행 입력";
  await page.getByLabel("목록 제목", { exact: true }).fill("브라우저 직접 목록");
  await page.getByLabel("과목 또는 분류", { exact: true }).fill("직접 수학");
  for (const [i, seconds] of [4200, 1800, 1200].entries()) {
    await press("항목 추가"); const row = page.getByRole("group", { name: `항목 ${i + 1}`, exact: true });
    await row.getByLabel("강의 제목", { exact: true }).fill(`브라우저 항목${i + 1}`);
    await row.getByLabel("명시 순서", { exact: true }).fill(String((i + 1) * 10));
    if (i) await row.getByLabel("소요 시간(초)", { exact: true }).fill(String(seconds));
  }
  stage = "누락 정보 표시"; await page.getByLabel("명시된 학습 순서를 확인했습니다").check(); await press("목록 검토");
  await page.getByRole("alert").filter({ hasText: "durationSeconds" }).first().waitFor();
  assert.equal((await command("audit")).sources, 0);
  stage = "누락 정정 후 재검토"; await page.getByRole("group", { name: "항목 1", exact: true }).getByLabel("소요 시간(초)", { exact: true }).fill("4200");
  await page.getByLabel("명시된 학습 순서를 확인했습니다").check(); await press("목록 검토");
  await page.getByRole("heading", { name: "검토한 목록", exact: true }).waitFor();
  assert.equal((await command("audit")).counts.learning_plans, 0);
  stage = "검토한 목록 등록"; await press("검토한 목록 등록"); await page.getByText("목록이 등록됐습니다. 아직 학습 계획은 변경되지 않았습니다.", { exact: true }).waitFor();
  assert.equal((await command("audit")).sources, 1); assert.equal((await command("audit")).counts.learning_plans, 0);
  checks.push("실제화면 행입력·누락정정·순서확인·검토/등록분리·SQL무계획변경");

  stage = "목록 선택·계획 제안·확정";
  await press("등록 목록 조회"); await page.getByLabel(/브라우저 직접 목록.*버전 1/).check();
  await page.getByLabel("시작일 (선택)", { exact: true }).fill(today); await page.getByLabel("마감일", { exact: true }).fill(datePlus(today, 5));
  await page.getByLabel("평소 하루 총시간(초)", { exact: true }).fill("3000");
  const unconfirmed = await command("audit");
  await press("계획 생성 제안"); await page.getByRole("heading", { name: "계획 변경안 · 확인 대기" }).waitFor();
  assert.equal((await command("audit")).digest, unconfirmed.digest);
  await press("변경안을 확인하고 적용"); await page.getByText("서버 계획 버전 1", { exact: true }).waitFor(); await command("check");
  await page.getByText("링크 없음 · 수동 기록 가능").first().waitFor();
  checks.push("실제목록선택→제안→명시확정→계획표시·링크없는학습·독립SQL/구간검사");

  stage = "모바일 현재 계획 조회 실패·재조회";
  await page.setViewportSize({ width: 390, height: 844 });
  const beforeRead = await command("audit");
  await page.route("**/api/source-learning-plans/current", route => route.fulfill({
    status: 503, json: { code: "UNAVAILABLE", message: "검증용 일시 조회 실패" },
  }), { times: 1 });
  await press("현재 계획 조회");
  await page.getByRole("alert").filter({ hasText: "검증용 일시 조회 실패" }).first().waitFor();
  await page.getByText("서버 계획 버전 1", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "전체 재편성 제안", exact: true }).isDisabled(), true);
  await press("현재 계획 조회");
  await page.getByRole("button", { name: "전체 재편성 제안", exact: true }).and(page.locator("button:enabled")).waitFor();
  assert.deepEqual(await command("audit"), beforeRead);
  await assertMobileWidth();
  checks.push("390px모바일·503직전서버계획유지·변경잠금·재조회·SQL불변");

  stage = "진도 응답 유실·같은 키 재시도";
  const plan = await command("read");
  const long = plan.version.candidate.items.find(item => item.durationSeconds === 4200);
  const short = plan.version.candidate.items.find(item => item.durationSeconds === 1800);
  const progressRequests = [];
  let dropped = false, resolveDropped;
  const dropCompleted = new Promise(resolve => { resolveDropped = resolve; });
  await page.route("**/api/source-learning-plans/progress", async route => {
    try {
      progressRequests.push(route.request().postDataJSON());
      if (!dropped) { dropped = true; const response = await route.fetch(); await route.abort("failed"); resolveDropped(response.status()); }
      else await route.continue();
    } catch { resolveDropped(0); }
  });
  await page.getByLabel("기록할 강의", { exact: true }).selectOption(long.itemKey);
  await page.getByLabel("영상 처음부터 실제 도달 위치 (초)", { exact: true }).fill("2100");
  await page.getByLabel("이번 기록의 실제 사용시간 (초)", { exact: true }).fill("2100"); await press("진도·완료 기록 저장");
  assert.equal(await dropCompleted, 200, "유실시키기 전 서버 기록 성공을 확인하지 못했습니다.");
  await page.getByRole("button", { name: "같은 기록 재시도", exact: true }).waitFor();
  const savedBeforeRetry = await command("read"); assert.equal(savedBeforeRetry.progress.find(item => item.itemKey === long.itemKey).positionSeconds, 2100);
  const storedBeforeRetry = await command("audit");
  await press("같은 기록 재시도"); await page.getByText("서버 실제 위치 2100초", { exact: false }).waitFor();
  assert.equal(progressRequests.length, 2);
  assert.ok(progressRequests[0].idempotencyKey);
  assert.ok(isDeepStrictEqual(progressRequests[1], progressRequests[0]), "동일 기록 재시도 본문 불일치");
  assert.deepEqual(await command("audit"), storedBeforeRetry);
  assert.equal((await command("read")).dailyUsage.find(day => day.studyDate === today).spentSeconds, 2100);
  await page.unroute("**/api/source-learning-plans/progress");
  checks.push("브라우저실응답유실·같은진도키재시도·실제위치/시간중복없음");

  stage = "변화 없는 기록의 실제 409와 수정 복구";
  const beforeRejection = await command("audit");
  const rejected = page.waitForResponse(response => response.url().endsWith("/api/source-learning-plans/progress"));
  await page.getByLabel("기록할 강의", { exact: true }).selectOption(long.itemKey);
  await page.getByLabel("영상 처음부터 실제 도달 위치 (초)", { exact: true }).fill("2100");
  await page.getByLabel("이번 기록의 실제 사용시간 (초)", { exact: true }).fill("0");
  await press("진도·완료 기록 저장");
  const rejection = await rejected;
  assert.equal(rejection.status(), 409);
  assert.equal((await rejection.json()).code, "INVALID_STATE");
  await press("거절된 기록을 종료하고 새 기록으로 수정");
  assert.deepEqual(await command("audit"), beforeRejection);
  checks.push("실제409INVALID_STATE·잠금해제와수정경로·실제기록SQL불변");

  stage = "완료·피드백·전체 재편성";
  stage = "완료할 항목 선택"; await page.getByLabel("기록할 강의", { exact: true }).selectOption(short.itemKey);
  await page.getByLabel("강의 전체를 실제로 끝까지 수강했습니다").check();
  stage = "완료 저장"; await page.getByLabel("이번 기록의 실제 사용시간 (초)", { exact: true }).fill("1800"); await press("진도·완료 기록 저장");
  stage = "피드백 대상 선택"; await page.getByLabel("피드백할 완료 강의", { exact: true }).selectOption(short.itemKey);
  stage = "피드백 평정";
  await page.getByLabel("이해도 (1~5)", { exact: true }).selectOption("4"); await page.getByLabel("집중도 (1~5)", { exact: true }).selectOption("3");
  await page.getByRole("button", { name: /피드백.*저장/ }).click();
  await page.getByText("기록을 저장했습니다. 현재 계획을 다시 조회합니다.", { exact: true }).waitFor();
  // 직전 진도 저장의 같은 문구가 남아 있을 수 있으므로 이번 피드백의 실제 저장을 별도로 기다린다.
  let feedbackSaved = false;
  for (let i = 0; i < 30; i++) {
    try {
      const recorded = await command("read");
      if (recorded.completions.some(row => row.itemKey === short.itemKey && row.payload?.understandingLevel === 4 && row.payload?.focusLevel === 3)) { feedbackSaved = true; break; }
    } catch { /* 실제 기록 중 revision이 바뀐 조회는 이번 저장이 끝난 뒤 다시 읽는다. */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(feedbackSaved, true);
  stage = "오늘 추가시간 설정"; await page.getByRole("combobox", { name: /^오늘 시간/ }).selectOption("additional"); await page.getByLabel("오늘 시간(초)", { exact: true }).fill("1800");
  stage = "기록 후 재편성"; const beforeRebalance = await command("audit"); await press("전체 재편성 제안");
  await page.getByRole("heading", { name: "계획 변경안 · 확인 대기" }).waitFor(); assert.equal((await command("audit")).digest, beforeRebalance.digest);
  await press("변경안을 확인하고 적용"); await page.getByText("서버 계획 버전 2", { exact: true }).waitFor(); await command("check");
  const after = await command("read"); assert.equal(after.dailyUsage.find(day => day.studyDate === today).spentSeconds, 3900); assert.equal(after.completions.length, 1);
  checks.push("실제완료/첫피드백·전체재편성제안불변·잔여계획·실제기록보존");

  stage = "학생 전환과 실제 서버 재시작";
  await select(1); await press("등록 목록 조회"); await press("현재 계획 조회");
  assert.equal(await page.getByText("서버 계획 버전 2", { exact: true }).count(), 0);
  assert.equal(await page.getByLabel(/브라우저 직접 목록.*버전 1/).count(), 0);
  assert.equal((await command("audit", { student: 1 })).counts.learning_plans, 0);
  assert.equal((await command("stats")).attempts, 0);
  assert.equal((await command("restart")).actualProcessRestart, true);
  await visit(); await select(0); await press("현재 계획 조회"); await page.getByText("서버 계획 버전 2", { exact: true }).waitFor(); await command("check");
  assert.equal((await command("stats")).attempts, 0);
  checks.push("학생전환격리·실제서버재시작후화면/SQL복구·모델호출0");
  if (process.env.SOURCE_PLAN_VERIFY_MIXED === "1") {
    stage = "가상 제공처 목록 실제 화면 등록";
    await page.getByLabel("목록 제목", { exact: true }).fill("가상 제공처 목록");
    await page.getByLabel("과목 또는 분류", { exact: true }).fill("국어");
    await page.getByLabel("목록 출처 이름 (선택)", { exact: true }).fill("가상 제공처");
    for (const [i, seconds] of [600, 900].entries()) {
      await press("항목 추가"); const row = page.getByRole("group", { name: `항목 ${i+1}`, exact: true });
      await row.getByLabel("강의 제목", { exact: true }).fill(`가상 강의${i+1}`);
      await row.getByLabel("명시 순서", { exact: true }).fill(String((i+1)*10));
      await row.getByLabel("소요 시간(초)", { exact: true }).fill(String(seconds));
    }
    await page.getByLabel("명시된 학습 순서를 확인했습니다").check(); await press("목록 검토");
    await page.getByRole("heading", { name: "검토한 목록", exact: true }).waitFor(); await press("검토한 목록 등록");
    await page.getByText("목록이 등록됐습니다. 아직 학습 계획은 변경되지 않았습니다.", { exact: true }).waitFor();
    stage = "공통 후보 조회·출처 구분·혼합 재편성";
    await press("후보 추천"); const region = page.getByRole("region", { name: "학습 후보", exact: true }); stage = "공통 후보 5개 표시";
    await region.getByRole("checkbox").nth(4).waitFor(); assert.equal(await region.getByRole("checkbox").count(), 5);
    for (const checkbox of await region.getByRole("checkbox").all()) await checkbox.check();
    stage = "혼합 후보 출처 라벨"; await region.getByRole("checkbox", { name: /가상 제공처 목록.*개인 목록.*가상 제공처/ }).waitFor();
    await region.getByRole("button", { name: "후보 내용 확인", exact: true }).first().click();
    stage = "공통 후보 상세 원본"; await region.getByRole("heading", { level: 4 }).waitFor();
    await page.getByLabel("마감일", { exact: true }).fill(datePlus(today, 240));
    await page.getByLabel("평소 하루 총시간(초)", { exact: true }).fill("6000");
    await page.getByLabel("선택한 후보를 전체 구성으로 적용", { exact: true }).check();
    const mixedBefore = await command("audit"), recordsBefore = await command("read");
    stage = "혼합 재편성 제안 생성";
    const mixedResponse = page.waitForResponse(response => response.url().endsWith("/api/source-learning-plans/proposals/rebalance") && response.request().method()==="POST");
    await press("전체 재편성 제안"); const mixedOutcome = await (await mixedResponse).json();
    assert.equal(mixedOutcome.kind, "proposed", `실제 혼합 결과: ${mixedOutcome.kind}/${mixedOutcome.code ?? "코드없음"}`);
    await page.getByRole("heading", { name: "계획 변경안 · 확인 대기" }).waitFor();
    assert.equal((await command("audit")).digest, mixedBefore.digest);
    stage = "혼합 변경안 명시 확정 후 현재 계획 표시";
    await press("변경안을 확인하고 적용"); await page.getByText("서버 계획 버전 3", { exact: true }).waitFor();
    await assertMobileWidth();
    await command("checkMixed"); const mixedAfter = await command("read");
    assert.equal(mixedAfter.version.candidate.items.length, 131);
    assert.deepEqual(mixedAfter.completions, recordsBefore.completions); assert.deepEqual(mixedAfter.dailyUsage, recordsBefore.dailyUsage);
    assert.equal((await command("stats")).attempts, 0);
    assert.equal((await command("restart")).actualProcessRestart, true);
    stage = "혼합 계획 재시작 후 화면 복구";
    await visit(); await select(0); await press("현재 계획 조회"); await page.getByText("서버 계획 버전 3", { exact: true }).waitFor();
    await command("checkMixed"); assert.equal((await command("stats")).attempts, 0);
    checks.push("실제화면가상제공처등록·공통5후보출처구분·혼합131항목재편성·명시확정/기록SQL보존·다른PID복구");

    stage = "기존 홈에서 공통 계획 화면 안내";
    const beforeNavigation = await command("audit");
    await page.goto(environment.origin);
    const legacyRead = page.waitForResponse(response => response.url().endsWith("/api/llm-chat/current"));
    await page.locator("#hr-student").selectOption(environment.students[0]);
    const unsupported = await legacyRead;
    assert.equal(unsupported.status(), 422);
    assert.equal((await unsupported.json()).code, "PLAN_FORMAT_UNSUPPORTED");
    const sourceLink = page.getByRole("alert").getByRole("link", { name: "직접 목록 계획에서 열기" });
    await sourceLink.waitFor();
    assert.equal(await page.getByRole("button", { name: "계획 다시 조회", exact: true }).count(), 0);
    await sourceLink.click();
    await page.getByRole("heading", { name: "직접 목록과 학습 계획" }).waitFor();
    await select(0); await press("현재 계획 조회");
    await page.getByText("서버 계획 버전 3", { exact: true }).waitFor();
    assert.deepEqual(await command("audit"), beforeNavigation);
    checks.push("실제레거시422→공통계획안내→명시화면이동·기존상태SQL불변");
  }
  assert.equal(pageErrors, 0, "브라우저 페이지 실행 오류 발생");
})().catch(async error => { failure = true; const brief = String(error?.message ?? "검증 실패").split("\n")[0].replace(/https?:\/\/\S+/g, "<검증주소>");
  console.error(`개인 목록 최소 화면 검증 실패 단계: ${stage}. ${brief}`);
  try { console.error(JSON.stringify({ uiErrors: (await page.getByRole("alert").allTextContents()).map(text => text.replace(/https?:\/\/\S+/g, "<검증주소>")), uiStatus: (await page.getByRole("status").allTextContents()).map(text=>text.replace(/https?:\/\/\S+/g,"<검증주소>")) })); } catch { /* 종료된 화면은 다시 읽지 않는다. */ }
  process.exitCode = 1; }).finally(async () => {
  try { await page?.unrouteAll({ behavior: "ignoreErrors" }); await browser?.close(); }
  catch { console.error("검증 브라우저 종료 확인 실패."); process.exitCode = 1; }
  finally { manager.stdin.end(); }
  try { await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error("정리 제한 시간")), 35000).unref())]); assert.equal(fixtureCleaned, true); }
  catch { console.error("개인 목록 화면 검증 정리 실패. 자체 fixture 확인 필요."); process.exitCode = 1; }
  lines.close(); console.log(JSON.stringify({ checks, fixtureCleaned, providerCalls: 0, startupMs, ...(failure ? { failedStage: stage } : {}) }));
});
