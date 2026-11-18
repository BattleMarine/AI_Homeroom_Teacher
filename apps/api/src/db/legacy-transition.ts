import type { PoolClient } from "pg";
import { inspectLegacyCatalogAccess, requireSafeLegacyCatalogAccess } from "./legacy-catalog-access-preflight.js";
import { inspectLegacySources } from "./legacy-source-preflight.js";
import { inspectLegacyPlanIntegrity } from "./legacy-plan-preflight.js";
import { canonicalLegacyJson } from "./legacy-plan-fingerprints.js";
import { legacyProjectedMetadataHash, projectLegacyCandidate, type LegacyAccessReferences } from "./legacy-plan-projection.js";
import { createCanonicalLearningSourceSnapshot, hashCanonicalLearningSourceDraft } from "../learning-source/learning-source.canonical.js";
import { learningPlanConfirmationRequestHash, readLearningPlanConfirmationReceipt } from "../learning-plan/learning-plan.confirmation-contract.js";
import { legacyLearningSourceRequestSchema } from "../learning-source/learning-source.registration-request.js";
import { classifyLegacyAddress } from "./legacy-address.js";
import type { LearningPlanBasis, LearningPlanCandidate } from "../learning-plan/learning-plan.repository.js";
import { canonicalCourseCatalogMetadata, type CourseCatalogMetadata } from "../course-catalog/course-catalog.metadata.js";
import { assertFreshDatabaseProof, type FreshDatabaseProof } from "./migration-bootstrap.js";

/** 호출자가 전용 DB의 명시적 트랜잭션과 0012 스키마를 준비한다. 실패하면 호출자가 전체 롤백해야 한다. */
export class LegacyTransitionError extends Error {
  constructor() { super("기존 학습 데이터의 안전한 전환 조건을 충족하지 못했습니다. 전체 트랜잭션을 취소합니다."); this.name = "LegacyTransitionError"; }
}

/** 통합 검증자가 별도 승인받은 실제 대상의 정확한 식별자다. 자동 CLI는 전달하지 않는다. */
export type LegacyTransitionTarget = { database: string; systemIdentifier: string };

/** 대상 값은 오류·로그에 복제하지 않는다. 무인수 경로는 기존 전용 테스트 DB 제한을 유지한다. */
export async function assertLegacyTransitionTarget(client: Pick<PoolClient, "query">, expectedTarget?: LegacyTransitionTarget): Promise<void> {
  try {
    if (expectedTarget !== undefined) {
      if (!expectedTarget || typeof expectedTarget.database !== "string" || !expectedTarget.database
        || typeof expectedTarget.systemIdentifier !== "string" || !/^\d{1,20}$/.test(expectedTarget.systemIdentifier)) throw new LegacyTransitionError();
      const row = (await client.query<{ name: string; system_identifier: string }>(
        "SELECT current_database() AS name,(SELECT system_identifier::text FROM pg_control_system()) AS system_identifier")).rows[0];
      if (!row || row.name !== expectedTarget.database || row.system_identifier !== expectedTarget.systemIdentifier) throw new LegacyTransitionError();
      return;
    }
    const target = (await client.query<{ name: string }>("SELECT current_database() AS name")).rows[0];
    const testUrl = process.env.TEST_DATABASE_URL;
    if (process.env.VERIFY_TOOLS_ALLOW_TEST_DATABASE !== "1" || !testUrl || !target
      || !/^test_learning_plan_[a-f0-9]{32}$/.test(target.name)
      || decodeURIComponent(new URL(testUrl).pathname.slice(1)) !== target.name) throw new LegacyTransitionError();
  } catch { throw new LegacyTransitionError(); }
}

type CatalogRow = { id: string; source_url: string | null };
type LessonRow = CatalogRow & { playback_target_id: string | null };
type SourceRow = { source_id: string; owner_student_id: string; version_id: string; title: string; subject_code: string;
  source_json: Record<string, string | null>; items: Array<{ itemId: string; title: string; sequence: number; durationSeconds: number; source: Record<string, string | null> }>;
  access_json: { sourceUrl: string | null; items: Array<{ itemId: string; url: string | null }> } | null };
type VersionRow = { id: string; plan_id: string; candidate_json: LearningPlanCandidate };
type ProposalRow = { id: string; student_id: string; target_plan_id: string; expected_basis_json: LearningPlanBasis;
  input_json: { studentId: string; expectedBasis: LearningPlanBasis; candidate: LearningPlanCandidate; kind: string; scope: unknown; reason: string; diff: unknown };
  status: "pending" | "confirmed" | "expired"; confirmed_version_id: string | null; expired: boolean;
  result_json: { basis: { planRevision: number; completionRevision: number } } | null };

