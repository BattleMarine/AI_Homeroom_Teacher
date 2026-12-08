// 임시 Chrome 프로필과 루프백 대역만 사용한다. 실제 네이티브 패널의 폭 변경을 측정한다.
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);

const draft = "합성 미전송 초안";
const lecture = `<!doctype html><html lang="ko"><meta charset="utf-8"><title>격리 가상 강의</title>
<style>body{margin:0;overflow:hidden}.player{width:100%;min-width:var(--fixture-width)}
video{display:block;width:100%;height:240px;background:#111}nav{text-align:right;padding-right:12px}button{margin-left:8px}</style>
<section class="player"><video controls aria-label="가상 영상"></video>
<nav><button id="settings">재생 설정</button><button id="fullscreen">전체화면</button></nav></section>
<script>
document.documentElement.style.setProperty("--fixture-width", Math.max(innerWidth - 100, 480) + "px");
for (const id of ["settings", "fullscreen"]) {
  document.getElementById(id).addEventListener("click", () => document.body.dataset[id] = "clicked");
}
</script></html>`;

async function until(check, label) {
  for (let tries = 0; tries < 80; tries++) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`확인 시간 초과: ${label}`);
}

async function panelLink(cdp, targetId) {
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: false });
  let sequence = 0;
  function send(method, params) {
    return new Promise((resolveRequest, reject) => {
      const id = ++sequence;
      function finish(error, result) {
        clearTimeout(timer);
        cdp.off("Target.receivedMessageFromTarget", receive);
        if (error) reject(error);
        else resolveRequest(result);
      }
      function receive(packet) {
        if (packet.sessionId !== sessionId) return;
        const reply = JSON.parse(packet.message);
        if (reply.id === id) finish(reply.error && Error(reply.error.message), reply.result);
      }
      const timer = setTimeout(() => finish(new Error("패널 문서 응답 시간 초과")), 8000);
      cdp.on("Target.receivedMessageFromTarget", receive);
      cdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method, params }) })
        .catch(error => finish(error));
    });
  }
  return async (fn, argument = null) => {
    const response = await send("Runtime.evaluate", {
      expression: `(${fn})(${JSON.stringify(argument)})`,
      awaitPromise: true, returnByValue: true, userGesture: true,
    });
    assert.equal(response.exceptionDetails, undefined, "네이티브 패널 문서 검사 실패");
    return response.result.value;
  };
}

