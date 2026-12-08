/* 격리 Chrome과 통합 검증기가 준비한 루프백 API로 MOCA 시작 기준을 확인한다. */
const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const { createInterface } = require("node:readline");

const moca = "https://moca.ajou.ac.kr";
const lessonPath = "/member/rl/module/info/view.do";
const launcher = "#ai-homeroom-pocket-launcher";
const host = "iframe#ai-homeroom-pocket-host";
const planPath = "/api/source-learning-plans";
const currentPath = planPath + "/current";
const reviewPath = "/api/learning-source-reviews";
const registerPath = "/api/learning-sources";
const bindPath = "/api/llm-chat/bind";
const cookie = "MOCA_ONLY_START_POINT_COOKIE";
const progressHtml = "MOCA_ONLY_START_POINT_PROGRESS";
const privateUrl = moca + "/synthetic-private-start-point?fixture=MOCA_PRIVATE_LINK";
const htmlMarker = "MOCA_ONLY_START_POINT_HTML";
const mocaSource = { providerId: "ajou-moca", providerName: "아주 MOCA", externalId: null };
const lessons = [
  { title: "부분 시청 강의", minutes: 40, percent: 50, resume: 1200 },
  { title: "미확인 강의", minutes: 10, percent: null, resume: 0 },
  { title: "아직 시청 전 강의", minutes: 10, percent: 0, resume: 0 },
  { title: "시청 종료 강의", minutes: 5, percent: 100, resume: 300 },
];
const fixturePage = `<!doctype html><html lang="ko"><meta charset="utf-8"><title>가상 MOCA 시작 기준 검증</title>
<section data-fixture="${htmlMarker}"><h2>목차 ${lessons.length}</h2>${lessons.map((lesson, i) => `
<article data-row="${htmlMarker}-${i}"><h3><a href="${privateUrl}&amp;row=${i}">${lesson.title}</a></h3>
<p>${lesson.minutes}분 00초</p><p>${lesson.percent === null ? "진도율 미확인" : `진도율 ${lesson.percent}%`} ${progressHtml}</p></article>`).join("")}</section></html>`;

const expectedRows = resume => lessons.map(({ title, minutes, percent, resume: offset }, i) => ({
  title, sequence: i + 1, durationSeconds: minutes * 60,
  startPoint: resume && percent !== null ? { mode: "resume", positionSeconds: offset } : { mode: "from-start", positionSeconds: 0 },
}));
const isConfirm = path => new RegExp(`^${planPath}/proposals/[^/]+/confirm$`).test(path);

