// 격리 프로필에서 권한 승인 이후의 Chrome 전송 경로만 검사한다. 개발 DB는 호출하지 않는다.
const assert=require("node:assert/strict");
const {mkdtemp,cp,readFile,writeFile,rm}=require("node:fs/promises");
const path=require("node:path"),os=require("node:os");
const {chromium}=require(process.env.EXTENSION_TEST_PLAYWRIGHT);
(async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),"homeroom-reminder-test-"));
  let ctx;
  try{
    await cp(path.join(__dirname,"dist"),dir,{recursive:true});
    const manifest=path.join(dir,"manifest.json"), m=JSON.parse(await readFile(manifest,"utf8"));
    assert.deepEqual(m.optional_permissions,["notifications"]);
    // 승인 팝업은 자동화하지 않는다. 테스트 사본에서만 이미 승인된 상태를 만든다.
    m.permissions.push(...m.optional_permissions);delete m.optional_permissions;await writeFile(manifest,JSON.stringify(m));
    ctx=await chromium.launchPersistentContext("",{headless:true,executablePath:process.env.EXTENSION_TEST_BROWSER,
      ignoreDefaultArgs:["--disable-extensions"],args:["--enable-unsafe-extension-debugging"]});
    await ctx.route("http://127.0.0.1/**",r=>r.abort());
    const page=await ctx.newPage();const cdp=await ctx.browser().newBrowserCDPSession();
    const {id}=await cdp.send("Extensions.loadUnpacked",{path:dir});await page.goto("chrome-extension://"+id+"/index.html");
    const result=await page.evaluate(async()=>{
      const key="study-reminder", send=(action,when)=>chrome.runtime.sendMessage({type:key,action,when});
      const when=Date.now()+60000;
      const set=await send("set",when);const saved=await chrome.alarms.get(key);
      const cancel=await send("clear"), after=await chrome.alarms.get(key);
      if(!set?.ok||!cancel?.ok||saved?.scheduledTime!==when||after)throw Error("Chrome 예약·취소 불일치");
      // 개발판은 그대로 두고, 격리 사본의 다음 알림만 짧게 기다린다.
      if(!(await send("set",Date.now()+1500))?.ok)throw Error("짧은 알림 예약 실패");
      return true;
    });
    assert.equal(result,true);
    await page.waitForFunction(async()=>Object.hasOwn(await chrome.notifications.getAll(),"study-reminder"),null,{timeout:75000});
    await page.evaluate(()=>chrome.notifications.clear("study-reminder"));
    console.log("격리 Chrome 실 API: 예약·취소·워커 발화 후 notifications.getAll 등록 확인");
  }finally{await ctx?.close();await rm(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e.message);process.exitCode=1;});
