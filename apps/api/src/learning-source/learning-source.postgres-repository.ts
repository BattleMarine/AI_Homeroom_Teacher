import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { normalizeLearningSourceDraft } from "./learning-source.normalize.js";
import { findLearningSourceDuplicates } from "./learning-source.duplicates.js";
import { publicSourceUrlIssues } from "./learning-source.public-url.js";
import { isVerifiedPublicSourceUrl } from "./learning-source.public-url.js";
import { createPostgresLearningSourceAccessRepository } from "./learning-source.access.postgres-repository.js";
import { sourceMetadataDraft } from "./learning-source.metadata.js";
import { canonicalLearningPlanJson } from "../learning-plan/learning-plan.catalog-basis.js";
import type { LearningSourceAccessInput } from "./learning-source.types.js";
import { LearningSourceRepositoryError, type LearningSourceRepository, type SourceMetadata, type UserLearningSource } from "./learning-source.types.js";

type SourceRow = { source_id: string; owner_student_id: string; version_id: string; version_number: number;
  title: string; subject_code: string; source_json: SourceMetadata; content_hash: string; created_at: Date;
  items: Array<{ itemId: string; title: string; sequence: number; durationSeconds: number; source: SourceMetadata }> };

const selectSource = `SELECT s.id AS source_id,s.owner_student_id,v.id AS version_id,v.version_number,
 v.title,v.subject_code,v.source_json,v.content_hash,v.created_at,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('itemId',i.id,'title',i.title,'sequence',i.sequence,
   'durationSeconds',i.duration_seconds,'source',i.source_json) ORDER BY i.sequence)
   FROM learning_source_items i WHERE i.version_id=v.id),'[]'::jsonb) AS items
 FROM learning_sources s JOIN learning_source_versions v ON v.source_id=s.id`;

function mapSource(row: SourceRow): UserLearningSource {
  if (row.version_number !== 1) throw new Error("지원하지 않는 원본 버전입니다.");
  return { kind: "user", sourceId: row.source_id, versionId: row.version_id, versionNumber: 1,
    ownerStudentId: row.owner_student_id, visibility: "private", title: row.title, subjectCode: row.subject_code,
    source: row.source_json, items: row.items, contentHash: row.content_hash, createdAt: row.created_at.toISOString() };
}

