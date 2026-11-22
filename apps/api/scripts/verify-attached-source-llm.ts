import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { buildApp } from "../src/app.js";
import { createChatService, readChatConfig } from "../src/llm-chat/llm-chat.js";
import { createPostgresCourseCatalogRepository } from "../src/course-catalog/course-catalog.postgres-repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createPostgresLearningPlanStudentDirectory } from "../src/db/learning-plan-student-directory.js";
import { openLearningPlanTestPool } from "../test/helpers/learning-plan-http-harness.js";
import { createSourcePlanStudent, cleanupSourcePlanStudents, readOriginalRows } from "../test/helpers/source-plan-fixture.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";

assert.equal(process.env.VERIFY_LLM_ALLOW_PROVIDER,"1");
const config = readChatConfig(); assert.ok(config);
const endpoint = new URL(config.baseUrl);
assert.ok(endpoint.protocol === "https:" && /(^|\.)mindlogic\.ai$/.test(endpoint.hostname));
const pool = await openLearningPlanTestPool();
const baseline = await readOriginalRows(pool), students: string[] = [];
let calls = 0, token = "", stage = "준비";
const args: {name:string; arguments:string}[] = [];
const chat = createChatService({config:()=>config, fetch:async (input,init) => {
  assert.ok(++calls <= 8);
  const body = String(init?.body);
  assert.ok(token && !body.includes(token) && students.every(id=>!body.includes(id)));
  const res = await fetch(input,init);
  if(res.ok) for(const call of (await res.clone().json()).choices?.[0]?.message?.tool_calls ?? []) args.push(call.function);
  return res;
}});
const app = buildApp({ chatService:chat,courseCatalogRepository:createPostgresCourseCatalogRepository(pool),
  learningSourceRepository:createPostgresLearningSourceRepository(pool), learningPlanRepository:createPostgresLearningPlanRepository(pool),
  learningPlanStudentDirectory:createPostgresLearningPlanStudentDirectory(pool) });
