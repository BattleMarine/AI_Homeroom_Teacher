import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { openLearningPlanTestPool } from "./helpers/learning-plan-http-harness.js";

test("기존 계획·진도·피드백이 있는 0009에서 0010 이행", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const pool = await openLearningPlanTestPool();
  const schema = `lp_migration_${randomUUID().replaceAll("-", "")}`;
  assert.match(schema, /^lp_migration_[a-f0-9]{32}$/);
  const client = await pool.connect();
  let created = false;
  try {
    await client.query(`CREATE SCHEMA ${schema}`); created = true;
    await client.query(`SET search_path TO ${schema}`);
    for (const file of ["0000_initial_schema.sql", "0001_student_curricula.sql", "0002_curriculum_read_model.sql",
      "0003_subject_enrollment_proposals.sql", "0007_learning_plans.sql", "0008_learning_plan_segments_and_progress.sql", "0009_learning_sources.sql"]) {
      await client.query(await readFile(new URL(`../src/db/migrations/${file}`, import.meta.url), "utf8"));
    }
    await client.query(`INSERT INTO courses(id,provider_id,provider_name,instructor_id,instructor_name,title,primary_subject,included_subjects,
      curriculum_year,lesson_count,orientation_count,content_lesson_count,total_duration_seconds,source_url,status,created_at,updated_at)
      SELECT id,provider_id,provider_name,instructor_id,instructor_name,title,primary_subject,included_subjects,
      curriculum_year,lesson_count,orientation_count,content_lesson_count,total_duration_seconds,NULL,status,created_at,updated_at FROM public.courses`);
    await client.query(`INSERT INTO lessons(id,course_id,sequence,lecture_number,title,lesson_type,subject_areas,unit_names,duration_display,
      duration_seconds,source_url,playback_target_id,created_at,updated_at)
      SELECT id,course_id,sequence,lecture_number,title,lesson_type,subject_areas,unit_names,duration_display,
      duration_seconds,NULL,NULL,created_at,updated_at FROM public.lessons`);
    const lessons = (await client.query<{id:string;duration_seconds:number}>("SELECT id,duration_seconds FROM lessons WHERE lesson_type='lecture' AND duration_seconds>300 ORDER BY id LIMIT 2")).rows;
    assert.equal(lessons.length,2);
    const owner=`migration-owner-${randomUUID()}`, other=`migration-other-${randomUUID()}`, plan=randomUUID(),version=randomUUID();
    const keys=[randomUUID(),randomUUID()];
    for(const id of [owner,other]) await client.query("INSERT INTO students(id,status,created_at,updated_at) VALUES($1,'active',now(),now())",[id]);
    await client.query("INSERT INTO learning_plans(id,student_id,plan_revision,completion_revision,created_at,updated_at) VALUES($1,$2,1,3,now(),now())",[plan,owner]);
    const items=lessons.map((lesson,i)=>({itemKey:keys[i],lessonId:lesson.id,durationSeconds:lesson.duration_seconds}));
    const candidate={items,assignments:[{itemKey:keys[0],startOffsetSeconds:0,endOffsetSeconds:300}],conditions:{source:"기존 계획"}};
    await client.query(`INSERT INTO learning_plan_versions(id,plan_id,version_number,kind,scope_json,reason,diff_json,candidate_json,catalog_hash,created_at)
      VALUES($1,$2,1,'create','{}','이행 검증','{}',$3,$4,now())`,[version,plan,JSON.stringify(candidate),"a".repeat(64)]);
    await client.query("UPDATE learning_plans SET current_version_id=$2 WHERE id=$1",[plan,version]);
    for(let i=0;i<2;i++) await client.query(`INSERT INTO learning_plan_items(plan_id,item_key,lesson_id,subject_code,item_snapshot_json,position_seconds,carryover_since_date)
      VALUES($1,$2,$3,'국어',$4,$5,'2025-01-02')`,[plan,keys[i],lessons[i].id,JSON.stringify(items[i]),i===0?300:lessons[i].duration_seconds]);
    await client.query(`INSERT INTO learning_plan_assignments(plan_id,version_id,item_key,scheduled_date,item_order,duration_seconds,segment_key,start_offset_seconds,end_offset_seconds)
      VALUES($1,$2,$3,'2025-01-02',0,300,$4,0,300)`,[plan,version,keys[0],randomUUID()]);
    await client.query("INSERT INTO learning_plan_completions(plan_id,item_key,payload_json,completed_at,completion_revision) VALUES($1,$2,NULL,'2025-01-03T00:00:00Z',2)",[plan,keys[1]]);
    await client.query("INSERT INTO learning_plan_feedbacks(plan_id,item_key,payload_json,submitted_at,feedback_revision) VALUES($1,$2,$3,'2025-01-04T00:00:00Z',3)",[plan,keys[1],JSON.stringify({understandingLevel:4})]);
    await client.query("INSERT INTO learning_plan_completion_keys(plan_id,idempotency_key,item_key) VALUES($1,'feedback-key',$2)",[plan,keys[1]]);
    await client.query(`INSERT INTO learning_plan_progress_events(id,plan_id,item_key,idempotency_key,position_seconds,spent_seconds,study_date,created_at,execution_revision,request_json,result_json)
      VALUES($1,$2,$3,'progress-key',300,420,'2025-01-02',now(),1,$4,$5)`,[randomUUID(),plan,keys[0],JSON.stringify({positionSeconds:300}),JSON.stringify({replayed:false})]);
    const tables=["courses","lessons","students","learning_plans","learning_plan_versions","learning_plan_items","learning_plan_assignments","learning_plan_completions","learning_plan_completion_keys","learning_plan_feedbacks","learning_plan_progress_events"];
    async function snapshot(after: boolean) {
      const result: Record<string,string[]>={};
      for(const table of tables){
        const expression=after && table === "learning_plan_items" ? "to_jsonb(t)-'source_owner_student_id'-'source_id'-'source_version_id'-'source_item_id'" : "to_jsonb(t)";
        result[table]=(await client.query(`SELECT (${expression})::text AS row FROM ${table} t ORDER BY (${expression})::text COLLATE "C"`)).rows.map(r=>r.row);
      }
      return result;
    }
    const before=await snapshot(false);
    const nullableBefore=await client.query("SELECT is_nullable FROM information_schema.columns WHERE table_schema=$1 AND table_name='learning_plan_items' AND column_name='lesson_id'",[schema]);
    assert.equal(nullableBefore.rows[0].is_nullable,"NO");
    await client.query("BEGIN");
    try { await client.query(await readFile(new URL("../src/db/migrations/0010_learning_plan_source_references.sql",import.meta.url),"utf8")); await client.query("COMMIT"); }
    catch(e){await client.query("ROLLBACK");throw e;}
    assert.deepEqual(await snapshot(true),before);
    const nullableAfter=await client.query("SELECT is_nullable FROM information_schema.columns WHERE table_schema=$1 AND table_name='learning_plan_items' AND column_name='lesson_id'",[schema]);
    assert.equal(nullableAfter.rows[0].is_nullable,"YES");
    const existing=(await client.query("SELECT lesson_id,source_owner_student_id,source_id,source_version_id,source_item_id FROM learning_plan_items WHERE plan_id=$1",[plan])).rows;
    assert.equal(existing.length,2); assert.ok(existing.every(r=>r.lesson_id && r.source_owner_student_id===null && r.source_id===null && r.source_version_id===null && r.source_item_id===null));
    await assert.rejects(client.query("UPDATE learning_plan_items SET lesson_id=NULL WHERE plan_id=$1 AND item_key=$2",[plan,keys[0]]),{code:"23514"});
    await assert.rejects(client.query("UPDATE learning_plan_items SET source_id=$3 WHERE plan_id=$1 AND item_key=$2",[plan,keys[0],randomUUID()]),{code:"23514"});
    const sourceId=randomUUID(),sourceVersion=randomUUID(),sourceItem=randomUUID();
    await client.query("INSERT INTO learning_sources(id,owner_student_id,created_at) VALUES($1,$2,now())",[sourceId,other]);
    await client.query("INSERT INTO learning_source_versions(id,source_id,version_number,title,subject_code,source_json,content_hash,created_at) VALUES($1,$2,1,'목록','국어','{}',$3,now())",[sourceVersion,sourceId,"b".repeat(64)]);
    await client.query("INSERT INTO learning_source_items(id,version_id,title,sequence,duration_seconds,source_json) VALUES($1,$2,'항목',1,100,'{}')",[sourceItem,sourceVersion]);
    await assert.rejects(client.query(`UPDATE learning_plan_items SET lesson_id=NULL,source_owner_student_id=$3,source_id=$4,source_version_id=$5,source_item_id=$6 WHERE plan_id=$1 AND item_key=$2`,[plan,keys[0],other,sourceId,sourceVersion,sourceItem]),{code:"23503"});
    await assert.rejects(client.query("UPDATE learning_plan_items SET lesson_id=$3 WHERE plan_id=$1 AND item_key=$2",[plan,keys[0],`missing-${randomUUID()}`]),{code:"23503"});
    assert.deepEqual(await snapshot(true).then(s=>Object.fromEntries(Object.entries(s).filter(([k])=>tables.includes(k)))),before);
  } finally {
    try { await client.query("RESET search_path"); if(created) await client.query(`DROP SCHEMA ${schema} CASCADE`); }
    finally { client.release(); await pool.end(); }
  }
});