export function createPostgresLearningSourceRepository(pool: Pool): LearningSourceRepository {
  async function transaction<T>(action: (client: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
      const result = await action(client);
      await client.query("COMMIT");
      return result;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  async function duplicates(client: PoolClient, studentId: string, draft: Parameters<typeof findLearningSourceDuplicates>[0]["draft"], contentHash: string) {
    const rows = await client.query<SourceRow>(`${selectSource} WHERE s.owner_student_id=$1 AND v.version_number=1`, [studentId]);
    return findLearningSourceDuplicates({ studentId, draft, contentHash, sources: rows.rows.map(mapSource) });
  }
  return {
    ...createPostgresLearningSourceAccessRepository(pool),
    async findDuplicates(input) {
      const normalized = normalizeLearningSourceDraft(input.draft);
      if (normalized.kind !== "valid" || normalized.contentHash !== input.contentHash)
        throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "검토할 목록이 유효하지 않습니다.");
      return transaction(async (client) => {
        const student = await client.query("SELECT id FROM students WHERE id=$1 AND status IN ('active','demo')", [input.studentId]);
        if (!student.rowCount) throw new LearningSourceRepositoryError("NOT_FOUND", "학생을 찾을 수 없습니다.");
        return duplicates(client, input.studentId, normalized.draft, normalized.contentHash);
      }, true);
    },
    async register(input) {
      const internal = input as typeof input & { access?: LearningSourceAccessInput; legacyContentHash?: string };
      const provided = internal.access;
      const access = provided === undefined ? undefined : structuredClone(provided);
      const normalized = normalizeLearningSourceDraft(input.draft);
      if (normalized.kind !== "valid" || normalized.contentHash !== input.contentHash ||
        typeof input.idempotencyKey !== "string" || !input.idempotencyKey.trim() || input.idempotencyKey.length > 200) {
        throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "등록할 목록이나 재시도 기준이 유효하지 않습니다.");
      }
      return transaction(async (client) => {
        const student = await client.query("SELECT id FROM students WHERE id=$1 AND status IN ('active','demo') FOR UPDATE", [input.studentId]);
        if (!student.rowCount) throw new LearningSourceRepositoryError("NOT_FOUND", "학생을 찾을 수 없습니다.");
        const previous = await client.query<{ content_hash: string; source_id: string; version_id: string }>(
          "SELECT content_hash,source_id,version_id FROM learning_source_registration_keys WHERE owner_student_id=$1 AND idempotency_key=$2",
          [input.studentId, input.idempotencyKey]);
        if (previous.rowCount) {
          const saved = previous.rows[0];
          const found = await client.query<SourceRow>(`${selectSource} WHERE s.owner_student_id=$1 AND s.id=$2 AND v.id=$3`, [input.studentId, saved.source_id, saved.version_id]);
          if (!found.rowCount) throw new Error("등록된 목록 버전을 찾을 수 없습니다.");
          const source = mapSource(found.rows[0]);
          if (saved.content_hash !== normalized.contentHash) {
            const oldDraft = { title: source.title, subjectCode: source.subjectCode, orderConfirmed: true as const, source: source.source,
              items: source.items.map(({ title, sequence, durationSeconds, source: metadata }) => ({ title, sequence, durationSeconds, source: metadata })) };
            const verified = normalizeLearningSourceDraft(oldDraft);
            let sameMetadata = false;
            const withoutAddresses = (draft: typeof oldDraft) => {
              const identity = (value: SourceMetadata) => ({ providerId: value.providerId, providerName: value.providerName, externalId: value.externalId });
              return { ...draft, source: identity(draft.source), items: draft.items.map(item => ({ ...item, source: identity(item.source) })) };
            };
            try { sameMetadata = canonicalLearningPlanJson(sourceMetadataDraft(withoutAddresses(oldDraft))) ===
              canonicalLearningPlanJson(sourceMetadataDraft(withoutAddresses(normalized.draft))); }
            catch { /* 유효하지 않거나 안전하게 비교할 수 없는 구형 원본은 재생하지 않는다. */ }
            if (internal.legacyContentHash !== saved.content_hash || source.contentHash !== saved.content_hash ||
              verified.kind !== "valid" || verified.contentHash !== saved.content_hash || !sameMetadata)
              throw new LearningSourceRepositoryError("IDEMPOTENCY_CONFLICT", "이미 사용한 재시도 키입니다.");
          }
          return { source, replayed: true };
        }
        // 기존 키의 저장본 재조회는 보존하되, 새 등록으로 개인·미검증 링크가 유입되지 않게 한다.
        if (publicSourceUrlIssues(input.draft).length)
          throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "검증되지 않은 출처 링크는 등록할 수 없습니다.");
        if (normalized.draft.source.url || normalized.draft.items.some(item => item.source.url))
          throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "접근 주소는 메타데이터와 별도로 제공해주세요.");
        const candidates = await duplicates(client, input.studentId, normalized.draft, normalized.contentHash);
        if ((candidates.matches.length > 0 && input.duplicateConfirmation !== candidates.confirmation) ||
          (input.duplicateConfirmation !== undefined && input.duplicateConfirmation !== candidates.confirmation)) {
          throw new LearningSourceRepositoryError("SOURCE_DUPLICATE_CONFIRMATION_REQUIRED", "기존 목록을 확인해주세요.", { duplicates: candidates });
        }
        const sourceId = randomUUID(), versionId = randomUUID(), draft = normalized.draft;
        const created = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now;
        await client.query("INSERT INTO learning_sources(id,owner_student_id,created_at) VALUES($1,$2,$3)", [sourceId,input.studentId,created]);
        const { url: _sourceUrl, ...sourceMetadata } = draft.source;
        await client.query(`INSERT INTO learning_source_versions(id,source_id,version_number,title,subject_code,source_json,content_hash,created_at)
          VALUES($1,$2,1,$3,$4,$5,$6,$7)`, [versionId,sourceId,draft.title,draft.subjectCode,JSON.stringify(sourceMetadata),normalized.contentHash,created]);
        const itemIds = new Map<number, string>();
        for (const item of draft.items) {
          const id = randomUUID(); itemIds.set(item.sequence, id);
          const { url: _itemUrl, ...itemMetadata } = item.source;
          await client.query(`INSERT INTO learning_source_items(id,version_id,title,sequence,duration_seconds,source_json)
            VALUES($1,$2,$3,$4,$5,$6)`, [id,versionId,item.title,item.sequence,item.durationSeconds,JSON.stringify(itemMetadata)]);
        }
        if (access !== undefined) {
          if (!access || typeof access !== "object" || Array.isArray(access))
            throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "공개 접근 정보를 확인해주세요.");
          const sourceUrl = access.sourceUrl ?? null;
          if ((sourceUrl !== null && !isVerifiedPublicSourceUrl(sourceUrl)) || !Array.isArray(access.items ?? []))
            throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "공개 접근 정보를 확인해주세요.");
          const bySequence = new Map<number, string | null>();
          for (const item of access.items ?? []) {
            if (!Number.isSafeInteger(item.sequence) || !itemIds.has(item.sequence) || bySequence.has(item.sequence) ||
              (item.url !== null && !isVerifiedPublicSourceUrl(item.url)))
              throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "공개 접근 항목을 확인해주세요.");
            bySequence.set(item.sequence, item.url?.trim() ?? null);
          }
          const accessJson = { sourceUrl: sourceUrl?.trim() ?? null,
            items: [...itemIds].map(([sequence, itemId]) => ({ itemId, url: bySequence.get(sequence) ?? null })) };
          await client.query(`INSERT INTO learning_source_access(owner_student_id,source_id,version_id,access_json,access_revision,updated_at)
            VALUES($1,$2,$3,$4,1,clock_timestamp())`, [input.studentId, sourceId, versionId, JSON.stringify(accessJson)]);
        }
        await client.query(`INSERT INTO learning_source_registration_keys(owner_student_id,idempotency_key,content_hash,source_id,version_id)
          VALUES($1,$2,$3,$4,$5)`, [input.studentId,input.idempotencyKey,normalized.contentHash,sourceId,versionId]);
        const rows = await client.query<SourceRow>(`${selectSource} WHERE s.owner_student_id=$1 AND s.id=$2 AND v.id=$3`, [input.studentId,sourceId,versionId]);
        return { source: mapSource(rows.rows[0]), replayed: false };
      });
    },
    async listOwned({ studentId }) {
      return transaction(async (client) => (await client.query<SourceRow>(`${selectSource} WHERE s.owner_student_id=$1 AND v.version_number=1 ORDER BY s.created_at,s.id`, [studentId])).rows.map(mapSource), true);
    },
    async getOwnedVersion({ studentId, sourceId, versionId }) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sourceId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(versionId)) return undefined;
      return transaction(async (client) => {
        const rows = await client.query<SourceRow>(`${selectSource} WHERE s.owner_student_id=$1 AND s.id=$2 AND v.id=$3`, [studentId,sourceId,versionId]);
        return rows.rowCount ? mapSource(rows.rows[0]) : undefined;
      }, true);
    },
  };
}
