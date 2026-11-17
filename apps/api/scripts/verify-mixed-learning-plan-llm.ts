import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { buildApp } from "../src/app.js";
import { createChatService, readChatConfig, ChatError, type ChatMessage } from "../src/llm-chat/llm-chat.js";
import { createPostgresCourseCatalogRepository } from "../src/course-catalog/course-catalog.postgres-repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createPostgresLearningPlanStudentDirectory } from "../src/db/learning-plan-student-directory.js";
import { openLearningPlanTestPool } from "../test/helpers/learning-plan-http-harness.js";
import { createSourcePlanStudent, cleanupSourcePlanStudents, readOriginalRows } from "../test/helpers/source-plan-fixture.js";
import { readLearningPlanStateAudit } from "../test/helpers/learning-plan-state-audit.js";
import { checkMixedPlan } from "../test/helpers/mixed-plan-check.js";
import type { LearningPlanCandidate } from "../src/learning-plan/learning-plan.repository.js";
import type { UserLearningSource } from "../src/learning-source/learning-source.types.js";

// 비용 검증은 기본 회귀에서 실행하지 않는다. 재실행도 같은 로컬 장부로 승인된 총한도를 넘지 못한다.
assert.equal(process.env.VERIFY_LLM_ALLOW_PROVIDER, "1", "실제 제공사 호출의 명시 허용이 필요합니다.");
const config = readChatConfig(); assert.ok(config, "로컬 Mindlogic 설정이 필요합니다.");
const providerHost = new URL(config.baseUrl).hostname;
assert.ok(providerHost === "mindlogic.ai" || providerHost.endsWith(".mindlogic.ai"), "승인된 Mindlogic 제공사만 사용합니다.");
const ledgerPath = new URL("../../../docs/secrets/u3-provider-budget.json", import.meta.url);
const approved = Number(process.env.VERIFY_U3_APPROVED_TOTAL ?? "12");
assert.ok(approved === 12 || approved === 18, "별도 승인한 U3 누적 한도만 지정합니다.");
const phase = process.env.VERIFY_U3_PHASE ?? "all"; assert.ok(phase === "all" || phase === "mixed-only");
let used = 0;
if (existsSync(ledgerPath)) { const prior = JSON.parse(readFileSync(ledgerPath, "utf8")); assert.equal(prior.scope, "U3"); used = prior.used; }
assert.ok(Number.isSafeInteger(used) && used >= 0 && used < approved, "U3 승인 한도가 남아있지 않습니다.");
const startingCalls = used, passed: string[] = [], students: string[] = [], privateValues: string[] = [];
const chat = createChatService({ config: () => config, fetch: async (input, init) => {
  if (used >= approved) throw new ChatError("U3_BUDGET_EXHAUSTED", 429, "승인된 U3 요청 한도에 도달했습니다.");
  const body = String(init?.body ?? "");
  assert.ok(privateValues.every(value => !body.includes(value)), "학생 결속 정보는 제공사에 전송할 수 없습니다.");
  assert.ok(!body.includes('"ownerStudentId"') && !body.includes('"bindingToken"'), "소유자·결속 정보는 모델 입력에서 제외합니다.");
  // 네트워크 오류와 실패도 먼저 계수한다. 호출 원문·키·주소는 장부에 쓰지 않는다.
  used++; writeFileSync(ledgerPath, JSON.stringify({ scope: "U3", approved, used, updatedAt: new Date().toISOString() }) + "\n");
  return fetch(input, init);
} });
const pool = await openLearningPlanTestPool(), original = await readOriginalRows(pool);
const app = buildApp({ chatService: chat, courseCatalogRepository: createPostgresCourseCatalogRepository(pool),
  learningSourceRepository: createPostgresLearningSourceRepository(pool), learningPlanRepository: createPostgresLearningPlanRepository(pool),
  learningPlanStudentDirectory: createPostgresLearningPlanStudentDirectory(pool) });
app.log.level = "silent";
let origin = "", token = "", stage = "준비", cleaned = false;
type Reply = { message: ChatMessage; toolResults: Array<{ tool: string; kind: string }>;
  sourceDraftCards?: Array<{ draft: { title?: string; subjectCode?: string; orderConfirmed: boolean; items?: Array<{ title?: string; sequence?: number; durationSeconds?: number }> }; issues: unknown[] }>;
  proposalCards: Array<{ candidate: LearningPlanCandidate; proposal: { proposalId: string; expectedBasis: unknown } }>; explanationError?: string };
