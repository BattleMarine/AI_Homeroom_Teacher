import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import { createChatService } from "../src/llm-chat/llm-chat.js";
import { LearningPlanInputError } from "../src/learning-plan/learning-plan.calendar.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createPostgresCourseCatalogRepository } from "../src/course-catalog/course-catalog.postgres-repository.js";
import { createPostgresLearningPlanStudentDirectory } from "../src/db/learning-plan-student-directory.js";
import { openLearningPlanTestPool } from "../test/helpers/learning-plan-http-harness.js";
import { createSourcePlanStudent, cleanupSourcePlanStudents, readOriginalRows } from "../test/helpers/source-plan-fixture.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";
import { checkMixedPlan } from "../test/helpers/mixed-plan-check.js";
import type { UserLearningSource } from "../src/learning-source/learning-source.types.js";

// HTTP·계산·저장은 실제 구현을 사용하고 제공사 응답만 고정한다. 외부 연결은 하지 않는다.
type Json = Record<string, any>;
const pool = await openLearningPlanTestPool(), original = await readOriginalRows(pool), students: string[] = [], checks: string[] = [];
const base = createPostgresLearningPlanRepository(pool);
let saveEntries = 0, savedThenFailed = false, providerStubCalls = 0;
let respond: (body: Json, step: number) => Promise<Response> = async () => { throw new Error("미설정 제공사 대역 호출"); };
const repository = { ...base, async saveProposal(input: Parameters<typeof base.saveProposal>[0]) {
  saveEntries++; const result = await base.saveProposal(input);
  if (savedThenFailed) throw new LearningPlanInputError("INVALID_SELECTION_MODE", "fixture-sensitive-marker");
  return result;
} };
const chat = createChatService({ config: () => ({ apiKey: "fixture-only", model: "fixture-only", baseUrl: "https://example.invalid" }),
  fetch: async (_url, init) => respond(JSON.parse(String(init?.body)), ++providerStubCalls) });
const app = buildApp({ chatService: chat, learningPlanRepository: repository, learningSourceRepository: createPostgresLearningSourceRepository(pool),
  learningPlanStudentDirectory: createPostgresLearningPlanStudentDirectory(pool), courseCatalogRepository: createPostgresCourseCatalogRepository(pool) });
