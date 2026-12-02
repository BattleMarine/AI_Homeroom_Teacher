// 전용 DB 검증기가 만든 학생만 사용한다. 개발용 dist와 Chrome 프로필은 재사용하지 않는다.
const assert = require("node:assert/strict");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);
async function main() {
  const student=process.argv[2];
  assert.match(student,/^source-plan-test-[0-9a-f-]{36}$/);
  const lines=createInterface({input:process.stdin})[Symbol.asyncIterator]();
  const pause=async marker=>{console.log(marker);assert.equal((await lines.next()).value,"ok");};
  const ctx=await chromium.launchPersistentContext("",{executablePath:process.env.EXTENSION_TEST_BROWSER,
    headless:true,ignoreDefaultArgs:["--disable-extensions"],args:["--enable-unsafe-extension-debugging"]});
  try {
    const page=await ctx.newPage();
    const cdp=await ctx.browser().newBrowserCDPSession();
    const {id}=await cdp.send("Extensions.loadUnpacked",{path:path.resolve(__dirname,"node_modules/.cache/verify-panel")});
    await page.goto("chrome-extension://"+id+"/index.html");
    await page.getByLabel("학생 선택",{exact:true}).selectOption(student);
    const board=page.getByRole("region",{name:"오늘 학습 보드"});
    if(process.argv[4]==="reminder"){
      await board.getByRole("button",{name:"담임과 일정 조율"}).click();
      await page.getByLabel("대화 메시지").fill("밥 먹고 공부할게. 30분 뒤에 알려줘.");
      await page.getByRole("button",{name:"대화 보내기"}).click();
      await page.getByRole("button",{name:"30분 뒤 알림 예약"}).waitFor({timeout:75000});
      assert.equal(await page.getByRole("region",{name:"계획 변경안"}).count(),0);
      assert.equal(await page.evaluate(async()=>(await chrome.alarms.get("study-reminder"))?.scheduledTime??null),null);
      await pause("REMINDER");
      await page.getByRole("button",{name:"새 대화"}).click();
    }
    const recovery=process.argv[3]==="recovery";
    if(recovery){
      await board.getByText(/40분 중 15분까지 수강 · 남은 분량 25분/).waitFor();
      await board.getByText(/오늘 총한도 60분 · 실제 사용 0분/).waitFor();
      await page.getByText("계획 도구·수동 학습 기록", { exact: true }).click();
      await page.getByRole("combobox",{name:/^오늘 시간/}).selectOption("total");
      await page.getByLabel("오늘 시간(초)",{exact:true}).fill("600");
      await page.getByRole("button",{name:"전체 재편성 제안"}).click();
      await page.getByRole("button",{name:"이번 변경안 적용하지 않기"}).click();
      await page.reload();await page.getByLabel("학생 선택",{exact:true}).selectOption(student);
      await board.getByText(/40분 중 15분까지 수강 · 남은 분량 25분/).waitFor();
      await board.getByText(/오늘 총한도 60분 · 실제 사용 0분/).waitFor();
      await pause("DISMISSED");
    }else{
    await board.getByRole("button",{name:"진도 기록하기"}).click();
    await page.getByLabel("영상 처음부터 실제 도달 위치 (초)").fill("180");
    await page.getByLabel("이번 기록의 실제 사용시간 (초)").fill("180");
    await page.getByRole("button",{name:"진도·완료 기록 저장"}).click();
    await board.getByText(/실제 사용 3분/).waitFor();
    await pause("RECORDED");
    }
    await board.getByRole("button",{name:"담임과 일정 조율"}).click();
    await page.getByLabel("대화 메시지").fill(recovery?"어제 듣던 강의를 이어서 오늘은 10분만 할게. 남은 일정은 다시 나눠줘.":"오늘 하루의 총 공부시간만 30분으로 줄여서 남은 일정을 재편성해줘. 평소 한도와 마감일은 그대로 두고 변경안을 보여줘.");
    await page.getByRole("button",{name:"대화 보내기"}).click();
    const apply=page.getByRole("button",{name:"변경안을 확인하고 적용"});
    await apply.waitFor({timeout:75000});await pause("PROPOSED");
    await apply.click();
    const expected=recovery?/오늘 총한도 10분 · 실제 사용 0분/:/오늘 총한도 30분 · 실제 사용 3분/;
    await board.getByText(expected).waitFor();
    await page.reload();await page.getByLabel("학생 선택",{exact:true}).selectOption(student);
    await board.getByText(expected).waitFor();
  } finally {await ctx.close();}
}
main().catch(err=>{console.error(err.message);process.exitCode=1;}).finally(()=>process.stdin.destroy());
