import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { openLearningPlanTestPool } from "./helpers/learning-plan-http-harness.js";
import { readLearningPlanStateAudit } from "./helpers/learning-plan-state-audit.js";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { createLearningSourceCandidates } from "../src/learning-source/learning-source.candidates.js";
import { createFileCourseCatalogRepository } from "../src/course-catalog/course-catalog.file-repository.js";
import { createPostgresLearningSourceRepository } from "../src/learning-source/learning-source.postgres-repository.js";
import { createPostgresLearningPlanRepository } from "../src/learning-plan/learning-plan.postgres-repository.js";
import { createLearningPlanService } from "../src/learning-plan/learning-plan.service.js";
import { LearningPlanRepositoryError } from "../src/learning-plan/learning-plan.repository.js";
import { learningSourceRegistrationRequestFingerprint } from "../src/learning-source/learning-source.registration-request.js";

test("개인 원본 계획의 저장·격리·진도", { skip: !process.env.TEST_DATABASE_URL }, async (suite) => {
  const pool = await openLearningPlanTestPool();
  const student = `source-plan-test-${randomUUID()}`, other = `source-plan-test-${randomUUID()}`;
  const name = `test_source_plan_${randomUUID().replaceAll("-", "")}`;
  const repo = createPostgresLearningPlanRepository(pool), sources = createPostgresLearningSourceRepository(pool);
  const service = createLearningPlanService(repo, () => new Date("2040-01-01T00:00:00Z"), "sources-v1");
  const draft = normalizeLearningSourceDraft({ title: "개인 목록", subjectCode: "국어", orderConfirmed: true, source: { providerId: "ajou-moca" },
    items: [{ title: "첫 강의", sequence: 1, durationSeconds: 3600 }, { title: "둘째 강의", sequence: 2, durationSeconds: 1800 }] });
  if (draft.kind !== "valid") throw new Error("목록 검증 실패");
  try {
    for (const id of [student,other]) await pool.query("INSERT INTO students(id,status,created_at,updated_at) VALUES($1,'active',now(),now())", [id]);
    const access = { sourceUrl: "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S20260000004" };
    const registration = { studentId: student, draft: draft.draft, contentHash: draft.contentHash, idempotencyKey: "source", access,
      requestFingerprint: learningSourceRegistrationRequestFingerprint({ studentId: student, draft: draft.draft, access }) };
    const source = (await sources.register(registration)).source;
    const selections = [{ kind: "user" as const, sourceId: source.sourceId, versionId: source.versionId }];
    let confirmed: Awaited<ReturnType<typeof repo.confirmProposal>>;
    await suite.test("타 학생 원본 차단과 확인 전 불변·동시 재확정", async () => {
      await assert.rejects(repo.readBasis({ studentId: other, selections: [], sourceSelections: selections }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "NOT_FOUND");
      const before = await readLearningPlanStateAudit(pool, student);
      const result = await service.create({ studentId: student, selections: [], sourceSelections: selections, startDate: "2040-01-01", deadlineDate: "2040-01-10", availableSecondsPerDay: 3600 });
      if (result.kind !== "proposed") throw new Error("제안 없음");
      assert.deepEqual(await readLearningPlanStateAudit(pool, student), before);
      const tampered = structuredClone(result.candidate);
      tampered.sourceSnapshots![0].items[0].durationSeconds += 1;
      await assert.rejects(repo.saveProposal({ studentId: student, expectedBasis: result.proposal.expectedBasis, kind: "create", scope: {}, reason: "후보 변조 검사", diff: {}, candidate: tampered }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "INVALID_CANDIDATE");
      await assert.rejects(repo.confirmProposal({ studentId: student, proposalId: result.proposal.proposalId, expectedBasis: result.proposal.expectedBasis, expectedFormat: "legacy" }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "INVALID_CANDIDATE");
      await assert.rejects(repo.confirmProposal({ studentId: other, proposalId: result.proposal.proposalId, expectedBasis: result.proposal.expectedBasis }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "NOT_FOUND");
      const outcomes = await Promise.all(Array.from({ length: 3 }, () => repo.confirmProposal({ studentId: student, proposalId: result.proposal.proposalId, expectedBasis: result.proposal.expectedBasis })));
      assert.equal(outcomes.filter(x => !x.replayed).length,1); confirmed = outcomes[0];
      assert.ok(outcomes.every(x => x.version.versionId === confirmed.version.versionId));
      await assert.rejects(repo.confirmProposal({ studentId: student, proposalId: result.proposal.proposalId, expectedBasis: result.proposal.expectedBasis, expectedFormat: "legacy" }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "INVALID_CANDIDATE");
      assert.equal((await repo.confirmProposal({ studentId: student, proposalId: result.proposal.proposalId, expectedBasis: result.proposal.expectedBasis, expectedFormat: "sources-v1" })).replayed,true);
      const rows = await pool.query("SELECT lesson_id,source_owner_student_id,source_id,source_version_id,source_item_id FROM learning_plan_items WHERE plan_id=$1 ORDER BY source_item_id", [confirmed.planId]);
      assert.equal(rows.rowCount,2); assert.ok(rows.rows.every(row => row.lesson_id === null && row.source_owner_student_id === student && row.source_id === source.sourceId && row.source_version_id === source.versionId));
      await assert.rejects(pool.query("UPDATE learning_plan_items SET source_owner_student_id=$2 WHERE plan_id=$1", [confirmed.planId,other]), { code: "23503" });
      await assert.rejects(pool.query("UPDATE learning_plan_items SET source_item_id=NULL WHERE plan_id=$1", [confirmed.planId]), { code: "23514" });
    });
    await suite.test("부분 진도 재시도와 오래된 제안 차단", async () => {
      const current = await repo.readBasis({ studentId: student, planId: confirmed.planId, selections: [], sourceSelections: selections });
      const proposal = await service.rebalance({ studentId: student, planId: confirmed.planId, expectedBasis: current.basis, fromDate: "2040-01-01" });
      if (proposal.kind !== "proposed") throw new Error("제안 없음");
      const event = { studentId: student, planId: confirmed.planId, itemKey: confirmed.version.candidate.items[0].itemKey, idempotencyKey: "progress", positionSeconds: 300, spentSeconds: 420 };
      await repo.recordProgress(event); const audit = await readLearningPlanStateAudit(pool, student);
      assert.equal((await repo.recordProgress(event)).replayed,true); assert.deepEqual(await readLearningPlanStateAudit(pool, student),audit);
      await assert.rejects(repo.confirmProposal({ studentId: student, proposalId: proposal.proposal.proposalId, expectedBasis: proposal.proposal.expectedBasis }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "BASIS_CONFLICT");
    });
    await suite.test("원본 변경은 확정 차단, 저장 실패는 전체 롤백 후 복구", async () => {
      const basis = await repo.readBasis({ studentId: student, planId: confirmed.planId, selections: [], sourceSelections: selections });
      const proposal = await service.rebalance({ studentId: student, planId: confirmed.planId, expectedBasis: basis.basis, fromDate: "2040-01-01" });
      if (proposal.kind !== "proposed") throw new Error("제안 없음");
      try {
        await pool.query("UPDATE learning_source_items SET duration_seconds=duration_seconds+1 WHERE id=$1", [source.items[0].itemId]);
        await assert.rejects(repo.confirmProposal({ studentId: student, proposalId: proposal.proposal.proposalId, expectedBasis: proposal.proposal.expectedBasis }), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "CATALOG_CONFLICT");
      } finally { await pool.query("UPDATE learning_source_items SET duration_seconds=$2 WHERE id=$1", [source.items[0].itemId,source.items[0].durationSeconds]); }
      const before = await readLearningPlanStateAudit(pool, student);
      await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.plan_id='${confirmed.planId}' THEN RAISE EXCEPTION '검사 실패'; END IF; RETURN NEW; END $$`);
      try {
        await pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON learning_plan_assignments FOR EACH ROW EXECUTE FUNCTION ${name}()`);
        await assert.rejects(repo.confirmProposal({ studentId: student, proposalId: proposal.proposal.proposalId, expectedBasis: proposal.proposal.expectedBasis }));
        assert.deepEqual(await readLearningPlanStateAudit(pool, student), before);
      } finally { await pool.query(`DROP TRIGGER IF EXISTS ${name} ON learning_plan_assignments`); await pool.query(`DROP FUNCTION IF EXISTS ${name}()`); }
      const result = await repo.confirmProposal({ studentId: student, proposalId: proposal.proposal.proposalId, expectedBasis: proposal.proposal.expectedBasis });
      assert.equal(result.basis.planRevision,2);
      assert.equal((await repo.readPlan({ studentId: student }))?.progress.find(x => x.itemKey === confirmed.version.candidate.items[0].itemKey)?.positionSeconds,300);
    });
    await suite.test("실제 완료와 첫 피드백은 재시도에 중복 기록되지 않는다", async () => {
      const item = confirmed.version.candidate.items[1];
      const event = { studentId: student, planId: confirmed.planId, itemKey: item.itemKey, idempotencyKey: "finish", positionSeconds: item.durationSeconds, spentSeconds: 1800 };
      const finished = await repo.recordProgress(event); assert.ok(finished.completion);
      const feedback = { studentId: student, planId: confirmed.planId, itemKey: item.itemKey, idempotencyKey: "feedback", payload: { understandingLevel: 3 } };
      assert.equal((await repo.recordCompletion(feedback)).replayed, false);
      const before = await readLearningPlanStateAudit(pool, student);
      assert.equal((await repo.recordCompletion(feedback)).replayed, true);
      assert.equal((await repo.recordProgress(event)).replayed, true);
      assert.deepEqual(await readLearningPlanStateAudit(pool, student), before);
    });
    await suite.test("동명 A만 숨겨도 B 검색·A 확정 이력과 진도·조건 변경 확정이 유지된다", async () => {
      const bDraft = normalizeLearningSourceDraft({ title: source.title, subjectCode: source.subjectCode, orderConfirmed: true,
        items: [{ title: "동명 목록의 별도 강의", sequence: 1, durationSeconds: 2700 }] });
      if (bDraft.kind !== "valid") throw new Error("동명 목록 준비 실패");
      const b = (await sources.register({ studentId: student, draft: bDraft.draft, contentHash: bDraft.contentHash, idempotencyKey: "same-name",
        requestFingerprint: learningSourceRegistrationRequestFingerprint({ studentId: student, draft: bDraft.draft }) })).source;
      const bSelection = { kind: "user" as const, sourceId: b.sourceId, versionId: b.versionId };
      assert.notEqual(source.sourceId, b.sourceId);
      const candidates = createLearningSourceCandidates(createFileCourseCatalogRepository(), sources);
      const matching = async () => (await candidates.query(student, { query: source.title })).filter(row => row.selection.kind === "user").map(row => row.selection);
      assert.deepEqual(new Set(await matching().then(rows => rows.map(row => JSON.stringify(row)))), new Set(selections.concat(bSelection).map(row => JSON.stringify(row))));
      const before = await readLearningPlanStateAudit(pool, student);
      const current = await service.read({ studentId: student });
      const activeLink = await sources.readAccess!({ studentId: student, sourceId: source.sourceId, versionId: source.versionId });
      const versionRows = () => pool.query(`SELECT v.id version_id,v.content_hash,i.id item_id,i.sequence,i.duration_seconds
        FROM learning_source_versions v JOIN learning_source_items i ON i.version_id=v.id WHERE v.source_id=$1 ORDER BY i.sequence`, [source.sourceId]);
      const originalRows = (await versionRows()).rows;
      assert.equal(await sources.hideOwned!({ studentId: other, sourceId: source.sourceId }), false);
      assert.deepEqual(await sources.getOwnedVersion({ studentId: student, sourceId: source.sourceId, versionId: source.versionId }), source);
      const app = buildApp({ learningSourceRepository: sources, learningPlanRepository: repo, learningPlanStudentDirectory: {
        async listStudentTargets() { return []; }, async assertStudentExists(id) { assert.equal(id, student); },
      } });
      try {
        const bound = await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId: student } });
        assert.equal(bound.statusCode, 200);
        const bindingToken = bound.json().bindingToken;
        const hideResult = await app.inject({ method: "POST", url: `/api/learning-sources/${source.sourceId}/hide`, payload: { bindingToken } });
        assert.equal(hideResult.statusCode, 200);
        assert.deepEqual(hideResult.json(), { hidden: true });
        const list = await app.inject({ method: "POST", url: "/api/learning-sources/query", payload: { bindingToken } });
        assert.equal(list.statusCode, 200);
        assert.deepEqual(list.json().sources.map((row: { sourceId: string }) => row.sourceId), [b.sourceId]);
        const search = await app.inject({ method: "POST", url: "/api/learning-sources/candidates/query", payload: { bindingToken, query: source.title } });
        assert.equal(search.statusCode, 200);
        assert.deepEqual(search.json().candidates.filter((row: { selection: { kind: string } }) => row.selection.kind === "user")
          .map((row: { selection: typeof bSelection }) => row.selection), [bSelection]);
      } finally { await app.close(); }
      const hiddenAt = async () => (await pool.query("SELECT hidden_at::text stamp FROM learning_sources WHERE id=$1", [source.sourceId])).rows[0].stamp;
      const stamp = await hiddenAt();
      assert.ok(stamp);
      assert.equal(await sources.hideOwned!({ studentId: student, sourceId: source.sourceId }), true);
      assert.equal(await hiddenAt(), stamp);
      assert.deepEqual(await sources.listOwned({ studentId: student }), [b]);
      assert.deepEqual(await matching(), [bSelection]);
      await assert.rejects(candidates.get(student, selections[0]), (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "NOT_FOUND");
      assert.deepEqual(await sources.register(registration), { source, replayed: true });
      assert.deepEqual(await sources.listOwned({ studentId: student }), [b]);
      assert.equal(await hiddenAt(), stamp);
      assert.deepEqual(await sources.readAccess!({ studentId: student, sourceId: source.sourceId, versionId: source.versionId }), activeLink);
      assert.deepEqual(await readLearningPlanStateAudit(pool, student), before);
      assert.deepEqual((await versionRows()).rows, originalRows);

      const proposal = await service.rebalance({ studentId: student, planId: current.plan.planId, expectedBasis: current.basis,
        sourceSelections: [...selections, bSelection], fromDate: "2040-01-01", deadlineDate: "2040-02-10", availableSecondsPerDay: 1800 });
      if (proposal.kind !== "proposed") throw new Error("숨김 원본 재편성 제안을 만들지 못했습니다.");
      assert.deepEqual(await readLearningPlanStateAudit(pool, student), before);
      await service.confirm({ studentId: student, proposalId: proposal.proposal.proposalId, expectedBasis: proposal.proposal.expectedBasis });
      const after = await service.read({ studentId: student });
      assert.equal(after.version.candidate.conditions.deadlineDate, "2040-02-10");
      assert.equal(after.version.candidate.conditions.availableSecondsPerDay, 1800);
      assert.deepEqual(after.version.candidate.sourceSnapshots?.find(item => item.sourceId === source.sourceId), source);
      assert.ok(after.version.candidate.sourceSnapshots?.some(item => item.sourceId === b.sourceId && item.versionId === b.versionId));
      assert.deepEqual(after.progress.filter(row => current.progress.some(item => item.itemKey === row.itemKey)), current.progress);
      assert.deepEqual(after.dailyUsage, current.dailyUsage);
      assert.deepEqual(after.completions, current.completions);
      assert.deepEqual((await repo.readPlan({ studentId: student, versionId: current.version.versionId }))?.version, current.version);
      assert.deepEqual((await versionRows()).rows, originalRows);
      assert.deepEqual(await matching(), [bSelection]);
    });
    await suite.test("숨김 경합이 신규 제안 확정을 차단하고 신규 생성과 추가도 막는다", async () => {
      const add = async (studentId: string, idempotencyKey: string, value = draft) => (await sources.register({ studentId, draft: value.draft, contentHash: value.contentHash, idempotencyKey,
        requestFingerprint: learningSourceRegistrationRequestFingerprint({ studentId, draft: value.draft }) })).source;
      const otherSource = await add(other, "pending-create");
      const otherSelections = [{ kind: "user" as const, sourceId: otherSource.sourceId, versionId: otherSource.versionId }];
      const createInput = { studentId: other, selections: [], sourceSelections: otherSelections, startDate: "2040-01-01", deadlineDate: "2040-01-10", availableSecondsPerDay: 3600 };
      const creating = await service.create(createInput);
      if (creating.kind !== "proposed") throw new Error("최초 제안 없음");
      const hidden = (e: unknown) => e instanceof LearningPlanRepositoryError && e.code === "SOURCE_HIDDEN";
      assert.equal(await sources.hideOwned!({ studentId: other, sourceId: otherSource.sourceId }), true);
      await assert.rejects(service.confirm({ studentId: other, proposalId: creating.proposal.proposalId, expectedBasis: creating.proposal.expectedBasis }), hidden);
      assert.equal(await repo.readPlan({ studentId: other }), undefined);
      await assert.rejects(service.create(createInput), hidden);

      const extraDraft = normalizeLearningSourceDraft({ ...draft.draft, items: draft.draft.items.slice(0, 1) });
      if (extraDraft.kind !== "valid") throw new Error("신규 추가 전용 목록이 유효하지 않습니다.");
      const extra = await add(student, "pending-add", extraDraft);
      const current = await service.read({ studentId: student });
      const addingInput = { studentId: student, planId: current.plan.planId, expectedBasis: current.basis,
        sourceSelections: [...selections, { kind: "user" as const, sourceId: extra.sourceId, versionId: extra.versionId }], fromDate: "2040-01-01" };
      const adding = await service.rebalance(addingInput);
      if (adding.kind !== "proposed") throw new Error("추가 제안 없음");
      assert.equal(await sources.hideOwned!({ studentId: student, sourceId: extra.sourceId }), true);
      const before = await readLearningPlanStateAudit(pool, student);
      await assert.rejects(service.confirm({ studentId: student, proposalId: adding.proposal.proposalId, expectedBasis: adding.proposal.expectedBasis }), hidden);
      await assert.rejects(service.rebalance(addingInput), hidden);
      assert.deepEqual(await readLearningPlanStateAudit(pool, student), before);
    });
    await suite.test("등록 검토의 같은 구성만 명시 복원하고 정확한 버전·계획과 수강 이력을 보존한다", async () => {
      const changed = normalizeLearningSourceDraft({ ...draft.draft, title: "다른 제목", items: draft.draft.items.map((item, index) => ({ ...item,
        ...(index === 0 ? { startPoint: { mode: "resume", positionSeconds: 20 } } : {}) })) });
      if (changed.kind !== "valid") throw new Error("같은 구성 검증용 목록이 유효하지 않습니다.");
      const before = await readLearningPlanStateAudit(pool, student);
      assert.equal(await sources.restoreDuplicate!({ studentId: other, draft: changed.draft, contentHash: changed.contentHash,
        sourceId: source.sourceId, versionId: source.versionId }), false);
      const app = buildApp({ learningSourceRepository: sources, learningPlanRepository: repo, learningPlanStudentDirectory: {
        async listStudentTargets() { return []; }, async assertStudentExists(id) { assert.ok(id === student || id === other); },
      } });
      try {
        const bind = async (studentId: string) => {
          const result = await app.inject({ method: "POST", url: "/api/llm-chat/bind", payload: { studentId } });
          assert.equal(result.statusCode, 200); return result.json().bindingToken;
        };
        const bindingToken = await bind(student), foreignBinding = await bind(other);
        const request = (url: string, payload: Record<string, unknown> = {}) => app.inject({ method: "POST", url, payload: { bindingToken, ...payload } });
        const lookup = `/api/learning-sources/${source.sourceId}/versions/${source.versionId}/query`;
        const list = () => request("/api/learning-sources/query");
        const review = () => request("/api/learning-source-reviews", { draft: changed.draft, metadataOnly: true });
        const restore = (payload: Record<string, unknown>) => request("/api/learning-source-reviews/restore", payload);
        assert.equal((await request(lookup)).statusCode, 404);
        const originalList = (await list()).json().sources;
        assert.ok(!originalList.some((row: { sourceId: string }) => row.sourceId === source.sourceId));
        const first = await review(); assert.equal(first.statusCode, 200);
        const reviewed = first.json();
        assert.deepEqual(reviewed.duplicates.matches, [{ sourceId: source.sourceId, versionId: source.versionId, title: source.title,
          matchedBy: { course: false, items: [], sameComposition: true }, hidden: true, startPointsDiffer: true }]);
        const pending = { sourceId: source.sourceId, versionId: source.versionId, draft: reviewed.draft, reviewToken: reviewed.reviewToken };
        assert.equal((await restore({ ...pending, bindingToken: foreignBinding })).statusCode, 409);
        assert.equal((await restore({ ...pending, versionId: randomUUID() })).statusCode, 404);
        const registrationDraft = { draft: reviewed.draft, reviewToken: reviewed.reviewToken, metadataOnly: true, idempotencyKey: "chosen-separate" };
        const unconfirmed = await request("/api/learning-sources", registrationDraft);
        assert.equal(unconfirmed.statusCode, 409);
        assert.deepEqual(unconfirmed.json().duplicates, reviewed.duplicates);
        assert.deepEqual((await list()).json().sources, originalList);
        for (let repetition = 0; repetition < 2; repetition++) {
          const restored = await restore(pending); assert.equal(restored.statusCode, 200); assert.deepEqual(restored.json(), { restored: true });
        }
        const detail = await request(lookup);
        assert.equal(detail.statusCode, 200);
        assert.deepEqual(detail.json().source, source);
        assert.ok((await list()).json().sources.some((row: { sourceId: string }) => row.sourceId === source.sourceId));
        assert.deepEqual(await readLearningPlanStateAudit(pool, student), before);

        const staleConfirmation = await request("/api/learning-sources", { ...registrationDraft, duplicateConfirmation: reviewed.duplicates.confirmation });
        assert.equal(staleConfirmation.statusCode, 409);
        const activeReview = await review(); assert.equal(activeReview.statusCode, 200);
        const active = activeReview.json();
        assert.equal(active.duplicates.matches[0].hidden, undefined);
        assert.equal(active.duplicates.matches[0].startPointsDiffer, true);
        const selected = await request("/api/learning-sources", { ...registrationDraft, reviewToken: active.reviewToken,
          duplicateConfirmation: active.duplicates.confirmation });
        assert.equal(selected.statusCode, 201);
        const saved = selected.json().source;
        assert.notEqual(saved.sourceId, source.sourceId);
        assert.deepEqual(saved.items[0].startPoint, { mode: "resume", positionSeconds: 20 });
        assert.deepEqual((await request(lookup)).json().source, source);
        assert.deepEqual(await readLearningPlanStateAudit(pool, student), before);
      } finally { await app.close(); }
    });
  } finally {
    const c=await pool.connect();
    try {
      await c.query("BEGIN"); const ids=(await c.query("SELECT id FROM learning_plans WHERE student_id=ANY($1::varchar[])",[[student,other]])).rows.map(r=>r.id);
      await c.query("DELETE FROM learning_plan_proposals WHERE student_id=ANY($1::varchar[])",[[student,other]]);
      await c.query("UPDATE learning_plans SET current_version_id=NULL WHERE id=ANY($1::varchar[])",[ids]);
      for(const table of ["learning_plan_progress_events","learning_plan_completion_keys","learning_plan_feedbacks","learning_plan_completions","learning_plan_assignments","learning_plan_items","learning_plan_versions"]) await c.query(`DELETE FROM ${table} WHERE plan_id=ANY($1::varchar[])`,[ids]);
      await c.query("DELETE FROM learning_plans WHERE id=ANY($1::varchar[])",[ids]);
      await c.query("DELETE FROM learning_source_registration_keys WHERE owner_student_id=ANY($1::varchar[])",[[student,other]]);
      await c.query("DELETE FROM learning_source_access WHERE owner_student_id=ANY($1::varchar[])",[[student,other]]);
      await c.query("DELETE FROM learning_source_items WHERE version_id IN (SELECT v.id FROM learning_source_versions v JOIN learning_sources s ON s.id=v.source_id WHERE s.owner_student_id=ANY($1::varchar[]))",[[student,other]]);
      await c.query("DELETE FROM learning_source_versions WHERE source_id IN (SELECT id FROM learning_sources WHERE owner_student_id=ANY($1::varchar[]))",[[student,other]]);
      await c.query("DELETE FROM learning_sources WHERE owner_student_id=ANY($1::varchar[])",[[student,other]]);
      await c.query("DELETE FROM students WHERE id=ANY($1::varchar[])",[[student,other]]); await c.query("COMMIT");
    } catch(e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); await pool.end(); }
  }
});