async function main() {
  const [build, originArgument, resumeStudent, fromStartStudent, requestText] = process.argv.slice(2);
  assert.ok(build && originArgument && requestText?.trim() === requestText && requestText, "빌드·루프백 API·합성 학생 두 명·요청 문구가 필요합니다.");
  const origin = new URL(originArgument);
  assert.match(originArgument, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/);
  assert.equal(origin.origin, originArgument);
  assert.notEqual(resumeStudent, fromStartStudent);
  for (const student of [resumeStudent, fromStartStudent]) assert.match(student, /^source-plan-test-[0-9a-f-]{36}$/);
  assert.ok(process.env.EXTENSION_TEST_PLAYWRIGHT && process.env.EXTENSION_TEST_BROWSER, "격리 Chrome 실행 변수가 필요합니다.");
  const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);
  const readline = createInterface({ input: process.stdin });
  const gates = readline[Symbol.asyncIterator]();
  async function checkpoint(name) {
    console.log(name);
    assert.equal((await gates.next()).value, "ok", `${name}의 통합 검증 응답이 필요합니다.`);
  }

  let context;
  let page;
  const calls = [];
  const unexpected = [];
  const recentTransport = [];
  const posted = (path, since = 0) => calls.slice(since).filter(call => call.method === "POST" && call.path === path);
  const confirmationCount = () => calls.filter(call => call.method === "POST" && isConfirm(call.path)).length;
  const headless = process.env.EXTENSION_TEST_POCKET_HEADLESS === "1";
  function trackTransport(address, method, result) {
    const url = new URL(address);
    if (url.origin !== origin.origin || !url.pathname.startsWith("/api/")) return;
    const path = url.pathname;
    const endpoint = isConfirm(path) ? "confirm" : path === currentPath ? "current" : path === bindPath ? "bind" :
      path === "/api/llm-chat/students" ? "students" : path === planPath + "/messages" ? "messages" :
      path === reviewPath ? "review" : path === registerPath ? "register" : "other";
    recentTransport.push({ endpoint, method, result });
    if (recentTransport.length > 18) recentTransport.shift();
  }
  try {
    context = await chromium.launchPersistentContext("", {
      executablePath: process.env.EXTENSION_TEST_BROWSER,
      headless,
      viewport: headless ? { width: 1280, height: 900 } : null,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: ["--enable-unsafe-extension-debugging", "--window-size=1280,900"],
    });
    context.setDefaultTimeout(18000);
    context.on("response", response => trackTransport(response.url(), response.request().method(), response.status()));
    context.on("requestfailed", request => {
      const code = request.failure()?.errorText;
      trackTransport(request.url(), request.method(), code && /^net::ERR_[A-Z_]+$/.test(code) ? code : "request-failed");
    });
    await context.addCookies([{ name: "fixture-moca", value: cookie, url: moca, secure: true }]);
    await context.route(/^https?:\/\//, async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin === origin.origin && url.pathname.startsWith("/api/")) {
        const headers = await request.allHeaders();
        const wire = request.postData();
        calls.push({ method: request.method(), path: url.pathname, wire: [url.href, JSON.stringify(headers), wire].join("\n"),
          body: wire === null ? null : request.postDataJSON() });
        return route.continue();
      }
      if (url.origin === moca && url.pathname === lessonPath && request.method() === "GET") {
        return route.fulfill({ contentType: "text/html; charset=utf-8", body: fixturePage });
      }
      // 자동 파비콘을 포함해 그 외 모든 네트워크 요청을 닫는다.
      if (!(url.origin === moca && url.pathname === "/favicon.ico")) unexpected.push(url.pathname);
      return route.abort();
    });

    const cdp = await context.browser().newBrowserCDPSession();
    await cdp.send("Extensions.loadUnpacked", { path: resolve(build) });
    page = context.pages()[0] ?? await context.newPage();
    let frame;
    let navigation;
    let board;

    async function openPocket() {
      const beforeOpen = calls.length;
      await page.goto(moca + lessonPath);
      await page.bringToFront();
      await page.locator(launcher).waitFor();
      assert.equal(await page.locator(host).count(), 0, "사용자 클릭 전 포켓을 열지 않습니다.");
      assert.equal(calls.length, beforeOpen, "사용자 클릭 전 API에 접근하지 않습니다.");
      await page.locator(launcher).click();
      frame = page.frameLocator(host);
      navigation = frame.getByRole("navigation", { name: "담임 화면" });
      board = frame.getByRole("region", { name: "오늘 학습 보드" });
      await board.getByRole("heading", { name: "오늘의 학습" }).waitFor();
    }

    function expectResponse(path) {
      return page.waitForResponse(response => {
        const url = new URL(response.url());
        return url.origin === origin.origin && url.pathname === path && response.request().method() === "POST";
      }, { timeout: path === planPath + "/messages" ? 75000 : 20000 });
    }

    async function readResponse(pending, status) {
      const response = await pending;
      assert.equal(response.status(), status, "검증 API 응답 상태가 예상과 다릅니다.");
      return await response.json();
    }

    async function selectStudent(student, status) {
      const select = frame.getByLabel("학생 선택", { exact: true });
      if (!(await select.isVisible())) await frame.getByText("학생 연결", { exact: true }).click();
      await select.locator(`option[value="${student}"]`).waitFor({ state: "attached" });
      const result = expectResponse(currentPath);
      await select.selectOption(student);
      return await readResponse(result, status);
    }

    function checkDraft(call, bodyKeys, title, rows) {
      assert.equal(call.method, "POST");
      assert.deepEqual(Object.keys(call.body).sort(), bodyKeys.sort());
      assert.equal(typeof call.body.bindingToken, "string");
      assert.equal(call.body.metadataOnly, true);
      assert.deepEqual(call.body.draft, { title, subjectCode: "MOCA", orderConfirmed: true, source: mocaSource, items: rows });
    }

    function assertCandidateCoverage(candidate, rows) {
      assert.equal(candidate.items.length, rows.length);
      for (const [i, row] of rows.entries()) {
        const sourceItem = candidate.sourceSnapshots[0].items[i];
        assert.equal(sourceItem.title, row.title);
        const item = candidate.items.find(entry => entry.reference?.itemId === sourceItem.itemId);
        assert.ok(item, "제안에서 등록한 강의 항목을 찾을 수 있어야 합니다.");
        assert.deepEqual(item.startPoint, row.startPoint);
        const segments = candidate.assignments.filter(entry => entry.itemKey === item.itemKey);
        let cursor = row.startPoint.positionSeconds;
        for (const segment of segments.sort((a, b) => a.startOffsetSeconds - b.startOffsetSeconds)) {
          assert.equal(segment.startOffsetSeconds, cursor);
          cursor = segment.endOffsetSeconds;
        }
        assert.equal(cursor, row.durationSeconds);
      }
    }

    async function checkBoard(snapshot, flow) {
      const { student, rows, minutes, source, versionId } = flow;
      assert.equal(snapshot.plan.studentId, student);
      assert.equal(snapshot.version.versionId, versionId);
      assert.deepEqual(snapshot.progress.map(item => item.positionSeconds), rows.map(() => 0));
      assert.deepEqual(snapshot.completions, []);
      assert.deepEqual(snapshot.dailyUsage, []);
      assert.equal(snapshot.learningView.today.spentSeconds, 0);
      assert.equal(snapshot.learningView.today.totalSeconds, 4500);
      assert.equal(snapshot.learningView.today.remainingScheduledSeconds, minutes * 60);
      assert.deepEqual(snapshot.version.candidate.sourceSnapshots.map(item => [item.sourceId, item.versionId]), [[source.sourceId, source.versionId]]);
      assert.equal(snapshot.learningView.items.length, rows.length);
      for (const row of rows) {
        const item = snapshot.learningView.items.find(entry => entry.lessonTitle === row.title);
        assert.ok(item, "오늘 계획 조회에 등록 강의가 누락됐습니다.");
        assert.deepEqual(item.startPoint, row.startPoint);
        assert.equal(item.actualPositionSeconds, 0);
        assert.equal(item.positionSeconds, row.startPoint.positionSeconds);
        assert.equal(item.remainingSeconds, row.durationSeconds - row.startPoint.positionSeconds);
        assert.equal(item.completed, false);
      }
      await board.getByText(lessons[0].title, { exact: true }).waitFor();
      const goal = board.getByText("계획에 쓰는 위치", { exact: true }).locator("..");
      await goal.getByText(`${rows[0].startPoint.positionSeconds / 60}분 00초`, { exact: true }).waitFor();
      await board.getByText(/실제 기록 위치 0분 00초/).waitFor();
      await board.getByText(new RegExp(`오늘 전체 배정 잔여 ${minutes}분`)).waitFor();
      if (minutes === 40) await board.getByText(/시청 종료 강의.*실제 완료 기록은 없습니다/).waitFor();
    }

    async function reopen(flow, checkMemo = true) {
      const previousToken = calls.findLast(call => call.path === currentPath && call.method === "POST")?.body?.bindingToken;
      const previous = page;
      page = await context.newPage();
      await previous.close();
      const beforeBinding = calls.length;
      const current = expectResponse(currentPath);
      const memo = checkMemo ? expectResponse(planPath + "/consultations/resume") : undefined;
      await openPocket();
      await checkBoard(await readResponse(current, 200), flow);
      const bindings = posted(bindPath, beforeBinding);
      assert.deepEqual(bindings.map(call => call.body.studentId), [flow.student], "동일 학생 세션을 서버의 새 바인딩으로 복구합니다.");
      const token = calls.findLast(call => call.path === currentPath && call.method === "POST")?.body?.bindingToken;
      assert.ok(token && token !== previousToken, "복구 후에는 새로 발급받은 바인딩 토큰으로 조회합니다.");
      if (memo) {
        const recovered = await readResponse(memo, 200);
        assert.deepEqual(recovered.consultation, flow.consultation);
        const requested = posted(planPath + "/consultations/resume", beforeBinding).at(-1);
        assert.deepEqual(requested.body, { bindingToken: token, id: flow.consultation.id,
          selection: { kind: "user", sourceId: flow.source.sourceId, versionId: flow.source.versionId } });
        await navigation.getByRole("button", { name: "담임 채팅", exact: true }).click();
        const compact = frame.locator('details[aria-label="상담 초안 조건"]');
        await compact.locator("summary").waitFor();
        assert.match(await compact.locator("summary").innerText(), /하루 75분/);
        assert.equal(await compact.getAttribute("open"), null);
        await navigation.getByRole("button", { name: "오늘", exact: true }).click();
      }
    }

    async function runFlow(student, resume) {
      const label = resume ? "RESUME" : "FROM_START";
      const title = resume ? "가상 MOCA 남은 부분 목록" : "가상 MOCA 처음부터 목록";
      const rows = expectedRows(resume);
      const minutes = resume ? 40 : 65;
      const before = calls.length;
      const beforeConfirm = confirmationCount();
      const missing = await selectStudent(student, 404);
      assert.equal(missing.code, "LEARNING_PLAN_NOT_FOUND");
      await board.getByText(/아직 계획이 없습니다/).waitFor();

      await navigation.getByRole("button", { name: /목차/ }).click();
      const outline = frame.getByRole("region", { name: "MOCA 목차" });
      const beforeOutline = calls.length;
      await outline.getByRole("button", { name: "현재 목차 읽기" }).click();
      for (const lesson of lessons) {
        const checkbox = outline.getByRole("checkbox", { name: lesson.title, exact: true });
        assert.equal(await checkbox.isChecked(), true);
        const summary = lesson.percent === null ? /MOCA 진도 미확인/ : new RegExp(`MOCA 진도 ${lesson.percent}%`);
        assert.match(await checkbox.locator("xpath=ancestor::li[1]").innerText(), summary);
      }
      await outline.getByRole("button", { name: "선택 완료" }).click();
      const makePlan = outline.getByRole("button", { name: "선택한 강의로 계획 만들기", exact: true });
      assert.equal(await makePlan.isDisabled(), true, "시작 방식을 사용자가 고르기 전 제출할 수 없습니다.");
      const mode = outline.getByRole("button", { name: resume ? "남은 부분부터" : "처음부터", exact: true });
      assert.equal(await mode.getAttribute("aria-pressed"), "false");
      await mode.click();
      assert.equal(await mode.getAttribute("aria-pressed"), "true");
      if (resume) await outline.getByText("진도를 확인하지 못한 강의는 처음부터 배정합니다.", { exact: true }).waitFor();
      await makePlan.click();

      const prepare = frame.getByRole("region", { name: "선택 강의 계획 준비" });
      await prepare.getByLabel("목록 제목", { exact: true }).fill(title);
      assert.equal(calls.length, beforeOutline, "목차 열람과 선택, 시작 방식 및 검토 화면 열기는 전송하지 않습니다.");
      const reviewResult = expectResponse(reviewPath);
      await prepare.getByRole("button", { name: "선택 강의 검토", exact: true }).click();
      assert.equal((await readResponse(reviewResult, 200)).stateChanged, false);
      const register = prepare.getByRole("button", { name: "검토한 선택 강의 등록", exact: true });
      await register.waitFor();
      const reviews = posted(reviewPath, before);
      assert.equal(reviews.length, 1);
      checkDraft(reviews[0], ["bindingToken", "draft", "metadataOnly"], title, rows);
      assert.equal(posted(registerPath, before).length, 0);

      const registration = expectResponse(registerPath);
      await register.click();
      const { source, planChanged, replayed } = await readResponse(registration, 201);
      assert.equal(planChanged, false);
      assert.equal(replayed, false);
      assert.equal(source.ownerStudentId, student);
      assert.equal(source.title, title);
      assert.deepEqual(source.source, mocaSource);
      assert.deepEqual(source.items.map(({ title, sequence, durationSeconds, startPoint }) => ({ title, sequence, durationSeconds, startPoint })), rows);
      const registrations = posted(registerPath, before);
      assert.equal(registrations.length, 1);
      checkDraft(registrations[0], ["bindingToken", "draft", "idempotencyKey", "reviewToken", "metadataOnly"], title, rows);
      assert.equal(confirmationCount(), beforeConfirm);

      const version = expectResponse(`/api/learning-sources/${encodeURIComponent(source.sourceId)}/versions/${encodeURIComponent(source.versionId)}/query`);
      await prepare.getByRole("button", { name: "등록 목록으로 담임 상담", exact: true }).click();
      const queried = (await readResponse(version, 200)).source;
      assert.deepEqual([queried.ownerStudentId, queried.sourceId, queried.versionId], [student, source.sourceId, source.versionId]);
      await frame.getByText("첨부된 목록: " + title, { exact: false }).waitFor();
      const field = frame.getByRole("textbox", { name: "담임에게 할 말" });
      await field.fill(requestText);
      const message = expectResponse(planPath + "/messages");
      await frame.getByRole("button", { name: "메시지 보내기", exact: true }).click();
      const { proposalCards, consultation } = await readResponse(message, 200);
      const messages = posted(planPath + "/messages", before);
      assert.equal(messages.length, 1);
      assert.deepEqual(messages[0].body.messages, [{ role: "user", content: requestText }]);
      const requestedMemo = messages[0].body.consultation;
      assert.deepEqual(requestedMemo.selection, { kind: "user", sourceId: source.sourceId, versionId: source.versionId });
      assert.match(requestedMemo.id, /^[0-9a-f-]{36}$/);
      assert.equal(requestedMemo.revision, 0);
      assert.equal(consultation.id, requestedMemo.id);
      assert.equal(consultation.revision, 1);
      assert.equal(proposalCards.length, 1);
      const [proposal] = proposalCards;
      assert.equal(proposal.proposal.expectedBasis.planId, null);
      assert.deepEqual(proposal.candidate.sourceSnapshots.map(item => [item.sourceId, item.versionId]), [[source.sourceId, source.versionId]]);
      assertCandidateCoverage(proposal.candidate, rows);
      const apply = frame.getByRole("button", { name: "이대로 적용", exact: true });
      await frame.locator("button#apply:enabled").waitFor();
      assert.equal(confirmationCount(), beforeConfirm);
      await checkpoint("PROPOSED_" + label);

      const confirmPath = `${planPath}/proposals/${encodeURIComponent(proposal.proposal.proposalId)}/confirm`;
      const confirmation = expectResponse(confirmPath);
      const current = expectResponse(currentPath);
      await apply.click();
      assert.equal((await readResponse(confirmation, 200)).replayed, false);
      assert.equal(confirmationCount(), beforeConfirm + 1);
      const snapshot = await readResponse(current, 200);
      const flow = { student, rows, minutes, source, versionId: snapshot.version.versionId, consultation };
      await checkBoard(snapshot, flow);
      await checkpoint("CONFIRMED_" + label);
      await reopen(flow);
      return flow;
    }

    await openPocket();
    const resume = await runFlow(resumeStudent, true);
    const fromStart = await runFlow(fromStartStudent, false);
    await checkpoint("READY_RESTART");
    await reopen(fromStart);
    await checkBoard(await selectStudent(resume.student, 200), resume);
    await reopen(resume, false);

    assert.equal(posted(reviewPath).length, 2);
    assert.equal(posted(registerPath).length, 2);
    assert.equal(posted(planPath + "/messages").length, 2);
    assert.equal(confirmationCount(), 2);
    assert.equal(posted(planPath + "/progress").length, 0);
    assert.equal(posted(planPath + "/feedback").length, 0);
    assert.ok(calls.every(call => !call.path.startsWith(planPath + "/proposals/") || isConfirm(call.path)),
      "브라우저가 채팅을 우회해 계획 생성 도구를 직접 호출하지 않습니다.");
    assert.deepEqual(unexpected, [], "가상 MOCA와 검증 API 외 주소로 접근하지 않습니다.");
    for (const call of calls) {
      assert.ok(!/MOCA_ONLY_START_POINT|MOCA_PRIVATE_LINK|진도율|(?:50|100|0)%|<article|<section/i.test(call.wire),
        "MOCA 원본 진도·주소·HTML·쿠키는 API에 전달하지 않습니다.");
    }
    console.log("DONE_BROWSER");
  } catch (error) {
    const pocket = page?.frames().find(frame => /^chrome-extension:\/\/[^/]+\/pocket\.html$/.test(frame.url()));
    const screen = await pocket?.evaluate(() => ({
      hasBoard: !!document.querySelector("#board"),
      hasStudentSelection: !!document.querySelector("#manual-student")?.value,
      hasAlert: !!document.querySelector('[role="alert"]'),
      currentUnavailable: document.querySelector("#board")?.textContent.includes("오늘 계획을 확인하지 못했습니다.") ?? false,
    })).catch(() => null);
    const locations = error instanceof Error ? error.stack?.match(/moca-start-point\.browser\.test\.cjs:\d+:\d+/g) : undefined;
    console.error(JSON.stringify({ error: error?.name, locations: locations?.slice(0, 3), recentTransport, screen }));
    throw error;
  } finally {
    readline.close();
    await context?.close();
  }
}

main().catch(error => { console.error("격리 MOCA 브라우저 검증 실패", error?.name); process.exitCode = 1; })
  .finally(() => process.stdin.destroy());
