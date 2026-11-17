import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { openLearningPlanTestPool } from "./helpers/learning-plan-http-harness.js";
import { createSourcePlanStudent, cleanupSourcePlanStudents } from "./helpers/source-plan-fixture.js";
import { readLearningPlanStateAudit } from "./helpers/learning-plan-state-audit.js";
import { createPostgresCourseCatalogRepository } from "../src/course-catalog/course-catalog.postgres-repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createLearningPlanService } from "../src/learning-plan/learning-plan.service.js";
import { LearningPlanRepositoryError } from "../src/learning-plan/learning-plan.repository.js";
import { learningSourceRegistrationRequestFingerprint } from "../src/learning-source/learning-source.registration-request.js";

test("혼합 원본과 기존 계획의 저장 경계", { skip: !process.env.TEST_DATABASE_URL }, async (suite) => {
  const pool=await openLearningPlanTestPool(), students:string[]=[];
  const repo=createPostgresLearningPlanRepository(pool), sourceRepo=createPostgresLearningSourceRepository(pool);
  const legacy=createLearningPlanService(repo,()=>new Date("2040-01-01T00:00:00Z"),"legacy");
  const mixed=createLearningPlanService(repo,()=>new Date("2040-01-01T00:00:00Z"),"sources-v1");
  const trigger=`test_mixed_${randomUUID().replaceAll("-","")}`;
  try {
    const student=await createSourcePlanStudent(pool); students.push(student);
    const other=await createSourcePlanStudent(pool); students.push(other);
    const course=(await createPostgresCourseCatalogRepository(pool).listCourses())[0];
    const catalog={kind:"catalog" as const,subjectCode:course.primarySubject,courseId:course.id};
    const directDraft=(provider:string|null)=>normalizeLearningSourceDraft({title:"같은 이름",subjectCode:"국어",orderConfirmed:true,
      source:{providerName:provider,externalId:"동일 외부 ID"},items:[{title:"같은 강의",sequence:1,durationSeconds:3600,source:{externalId:"동일 외부 ID"}}]});
    const sourceChoices: Array<{kind:"user";sourceId:string;versionId:string}>=[];
    for(const provider of ["가상 제공처",null]) {
      const draft=directDraft(provider); if(draft.kind!=="valid") throw new Error("검사 원본 오류");
      const result=await sourceRepo.register({studentId:student,draft:draft.draft,contentHash:draft.contentHash,idempotencyKey:randomUUID(),
        requestFingerprint:learningSourceRegistrationRequestFingerprint({studentId:student,draft:draft.draft})});
      sourceChoices.push({kind:"user" as const,sourceId:result.source.sourceId,versionId:result.source.versionId});
    }
    assert.notEqual(sourceChoices[0].sourceId,sourceChoices[1].sourceId);
    const first=await legacy.create({studentId:student,selections:[{courseId:course.id,subjectCode:course.primarySubject}],startDate:"2040-01-01",deadlineDate:"2040-12-31",availableSecondsPerDay:7200});
    if(first.kind!=="proposed") throw new Error("기존 제안 없음");
    const initial=await legacy.confirm({studentId:student,proposalId:first.proposal.proposalId,expectedBasis:first.proposal.expectedBasis});
    const item=initial.version.candidate.items[0];
    await repo.recordProgress({studentId:student,planId:initial.planId,itemKey:item.itemKey,idempotencyKey:"완료",positionSeconds:item.durationSeconds,spentSeconds:300,feedback:{understandingLevel:4}});
    const partial=initial.version.candidate.items[1];
    await repo.recordProgress({studentId:student,planId:initial.planId,itemKey:partial.itemKey,idempotencyKey:"부분",positionSeconds:120,spentSeconds:120});
    await pool.query("UPDATE learning_plan_items SET carryover_since_date='2025-01-01' WHERE plan_id=$1 AND item_key=$2",[initial.planId,partial.itemKey]);
    const basis=await repo.readBasis({studentId:student,planId:initial.planId,selections:[{courseId:course.id,subjectCode:course.primarySubject}]});
    const originalJson=(await pool.query("SELECT candidate_json::text raw FROM learning_plan_versions WHERE id=$1",[initial.version.versionId])).rows[0].raw;
    const choices=[catalog,...sourceChoices];
    await suite.test("소유자 검사와 명시 재편성 전 기존 상태 불변",async()=>{
      await assert.rejects(repo.readBasis({studentId:other,selections:[catalog],sourceSelections:sourceChoices}),(e:unknown)=>e instanceof LearningPlanRepositoryError&&e.code==="NOT_FOUND");
      const before=await readLearningPlanStateAudit(pool,student);
      const proposal=await mixed.rebalance({studentId:student,planId:initial.planId,expectedBasis:basis.basis,fromDate:"2040-01-01",sourceSelections:choices});
      if(proposal.kind!=="proposed") throw new Error("혼합 제안 없음");
      assert.equal(proposal.candidate.format,"sources-v1");assert.equal(proposal.candidate.catalogSnapshot.length,1);assert.equal(proposal.candidate.sourceSnapshots?.length,2);
      assert.deepEqual(await readLearningPlanStateAudit(pool,student),before);
      const originalItem=proposal.candidate.items.find(x=>x.lessonId===item.lessonId); assert.equal(originalItem?.itemKey,item.itemKey);
      const outcomes=await Promise.all(Array.from({length:3},()=>mixed.confirm({studentId:student,proposalId:proposal.proposal.proposalId,expectedBasis:proposal.proposal.expectedBasis})));
      assert.equal(outcomes.filter(x=>!x.replayed).length,1);
      const after=await repo.readPlan({studentId:student});assert.ok(after);assert.equal(after.progress.find(x=>x.itemKey===item.itemKey)?.positionSeconds,item.durationSeconds);
      assert.deepEqual(after.completions.find(x=>x.itemKey===item.itemKey)?.payload,{understandingLevel:4});
      assert.equal(after.progress.find(x=>x.itemKey===partial.itemKey)?.positionSeconds,120);
      assert.equal(after.progress.find(x=>x.itemKey===partial.itemKey)?.carryoverSinceDate,"2025-01-01");
      assert.equal(after.dailyUsage.reduce((sum,row)=>sum+row.spentSeconds,0),420);
      assert.equal((await pool.query("SELECT candidate_json::text raw FROM learning_plan_versions WHERE id=$1",[initial.version.versionId])).rows[0].raw,originalJson);
      const refs=(await pool.query("SELECT lesson_id,source_id FROM learning_plan_items WHERE plan_id=$1",[initial.planId])).rows;
      assert.ok(refs.some(x=>x.lesson_id!==null&&x.source_id===null));assert.equal(refs.filter(x=>x.lesson_id===null&&x.source_id!==null).length,2);
    });
    await suite.test("양쪽 원본 변경은 확정을 막고 복구 후 원자적 재시도",async()=>{
      const plan=await repo.readPlan({studentId:student});assert.ok(plan);
      const basis=await repo.readBasis({studentId:student,planId:initial.planId,selections:[catalog],sourceSelections:sourceChoices});
      const proposal=await mixed.rebalance({studentId:student,planId:initial.planId,expectedBasis:basis.basis,fromDate:"2040-01-01",sourceSelections:choices});
      if(proposal.kind!=="proposed") throw new Error("혼합 제안 없음");
      const confirm=()=>mixed.confirm({studentId:student,proposalId:proposal.proposal.proposalId,expectedBasis:proposal.proposal.expectedBasis});
      const lesson=(await pool.query("SELECT id,title FROM lessons WHERE course_id=$1 ORDER BY sequence LIMIT 1",[course.id])).rows[0];
      try {await pool.query("UPDATE lessons SET title=$2 WHERE id=$1",[lesson.id,lesson.title+" 검사"]);await assert.rejects(confirm(),(e:unknown)=>e instanceof LearningPlanRepositoryError&&e.code==="CATALOG_CONFLICT");}
      finally {await pool.query("UPDATE lessons SET title=$2 WHERE id=$1",[lesson.id,lesson.title]);}
      const source=(await sourceRepo.getOwnedVersion({studentId:student,...sourceChoices[0]}))!;
      try {await pool.query("UPDATE learning_source_items SET duration_seconds=duration_seconds+1 WHERE id=$1",[source.items[0].itemId]);await assert.rejects(confirm(),(e:unknown)=>e instanceof LearningPlanRepositoryError&&e.code==="CATALOG_CONFLICT");}
      finally {await pool.query("UPDATE learning_source_items SET duration_seconds=$2 WHERE id=$1",[source.items[0].itemId,source.items[0].durationSeconds]);}
      const before=await readLearningPlanStateAudit(pool,student);
      await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.plan_id='${initial.planId}' THEN RAISE EXCEPTION '검사 실패'; END IF; RETURN NEW; END $$`);
      try {await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON learning_plan_assignments FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);await assert.rejects(confirm());assert.deepEqual(await readLearningPlanStateAudit(pool,student),before);}
      finally {await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON learning_plan_assignments`);await pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`);}
      const recovered=await confirm();assert.equal(recovered.basis.planRevision,3);
      assert.equal((await repo.readPlan({studentId:student}))?.progress.find(x=>x.itemKey===item.itemKey)?.positionSeconds,item.durationSeconds);
    });
  } finally { try { await cleanupSourcePlanStudents(pool,students); } finally { await pool.end(); } }
});
