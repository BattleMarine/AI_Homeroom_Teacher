import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { applyMigrationStep } from "../../src/db/migration-step.js";
import { legacyPlanSourceHash, legacySourceContentHash } from "../../src/db/legacy-plan-fingerprints.js";
import { normalizeLearningPlanDays, seoulToday } from "../../src/learning-plan/learning-plan.calendar.js";

const shift = (date: string, days: number) => new Date(Date.parse(date+"T00:00:00Z")+days*86400000).toISOString().slice(0,10);
const migrationSql = (name: string) => readFile(new URL(`../../src/db/migrations/${name}`,import.meta.url),"utf8");
const metadata = (url: string|null = null) => ({providerId:"fixture-provider",providerName:"가상 제공처",externalId:null,url});

/** 공개 카탈로그만 복사한 자체 schema다. 기존 public의 학생·계획·이력은 읽거나 변경하지 않는다. */
export async function prepareMetadataTransitionHttpFixture(pool: Pool) {
  const schema=`metadata_http_${randomUUID().replaceAll("-","")}`;
  assert.match(schema,/^metadata_http_[a-f0-9]{32}$/);
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await client.query("CREATE TABLE app_schema_migrations(id varchar(255) PRIMARY KEY,applied_at timestamptz NOT NULL)");
    for(const name of ["0000_initial_schema.sql","0001_student_curricula.sql","0002_curriculum_read_model.sql","0003_subject_enrollment_proposals.sql",
      "0007_learning_plans.sql","0008_learning_plan_segments_and_progress.sql","0009_learning_sources.sql","0010_learning_plan_source_references.sql","0011_learning_source_access.sql"])
      await applyMigrationStep(client,name,await migrationSql(name));
    await client.query(`INSERT INTO courses(id,provider_id,provider_name,instructor_id,instructor_name,title,primary_subject,included_subjects,
      curriculum_year,lesson_count,orientation_count,content_lesson_count,total_duration_seconds,source_url,status,created_at,updated_at)
      SELECT id,provider_id,provider_name,instructor_id,instructor_name,title,primary_subject,included_subjects,
      curriculum_year,lesson_count,orientation_count,content_lesson_count,total_duration_seconds,NULL,status,created_at,updated_at FROM public.courses`);
    await client.query(`INSERT INTO lessons(id,course_id,sequence,lecture_number,title,lesson_type,subject_areas,unit_names,duration_display,
      duration_seconds,source_url,playback_target_id,created_at,updated_at) SELECT id,course_id,sequence,lecture_number,title,lesson_type,
      subject_areas,unit_names,duration_display,duration_seconds,NULL,NULL,created_at,updated_at FROM public.lessons`);
    const publicCourseId=(await client.query("SELECT id FROM courses ORDER BY id LIMIT 1")).rows[0].id;
    const publicLessonId=(await client.query("SELECT id FROM lessons WHERE course_id=$1 ORDER BY sequence LIMIT 1",[publicCourseId])).rows[0].id;
    await client.query("UPDATE courses SET source_url=$2 WHERE id=$1",[publicCourseId,"https://www.ebsi.co.kr/"]);
    await client.query("UPDATE lessons SET source_url=$2 WHERE id=$1",[publicLessonId,"https://www.ebsi.co.kr/"]);
    const studentId=`source-plan-test-${randomUUID()}`,otherStudentId=`source-plan-test-${randomUUID()}`,newStudentId=`source-plan-test-${randomUUID()}`;
    for(const id of [studentId,otherStudentId,newStudentId]) await client.query("INSERT INTO students(id,status,created_at,updated_at) VALUES($1,'active',now(),now())",[id]);
    const today=seoulToday(),yesterday=shift(today,-1),deadline=shift(today,7),created=new Date();
    const sourceId=randomUUID(),sourceVersionId=randomUUID(),planId=randomUUID(),planVersionId=randomUUID();
    const raw:any={kind:"user",sourceId,versionId:sourceVersionId,versionNumber:1,ownerStudentId:studentId,visibility:"private",
      title:"이전 학습 목록",subjectCode:"가상 과목",source:metadata("https://www.ebsi.co.kr/"),createdAt:created.toISOString(),
      items:[300,600,900].map((durationSeconds,index)=>({itemId:randomUUID(),title:`단원 ${index+1}`,sequence:(index+1)*10,durationSeconds,
        source:metadata(index===0?"https://private.invalid/watch?session=fixture-only&signature=synthetic":null)}))};
    raw.contentHash=legacySourceContentHash(raw);
    await client.query("INSERT INTO learning_sources(id,owner_student_id,created_at) VALUES($1,$2,$3)",[sourceId,studentId,created]);
    await client.query("INSERT INTO learning_source_versions(id,source_id,version_number,title,subject_code,source_json,content_hash,created_at) VALUES($1,$2,1,$3,$4,$5,$6,$7)",
      [sourceVersionId,sourceId,raw.title,raw.subjectCode,raw.source,raw.contentHash,created]);
    for(const item of raw.items) await client.query("INSERT INTO learning_source_items(id,version_id,title,sequence,duration_seconds,source_json) VALUES($1,$2,$3,$4,$5,$6)",
      [item.itemId,sourceVersionId,item.title,item.sequence,item.durationSeconds,item.source]);
    const registrationKey=randomUUID();
    await client.query("INSERT INTO learning_source_registration_keys(owner_student_id,idempotency_key,content_hash,source_id,version_id) VALUES($1,$2,$3,$4,$5)",
      [studentId,registrationKey,raw.contentHash,sourceId,sourceVersionId]);
    // 명시적으로 삭제한 독립 주소가 구형 raw의 홈 주소로 부활하면 안 된다.
    await client.query("INSERT INTO learning_source_access(owner_student_id,source_id,version_id,access_json,access_revision,updated_at) VALUES($1,$2,$3,$4,2,$5)",
      [studentId,sourceId,sourceVersionId,{sourceUrl:null,items:raw.items.map((item:any)=>({itemId:item.itemId,url:null}))},created]);
    const publicRaw:any={...raw,sourceId:randomUUID(),versionId:randomUUID(),title:"이전 공개 목록",
      items:[{itemId:randomUUID(),title:"공개 단원",sequence:10,durationSeconds:300,source:metadata("https://www.ebsi.co.kr/")}]};
    publicRaw.contentHash=legacySourceContentHash(publicRaw);
    const publicRegistrationKey=randomUUID();
    await client.query("INSERT INTO learning_sources(id,owner_student_id,created_at) VALUES($1,$2,$3)",[publicRaw.sourceId,studentId,created]);
    await client.query("INSERT INTO learning_source_versions(id,source_id,version_number,title,subject_code,source_json,content_hash,created_at) VALUES($1,$2,1,$3,$4,$5,$6,$7)",
      [publicRaw.versionId,publicRaw.sourceId,publicRaw.title,publicRaw.subjectCode,publicRaw.source,publicRaw.contentHash,created]);
    const publicItem=publicRaw.items[0];
    await client.query("INSERT INTO learning_source_items(id,version_id,title,sequence,duration_seconds,source_json) VALUES($1,$2,$3,$4,$5,$6)",
      [publicItem.itemId,publicRaw.versionId,publicItem.title,publicItem.sequence,publicItem.durationSeconds,publicItem.source]);
    await client.query("INSERT INTO learning_source_registration_keys(owner_student_id,idempotency_key,content_hash,source_id,version_id) VALUES($1,$2,$3,$4,$5)",
      [studentId,publicRegistrationKey,publicRaw.contentHash,publicRaw.sourceId,publicRaw.versionId]);
    const items=raw.items.map((item:any)=>({itemKey:randomUUID(),courseId:`user:${sourceId}:${sourceVersionId}`,lessonId:`user:${item.itemId}`,
      subjectCode:raw.subjectCode,sequence:item.sequence,durationSeconds:item.durationSeconds,lessonType:"lecture",
      reference:{kind:"user",sourceId,versionId:sourceVersionId,itemId:item.itemId}}));
    const assignments=items.map((item:any,index:number)=>({itemKey:item.itemKey,courseId:item.courseId,lessonId:item.lessonId,
      subjectCode:item.subjectCode,date:shift(today,index-1),order:0,durationSeconds:item.durationSeconds}));
    const conditions={startDate:yesterday,deadlineDate:deadline,availableSecondsPerDay:3600,dateOverrides:[]};
    const candidate:any={format:"sources-v1",sourceSnapshots:[raw],catalogSnapshot:[],items,assignments,conditions,
      normalizedDays:normalizeLearningPlanDays(conditions),excludedItems:[],progressSnapshot:null,carryoverCandidates:[]};
    const sourceHash=legacyPlanSourceHash([raw]);
    const originalBasis={planId:null,currentVersionId:null,planRevision:0,completionRevision:0,catalogHash:sourceHash};
    const resultBasis={planId,currentVersionId:planVersionId,planRevision:1,completionRevision:0,catalogHash:sourceHash};
    await client.query("INSERT INTO learning_plans(id,student_id,plan_revision,completion_revision,created_at,updated_at) VALUES($1,$2,1,1,$3,$3)",[planId,studentId,created]);
    await client.query(`INSERT INTO learning_plan_versions(id,plan_id,version_number,kind,scope_json,reason,diff_json,candidate_json,catalog_hash,created_at)
      VALUES($1,$2,1,'create','{}','이전 계획','{}',$3,$4,$5)`,[planVersionId,planId,candidate,sourceHash,created]);
    await client.query("UPDATE learning_plans SET current_version_id=$2 WHERE id=$1",[planId,planVersionId]);
    for(const [index,item] of items.entries()) {
      await client.query(`INSERT INTO learning_plan_items(plan_id,item_key,lesson_id,subject_code,item_snapshot_json,position_seconds,
        source_owner_student_id,source_id,source_version_id,source_item_id) VALUES($1,$2,NULL,$3,$4,$5,$6,$7,$8,$9)`,
        [planId,item.itemKey,item.subjectCode,item,index===0?180:0,studentId,sourceId,sourceVersionId,item.reference.itemId]);
      const a=assignments[index];
      await client.query(`INSERT INTO learning_plan_assignments(plan_id,version_id,item_key,scheduled_date,item_order,duration_seconds,segment_key,start_offset_seconds,end_offset_seconds)
        VALUES($1,$2,$3,$4,0,$5,$3,0,$5)`,[planId,planVersionId,item.itemKey,a.date,item.durationSeconds]);
    }
    const progress={itemKey:items[0].itemKey,positionSeconds:180,spentSeconds:120,idempotencyKey:randomUUID()};
    const event={eventId:randomUUID(),planId,itemKey:progress.itemKey,idempotencyKey:progress.idempotencyKey,positionSeconds:180,spentSeconds:120,
      studyDate:today,createdAt:created.toISOString(),executionRevision:1};
    const progressResult={event,progress:{planId,itemKey:progress.itemKey,positionSeconds:180,carryoverSinceDate:null},completion:null,completionRevision:1,replayed:false};
    await client.query(`INSERT INTO learning_plan_progress_events(id,plan_id,item_key,idempotency_key,position_seconds,spent_seconds,study_date,created_at,execution_revision,request_json,result_json)
      VALUES($1,$2,$3,$4,180,120,$5,$6,1,$7,$8)`,[event.eventId,planId,progress.itemKey,progress.idempotencyKey,today,created,
      {itemKey:progress.itemKey,positionSeconds:180,spentSeconds:120},progressResult]);
    const confirmedId=randomUUID(),pendingId=randomUUID();
    const version={versionId:planVersionId,planId,versionNumber:1,kind:"create",scope:{},reason:"이전 계획",diff:{},candidate,catalogHash:sourceHash,createdAt:created.toISOString()};
    const originalInput={studentId,expectedBasis:originalBasis,kind:"create",scope:{},reason:"이전 계획",diff:{},candidate};
    await client.query(`INSERT INTO learning_plan_proposals(id,student_id,target_plan_id,expected_basis_json,input_json,status,created_at,expires_at,confirmed_at,confirmed_version_id,result_json)
      VALUES($1,$2,$3,$4,$5,'confirmed',$6,$7,$6,$8,$9)`,[confirmedId,studentId,planId,originalBasis,originalInput,created,new Date(created.getTime()+3600000),planVersionId,{planId,version,basis:resultBasis}]);
    const pendingBasis={...resultBasis,completionRevision:1};
    const pendingConditions={...conditions,startDate:today};
    const pendingCandidate={...candidate,conditions:pendingConditions,normalizedDays:normalizeLearningPlanDays(pendingConditions),
      items:items.map((item:any,index:number)=>({...item,carryoverSinceDate:index===0?yesterday:null})),
      assignments:items.map((item:any,index:number)=>({...assignments[index],date:shift(today,index===2?1:0),order:index===1?1:0,
        segmentKey:item.itemKey,startOffsetSeconds:index===0?180:0,endOffsetSeconds:item.durationSeconds,durationSeconds:item.durationSeconds-(index===0?180:0)})),
      progressSnapshot:{progress:items.map((item:any,index:number)=>({itemKey:item.itemKey,positionSeconds:index===0?180:0})),dailyUsage:[{studyDate:today,spentSeconds:120}]},
      carryoverCandidates:[{itemKey:items[0].itemKey,carryoverSinceDate:yesterday}]};
    await client.query(`INSERT INTO learning_plan_proposals(id,student_id,target_plan_id,expected_plan_id,expected_basis_json,input_json,status,created_at,expires_at)
      VALUES($1,$2,$3,$3,$4,$5,'pending',$6,$7)`,[pendingId,studentId,planId,pendingBasis,{studentId,expectedBasis:pendingBasis,
      kind:"rebalance",scope:{fromDate:today},reason:"이전 미완료 재배치",diff:{},candidate:pendingCandidate},created,new Date(created.getTime()+3600000)]);
    await client.query("COMMIT");
    return {schema,studentId,otherStudentId,newStudentId,sourceId,sourceVersionId,planId,planVersionId,progress,today,deadline,publicCourseId,publicLessonId,
      confirmed:{proposalId:confirmedId,expectedBasis:originalBasis},pending:{proposalId:pendingId,expectedBasis:pendingBasis},
      publicRegistration:{idempotencyKey:publicRegistrationKey,sourceId:publicRaw.sourceId,versionId:publicRaw.versionId,
        draft:{title:publicRaw.title,subjectCode:publicRaw.subjectCode,orderConfirmed:true,source:publicRaw.source,
          items:publicRaw.items.map(({itemId:_id,...item}:any)=>item)}},
      registration:{idempotencyKey:registrationKey,draft:{title:raw.title,subjectCode:raw.subjectCode,orderConfirmed:true,source:raw.source,
        items:raw.items.map(({itemId:_id,...item}:any)=>item)}}};
  } catch(error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

export async function applyMetadataTransitionHttpFixture(pool:Pool,schema:string) {
  assert.match(schema,/^metadata_http_[a-f0-9]{32}$/);
  const client=await pool.connect();
  try { await client.query("BEGIN");await client.query(`SET LOCAL search_path TO ${schema}`);
    const name="0012_metadata_transition.sql",sql=await migrationSql(name);
    assert.equal(await applyMigrationStep(client,name,sql),true);
    assert.equal(await applyMigrationStep(client,name,sql),false);
    const startPoints = "0013_learning_source_start_points.sql";
    assert.equal(await applyMigrationStep(client,startPoints,await migrationSql(startPoints)),true);
    const visibility = "0014_learning_source_visibility.sql";
    assert.equal(await applyMigrationStep(client,visibility,await migrationSql(visibility)),true);
    await client.query("COMMIT");
  } catch(error) { await client.query("ROLLBACK");throw error; }
  finally { client.release(); }
}