app.log.level = "silent";
let origin = "", stage = "준비", cleaned = false;
try {
  const owner = await student(), legacy = await student(), other = await student();
  await app.listen({ host: "127.0.0.1", port: 0 }); const address = app.server.address(); assert.ok(address && typeof address === "object"); origin = `http://127.0.0.1:${address.port}`;
  const token = await bind(owner), oldToken = await bind(legacy), otherToken = await bind(other);
  const source = await register(token), hidden = await register(otherToken);
  const catalog = (await pool.query('SELECT id AS "courseId",primary_subject AS "subjectCode" FROM courses ORDER BY id')).rows;
  assert.equal(catalog.length,3); const math = catalog.find(row => row.subjectCode === "미적분"); assert.ok(math);
  const selections = [...catalog.map(row=>({kind:"catalog",...row})),{kind:"user",sourceId:source.sourceId,versionId:source.versionId}];
  const today=seoulDate(), deadline=addDays(today,240);
  const created=await post("/api/source-learning-plans/proposals/create",{bindingToken:token,sourceSelections:selections,startDate:today,deadlineDate:deadline,availableSecondsPerDay:6000});
  assert.equal(created.kind,"proposed");await confirm(token,created);
  const old=await post("/api/learning-plans/proposals/create",{studentId:legacy,selections:catalog,startDate:today,deadlineDate:deadline,availableSecondsPerDay:6000});
  await post(`/api/learning-plans/proposals/${old.proposal.proposalId}/confirm`,{studentId:legacy,expectedBasis:old.proposal.expectedBasis});
  let plan=await current(token);const finished=plan.version.candidate.items[0],partial=plan.version.candidate.items[1];
  await post("/api/source-learning-plans/progress",{bindingToken:token,itemKey:finished.itemKey,idempotencyKey:randomUUID(),positionSeconds:finished.durationSeconds,spentSeconds:300});
  await post("/api/source-learning-plans/feedback",{bindingToken:token,itemKey:finished.itemKey,idempotencyKey:randomUUID(),feedback:{understandingLevel:4,focusLevel:3}});
  await post("/api/source-learning-plans/progress",{bindingToken:token,itemKey:partial.itemKey,idempotencyKey:randomUUID(),positionSeconds:120,spentSeconds:120});
  const foreignBefore=await readLearningPlanStateAudit(pool,other);

  stage="잘못된 과목 add/remove와 직접 HTTP 오류 일치";
  for(const selectionMode of ["add","remove"]) {
    const before=await readLearningPlanStateAudit(pool,owner), count=await proposals(owner), saves=saveEntries;
    const invalid={selectionMode,sourceSelections:[{kind:"catalog",...math,subjectCode:"잘못된 과목"}],availableSecondsPerDay:6600};
    setResponder(async(body,step)=>{
      if(step===1) return call("propose_rebalance_plan",invalid);
      if(step===2) { feedback(body,"SUBJECT_COURSE_MISMATCH");assert.equal(saveEntries,saves);assert.equal(await proposals(owner),count);
        return call("propose_rebalance_plan",{...invalid,sourceSelections:[{kind:"catalog",...math}]}); }
      assert.equal(step,3);return stop();
    });
    const reply=await message(token,false,`수학 강좌의 ${selectionMode} 범위를 확인하고 하루6600초로 제안만 해주세요.`);
    assert.equal(reply.status,200);assert.equal(reply.data.proposalCards.length,1);assert.equal(saveEntries-saves,1);
    const ids=reply.data.proposalCards[0].candidate.catalogSnapshot.map((row:Json)=>row.catalog.course.id);
    assert.equal(ids.includes(math.courseId),selectionMode==="add");assert.equal(ids.length,selectionMode==="add"?3:2);
    assert.equal(reply.data.proposalCards[0].candidate.sourceSnapshots.length,1);
    assert.deepEqual(await readLearningPlanStateAudit(pool,owner),before);assert.equal(await proposals(owner)-count,1);
    plan=await current(token);
    const direct=await request("/api/source-learning-plans/proposals/rebalance",{bindingToken:token,expectedBasis:plan.basis,sourceSelections:selections.map(s=>s.kind==="catalog"&&s.courseId===math.courseId?{...s,subjectCode:"잘못된 과목"}:s)});
    assert.equal(direct.status,422);assert.equal(direct.data.code,"SUBJECT_COURSE_MISMATCH");assert.equal(await proposals(owner)-count,1);
  }
  checks.push("과목불일치add/remove·도구응답/직접422동일근거·첫거절저장0·정정제안1·선택/기록불변");

  stage="source/legacy 필수값·타입 오류 정정";
  let accepted:Json|undefined;
  for(const isLegacy of [false,true]) {
    const selectedToken=isLegacy?oldToken:token, studentId=isLegacy?legacy:owner;
    const before=await readLearningPlanStateAudit(pool,studentId),count=await proposals(studentId),saves=saveEntries;
    setResponder(async(body,step)=>{
      if(step===1) return call("propose_rebalance_plan",{availableSecondsPerDay:"6600"});
      if(step===2) {feedback(body,"INVALID_TOOL_ARGUMENTS");assert.equal(saveEntries,saves);return call("propose_rebalance_plan",{selectionMode:"keep",availableSecondsPerDay:6600});}
      assert.equal(step,3);return stop();
    });
    const reply=await message(selectedToken,isLegacy,"기존 과목과 완료 기록을 유지하고 평소 하루6600초로 변경 제안해주세요.");
    assert.equal(reply.status,200);assert.equal(reply.data.proposalCards.length,1);assert.equal(saveEntries-saves,1);assert.equal(await proposals(studentId)-count,1);
    assert.deepEqual(await readLearningPlanStateAudit(pool,studentId),before);if(!isLegacy) accepted=reply.data.proposalCards[0];
  }
  assert.ok(accepted);await post(`/api/source-learning-plans/proposals/${accepted.proposal.proposalId}/confirm`,{bindingToken:otherToken,expectedBasis:accepted.proposal.expectedBasis},404);
  const records=await current(token),recordRows=await readLearningPlanStateAudit(pool,owner);await confirm(token,accepted);assert.equal((await confirm(token,accepted)).replayed,true);
  plan=await current(token);assert.deepEqual(plan.completions,records.completions);assert.deepEqual(plan.dailyUsage,records.dailyUsage);
  const confirmedRows=await readLearningPlanStateAudit(pool,owner);
  for(const table of ["learning_plan_completions","learning_plan_completion_keys","learning_plan_feedbacks","learning_plan_progress_events"]) assert.deepEqual(confirmedRows[table],recordRows[table]);
  assert.equal(plan.progress.find((row:Json)=>row.itemKey===partial.itemKey).positionSeconds,120);await checkMixedPlan(pool,owner,plan as Parameters<typeof checkMixedPlan>[2]);
  checks.push("양쪽필수/타입오류실행전거절→구조화피드백→정정성공·확인전불변·타인확정차단·명시확정/재확정·완료/SQL보존");

  stage="같은 오류 반복·정정2회 상한";
  for(const repeated of [true,false]) {
    const before=await readLearningPlanStateAudit(pool,owner),count=await proposals(owner),saves=saveEntries;
    setResponder(async(body,step)=>{
      if(step>1) feedback(body,"INVALID_TOOL_ARGUMENTS");
      if(repeated) return call("propose_rebalance_plan",{});
      return call("propose_rebalance_plan",step===1?{}:step===2?{selectionMode:"keep",availableSecondsPerDay:"bad"}:{selectionMode:"keep",deadlineDate:1});
    });
    const reply=await message(token,false,"명확한 조건을 확인한 뒤에만 변경 제안해주세요.");
    assert.notEqual(reply.status,200);assert.equal(providerStubCalls,repeated?2:3);assert.equal(saveEntries,saves);assert.equal(await proposals(owner),count);
    assert.deepEqual(await readLearningPlanStateAudit(pool,owner),before);
  }
  checks.push("동일오류2번째종료·서로다른입력오류3번째종료·정정상한2·SQL/제안불변");

  stage="금지 도구·권한·결속 오류는 종료";
  for(const forbidden of [true,false]) {
    const before=await readLearningPlanStateAudit(pool,owner),count=await proposals(owner);
    setResponder(async(_body,step)=>{assert.equal(step,1);return forbidden?call("confirm_learning_plan",{}):call("get_learning_source",{selection:{kind:"user",sourceId:hidden.sourceId,versionId:hidden.versionId}});});
    const reply=await message(token,false,"접근 가능한 원본과 지원 도구만 확인해주세요.");
    assert.notEqual(reply.status,200);assert.equal(providerStubCalls,1);assert.equal(await proposals(owner),count);
    assert.ok(!JSON.stringify(reply.data).includes(hidden.title));assert.deepEqual(await readLearningPlanStateAudit(pool,owner),before);
  }
  setResponder(async()=>{assert.fail("잘못된 결속에서 제공사를 호출했습니다.");});
  assert.equal((await message("invalid-binding",false,"계획 조회")).status,401);assert.equal(providerStubCalls,0);
  checks.push("금지도구·타인개인원본·잘못된결속종료·자동재시도/타인정보유출없음");

  stage="실제 저장 진입 뒤 오류를 입력 오류로 오인하지 않음";
  const beforeFailure=await readLearningPlanStateAudit(pool,owner),countBeforeFailure=await proposals(owner),savesBeforeFailure=saveEntries;
  savedThenFailed=true;setResponder(async(_body,step)=>{assert.equal(step,1);return call("propose_rebalance_plan",{selectionMode:"keep",availableSecondsPerDay:7200});});
  const failed=await message(token,false,"평소 하루7200초로 제안만 해주세요.");savedThenFailed=false;
  assert.notEqual(failed.status,200);assert.equal(providerStubCalls,1);assert.equal(saveEntries-savesBeforeFailure,1);assert.equal(await proposals(owner)-countBeforeFailure,1);
  assert.ok(!JSON.stringify(failed.data).includes("fixture-sensitive-marker"));assert.deepEqual(await readLearningPlanStateAudit(pool,owner),beforeFailure);
  checks.push("실제제안저장후입력오류형예외도terminal·저장재진입0·상세원문없음·현재계획불변");

  stage="정정 사이 실제 진도 revision 변경";
  const beforeStale=await proposals(owner),staleSaves=saveEntries;
  setResponder(async(body,step)=>{
    if(step===1)return call("propose_rebalance_plan",{selectionMode:"keep",sourceSelections:[]});
    assert.equal(step,2);feedback(body,"INVALID_SELECTION_MODE");
    await post("/api/source-learning-plans/progress",{bindingToken:token,itemKey:partial.itemKey,idempotencyKey:randomUUID(),positionSeconds:150,spentSeconds:30});
    return call("propose_rebalance_plan",{selectionMode:"keep",availableSecondsPerDay:7800});
  });
  const stale=await message(token,false,"현재 계획의 과목을 유지해 평소 하루7800초로 제안해주세요.");
  assert.notEqual(stale.status,200);assert.equal(providerStubCalls,2);assert.equal(saveEntries,staleSaves);assert.equal(await proposals(owner),beforeStale);
  const afterStale=await current(token);assert.equal(afterStale.progress.find((row:Json)=>row.itemKey===partial.itemKey).positionSeconds,150);
  assert.deepEqual(afterStale.completions,plan.completions);const staleRows=await readLearningPlanStateAudit(pool,owner);
  for(const table of ["learning_plan_completions","learning_plan_completion_keys","learning_plan_feedbacks"]) assert.deepEqual(staleRows[table],recordRows[table]);
  assert.deepEqual(await readLearningPlanStateAudit(pool,other),foreignBefore);
  checks.push("캐시읽기후실제진도변경stale종료·추가정정/저장없음·명시실제기록/타학생보존");
} catch(error) {
  const line=error instanceof Error?error.stack?.match(/verify-tool-error-feedback-http\.ts:\d+:\d+/)?.[0]:undefined;
  console.error(`도구 오류 피드백 HTTP 검증 실패: ${stage}. ${line??""} 원문/비밀값은 출력하지 않습니다.`);process.exitCode=1;
} finally {
  savedThenFailed=false;
  try {await app.close();await cleanupSourcePlanStudents(pool,students);assert.deepEqual(await readOriginalRows(pool),original);cleaned=true;}
  catch {console.error("도구 오류 피드백 검증 정리/원본 대조 실패.");process.exitCode=1;}await pool.end();
}
console.log(JSON.stringify({checks,fixtureCleaned:cleaned,providerCalls:0,providerMode:"deterministic-stub",actualProcessRestart:false}));
function setResponder(next:typeof respond) {providerStubCalls=0;respond=next;}
function call(name:string,args:unknown) {return Response.json({choices:[{finish_reason:"tool_calls",message:{content:null,tool_calls:[{id:randomUUID(),type:"function",function:{name,arguments:JSON.stringify(args)}}]}}]});}
function stop() {return Response.json({choices:[{finish_reason:"stop",message:{content:"검증 결과를 확인하고 사용자 확인을 기다립니다."}}]});}
function feedback(body:Json,code:string) {const rows=body.messages.filter((row:Json)=>row.role==="tool");assert.ok(rows.length);const result=JSON.parse(rows.at(-1).content);
  assert.equal(result.code,code);assert.equal(result.retryable,true);assert.equal(result.stateChanged,false);assert.ok(typeof result.nextAction==="string"&&result.nextAction.length);
  assert.ok(typeof result.field==="string"||Array.isArray(result.issues));assert.ok(!JSON.stringify(result).includes("fixture-sensitive-marker"));}
