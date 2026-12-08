import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { createPostgresLearningSourceAccessRepository } from "./learning-source.access.postgres-repository.js";
import { canonicalLearningSourceDraft, createCanonicalLearningSourceSnapshot, hashCanonicalLearningSourceDraft } from "./learning-source.canonical.js";
import { findLearningSourceDuplicates, matchLearningSourceComposition } from "./learning-source.duplicates.js";
import { learningSourceRegistrationRequestFingerprint, learningSourceRequestSchema, legacyLearningSourceRequestSchema } from "./learning-source.registration-request.js";
import { normalizeLearningSourceAccess } from "./learning-source.access.js";
import { canonicalLearningPlanJson } from "../learning-plan/learning-plan.catalog-basis.js";
import { LearningSourceRepositoryError, type LearningSourceRepository, type LearningSourceMetadataSnapshot, type SourceIdentity } from "./learning-source.types.js";

type SourceRow = { source_id: string; owner_student_id: string; version_id: string; version_number: number;
  title: string; subject_code: string; source_json: SourceIdentity; content_hash: string; hidden: boolean; items: LearningSourceMetadataSnapshot["items"] };
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const selectSource = `SELECT s.id AS source_id,s.owner_student_id,v.id AS version_id,v.version_number,v.title,v.subject_code,v.source_json,v.content_hash,
 s.hidden_at IS NOT NULL AS hidden,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('itemId',i.id,'title',i.title,'sequence',i.sequence,
 'durationSeconds',i.duration_seconds,'source',i.source_json)
 || CASE WHEN i.start_point_mode IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('startPoint',
   jsonb_build_object('mode',i.start_point_mode,'positionSeconds',i.start_point_position_seconds)) END
 ORDER BY i.sequence) FROM learning_source_items i WHERE i.version_id=v.id),'[]'::jsonb) AS items
 FROM learning_sources s JOIN learning_source_versions v ON v.source_id=s.id`;
function mapSource(row: SourceRow): LearningSourceMetadataSnapshot {
  try {
    if (row.version_number !== 1) throw new Error();
    const draft = { title: row.title, subjectCode: row.subject_code, orderConfirmed: true as const, source: row.source_json,
      items: row.items.map(({ itemId: _id, ...item }) => item) };
    if (hashCanonicalLearningSourceDraft(draft) !== row.content_hash) throw new Error();
    return createCanonicalLearningSourceSnapshot({ kind: "user", sourceId: row.source_id, versionId: row.version_id, versionNumber: 1,
      ownerStudentId: row.owner_student_id, visibility: "private", title: row.title, subjectCode: row.subject_code, source: row.source_json, items: row.items });
  } catch { throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "저장된 원본 메타데이터의 무결성을 확인할 수 없습니다."); }
}