try {
  const owner = await createSourcePlanStudent(pool); students.push(owner); privateValues.push(owner);
  const other = await createSourcePlanStudent(pool); students.push(other); privateValues.push(other);
  await app.listen({ host: "127.0.0.1", port: 0 }); const address = app.server.address(); assert.ok(address && typeof address === "object"); origin = `http://127.0.0.1:${address.port}`;
  token = (await request<{ bindingToken: string }>("/api/llm-chat/bind", { studentId: owner })).bindingToken; privateValues.push(token);
  const provider = await register("가상 제공처"), direct = await register(null);
  const catalog = (await pool.query('SELECT id AS "courseId",primary_subject AS "subjectCode" FROM courses ORDER BY id')).rows;
  const course = catalog.find(row => row.subjectCode === "미적분"); assert.ok(course);
  const initial = await readLearningPlanStateAudit(pool, owner); let originalSources = await readOriginalRows(pool);
  let approvedDirect = direct;

  if (phase === "all") {
  stage = "누락 정보 질문과 미등록 초안";
  const missing = await message("직접 공부할 국어 목록을 만들고 싶어. 제목은 '첫 내용'과 '다음 내용'이야. 공부 시간과 순서는 아직 정하지 않았어. 확인되지 않은 정보는 채우지 말아줘.");
  assert.ok(missing.message.content.trim()); assert.equal(missing.proposalCards.length, 0);
  for (const card of missing.sourceDraftCards ?? []) { assert.equal(card.draft.orderConfirmed, false); assert.ok(card.issues.length);
    for (const item of card.draft.items ?? []) { assert.ok(item.durationSeconds == null); assert.ok(item.sequence == null); } }
  assert.deepEqual(await readOriginalRows(pool), originalSources);
  passed.push("실제모델누락질문/초안·시간/순서추측없음·미등록/계획불변");

  stage = "확인된 목록 초안 보완";
  const completed = await message("국어 직접 학습 목록의 초안을 정리해줘. 목록 제목은 '새 직접 목록', 첫 항목은 '첫 내용', 순서10, 600초이고 두 번째는 '다음 내용', 순서20, 900초야. 링크와 제공처는 없어. 사용자가 화면에서 정정하고 순서를 확인할 수 있도록 초안만 반환해줘.");
  const draft = completed.sourceDraftCards?.[0]; assert.ok(draft); assert.equal(draft.draft.orderConfirmed, false);
  assert.deepEqual(draft.draft.items?.map(item => [item.title, item.sequence, item.durationSeconds]), [["첫 내용",10,600],["다음 내용",20,900]]);
  assert.deepEqual(await readOriginalRows(pool), originalSources);
  // 검증 사용자가 표시된 원문·시간·순서를 확인한 뒤 UI와 같은 U1 계약으로 별도 등록한다.
  const reviewedDraft = { ...draft.draft, orderConfirmed: true };
  const review = await request<{reviewToken:string}>("/api/learning-source-reviews",{bindingToken:token,draft:reviewedDraft});
  approvedDirect = (await request<{source:UserLearningSource}>("/api/learning-sources",{bindingToken:token,draft:reviewedDraft,reviewToken:review.reviewToken,idempotencyKey:randomUUID()},201)).source;
  originalSources = await readOriginalRows(pool);
  passed.push("실제모델600/900초·명시10/20순서초안·확인전미등록·검증사용자의별도검토/등록");

  stage = "등록 후보 추천과 출처 구분";
  const recommendation = await message("내가 등록한 '같은 이름' 목록들만 후보로 추천해줘. 가상 제공처가 있는 목록과 제공처 없이 직접 입력한 목록의 출처를 구분하고, 실제 목록을 조회해 근거를 설명해줘. 아직 일정 배치는 요청하지 않아.");
  assert.ok(recommendation.toolResults.some(row => row.tool === "recommend_learning_sources" || row.tool === "query_learning_sources"));
  assert.equal(recommendation.proposalCards.length, 0); assert.deepEqual(await readOriginalRows(pool), originalSources);
  passed.push("실제모델공통후보조회/추천·같은제목출처구분·일정/등록불변");
  }

  stage = "세 출처 혼합 전체 계획 제안";
  const today = seoulDate(), deadline = addDays(today, 100);
  const selections = [{kind:"catalog",...course}, ...[provider,approvedDirect].map(source => ({kind:"user",sourceId:source.sourceId,versionId:source.versionId}))];
  const proposed = await message(`공개 EBSi 수학 강좌와 가상 제공처 목록, 직접 입력 목록을 하나의 전체 학습 계획으로 제안해줘. 확인된 선택은 ${JSON.stringify(selections)}야. 시작일 ${today}, 마감일 ${deadline}, 매일 총3600초야. 이 세 원본의 모든 실제 항목을 포함하고 기존 항목이나 길이를 만들지 말아줘. 확정하지 말고 제안만 해줘.`);
  const proposal = proposed.proposalCards[0]; assert.ok(proposal); assert.equal(proposal.candidate.catalogSnapshot.length,1); assert.equal(proposal.candidate.sourceSnapshots?.length,2);
  if (proposed.explanationError) passed.push(`제안카드보존·설명응답미완료:${proposed.explanationError}`);
  assert.equal(proposal.candidate.items.length, (await pool.query("SELECT count(*)::int n FROM lessons WHERE course_id=$1 AND lesson_type IN ('lecture','mock_exam')", [course.courseId])).rows[0].n + 4);
  assert.deepEqual(await readLearningPlanStateAudit(pool,owner),initial);
  const foreign = (await request<{bindingToken:string}>("/api/llm-chat/bind",{studentId:other})).bindingToken;
  await request(`/api/source-learning-plans/proposals/${proposal.proposal.proposalId}/confirm`, {bindingToken:foreign,expectedBasis:proposal.proposal.expectedBasis},404);
  await request(`/api/source-learning-plans/proposals/${proposal.proposal.proposalId}/confirm`, {bindingToken:token,expectedBasis:proposal.proposal.expectedBasis});
  assert.equal((await request<{replayed:boolean}>(`/api/source-learning-plans/proposals/${proposal.proposal.proposalId}/confirm`, {bindingToken:token,expectedBasis:proposal.proposal.expectedBasis})).replayed,true);
  const plan = await request<Parameters<typeof checkMixedPlan>[2]>("/api/source-learning-plans/current",{bindingToken:token});
  await checkMixedPlan(pool,owner,plan);
  passed.push("실제모델EBSi+가상제공처+직접목록·전체실제강의·확인전불변·타인확정차단·명시확정/재시도·독립SQL");
  const runtime = await request<{attempts:number}>("/api/llm-chat/runtime-stats",undefined);
  assert.equal(runtime.attempts, chat.runtimeStats().attempts);
} catch (error) {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined;
  const line = error instanceof Error ? error.stack?.match(/verify-mixed-learning-plan-llm\.ts:\d+:\d+/)?.[0] : undefined;
  console.error(`U3 실모델 검증 실패 단계: ${stage}. ${code ?? ""} ${line ?? ""} 원문·비밀값은 출력하지 않습니다.`); process.exitCode = 1;
} finally {
  try { await app.close(); await cleanupSourcePlanStudents(pool,students); assert.deepEqual(await readOriginalRows(pool),original); cleaned = true; }
  catch { console.error("U3 실모델 검증 정리/원본 대조 실패."); process.exitCode = 1; } await pool.end();
}
console.log(JSON.stringify({passed,phase,providerRequestsThisRun:used-startingCalls,providerRequestsTotal:used,approved,runtime:chat.runtimeStats(),fixtureCleaned:cleaned,actualProcessRestart:false}));
async function request<T = Record<string,unknown>>(path:string,body?:unknown,status=200):Promise<T> {
  const response=await fetch(origin+path,{method:body===undefined?"GET":"POST",headers:{"content-type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(65000)});
  const data=await response.json() as T; if(response.status!==status) {
    const partial = data as Partial<Reply> & { code?: string; stateChanged?: boolean };
    if(path.endsWith("/messages") && partial.stateChanged===false && partial.proposalCards?.length && Array.isArray(partial.toolResults))
      return {...partial,message:{role:"assistant",content:"설명 응답이 완료되지 않아 반환된 제안 카드를 직접 검증합니다."},explanationError:partial.code} as T;
    const error=new Error("검증 HTTP 실패") as Error&{code?:string}; error.code=(data as {code?:string}).code;throw error;} return data;
}
async function message(content:string) { return request<Reply>("/api/source-learning-plans/messages",{bindingToken:token,messages:[{role:"user",content}]}); }
async function register(providerName:string|null) {
  const draft={title:"같은 이름",subjectCode:"국어",orderConfirmed:true,source:{providerName,externalId:"same-id"},items:[600,900].map((durationSeconds,i)=>({title:`가상 항목${i+1}`,sequence:(i+1)*10,durationSeconds,source:{externalId:"same-id"}}))};
  const review=await request<{reviewToken:string}>("/api/learning-source-reviews",{bindingToken:token,metadataOnly:true,draft});
  return (await request<{source:UserLearningSource}>("/api/learning-sources",{bindingToken:token,metadataOnly:true,draft,reviewToken:review.reviewToken,idempotencyKey:randomUUID()},201)).source;
}
function seoulDate() { return new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Seoul",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date()); }
function addDays(date:string,days:number) { const d=new Date(date+"T00:00:00Z");d.setUTCDate(d.getUTCDate()+days);return d.toISOString().slice(0,10); }
