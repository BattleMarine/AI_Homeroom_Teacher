import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { openLearningPlanTestPool, startLearningPlanHttpServer, type LearningPlanHttpServer } from "../test/helpers/learning-plan-http-harness.js";
import { prepareMetadataTransitionHttpFixture, applyMetadataTransitionHttpFixture } from "../test/helpers/metadata-transition-http-fixture.js";
import { readMetadataTransitionAudit } from "../test/helpers/metadata-transition-audit.js";
import { checkMixedPlan } from "../test/helpers/mixed-plan-check.js";

const admin=await openLearningPlanTestPool(), originalUrl=process.env.TEST_DATABASE_URL!;
let scoped:Pool|undefined,server:LearningPlanHttpServer|undefined,fixture:Awaited<ReturnType<typeof prepareMetadataTransitionHttpFixture>>|undefined;
let phase="준비",preserved=false;
const checks:string[]=[];
const basisWire=({catalogHash,...rest}:any)=>({...rest,sourceHash:catalogHash});
function withoutAddresses(value:any):any {
  if(Array.isArray(value))return value.map(withoutAddresses);
  if(value&&typeof value==="object")return Object.fromEntries(Object.entries(value).filter(([key])=>key!=="url").map(([key,item])=>[key,withoutAddresses(item)]));
  return value;
}
function canonicalOnly(value:any):void {
  if(Array.isArray(value))return value.forEach(canonicalOnly);
  if(!value||typeof value!=="object")return;
  for(const [key,item] of Object.entries(value)) {
    assert.ok(!["url","sourceUrl","playbackTargetId","contentHash","createdAt","projectionSchema"].includes(key),"편성 스냅샷에 구형 접근·표시 필드가 있습니다.");
    canonicalOnly(item);
  }
}
async function allRows(pool:Pool,schema:string) {
  assert.match(schema,/^(public|metadata_http_[a-f0-9]{32})$/);
  const tables=(await pool.query<{tablename:string}>("SELECT tablename FROM pg_tables WHERE schemaname=$1 ORDER BY tablename",[schema])).rows;
  const result:Record<string,unknown>={};
  for(const {tablename} of tables) {
    assert.match(tablename,/^[a-z_][a-z0-9_]*$/);
    result[tablename]=(await pool.query(`SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb) rows FROM "${schema}"."${tablename}" t`)).rows[0].rows;
  }
  return result;
}
const original=await allRows(admin,"public");
try {
  process.env.MINDLOGIC_API_KEY="";process.env.LLM_MODEL="";
  phase="이전 형식 준비·원자적 전환";
  fixture=await prepareMetadataTransitionHttpFixture(admin);
  const scopedUrl=new URL(originalUrl);scopedUrl.searchParams.set("options",`-c search_path=${fixture.schema}`);
  scoped=new Pool({connectionString:scopedUrl.toString()});
  const before=await readMetadataTransitionAudit(scoped);
  await applyMetadataTransitionHttpFixture(admin,fixture.schema);
  assert.deepEqual(await readMetadataTransitionAudit(scoped),before);
  const access=(await scoped.query("SELECT access_json,access_revision FROM learning_source_access WHERE version_id=$1",[fixture.sourceVersionId])).rows[0];
  assert.equal(access.access_revision,2);assert.equal(access.access_json.sourceUrl,null);
  assert.ok(access.access_json.items.every((item:any)=>item.url===null));
  const proposals=(await scoped.query("SELECT status,input_json,result_json,request_hash FROM learning_plan_proposals ORDER BY id")).rows;
  assert.equal(proposals.filter(row=>row.status==="pending").length,1);
  for(const row of proposals)assert.match(row.request_hash,/^[a-f0-9]{64}$/);
  const receipt=proposals.find(row=>row.status==="confirmed")!;
  assert.equal(receipt.result_json.schema,"confirmation-receipt-v1");assert.equal("candidate" in receipt.input_json,false);
  assert.equal((await scoped.query("SELECT count(*)::int n FROM information_schema.columns WHERE table_schema=$1 AND ((table_name='courses' AND column_name='source_url') OR (table_name='lessons' AND column_name IN ('source_url','playback_target_id')))",[fixture.schema])).rows[0].n,0);
  checks.push("이전 주소·0007 구간·원본/배정/실제 진도 의미 보존·명시 삭제 주소 비부활·전환 재실행 쓰기 없음");
  process.env.TEST_DATABASE_URL=scopedUrl.toString();
  server=await startLearningPlanHttpServer();
  const publicAccess=await server.request<any>(`/api/course-catalogs/${encodeURIComponent(fixture.publicCourseId)}/access`);
  assert.equal(publicAccess.access.sourceUrl,"https://www.ebsi.co.kr/");
  assert.ok(publicAccess.access.items.some((item:any)=>item.itemId===fixture!.publicLessonId&&item.url==="https://www.ebsi.co.kr/"));
  let bindingToken=(await server.request<any>("/api/llm-chat/bind",{studentId:fixture.studentId})).bindingToken;
  const other=(await server.request<any>("/api/llm-chat/bind",{studentId:fixture.otherStudentId})).bindingToken;
  const request=(path:string,body:Record<string,unknown>={},status=200)=>server!.request<any>(path,{bindingToken,...body},status);
  const current=()=>request("/api/source-learning-plans/current");
  const confirmPath=`/api/source-learning-plans/proposals/${fixture.confirmed.proposalId}/confirm`;
  const pendingPath=`/api/source-learning-plans/proposals/${fixture.pending.proposalId}/confirm`;
  phase="전환 전 최초 확정 요청의 정확 재생";
  const readBefore=await allRows(scoped,fixture.schema);
  const oldConfirmed=await request(confirmPath,{expectedBasis:basisWire(fixture.confirmed.expectedBasis)});
  assert.equal(oldConfirmed.replayed,true);assert.equal(oldConfirmed.version.versionId,fixture.planVersionId);
  assert.equal(oldConfirmed.basis.planRevision,1);assert.equal(oldConfirmed.basis.completionRevision,0);
  canonicalOnly(oldConfirmed.version.candidate);
  const concurrent=await Promise.all([0,1].map(()=>request(confirmPath,{expectedBasis:basisWire(fixture!.confirmed.expectedBasis)})));
  assert.ok(concurrent.every(row=>row.replayed));
  await request(confirmPath,{expectedBasis:basisWire({...fixture.confirmed.expectedBasis,planRevision:1})},409);
  await server.request(confirmPath,{bindingToken:other,expectedBasis:basisWire(fixture.confirmed.expectedBasis)},404);
  assert.equal((await request("/api/source-learning-plans/progress",fixture.progress)).replayed,true);
  assert.deepEqual(await allRows(scoped,fixture.schema),readBefore);
  checks.push("최초 요청 fingerprint·과거 두 revision 보존·중복 확정/진도 재생 쓰기 없음·변조와 타 학생 거절");

  phase="이전 공개 등록 키 재생과 개인 주소 없는 조회 복구";
  const originalRegistration=fixture.publicRegistration;
  const reviewed=await request("/api/learning-source-reviews",{draft:withoutAddresses(originalRegistration.draft),metadataOnly:true});
  const body={draft:originalRegistration.draft,reviewToken:reviewed.reviewToken,idempotencyKey:originalRegistration.idempotencyKey};
  const oldRegistration=await request("/api/learning-sources",body);
  assert.equal(oldRegistration.replayed,true);assert.equal(oldRegistration.source.sourceId,originalRegistration.sourceId);
  const changedDraft={...originalRegistration.draft,title:"다른 제목"};
  const changedReview=await request("/api/learning-source-reviews",{draft:withoutAddresses(changedDraft),metadataOnly:true});
  await request("/api/learning-sources",{...body,draft:changedDraft,reviewToken:changedReview.reviewToken},409);
  const changedAddress={...body,draft:{...originalRegistration.draft,source:{...originalRegistration.draft.source,url:"https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S20260000004"}}};
  await request("/api/learning-sources",changedAddress,409);
  const owned=await request("/api/learning-sources/query");
  assert.ok(owned.sources.some((source:any)=>source.sourceId===fixture!.sourceId&&source.versionId===fixture!.sourceVersionId));
  assert.equal(JSON.stringify(owned).includes("fixture-only"),false);
  assert.deepEqual(await allRows(scoped,fixture.schema),readBefore);
  checks.push("구형 공개 등록 원지문 exact replay·본문/주소 변경 거절·개인 주소 재전송 없는 원본 ID 조회 복구");

  phase="전환 전 pending 확정·실제 기록·주소 없는 조율";
  const confirmed=await request(pendingPath,{expectedBasis:basisWire(fixture.pending.expectedBasis)});
  assert.equal(confirmed.replayed,false);assert.equal(confirmed.basis.planRevision,2);assert.equal(confirmed.basis.completionRevision,1);
  let plan=await current();canonicalOnly(plan.version.candidate);await checkMixedPlan(scoped,fixture.studentId,plan);
  assert.equal(plan.plan.planId,fixture.planId);
  assert.ok(plan.progress.some((item:any)=>item.itemKey===fixture!.progress.itemKey&&item.positionSeconds===180&&item.carryoverSinceDate));
  const second=plan.version.candidate.items[1];
  await request("/api/source-learning-plans/progress",{itemKey:second.itemKey,positionSeconds:second.durationSeconds,spentSeconds:480,idempotencyKey:randomUUID()});
  await request("/api/source-learning-plans/feedback",{itemKey:second.itemKey,idempotencyKey:randomUUID(),feedback:{understandingLevel:4,focusLevel:3}});
  plan=await current();
  const rebalance=await request("/api/source-learning-plans/proposals/rebalance",{expectedBasis:plan.basis,todayTime:{mode:"total",seconds:900}});
  assert.equal(rebalance.kind,"proposed");
  await request(`/api/source-learning-plans/proposals/${rebalance.proposal.proposalId}/confirm`,{expectedBasis:rebalance.proposal.expectedBasis});
  plan=await current();assert.equal(plan.version.candidate.conditions.availableSecondsPerDay,3600);
  assert.deepEqual(plan.version.candidate.conditions.dateOverrides,[{date:fixture.today,totalSeconds:900}]);
  await checkMixedPlan(scoped,fixture.studentId,plan);
  const last=plan.assignments.at(-1);
  const adjusted=await request("/api/source-learning-plans/proposals/adjust",{expectedBasis:plan.basis,moves:[{segmentKey:last.segmentKey,date:last.date,order:last.order+1000}]});
  assert.equal(adjusted.kind,"proposed");
  await request(`/api/source-learning-plans/proposals/${adjusted.proposal.proposalId}/confirm`,{expectedBasis:adjusted.proposal.expectedBasis});
  plan=await current();await checkMixedPlan(scoped,fixture.studentId,plan);
  assert.equal((await request(pendingPath,{expectedBasis:basisWire(fixture.pending.expectedBasis)})).basis.completionRevision,1);
  checks.push("옛 pending 최초 기준 확정·부분/완료/첫 피드백·사용시간·이월일 보존·오늘 축소/부분 조정·작은 영수증 재생");

  phase="신규 단일 원본과 실제 EBSi 전체 혼합 생성";
  const newToken=(await server.request<any>("/api/llm-chat/bind",{studentId:fixture.newStudentId})).bindingToken;
  const fresh=(path:string,body:Record<string,unknown>={},status=200)=>request(path,{...body,bindingToken:newToken},status);
  const draft={title:"새 메타데이터 목록",subjectCode:"추가 과목",orderConfirmed:true,items:[300,600,900].map((durationSeconds,index)=>({title:`새 단원 ${index+1}`,sequence:index+1,durationSeconds}))};
  const review=await fresh("/api/learning-source-reviews",{draft,metadataOnly:true});
  const source=(await fresh("/api/learning-sources",{draft,metadataOnly:true,reviewToken:review.reviewToken,idempotencyKey:randomUUID()},201)).source;
  const courses=(await scoped.query('SELECT id "courseId",primary_subject "subjectCode" FROM courses ORDER BY id')).rows;
  const deadline=new Date(Date.parse(fixture.today+"T00:00:00Z")+90*86400000).toISOString().slice(0,10);
  const mixed=await fresh("/api/source-learning-plans/proposals/create",{sourceSelections:[...courses.map(course=>({kind:"catalog",...course})),{kind:"user",sourceId:source.sourceId,versionId:source.versionId}],
    startDate:fixture.today,deadlineDate:deadline,availableSecondsPerDay:14400});
  assert.equal(mixed.kind,"proposed");
  await fresh(`/api/source-learning-plans/proposals/${mixed.proposal.proposalId}/confirm`,{expectedBasis:mixed.proposal.expectedBasis});
  const mixedPlan=await fresh("/api/source-learning-plans/current");canonicalOnly(mixedPlan.version.candidate);
  await checkMixedPlan(scoped,fixture.newStudentId,mixedPlan);
  assert.equal(mixedPlan.version.candidate.catalogSnapshot.length,courses.length);
  checks.push("신규 canonical 목록과 실제 다과목 카탈로그 전체 생성·확정·API/독립 SQL 일치");

  phase="다른 PID 복구와 전환 전 요청 재생";
  const beforeRestart=await allRows(scoped,fixture.schema),pid=server.pid,port=Number(new URL(server.origin).port);
  await server.stop();server=await startLearningPlanHttpServer({port});assert.notEqual(server.pid,pid);
  await request("/api/source-learning-plans/current",{},401);
  bindingToken=(await server.request<any>("/api/llm-chat/bind",{studentId:fixture.studentId})).bindingToken;
  assert.equal((await current()).plan.currentVersionId,plan.plan.currentVersionId);
  assert.equal((await request(confirmPath,{expectedBasis:basisWire(fixture.confirmed.expectedBasis)})).basis.completionRevision,0);
  assert.equal((await request(pendingPath,{expectedBasis:basisWire(fixture.pending.expectedBasis)})).replayed,true);
  assert.equal((await request("/api/source-learning-plans/progress",fixture.progress)).replayed,true);
  assert.deepEqual(await allRows(scoped,fixture.schema),beforeRestart);
  assert.equal((await server.request<any>("/api/llm-chat/runtime-stats")).attempts,0);
  checks.push("다른 PID·재결속 후 최초 확정/진도 재생 쓰기 없음·원 기록 복구·실제 모델 호출 0");
} catch(error) {
  console.error(JSON.stringify({phase,failure:"전환 HTTP·독립 SQL 대조 실패",location:error instanceof Error?error.stack?.match(/(?:verify-metadata-transition-http|metadata-transition-http-fixture)\.ts:\d+:\d+/)?.[0]:undefined}));
  process.exitCode=1;
} finally {
  try {
    await server?.stop();await scoped?.end();process.env.TEST_DATABASE_URL=originalUrl;
    if(fixture){assert.match(fixture.schema,/^metadata_http_[a-f0-9]{32}$/);await admin.query(`DROP SCHEMA ${fixture.schema} CASCADE`);}
    assert.deepEqual(await allRows(admin,"public"),original);preserved=true;
  } catch {process.exitCode=1;}
  await admin.end();console.log(JSON.stringify({checks,publicRowsPreserved:preserved,providerCalls:0,developmentDbWrites:0}));
}