export function createPostgresLearningSourceRepository(pool: Pool): LearningSourceRepository {
  async function transaction<T>(action: (client: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
    const client = await pool.connect();
    try { await client.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
      const result = await action(client); await client.query("COMMIT"); return result;
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  }
  async function duplicates(client: PoolClient, studentId: string, draft: Parameters<LearningSourceRepository["register"]>[0]["draft"], contentHash: string) {
    const rows = await client.query<SourceRow>(`${selectSource} WHERE s.owner_student_id=$1 AND v.version_number=1
      AND (s.hidden_at IS NULL OR v.source_json->>'providerId'=$2)`, [studentId, draft.source.providerId]);
    const sources = rows.rows.map(row => ({ ...mapSource(row), ...(row.hidden && { hidden: true as const }) }));
    return findLearningSourceDuplicates({ studentId, draft, contentHash, sources });
  }
  async function lockOwner(client: PoolClient, studentId: string) {
    return !!(await client.query("SELECT id FROM students WHERE id=$1 AND status IN ('active','demo') FOR UPDATE", [studentId])).rowCount;
  }
  return {
    ...createPostgresLearningSourceAccessRepository(pool),
    async findDuplicates(input) {
      const draft = canonicalLearningSourceDraft(input.draft);
      if (hashCanonicalLearningSourceDraft(draft) !== input.contentHash) throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "검토할 목록이 유효하지 않습니다.");
      return transaction(async client => {
        if (!(await client.query("SELECT id FROM students WHERE id=$1 AND status IN ('active','demo')", [input.studentId])).rowCount)
          throw new LearningSourceRepositoryError("NOT_FOUND", "학생을 찾을 수 없습니다.");
        return duplicates(client, input.studentId, draft, input.contentHash);
      }, true);
    },
    async register(input) {
      const draft = canonicalLearningSourceDraft(input.draft), access = normalizeLearningSourceAccess(input.access);
      if (hashCanonicalLearningSourceDraft(draft) !== input.contentHash || typeof input.idempotencyKey !== "string"
        || !input.idempotencyKey.trim() || input.idempotencyKey.length > 200 || !input.requestFingerprint
        || !/^[a-f0-9]{64}$/.test(input.requestFingerprint.requestHash)) throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "등록할 목록이나 재시도 기준이 유효하지 않습니다.");
      if (input.requestFingerprint.requestSchema === learningSourceRequestSchema) {
        if (learningSourceRegistrationRequestFingerprint({ studentId: input.studentId, draft, access }).requestHash !== input.requestFingerprint.requestHash)
          throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "등록 요청 지문이 다릅니다.");
      } else if (input.requestFingerprint.requestSchema !== legacyLearningSourceRequestSchema)
        throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "지원하지 않는 등록 요청 규약입니다.");
      return transaction(async client => {
        if (!await lockOwner(client, input.studentId))
          throw new LearningSourceRepositoryError("NOT_FOUND", "학생을 찾을 수 없습니다.");
        const previous = await client.query<{ request_schema: string; request_hash: string; source_id: string; version_id: string }>(
          "SELECT request_schema,request_hash,source_id,version_id FROM learning_source_registration_keys WHERE owner_student_id=$1 AND idempotency_key=$2", [input.studentId,input.idempotencyKey]);
        if (previous.rowCount) {
          const saved = previous.rows[0];
          if (saved.request_schema === legacyLearningSourceRequestSchema && access !== undefined)
            throw new LearningSourceRepositoryError("IDEMPOTENCY_CONFLICT", "최초 등록에 없던 접근 정보를 재시도에 추가할 수 없습니다.");
          const legacyHash = (input as typeof input & { legacyRequestHash?: string }).legacyRequestHash;
          const requestHash = saved.request_schema === legacyLearningSourceRequestSchema
            ? input.requestFingerprint.requestSchema === legacyLearningSourceRequestSchema ? input.requestFingerprint.requestHash : legacyHash
            : input.requestFingerprint.requestSchema === saved.request_schema ? input.requestFingerprint.requestHash : undefined;
          if (!requestHash || saved.request_hash !== requestHash) throw new LearningSourceRepositoryError("IDEMPOTENCY_CONFLICT", "이미 사용한 재시도 키입니다.");
          const found = await client.query<SourceRow>(`${selectSource} WHERE s.owner_student_id=$1 AND s.id=$2 AND v.id=$3`, [input.studentId,saved.source_id,saved.version_id]);
          if (!found.rowCount) throw new LearningSourceRepositoryError("NOT_FOUND", "등록된 목록 버전을 찾을 수 없습니다.");
          const source = mapSource(found.rows[0]);
          const savedDraft = { title: source.title, subjectCode: source.subjectCode, orderConfirmed: true as const, source: source.source,
            items: source.items.map(({ itemId: _id, ...item }) => item) };
          if (canonicalLearningPlanJson(canonicalLearningSourceDraft(savedDraft)) !== canonicalLearningPlanJson(draft))
            throw new LearningSourceRepositoryError("IDEMPOTENCY_CONFLICT", "최초 등록 내용과 다릅니다.");
          return { source, replayed: true };
        }
        if (input.requestFingerprint.requestSchema !== learningSourceRequestSchema)
          throw new LearningSourceRepositoryError("ACCESS_SEPARATION_REQUIRED", "기존 등록을 조회하거나 주소를 분리해 다시 등록해주세요.");
        const candidates = await duplicates(client, input.studentId, draft, input.contentHash);
        if ((candidates.matches.length > 0 && input.duplicateConfirmation !== candidates.confirmation)
          || (input.duplicateConfirmation !== undefined && input.duplicateConfirmation !== candidates.confirmation))
          throw new LearningSourceRepositoryError("SOURCE_DUPLICATE_CONFIRMATION_REQUIRED", "기존 목록을 확인해주세요.", { duplicates: candidates });
        const sourceId = randomUUID(), versionId = randomUUID();
        await client.query("INSERT INTO learning_sources(id,owner_student_id,created_at) VALUES($1,$2,clock_timestamp())", [sourceId,input.studentId]);
        await client.query(`INSERT INTO learning_source_versions(id,source_id,version_number,title,subject_code,source_json,content_hash,created_at)
          VALUES($1,$2,1,$3,$4,$5,$6,clock_timestamp())`, [versionId,sourceId,draft.title,draft.subjectCode,JSON.stringify(draft.source),input.contentHash]);
        const ids = new Map<number, string>();
        for (const item of draft.items) {
          const id = randomUUID(); ids.set(item.sequence,id);
          await client.query(`INSERT INTO learning_source_items(id,version_id,title,sequence,duration_seconds,source_json,
            start_point_mode,start_point_position_seconds) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
            [id,versionId,item.title,item.sequence,item.durationSeconds,JSON.stringify(item.source),
              item.startPoint?.mode ?? null,item.startPoint?.positionSeconds ?? null]);
        }
        if (access !== undefined) {
          const bySequence = new Map((access.items ?? []).map(item => [item.sequence,item.url]));
          if ([...bySequence.keys()].some(sequence => !ids.has(sequence))) throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "원본에 없는 접근 항목입니다.");
          const address = { sourceUrl: access.sourceUrl ?? null, items: [...ids].map(([sequence,itemId]) => ({ itemId,url: bySequence.get(sequence) ?? null })) };
          await client.query(`INSERT INTO learning_source_access(owner_student_id,source_id,version_id,access_json,access_revision,updated_at)
            VALUES($1,$2,$3,$4,1,clock_timestamp())`, [input.studentId,sourceId,versionId,JSON.stringify(address)]);
        }
        await client.query(`INSERT INTO learning_source_registration_keys(owner_student_id,idempotency_key,request_hash,request_schema,source_id,version_id)
          VALUES($1,$2,$3,$4,$5,$6)`, [input.studentId,input.idempotencyKey,input.requestFingerprint.requestHash,input.requestFingerprint.requestSchema,sourceId,versionId]);
        const rows = await client.query<SourceRow>(`${selectSource} WHERE s.owner_student_id=$1 AND s.id=$2 AND v.id=$3`, [input.studentId,sourceId,versionId]);
        return { source: mapSource(rows.rows[0]), replayed: false };
      });
    },
    async listOwned({ studentId }) {
      return transaction(async client => (await client.query<SourceRow>(`${selectSource}
        WHERE s.owner_student_id=$1 AND s.hidden_at IS NULL AND v.version_number=1 ORDER BY s.created_at,s.id`, [studentId])).rows.map(mapSource), true);
    },
    async getOwnedVersion({ studentId, sourceId, versionId }) {
      if (!uuidPattern.test(sourceId) || !uuidPattern.test(versionId)) return undefined;
      return transaction(async client => { const rows = await client.query<SourceRow>(`${selectSource}
        WHERE s.owner_student_id=$1 AND s.id=$2 AND v.id=$3 AND s.hidden_at IS NULL`, [studentId,sourceId,versionId]);
        return rows.rowCount ? mapSource(rows.rows[0]) : undefined; }, true);
    },
    async hideOwned({ studentId, sourceId }) {
      if (!uuidPattern.test(sourceId)) return false;
      return transaction(async client => {
        // 등록과 계획 제안·확정이 쓰는 학생 잠금과 같은 순서로 직렬화한다.
        if (!await lockOwner(client, studentId)) return false;
        const hidden = await client.query(`UPDATE learning_sources SET hidden_at=clock_timestamp()
          WHERE owner_student_id=$1 AND id=$2 AND hidden_at IS NULL`, [studentId, sourceId]);
        if (hidden.rowCount) return true;
        return !!(await client.query("SELECT 1 FROM learning_sources WHERE owner_student_id=$1 AND id=$2", [studentId, sourceId])).rowCount;
      });
    },
    async restoreDuplicate({ studentId, draft: inputDraft, contentHash, sourceId, versionId }) {
      if (!uuidPattern.test(sourceId) || !uuidPattern.test(versionId)) return false;
      const draft = canonicalLearningSourceDraft(inputDraft);
      if (hashCanonicalLearningSourceDraft(draft) !== contentHash)
        throw new LearningSourceRepositoryError("INVALID_CANDIDATE", "검토한 목록의 내용이 다릅니다.");
      return transaction(async client => {
        if (!await lockOwner(client, studentId)) return false;
        const found = await client.query<SourceRow>(`${selectSource} WHERE s.owner_student_id=$1 AND s.id=$2 AND v.id=$3`, [studentId, sourceId, versionId]);
        const row = found.rows[0];
        if (!row || !matchLearningSourceComposition(draft, mapSource(row))) return false;
        if (!row.hidden) return true;
        const result = await client.query("UPDATE learning_sources SET hidden_at=NULL WHERE owner_student_id=$1 AND id=$2 AND hidden_at IS NOT NULL", [studentId, sourceId]);
        return !!result.rowCount;
      });
    },
  };
}
