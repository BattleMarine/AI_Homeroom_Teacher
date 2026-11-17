import type { PoolClient } from "pg";
import { canonicalLegacyJson, legacyCatalogHash, legacyPlanSourceHash } from "./legacy-plan-fingerprints.js";
import { canonicalLearningPlanMetadataHash, type CanonicalLearningPlanCandidate } from "../learning-plan/learning-plan.canonical.js";
import { projectLegacyCandidate, type LegacyAccessReferences } from "./legacy-plan-projection.js";
import type { LearningPlanBasis, LearningPlanCandidate } from "../learning-plan/learning-plan.repository.js";
import type { LegacyUserLearningSource } from "./legacy-types.js";

/** 검증 실패 내용에 학생 식별자·기존 JSON을 싣지 않는다. */
export class LegacyPlanPreflightError extends Error {
  constructor() {
    super("기존 계획 또는 제안의 무결성 검증에 실패했습니다. 원본을 보존하고 전환을 중지합니다.");
    this.name = "LegacyPlanPreflightError";
  }
}

type VersionRow = { id: string; plan_id: string; candidate_json: LearningPlanCandidate; catalog_hash: string };
type AssignmentRow = { version_id: string; plan_id: string; item_key: string; date: string; item_order: number;
  duration_seconds: number; segment_key: string; start_offset_seconds: number; end_offset_seconds: number };
type ItemRow = { plan_id: string; item_key: string; lesson_id: string | null; subject_code: string;
  source_id: string | null; source_version_id: string | null; source_item_id: string | null };
type ProposalRow = { student_id: string; target_plan_id: string; expected_basis_json: LearningPlanBasis;
  input_json: { studentId: string; expectedBasis: LearningPlanBasis; candidate: LearningPlanCandidate;
    kind: string; scope: unknown; reason: string; diff: unknown };
  status: "pending" | "confirmed" | "expired"; confirmed_version_id: string | null;
  result_json: { planId: string; basis: LearningPlanBasis; version: { versionId: string; planId: string;
    candidate: LearningPlanCandidate; kind: string; scope: unknown; reason: string; diff: unknown } } | null;
  version_candidate: LearningPlanCandidate | null; version_hash: string | null; version_kind: string | null;
  version_scope: unknown; version_reason: string | null; version_diff: unknown; version_number: number | null };

function same(a: unknown, b: unknown): boolean {
  return canonicalLegacyJson(a) === canonicalLegacyJson(b);
}
function snapshotHash(candidate: LearningPlanCandidate): string {
  if (candidate.snapshotSchema === "metadata-v1") {
    const canonical = candidate as CanonicalLearningPlanCandidate;
    return canonicalLearningPlanMetadataHash(canonical.sourceSnapshots ?? [], canonical.catalogSnapshot);
  }
  if (candidate.format === "sources-v1") return legacyPlanSourceHash((candidate.sourceSnapshots ?? []) as unknown as LegacyUserLearningSource[], candidate.catalogSnapshot);
  return legacyCatalogHash(candidate.catalogSnapshot);
}