function publicUrl(value: unknown): string | null {
  const address = classifyLegacyAddress(value);
  if (address.kind === "unknown") throw new LegacyTransitionError();
  return address.kind === "public" ? address.url : null;
}
function sourceIdentity(value: Record<string, string | null>) {
  return { providerId: value.providerId ?? null, providerName: value.providerName ?? null, externalId: value.externalId ?? null };
}
function mergeAddress(old: unknown, current: unknown, hasCurrent: boolean): string | null {
  const a = publicUrl(old), b = publicUrl(current);
  return hasCurrent ? b : a;
}

/** 0012 안에서만 호출한다. 실제 DB는 별도 승인을 받은 호출자가 정확한 대상을 명시해야 한다. */
export async function transitionLegacyData(client: PoolClient, expectedTarget?: LegacyTransitionTarget, freshProof?: FreshDatabaseProof): Promise<{ sources: number; versions: number; proposals: number }> {
  try {
    if (expectedTarget !== undefined && freshProof !== undefined) throw new LegacyTransitionError();
    if (freshProof !== undefined) await assertFreshDatabaseProof(client, freshProof, "after");
    else await assertLegacyTransitionTarget(client, expectedTarget);
    await client.query(`LOCK TABLE courses, lessons, learning_sources, learning_source_versions, learning_source_items,
      learning_source_access, learning_source_registration_keys, learning_plans, learning_plan_versions,
      learning_plan_items, learning_plan_assignments, learning_plan_proposals, learning_plan_completions,
      learning_plan_completion_keys, learning_plan_feedbacks, learning_plan_progress_events IN ACCESS EXCLUSIVE MODE`);
    requireSafeLegacyCatalogAccess(await inspectLegacyCatalogAccess(client));
    await inspectLegacySources(client);
    const keys = await client.query<{ request_hash: string; content_hash: string }>(`SELECT k.request_hash,v.content_hash
      FROM learning_source_registration_keys k JOIN learning_source_versions v ON v.id=k.version_id AND v.source_id=k.source_id`);
    if (keys.rows.some(key => !/^[a-f0-9]{64}$/.test(key.request_hash) || key.request_hash !== key.content_hash)) throw new LegacyTransitionError();
    const courses = (await client.query<CatalogRow>("SELECT id,source_url FROM courses")).rows;
    const lessons = (await client.query<LessonRow>("SELECT id,source_url,playback_target_id FROM lessons")).rows;
    const sources = (await client.query<SourceRow>(`SELECT s.id source_id,s.owner_student_id,v.id version_id,v.title,v.subject_code,v.source_json,
      a.access_json,COALESCE((SELECT jsonb_agg(jsonb_build_object('itemId',i.id,'title',i.title,'sequence',i.sequence,
        'durationSeconds',i.duration_seconds,'source',i.source_json) ORDER BY i.sequence) FROM learning_source_items i WHERE i.version_id=v.id),'[]'::jsonb) items
      FROM learning_sources s JOIN learning_source_versions v ON v.source_id=s.id LEFT JOIN learning_source_access a ON a.version_id=v.id`)).rows;
    const refs: LegacyAccessReferences = { courses: new Map(courses.map(x => [x.id, publicUrl(x.source_url)])),
      lessons: new Map(lessons.map(x => [x.id, publicUrl(x.source_url)])), sources: new Map(), sourceItems: new Map() };
    for (const source of sources) {
      const existing = source.access_json;
      if (existing && (Object.keys(existing).some(k => !["sourceUrl", "items"].includes(k)) || !Array.isArray(existing.items))) throw new LegacyTransitionError();
      const known = new Map<string, string | null>();
      for (const item of existing?.items ?? []) {
        if (!item || Object.keys(item).some(k => !["itemId", "url"].includes(k)) || known.has(item.itemId)
          || !source.items.some(original => original.itemId === item.itemId)) throw new LegacyTransitionError();
        known.set(item.itemId, publicUrl(item.url));
      }
      if (existing && (!Object.hasOwn(existing, "sourceUrl") || existing.items.length !== source.items.length)) throw new LegacyTransitionError();
      const root = mergeAddress(source.source_json.url, existing?.sourceUrl, !!existing);
      (refs.sources as Map<string, string | null>).set(source.version_id, root);
      for (const item of source.items) (refs.sourceItems as Map<string, string | null>).set(item.itemId, mergeAddress(item.source.url, known.get(item.itemId), !!existing));
    }
    await inspectLegacyPlanIntegrity(client, refs);
    const versions = (await client.query<VersionRow>("SELECT id,plan_id,candidate_json FROM learning_plan_versions")).rows;
    const proposals = (await client.query<ProposalRow>(`SELECT id,student_id,target_plan_id,expected_basis_json,input_json,status,
      confirmed_version_id,result_json,expires_at<=clock_timestamp() AS expired FROM learning_plan_proposals`)).rows;
    const projectedVersions = new Map<string, ReturnType<typeof projectLegacyCandidate>>();
    for (const version of versions) projectedVersions.set(version.id, projectLegacyCandidate(version.candidate_json, refs));
    const projectedProposals = new Map<string, ReturnType<typeof projectLegacyCandidate> | null>();
    for (const proposal of proposals) {
      try { projectedProposals.set(proposal.id, projectLegacyCandidate(proposal.input_json.candidate, refs)); }
      catch (error) { if (proposal.status === "confirmed") throw error; projectedProposals.set(proposal.id, null); }
    }
    const currentCatalogs = new Map((await client.query<{ id: string; catalog: CourseCatalogMetadata }>(`SELECT c.id,
      jsonb_build_object('course',jsonb_build_object('id',c.id,'provider',jsonb_build_object('id',c.provider_id,'name',c.provider_name),
        'instructor',jsonb_build_object('id',c.instructor_id,'name',c.instructor_name),'title',c.title,'primarySubject',c.primary_subject,
        'includedSubjects',c.included_subjects,'curriculumYear',c.curriculum_year,'lessonCount',c.lesson_count,
        'orientationCount',c.orientation_count,'contentLessonCount',c.content_lesson_count,'totalDurationSeconds',c.total_duration_seconds,'status',c.status),
        'lessons',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',l.id,'courseId',l.course_id,'sequence',l.sequence,
          'lectureNumber',l.lecture_number,'title',l.title,'lessonType',l.lesson_type,'subjectAreas',l.subject_areas,'unitNames',l.unit_names,
          'duration',jsonb_build_object('display',l.duration_display,'seconds',l.duration_seconds)) ORDER BY l.sequence)
          FROM lessons l WHERE l.course_id=c.id),'[]'::jsonb)) catalog FROM courses c`)).rows.map(row => [row.id, canonicalCourseCatalogMetadata(row.catalog)]));
    const currentSources = new Map(sources.map(source => [source.version_id, createCanonicalLearningSourceSnapshot({
      kind: "user", sourceId: source.source_id, versionId: source.version_id, versionNumber: 1, ownerStudentId: source.owner_student_id,
      visibility: "private", title: source.title, subjectCode: source.subject_code, source: sourceIdentity(source.source_json),
      items: source.items.map(item => ({ itemId: item.itemId, title: item.title, sequence: item.sequence,
        durationSeconds: item.durationSeconds, source: sourceIdentity(item.source) })) })]));
    const plans = new Map((await client.query<{ student_id: string; id: string; current_version_id: string | null; plan_revision: number; completion_revision: number }>(
      "SELECT student_id,id,current_version_id,plan_revision,completion_revision FROM learning_plans")).rows.map(plan => [plan.student_id, plan]));
    const planOwners = new Map([...plans.values()].map(plan => [plan.id, plan.student_id]));
    for (const version of versions) for (const source of projectedVersions.get(version.id)?.sourceSnapshots ?? []) {
      const current = currentSources.get(source.versionId);
      if (!current || current.sourceId !== source.sourceId || current.ownerStudentId !== planOwners.get(version.plan_id)) throw new LegacyTransitionError();
    }
    for (const proposal of proposals) for (const source of proposal.input_json.candidate.sourceSnapshots ?? []) {
      const current = currentSources.get(source.versionId);
      if (!current || current.sourceId !== source.sourceId || current.ownerStudentId !== proposal.student_id
        || source.ownerStudentId !== proposal.student_id) throw new LegacyTransitionError();
    }

    for (const course of courses) { const url = publicUrl(course.source_url); if (url) await client.query("INSERT INTO course_access(course_id,source_url) VALUES ($1,$2)", [course.id, url]); }
    for (const lesson of lessons) { const url = publicUrl(lesson.source_url); if (url) await client.query("INSERT INTO lesson_access(lesson_id,source_url) VALUES ($1,$2)", [lesson.id, url]); }
    for (const source of sources) {
      const draft = { title: source.title, subjectCode: source.subject_code, orderConfirmed: true as const,
        source: sourceIdentity(source.source_json), items: source.items.map(item => ({ title: item.title, sequence: item.sequence,
          durationSeconds: item.durationSeconds, source: sourceIdentity(item.source) })) };
      const access = { sourceUrl: refs.sources.get(source.version_id) ?? null,
        items: source.items.map(item => ({ itemId: item.itemId, url: refs.sourceItems.get(item.itemId) ?? null })) };
      if (source.access_json) await client.query("UPDATE learning_source_access SET access_json=$2 WHERE version_id=$1", [source.version_id, JSON.stringify(access)]);
      else if (access.sourceUrl || access.items.some(item => item.url)) await client.query(`INSERT INTO learning_source_access
        (owner_student_id,source_id,version_id,access_json,access_revision,updated_at) VALUES ($1,$2,$3,$4,1,clock_timestamp())`,
        [source.owner_student_id, source.source_id, source.version_id, JSON.stringify(access)]);
      await client.query("UPDATE learning_source_versions SET source_json=$2,content_hash=$3 WHERE id=$1",
        [source.version_id, JSON.stringify(draft.source), hashCanonicalLearningSourceDraft(draft)]);
      for (const item of source.items) await client.query("UPDATE learning_source_items SET source_json=$2 WHERE id=$1", [item.itemId, JSON.stringify(sourceIdentity(item.source))]);
    }
    await client.query("UPDATE learning_source_registration_keys SET request_schema=$1 WHERE request_schema IS NULL", [legacyLearningSourceRequestSchema]);
    for (const version of versions) {
      const candidate = projectedVersions.get(version.id)!;
      await client.query("UPDATE learning_plan_versions SET candidate_json=$2,catalog_hash=$3 WHERE id=$1",
        [version.id, JSON.stringify(candidate), legacyProjectedMetadataHash(candidate)]);
    }
    for (const proposal of proposals) {
      const candidate = projectedProposals.get(proposal.id) ?? null;
      const capability = proposal.input_json.candidate.format === "sources-v1" ? "sources-v1" : "legacy";
      const requestHash = learningPlanConfirmationRequestHash({ studentId: proposal.student_id, proposalId: proposal.id,
        capability, expectedBasis: proposal.expected_basis_json });
      const basis = { ...proposal.expected_basis_json, catalogHash: candidate ? legacyProjectedMetadataHash(candidate) : proposal.expected_basis_json.catalogHash };
      const { kind, scope, reason, diff } = proposal.input_json;
      let status = proposal.status, expirationReason: string | null = null;
      let input: unknown = candidate ? { kind, scope, reason, diff, candidate } : { kind, scope, reason, diff };
      let receipt: unknown = null;
      if (status === "confirmed") {
        const version = projectedVersions.get(proposal.confirmed_version_id ?? "");
        if (!version || !proposal.result_json) throw new LegacyTransitionError();
        input = { kind, scope, reason, diff };
        receipt = readLearningPlanConfirmationReceipt({ schema: "confirmation-receipt-v1", planRevision: proposal.result_json.basis.planRevision,
          completionRevision: proposal.result_json.basis.completionRevision, metadataHash: legacyProjectedMetadataHash(version) });
      } else if (status === "pending") {
        const plan = plans.get(proposal.student_id), expected = proposal.expected_basis_json;
        const basisMatches = (plan?.id ?? null) === expected.planId && (!plan || plan.id === proposal.target_plan_id) && (plan?.current_version_id ?? null) === expected.currentVersionId
          && (plan?.plan_revision ?? 0) === expected.planRevision && (plan?.completion_revision ?? 0) === expected.completionRevision;
        const catalogsMatch = !!candidate && candidate.catalogSnapshot.every(selection => {
          const live = currentCatalogs.get(selection.catalog.course.id);
          return live !== undefined && canonicalLegacyJson(live) === canonicalLegacyJson(selection.catalog);
        });
        const sourcesMatch = !!candidate && (candidate.sourceSnapshots ?? []).every(snapshot => {
          const live = currentSources.get(snapshot.versionId);
          return live !== undefined && live.ownerStudentId === proposal.student_id && canonicalLegacyJson(live) === canonicalLegacyJson(snapshot);
        });
        if (proposal.expired || !basisMatches || !catalogsMatch || !sourcesMatch) {
          status = "expired"; expirationReason = !candidate ? "legacy-invalid-reproposal-required" : proposal.expired ? "legacy-expired-reproposal-required" : "legacy-basis-changed-reproposal-required";
        }
      } else expirationReason = candidate ? "legacy-expired-reproposal-required" : "legacy-invalid-reproposal-required";
      if (canonicalLegacyJson(proposal.input_json.expectedBasis) !== canonicalLegacyJson(proposal.expected_basis_json)) throw new LegacyTransitionError();
      await client.query(`UPDATE learning_plan_proposals SET expected_basis_json=$2,input_json=$3,status=$4,result_json=$5,
        request_hash=$6,capability=$7,expiration_reason=$8 WHERE id=$1`,
        [proposal.id, JSON.stringify(basis), JSON.stringify(input), status, receipt ? JSON.stringify(receipt) : null, requestHash, capability, expirationReason]);
    }
    await client.query("ALTER TABLE courses DROP COLUMN source_url; ALTER TABLE lessons DROP COLUMN source_url, DROP COLUMN playback_target_id");
    return { sources: sources.length, versions: versions.length, proposals: proposals.length };
  } catch { throw new LegacyTransitionError(); }
}
