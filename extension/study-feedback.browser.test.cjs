// 통제된 영상과 전용 DB의 가상 학생만 사용하는 격리 Chrome 검증이다.
const assert = require("node:assert/strict");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);

function silentWav(seconds) {
  const samples = seconds * 8000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(samples * 2, 40);
  return wav;
}

async function main() {
  const [student, first, second, buildDir, apiOrigin, fixtureOrigin] = process.argv.slice(2);
  assert.match(student, /^source-plan-test-[0-9a-f-]{36}$/);
  assert.match(apiOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(fixtureOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(buildDir.replaceAll("\\", "/"), /^extension\/node_modules\/\.cache\/verify-feedback-[A-Za-z0-9]+$/);
  const fixturePage = fixtureOrigin + "/fixture-video.html";
  const media = fixtureOrigin + "/sample.wav";
  const lines = createInterface({ input: process.stdin });
  const replies = lines[Symbol.asyncIterator]();
  const checkpoint = async marker => {
    console.log(marker);
    assert.equal((await replies.next()).value, "ok");
  };
  const ctx = await chromium.launchPersistentContext("", { executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true,
    ignoreDefaultArgs: ["--disable-extensions"], args: ["--enable-unsafe-extension-debugging"] });
  ctx.setDefaultTimeout(15000);
  const requests = { progress: [], feedback: [] };
  try {
    await ctx.route(/^https?:\/\//, async route => {
      const request = route.request(), url = request.url();
      if (url === fixturePage) return route.fulfill({ contentType: "text/html", body: '<!doctype html><video controls preload="auto" src="/sample.wav"></video>' });
      if (url === media) return route.fulfill({ contentType: "audio/wav", body: silentWav(12) });
      if (!url.startsWith(apiOrigin + "/api/")) return route.abort();
      for (const kind of ["progress", "feedback"]) {
        if (url !== `${apiOrigin}/api/source-learning-plans/${kind}` || request.method() !== "POST") continue;
        const body = request.postDataJSON();
        requests[kind].push(body);
        if (requests[kind].length === 1) {
          const response = await route.fetch({ maxRedirects: 0 });
          assert.equal(response.status(), 200);
          assert.equal((await response.json()).replayed, false);
          return route.abort("failed");
        }
        if (requests[kind].length === 2) {
          assert.deepEqual(body, requests[kind][0]);
          const response = await route.fetch({ maxRedirects: 0 });
          assert.equal(response.status(), 200);
          assert.equal((await response.json()).replayed, true);
          return route.fulfill({ response });
        }
      }
      return route.continue();
    });
    const video = await ctx.newPage();
    await video.goto(fixturePage);
    await video.locator("video").evaluate(el => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("테스트 영상 위치 준비 시간 초과")), 10000);
      el.muted = true;
      const pause = () => {
        if (el.currentTime < 4.15) return;
        el.pause();
        el.removeEventListener("timeupdate", pause);
        clearTimeout(timer);
        resolve();
      };
      el.addEventListener("timeupdate", pause);
      el.play().catch(reject);
    }));
    const cdp = await ctx.browser().newBrowserCDPSession();
    const { id } = await cdp.send("Extensions.loadUnpacked", { path: path.resolve(buildDir) });
    const page = await ctx.newPage();
    await page.goto(`chrome-extension://${id}/index.html#today`);
    await page.getByLabel("학생 선택", { exact: true }).selectOption(student);
    const recordTools = page.getByText("계획 도구·수동 학습 기록", { exact: true });
    await recordTools.click();
    const recordItem = page.getByLabel("기록할 강의", { exact: true });
    const position = page.getByLabel("영상 처음부터 실제 도달 위치 (초)");
    const spent = page.getByLabel("이번 기록의 실제 사용시간 (초)");
    const completed = page.getByLabel("강의 전체를 실제로 끝까지 수강했습니다");
    const submit = page.getByRole("button", { name: "진도·완료 기록 저장" });
    const retry = page.getByRole("button", { name: "같은 기록 재시도" });
    const read = page.getByRole("button", { name: "테스트 영상 위치 읽기" });
    const candidate = page.getByText(/읽은 위치 후보 4초/);
    await recordItem.selectOption(first);
    // 사이드패널과 마찬가지로 원본 탭을 활성 상태로 두고 패널 문서의 버튼을 실행한다.
    const detect = async () => {
      await video.bringToFront();
      const active = await page.evaluate(async target => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.url === target, fixturePage);
      assert.ok(active, "테스트 영상 탭이 활성 상태가 아닙니다.");
      assert.equal(Math.floor(await video.locator("video").evaluate(el => el.currentTime)), 4);
      await read.evaluate(button => { if (button.disabled) throw new Error("감지 버튼 비활성"); button.click(); });
      const declined = page.getByText(/테스트 영상 위치를 확인하지 못했습니다/);
      await candidate.or(declined).waitFor();
      assert.equal(await declined.count(), 0, "테스트 영상 위치 읽기가 거절되었습니다.");
    };
    await detect();
    await page.getByRole("button", { name: "위치 후보 거절" }).click();
    await candidate.waitFor({ state: "hidden" });
    assert.equal(await position.inputValue(), "");
    assert.equal(await spent.inputValue(), "");
    await checkpoint("REJECTED");

    await detect();
    await page.getByRole("button", { name: "위치 후보 사용" }).click();
    assert.equal(await position.inputValue(), "4");
    assert.equal(await spent.inputValue(), "");
    await position.fill("5");
    await spent.fill("2");
    await checkpoint("CANDIDATE_EDITED");
    await submit.click();
    await page.getByText(/서버 연결 또는 응답을 확인하지 못했습니다/).waitFor();
    assert.deepEqual(Object.keys(requests.progress[0]).sort(), ["bindingToken", "idempotencyKey", "itemKey", "positionSeconds", "spentSeconds"].sort());
    assert.equal(requests.progress[0].itemKey, first);
    assert.equal(requests.progress[0].positionSeconds, 5);
    assert.equal(requests.progress[0].spentSeconds, 2);
    await checkpoint("PROGRESS_LOST");
    await retry.click();
    await retry.waitFor({ state: "hidden" });
    await page.getByText(/서버 실제 위치 5초/).waitFor();
    await checkpoint("PROGRESS_REPLAY");

    const feedbackItem = page.getByLabel("피드백할 완료 강의");
    const skip = page.getByRole("button", { name: "피드백 건너뛰기" });
    await completed.check();
    await spent.fill("7");
    await submit.click();
    await skip.waitFor();
    assert.equal(await feedbackItem.inputValue(), first);
    await checkpoint("BEFORE_SKIP");
    await skip.click();
    await skip.waitFor({ state: "hidden" });
    assert.equal(requests.feedback.length, 0);
    await checkpoint("SKIPPED");
    await page.reload();
    await page.getByLabel("학생 선택", { exact: true }).selectOption(student);
    await recordTools.click();
    await recordItem.selectOption(second);
    assert.equal(await skip.count(), 0);
    await completed.check();
    await spent.fill("15");
    await submit.click();
    await skip.waitFor();
    assert.equal(await feedbackItem.inputValue(), second);
    await checkpoint("BEFORE_FEEDBACK");
    await page.getByLabel(/이해도/).selectOption("2");
    await page.getByLabel(/집중도/).selectOption("4");
    await page.getByRole("button", { name: "첫 피드백 저장" }).click();
    await page.getByText(/서버 연결 또는 응답을 확인하지 못했습니다/).waitFor();
    assert.deepEqual(requests.feedback[0].feedback, { understandingLevel: 2, focusLevel: 4 });
    assert.equal(requests.feedback[0].itemKey, second);
    await checkpoint("FEEDBACK_LOST");
    await retry.click();
    await retry.waitFor({ state: "hidden" });
    await skip.waitFor({ state: "hidden" });
    await checkpoint("FEEDBACK_REPLAY");

    const review = page.getByRole("region", { name: "기존 구간 복습 제안", exact: true });
    await review.getByText(/직접 기록 연습/).waitFor();
    await review.getByRole("button", { name: "이 구간 복습 선택" }).click();
    await review.getByText(/선택됨.*링크 없음/).waitFor();
    await review.getByText(/0초.*15초/).waitFor();
    assert.equal(requests.progress.length, 4);
    assert.equal(requests.feedback.length, 2);
    await checkpoint("REVIEWED");
  } finally {
    lines.close();
    await ctx.close();
  }
}

main().catch(error => {
  console.error("격리 Chrome 검사 실패", error instanceof Error ? error.message.replace(/(?:https?|chrome-extension):\/\/[^\s'\"]+/g, "[주소 생략]") : "예상하지 못한 오류");
  process.exitCode = 1;
}).finally(() => process.stdin.destroy());