/** 기존 해시·중복 본문을 검증한다. 원본의 삭제·변환은 수행하지 않는다. */
export async function inspectLegacyPlanIntegrity(client: Pick<PoolClient, "query">, refs: LegacyAccessReferences = {
  courses: new Map(), lessons: new Map(), sources: new Map(), sourceItems: new Map(),
}): Promise<{ versions: number; proposals: number; confirmed: number }> {
  try {
    const versions = await client.query<VersionRow>("SELECT id,plan_id,candidate_json,catalog_hash FROM learning_plan_versions");
    const assignments = await client.query<AssignmentRow>(`SELECT version_id,plan_id,item_key,scheduled_date::text AS date,item_order,
      duration_seconds,segment_key,start_offset_seconds,end_offset_seconds FROM learning_plan_assignments`);
    const items = await client.query<ItemRow>(`SELECT plan_id,item_key,lesson_id,subject_code,source_id,source_version_id,source_item_id
      FROM learning_plan_items`);
    const proposals = await client.query<ProposalRow>(`SELECT p.student_id, p.target_plan_id, p.expected_basis_json, p.input_json,
      p.status, p.confirmed_version_id, p.result_json, v.candidate_json AS version_candidate, v.catalog_hash AS version_hash,
      v.kind AS version_kind, v.scope_json AS version_scope, v.reason AS version_reason, v.diff_json AS version_diff, v.version_number
      FROM learning_plan_proposals p LEFT JOIN learning_plan_versions v
        ON v.plan_id=p.target_plan_id AND v.id=p.confirmed_version_id`);
    for (const row of versions.rows) {
      if (snapshotHash(row.candidate_json) !== row.catalog_hash || !Array.isArray(row.candidate_json.assignments)
        || !Array.isArray(row.candidate_json.items)) throw new LegacyPlanPreflightError();
      const candidates = row.candidate_json.items;
      if (new Set(candidates.map(item => item.itemKey)).size !== candidates.length) throw new LegacyPlanPreflightError();
      for (const item of candidates) {
        const existing = items.rows.find(saved => saved.plan_id === row.plan_id && saved.item_key === item.itemKey);
        if (!existing || existing.subject_code !== item.subjectCode) throw new LegacyPlanPreflightError();
        const ref = item.reference;
        if (ref ? existing.lesson_id !== null || existing.source_id !== ref.sourceId || existing.source_version_id !== ref.versionId
          || existing.source_item_id !== ref.itemId : existing.lesson_id !== item.lessonId) throw new LegacyPlanPreflightError();
      }
      const expected = row.candidate_json.assignments.map(a => {
        if (!candidates.some(item => item.itemKey === a.itemKey)) throw new LegacyPlanPreflightError();
        return { itemKey: a.itemKey, date: a.date, order: a.order, durationSeconds: a.durationSeconds,
          segmentKey: a.segmentKey ?? a.itemKey, startOffsetSeconds: a.startOffsetSeconds ?? 0,
          endOffsetSeconds: a.endOffsetSeconds ?? a.durationSeconds };
      }).sort((a,b) => a.segmentKey < b.segmentKey ? -1 : a.segmentKey > b.segmentKey ? 1 : 0);
      const actual = assignments.rows.filter(a => a.version_id === row.id && a.plan_id === row.plan_id).map(a => ({
        itemKey: a.item_key, date: a.date, order: a.item_order, durationSeconds: a.duration_seconds,
        segmentKey: a.segment_key, startOffsetSeconds: a.start_offset_seconds, endOffsetSeconds: a.end_offset_seconds,
      })).sort((a,b) => a.segmentKey < b.segmentKey ? -1 : a.segmentKey > b.segmentKey ? 1 : 0);
      if (!same(expected, actual)) throw new LegacyPlanPreflightError();
    }
    let confirmed = 0;
    for (const row of proposals.rows) {
      const input = row.input_json;
      if (input.studentId !== row.student_id || !same(input.expectedBasis, row.expected_basis_json)
        || snapshotHash(input.candidate) !== row.expected_basis_json.catalogHash) throw new LegacyPlanPreflightError();
      if (row.status !== "confirmed") continue;
      confirmed++;
      const result = row.result_json, version = result?.version, basis = result?.basis;
      if (!result || !version || !basis || !row.version_candidate || !row.confirmed_version_id
        || result.planId !== row.target_plan_id || version.planId !== row.target_plan_id
        || version.versionId !== row.confirmed_version_id || basis.planId !== row.target_plan_id
        || basis.currentVersionId !== row.confirmed_version_id || basis.catalogHash !== row.version_hash
        || !Number.isSafeInteger(basis.planRevision) || basis.planRevision < 1
        || !Number.isSafeInteger(basis.completionRevision) || basis.completionRevision < 0
        || basis.planRevision !== row.version_number || basis.planRevision !== row.expected_basis_json.planRevision + 1
        || basis.completionRevision !== row.expected_basis_json.completionRevision
        || !(same(input.candidate, row.version_candidate)
          || same(projectLegacyCandidate(input.candidate, refs), projectLegacyCandidate(row.version_candidate, refs)))
        || !(same(version.candidate, row.version_candidate)
          || same(projectLegacyCandidate(version.candidate, refs), projectLegacyCandidate(row.version_candidate, refs)))
        || input.kind !== row.version_kind || version.kind !== row.version_kind
        || !same(input.scope, row.version_scope) || !same(version.scope, row.version_scope)
        || input.reason !== row.version_reason || version.reason !== row.version_reason
        || !same(input.diff, row.version_diff) || !same(version.diff, row.version_diff)) throw new LegacyPlanPreflightError();
    }
    return { versions: versions.rows.length, proposals: proposals.rows.length, confirmed };
  } catch {
    throw new LegacyPlanPreflightError();
  }
}