async function main() {
  const port = Number(process.env.EXTENSION_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535 && process.env.EXTENSION_TEST_BUILD);
  const origin = `http://127.0.0.1:${port}`;
  const bound = [], messages = [], unexpected = [];
  let failSend = false;
  const server = createServer(async (request, response) => {
    const route = new URL(request.url, origin).pathname;
    const reply = (value, status = 200) => response.writeHead(status, {
      "Content-Type": "application/json", "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    }).end(JSON.stringify(value));
    if (request.method === "OPTIONS") return reply({});
    if (route === "/lecture") return response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(lecture);
    if (route === "/favicon.ico") return response.writeHead(404).end();
    if (route === "/api/health") return reply({ status: "ok", service: "ai-homeroom-api" });
    if (route === "/api/course-catalogs") return reply({ courses: [] });
    if (route === "/api/llm-chat/students") return reply({ students: [{ studentId: "fixture-A" }, { studentId: "fixture-B" }] });
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    if (route === "/api/llm-chat/bind") {
      if (!["fixture-A", "fixture-B"].includes(body?.studentId)) return reply({ message: "학생 불일치" }, 400);
      const token = `fixture-binding-${bound.length + 1}`;
      bound.push({ studentId: body.studentId, token });
      return reply({ studentId: body.studentId, bindingToken: token });
    }
    if (route === "/api/source-learning-plans/current") return reply({ code: "LEARNING_PLAN_NOT_FOUND", message: "계획 없음" }, 404);
    if (route === "/api/source-learning-plans/messages") {
      messages.push(body);
      if (failSend) return reply({ code: "SERVICE_UNAVAILABLE", message: "가상 전송 실패" }, 503);
      return reply({ message: { role: "assistant", content: "가상 응답" }, proposalCards: [], sourceDraftCards: [], toolResults: [] });
    }
    unexpected.push(route);
    return reply({}, 404);
  });
  await new Promise((done, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", done); });
  let context;
  try {
    context = await chromium.launchPersistentContext("", {
      executablePath: process.env.EXTENSION_TEST_BROWSER, headless: false, viewport: null,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: ["--enable-unsafe-extension-debugging", "--window-size=1280,900"],
    });
    await context.route(/^https?:\/\//, route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
    const cdp = await context.browser().newBrowserCDPSession();
    const { id } = await cdp.send("Extensions.loadUnpacked", { path: resolve(process.env.EXTENSION_TEST_BUILD) });
    const extensionOrigin = `chrome-extension://${id}`;
    await until(() => context.serviceWorkers().some(worker => worker.url().startsWith(extensionOrigin)), "확장 워커");
    const lesson = context.pages()[0] ?? await context.newPage();
    await lesson.goto(origin + "/lecture");
    await lesson.bringToFront();
    const targets = async () => (await cdp.send("Target.getTargets", { filter: [{}] })).targetInfos;
    const tab = await until(async () => (await targets()).find(target => target.type === "tab" && target.url === lesson.url()), "강의 탭");
    const pane = async () => (await targets()).find(target => target.url === extensionOrigin + "/index.html");
    const geometry = () => lesson.evaluate(() => {
      const hit = id => {
        const node = document.getElementById(id), rect = node.getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === node;
      };
      return { width: innerWidth, videoRight: document.querySelector("video").getBoundingClientRect().right,
        settings: hit("settings"), fullscreen: hit("fullscreen") };
    });
    const before = await geometry();
    assert.ok(before.settings && before.fullscreen);
    async function openPanel() {
      await cdp.send("Extensions.triggerAction", { id, targetId: tab.targetId });
      return panelLink(cdp, (await until(pane, "네이티브 패널 열림")).targetId);
    }
    const button = (evaluate, label) => evaluate(text => {
      const target = [...document.querySelectorAll("button")].find(element => element.textContent?.trim() === text && !element.disabled);
      if (!target) return false;
      target.click();
      return true;
    }, label);
    const readDraft = evaluate => evaluate(() => document.querySelector("textarea[maxlength='4000']")?.value ?? null);
    async function typeDraft(evaluate, value) {
      assert.equal(await evaluate(text => {
        const field = document.querySelector("textarea[maxlength='4000']");
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, text);
        field.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      }, value), true);
      assert.equal(await readDraft(evaluate), value);
    }
    async function selectStudent(evaluate, id) {
      const bindings = bound.length;
      await until(() => evaluate(studentId => {
        const field = document.querySelector("#manual-student");
        if (!field || ![...field.options].some(option => option.value === studentId)) return false;
        field.value = studentId;
        field.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }, id), "가상 학생 선택");
      await until(async () => bound.length > bindings && bound.at(-1).studentId === id &&
        await evaluate(() => document.querySelector("textarea[maxlength='4000']")?.disabled === false), "대화 입력 준비");
    }
    let panel = await openPanel();
    const session = () => panel(() => chrome.storage.session.get(null));
    const opened = await until(async () => {
      const current = await geometry();
      return current.width < before.width && !current.settings && !current.fullscreen && current.videoRight > current.width && current;
    }, "패널을 열었을 때 우측 조작부 잘림");
    await selectStudent(panel, "fixture-A");
    await typeDraft(panel, draft);
    // 저장을 기다리기 전에 실제 접기 버튼을 누른다. 닫힌 네이티브 문서의 응답 유실은 실제 폭으로 판정한다.
    await button(panel, "수강 화면으로 돌아가기").catch(() => false);
    const closed = await until(async () => {
      if (await pane()) return false;
      const current = await geometry();
      return current.width === before.width && current.settings && current.fullscreen && current;
    }, "네이티브 패널이 닫히고 강의 폭 복구");
    await lesson.getByRole("button", { name: "재생 설정" }).click();
    await lesson.getByRole("button", { name: "전체화면" }).click();
    assert.deepEqual(await lesson.evaluate(() => [document.body.dataset.settings, document.body.dataset.fullscreen]), ["clicked", "clicked"]);

    panel = await openPanel();
    await until(async () => await readDraft(panel) === draft, "같은 학생의 초안 복구");
    assert.deepEqual(bound.map(row => row.studentId), ["fixture-A", "fixture-A"]);
    assert.equal(messages.length, 0);
    const stored = await session();
    assert.deepEqual(Object.keys(stored).sort(), ["study-chat-draft", "study-session-student"]);
    assert.equal(stored["study-session-student"], "fixture-A");
    assert.deepEqual(Object.keys(stored["study-chat-draft"]).sort(), ["owner", "studentId", "text"]);
    assert.equal(stored["study-chat-draft"].text, draft);
    assert.doesNotMatch(JSON.stringify(stored), /fixture-binding/);
    for (const storageArea of ["local", "sync"]) {
      const data = await panel(area => chrome.storage[area].get(null), storageArea);
      assert.doesNotMatch(JSON.stringify(data), /합성 미전송 초안/);
    }
    assert.deepEqual(await panel(() => [localStorage.length, sessionStorage.length]), [0, 0]);
    failSend = true;
    await until(() => button(panel, "대화 보내기"), "명시적으로 보내기");
    await until(() => panel(() => document.body.innerText.includes("가상 전송 실패")), "전송 오류 안내");
    assert.equal(await readDraft(panel), draft);
    assert.match(JSON.stringify(await session()), /합성 미전송 초안/);
    failSend = false;
    await until(() => button(panel, "대화 보내기"), "명시적으로 다시 보내기");
    await until(async () => await readDraft(panel) === "", "성공 후 입력 제거");
    await until(async () => !JSON.stringify(await session()).includes(draft), "성공 후 세션 초안 제거");
    assert.equal(messages.length, 2);
    assert.ok(messages.every(message => message.messages.at(-1).content === draft && message.bindingToken === bound[1].token));
    await typeDraft(panel, "가상 새 대화로 지울 입력");
    await until(() => button(panel, "새 대화"), "새 대화");
    assert.equal(await readDraft(panel), "");
    await until(async () => !JSON.stringify(await session()).includes("가상 새 대화로 지울 입력"), "새 대화 후 세션 초안 제거");
    await typeDraft(panel, "가상 학생 전환으로 지울 입력");
    await selectStudent(panel, "fixture-B");
    assert.equal(await readDraft(panel), "");
    await until(async () => !JSON.stringify(await session()).includes("가상 학생 전환으로 지울 입력"), "학생 전환 후 이전 초안 제거");
    await selectStudent(panel, "fixture-A");
    assert.equal(await readDraft(panel), "");
    assert.equal(messages.length, 2);
    assert.deepEqual(unexpected, []);
    console.log(JSON.stringify({ chrome: (await cdp.send("Browser.getVersion")).product, widthBefore: before.width,
      widthOpened: opened.width, widthClosed: closed.width, rightControlsRestored: true, draftChecks: true, providerCalls: 0 }));
  } finally {
    await context?.close();
    await new Promise(done => server.close(done));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