async function student() {const id=await createSourcePlanStudent(pool);students.push(id);return id;}
async function proposals(studentId:string) {return (await pool.query("SELECT count(*)::int n FROM learning_plan_proposals WHERE student_id=$1",[studentId])).rows[0].n;}
async function request(path:string,body:unknown) {const response=await fetch(origin+path,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(65000)});return {status:response.status,data:await response.json() as Json};}
async function post(path:string,body:unknown,status=200) {const result=await request(path,body);assert.equal(result.status,status);return result.data;}
async function bind(studentId:string) {return (await post("/api/llm-chat/bind",{studentId})).bindingToken as string;}
async function current(bindingToken:string) {return post("/api/source-learning-plans/current",{bindingToken});}
async function message(bindingToken:string,legacy:boolean,content:string) {return request(legacy?"/api/llm-chat/messages":"/api/source-learning-plans/messages",{bindingToken,messages:[{role:"user",content}]});}
async function confirm(bindingToken:string,card:Json) {return post(`/api/source-learning-plans/proposals/${card.proposal.proposalId}/confirm`,{bindingToken,expectedBasis:card.proposal.expectedBasis});}
async function register(bindingToken:string) {const draft={title:"오류 검증 전용 개인 목록",subjectCode:"국어",orderConfirmed:true,items:[600,900].map((durationSeconds,i)=>({title:`검증 강의${i+1}`,sequence:i+1,durationSeconds}))};
  const review=await post("/api/learning-source-reviews",{bindingToken,metadataOnly:true,draft});return (await post("/api/learning-sources",{bindingToken,metadataOnly:true,draft,reviewToken:review.reviewToken,idempotencyKey:randomUUID()},201)).source as UserLearningSource;}
function seoulDate() {return new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Seoul",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());}
function addDays(date:string,days:number) {const d=new Date(date+"T00:00:00Z");d.setUTCDate(d.getUTCDate()+days);return d.toISOString().slice(0,10);}