app.log.level = "silent";
try {
  const student = await createSourcePlanStudent(pool); students.push(student);
  const panelRun = process.env.VERIFY_PANEL_NODE;
  await app.listen({host:"127.0.0.1",port:panelRun ? 43219 : 0}); const addr=app.server.address(); assert.ok(addr && typeof addr==="object");
  const origin = "http://127.0.0.1:"+addr.port;
  async function post(path:string, payload:object) {
    const res=await fetch(origin+"/api/"+path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(180000)});
    if(!res.ok) throw Error("HTTP "+res.status);
    return res.json();
  }
  token=(await post("llm-chat/bind",{studentId:student})).bindingToken;
  const bound=(path:string,body:object={})=>post(path,{...body,bindingToken:token});
  const plan=(path:string,body:object={})=>bound("source-learning-plans/"+path,body);
  async function register(title:string, minutes:number) {
    const draft={title,subjectCode:"국어",orderConfirmed:true,items:[{title:"연습 "+minutes,sequence:1,durationSeconds:minutes*60}]};
    const {reviewToken}=await bound("learning-source-reviews",{metadataOnly:true,draft});
    const {source}=await bound("learning-sources",{metadataOnly:true,draft,reviewToken,idempotencyKey:randomUUID()});
    return {kind:"user",sourceId:source.sourceId,versionId:source.versionId};
  }
  if (panelRun) {
    stage="설치형 확장과 전용 DB";
    const now=new Date(Date.now()+9*3600000).toISOString().slice(0,10);
    const recovery=process.env.VERIFY_RECOVERY==="1";
    const shift=(n:number)=>new Date(Date.parse(now)+n*86400000).toISOString().slice(0,10);
    const base=await register("오늘 보드 검증",recovery?40:20);
    const seed=await plan("proposals/create",{sourceSelections:[base],startDate:recovery?shift(-1):now,deadlineDate:recovery?shift(2):now,availableSecondsPerDay:3600});
    await plan("proposals/"+seed.proposal.proposalId+"/confirm",{expectedBasis:seed.proposal.expectedBasis});
    if(recovery){
      stage="전날 미완료 fixture 준비";
      const first=seed.candidate.assignments[0];
      if(first.date!==shift(-1)){
        const moved=await plan("proposals/adjust",{expectedBasis:(await plan("current")).basis,
          moves:[{segmentKey:first.segmentKey,date:shift(-1),order:0}]});
        assert.equal(moved.kind,"proposed");
        await plan("proposals/"+moved.proposal.proposalId+"/confirm",{expectedBasis:moved.proposal.expectedBasis});
      }
      assert.equal((await plan("current")).assignments[0].date,shift(-1));
      const {event}=await plan("progress",{itemKey:seed.candidate.items[0].itemKey,positionSeconds:900,spentSeconds:900,idempotencyKey:randomUUID()});
      // 수강일을 지정하는 공개 API를 추가하지 않고, 전용 DB의 방금 만든 이벤트만 전날로 옮긴다.
      const at=new Date(shift(-1)+"T18:00:00+09:00").toISOString();
      const changed=await pool.query(`UPDATE learning_plan_progress_events e SET study_date=$3::date,created_at=$4::timestamptz,
        result_json=jsonb_set(jsonb_set(result_json,'{event,studyDate}',to_jsonb($3::text)),'{event,createdAt}',to_jsonb($4::text))
        FROM learning_plans p WHERE e.id=$1 AND e.plan_id=p.id AND p.student_id=$2`,[event.eventId,student,shift(-1),at]);
      assert.equal(changed.rowCount,1);
    }
    const initial=await readLearningPlanStateAudit(pool,student);
    const reminder=process.env.VERIFY_REMINDER==="1";
    const child=spawn(panelRun,["../../extension/live-plan.browser.test.cjs",student,recovery?"recovery":"today",reminder?"reminder":"none"],{stdio:["pipe","pipe","inherit"],timeout:240000});
    const done=new Promise<number|null>((resolve,reject)=>{child.once("error",reject);child.once("exit",resolve);});
    let recorded: typeof initial | undefined=recovery?initial:undefined, checked=false, dismissed=false, reminderChecked=false;
    try {
      for await (const line of createInterface({input:child.stdout})) {
        if(line==="REMINDER"){assert.ok(reminder);
          assert.deepEqual(args.filter(a=>a.name.startsWith("propose_")),[]);
          assert.equal(JSON.parse(args.find(a=>a.name==="suggest_local_reminder")!.arguments).delayMinutes,30);
          assert.deepEqual(await readLearningPlanStateAudit(pool,student),initial);
          reminderChecked=true;child.stdin.write("ok\n");}
        if(line==="RECORDED") {recorded=await readLearningPlanStateAudit(pool,student);
          assert.equal(recorded.learning_plan_progress_events.length,1);assert.deepEqual(recorded.learning_plan_versions,initial.learning_plan_versions);child.stdin.write("ok\n");}
        if(line==="PROPOSED") {assert.ok(recorded);assert.deepEqual(await readLearningPlanStateAudit(pool,student),recorded);checked=true;child.stdin.write("ok\n");}
        if(line==="DISMISSED") {assert.ok(recovery);assert.deepEqual(await readLearningPlanStateAudit(pool,student),initial);dismissed=true;child.stdin.write("ok\n");}
      }
      assert.equal(await done,0);assert.ok(checked && recorded && calls>0);
      if(reminder){assert.ok(reminderChecked);assert.equal(args.filter(a=>a.name==="suggest_local_reminder").length,1);console.log("PASS: 30분 뒤 알림만 제안·미예약·DB 불변, 학습량 변경 요청과 구분");}
      const final=await readLearningPlanStateAudit(pool,student), saved=await plan("current");
      assert.deepEqual(final.learning_plan_progress_events,recorded.learning_plan_progress_events);
      assert.equal(final.learning_plan_versions.length,initial.learning_plan_versions.length+1);
      assert.equal(saved.learningView.today.totalSeconds,recovery?600:1800);assert.equal(saved.learningView.today.spentSeconds,recovery?0:180);
      if(recovery){
        assert.ok(dismissed);
        assert.equal(saved.learningView.items[0].positionSeconds,900);
        assert.equal(saved.learningView.items[0].remainingSeconds,1500);
        const segments=saved.assignments.filter((s:{date:string})=>s.date>=now);
        assert.equal(segments[0].date,now);assert.equal(segments[0].startOffsetSeconds,900);
        assert.equal(segments[0].endOffsetSeconds,1500);
        let offset=900;for(const s of segments){assert.equal(s.startOffsetSeconds,offset);offset=s.endOffsetSeconds;}assert.equal(offset,2400);
      }
      assert.equal(saved.version.candidate.conditions.availableSecondsPerDay,3600);
      console.log(recovery?"PASS: 전날 15분·오늘 사용 0분, 거절 후 SQL 불변, 오늘 10분만 이어보기, 이후 남은 구간·평소 한도 보존":"PASS: 설치 패널 수동 기록 → 실제 모델 제안 → 확정 전 SQL 불변 → 명시 확정·오늘 한도·실제 사용·평소 한도 보존");
    } finally {child.stdin.end();if(child.exitCode===null)child.kill();}
  } else {
  stage="가상 기존 계획과 부분 진도";
  const base=await register("기존 계획 목록",20), decoy=await register("같은 이름",13), target=await register("같은 이름",17);
  assert.notEqual(decoy.versionId,target.versionId);
  const date=(offset:number)=>new Date(Date.now()+9*3600000+offset*86400000).toISOString().slice(0,10);
  const seed=await plan("proposals/create",{sourceSelections:[base],startDate:date(0),deadlineDate:date(10),availableSecondsPerDay:3600});
  await plan("proposals/"+seed.proposal.proposalId+"/confirm",{expectedBasis:seed.proposal.expectedBasis});
  await plan("progress",{itemKey:seed.candidate.items[0].itemKey,positionSeconds:180,spentSeconds:180,idempotencyKey:randomUUID()});
  const before=await readLearningPlanStateAudit(pool,student), current=await plan("current");
  assert.ok(before.learning_plan_progress_events.length && before.learning_plan_assignments.length);
  stage="첨부한 목록 상담";
  const answer=await plan("messages",{messages:[{role:"user",content:"이 목록을 기존 계획에 추가해줘. 기존 과목과 기한, 평소 시간은 유지하고 아직 적용하지 마.\n\n첨부한 내 등록 목록: "+JSON.stringify(target)}]});
  stage="확정 전 DB와 현재 계획 재조회";
  assert.deepEqual(await readLearningPlanStateAudit(pool,student),before);
  assert.deepEqual((await plan("current")).version,current.version);
  stage="동명 원본 선택";
  const writes=args.filter(a=>a.name.startsWith("propose_"));
  console.log("관찰:",JSON.stringify({tools:args.map(a=>a.name),cards:answer.proposalCards.length,
    choices:writes.map(a=>({mode:JSON.parse(a.arguments).selectionMode,target:a.arguments.includes(target.versionId),decoy:a.arguments.includes(decoy.versionId)})),
    cardTargets:answer.proposalCards.map((c:{candidate:{sourceSnapshots:{versionId:string}[]}})=>c.candidate.sourceSnapshots.map(s=>s.versionId===target.versionId?"첨부":s.versionId===base.versionId?"기존":"기타"))}));
  assert.ok(writes.length && writes.every(a=> a.name==="propose_rebalance_plan" && !a.arguments.includes(decoy.versionId)));
  const pick=JSON.parse(writes.at(-1)!.arguments);
  assert.equal(pick.selectionMode,"add"); assert.deepEqual(pick.sourceSelections,[target]);
  assert.equal(answer.proposalCards.length,1);
  const card=answer.proposalCards[0];
  assert.deepEqual(card.candidate.sourceSnapshots.map((s:{sourceId:string;versionId:string})=>[s.sourceId,s.versionId]).sort(),
    [base,target].map(s=>[s.sourceId,s.versionId]).sort());
  stage="현재 계획 기준 버전·revision";
  for(const key of ["planId","currentVersionId","planRevision","completionRevision"]) assert.equal(card.proposal.expectedBasis[key],current.basis[key]);
  console.log("PASS: 모델 add 원본·버전 일치, 동명 대안 제외, 기존 원본 보존, 확정 전 SQL 8개 테이블 및 현재 버전 불변");
  }
} catch(e) {console.error("FAIL:",stage,e instanceof Error && /^HTTP \d+$/.test(e.message)?e.message:"검증 실패");process.exitCode=1;}
finally {
  try {await app.close(); await cleanupSourcePlanStudents(pool,students); assert.deepEqual(await readOriginalRows(pool),baseline);console.log("가상 학생 정리·DB 원본 대조 통과, 모델 요청 수:",calls);}
  finally {await pool.end();}
}
