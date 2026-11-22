// 네트워크 없이 설치용 패널 번들과 탭 주입 함수를 검사한다. 학교 실페이지 검증은 별도다.
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.EXTENSION_TEST_BROWSER });
  try {
    const ctx = await browser.newContext();
    const moduleUrl = "https://moca.ajou.ac.kr/member/rl/module/info/view.do";
    const durations = ["32분 04초","24분 47초","52분 57초","35분 08초","30분 03초","16분 12초","17분 47초"];
    const percentages = [100,100,48,0,7,0,null];
    const requests = [];
    const api = [];
    await ctx.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.href === moduleUrl) return route.fulfill({ contentType: "text/html; charset=utf-8", body:
        '<h2>목차 7</h2>' + durations.map((d,i) => '<article><h3><a>강의 '+(i+1)+'</a></h3><span>'+d+'</span><div>진도율 '+(percentages[i] ?? '미확인')+(percentages[i] === null ? '' : '%')+'</div></article>').join('') });
      if (url.origin === "https://panel.test" && /^\/(index\.html|assets\/[\w.-]+)$/.test(url.pathname)) return route.fulfill({path:path.join(process.env.EXTENSION_TEST_BUILD || path.join(__dirname,"dist"),url.pathname.slice(1))});
      if (url.pathname.startsWith("/api/")) {
        const body=route.request().postDataJSON(); api.push([url.pathname,body]);
        const replies={
          "/api/health":{status:"ok",service:"ai-homeroom-api"}, "/api/course-catalogs":{courses:[]},
          "/api/llm-chat/students":{students:[{studentId:"A"}]}, "/api/llm-chat/bind":{studentId:"A",bindingToken:"test"},
          "/api/source-learning-plans/current":{code:"LEARNING_PLAN_NOT_FOUND",message:"계획 없음"},
          "/api/source-learning-plans/messages":{message:{role:"assistant",content:"확인 응답"},toolResults:[],proposalCards:[],sourceDraftCards:[]}
        };
        if(Object.hasOwn(replies,url.pathname))return route.fulfill({status:url.pathname.endsWith("/current")?404:200,json:replies[url.pathname]});
      }
      requests.push(url.pathname); return route.abort();
    });
    const tab = await ctx.newPage(); await tab.goto(moduleUrl);
    const panel = await ctx.newPage();
    await panel.exposeFunction("runReader", source => tab.evaluate('('+source+')()'));
    await panel.addInitScript(url => {
      globalThis.chrome.tabs = {query: async () => [{id:1,url}]};
      globalThis.chrome.scripting = {executeScript: async ({func}) => [{result:await globalThis.runReader(func.toString())}]};
    },moduleUrl);
    await panel.goto("https://panel.test/index.html");
    const read = panel.getByRole("button",{name:"현재 목차 읽기"});
    await read.click();
    const outline=panel.getByRole("region",{name:"MOCA 목차"});
    const boxes = outline.getByRole("checkbox"); await boxes.last().waitFor();
    assert.equal(await boxes.count(),7);
    assert.equal(await panel.locator("input:checked").count(),7);
    const summary = outline.locator("[aria-live=polite]");
    assert.match(await summary.innerText(),/선택 7강 · 전체 길이 약 210분/);
    assert.match(await summary.innerText(),/미확인 1강/);
    assert.match(await panel.locator("li").nth(2).innerText(),/48% · 예상 잔여 약 30분/);
    await boxes.last().uncheck();
    assert.match(await summary.innerText(),/선택 6강 · 전체 길이 약 190분/);
    assert.match(await summary.innerText(),/예상 잔여 약 105분/);
    assert.deepEqual(api,[]);
    await panel.getByRole("button",{name:"오늘 보드·담임 채팅"}).click();
    await panel.getByLabel("학생 선택",{exact:true}).selectOption("A");
    await panel.getByRole("region",{name:"오늘 학습 보드"}).getByText(/아직 계획이 없습니다/).waitFor();
    await panel.getByLabel("대화 메시지").fill("오늘 계획 상담");
    await panel.getByRole("button",{name:"대화 보내기"}).click();
    await panel.getByRole("log").getByText(/확인 응답/).waitFor();
    assert.deepEqual(api.find(([url])=>url.endsWith("/messages"))[1],{bindingToken:"test",messages:[{role:"user",content:"오늘 계획 상담"}],localReminder:true});
    await panel.getByRole("button",{name:"MOCA 목차 보기"}).click();
    assert.equal(await boxes.last().isChecked(),false);
    assert.match(await summary.innerText(),/선택 6강/);
    const priorCalls=api.length;
    for (const box of await boxes.all()) await box.uncheck();
    assert.match(await summary.innerText(),/예상 잔여 0분/);
    await panel.getByRole("button",{name:"취소",exact:true}).click();
    assert.equal(await boxes.count(),0);
    await read.click(); await boxes.last().waitFor();
    assert.equal(await outline.locator("input:checked").count(),7);
    await panel.reload(); await read.waitFor(); assert.equal(await boxes.count(),0);
    assert.equal(api.length,priorCalls);assert.deepEqual(requests,[]);
    console.log("목차만 읽을 때 무통신, 보드·채팅 왕복 선택 유지, 목차 없는 채팅 요청, 취소·초기화 확인");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
