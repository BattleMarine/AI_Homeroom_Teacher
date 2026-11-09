import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { normalizeLearningSourceDraft } from "./learning-source.normalize.js";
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
  return {
    async register(input) {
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
          if (saved.content_hash !== normalized.contentHash) throw new LearningSourceRepositoryError("IDEMPOTENCY_CONFLICT", "이미 사용한 재시도 키입니다.");
          const found = await client.query<SourceRow>(`${selectSource} WHERE s.owner_student_id=$1 AND s.id=$2 AND v.id=$3`, [input.studentId, saved.source_id, saved.version_id]);
          if (!found.rowCount) throw new Error("등록된 목록 버전을 찾을 수 없습니다.");
          return { source: mapSource(found.rows[0]), replayed: true };
        }
        const sourceId = randomUUID(), versionId = randomUUID(), draft = normalized.draft;
        const created = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now;
        await client.query("INSERT INTO learning_sources(id,owner_student_id,created_at) VALUES($1,$2,$3)", [sourceId,input.studentId,created]);
        await client.query(`INSERT INTO learning_source_versions(id,source_id,version_number,title,subject_code,source_json,content_hash,created_at)
          VALUES($1,$2,1,$3,$4,$5,$6,$7)`, [versionId,sourceId,draft.title,draft.subjectCode,JSON.stringify(draft.source),normalized.contentHash,created]);
        for (const item of draft.items) await client.query(`INSERT INTO learning_source_items(id,version_id,title,sequence,duration_seconds,source_json)
          VALUES($1,$2,$3,$4,$5,$6)`, [randomUUID(),versionId,item.title,item.sequence,item.durationSeconds,JSON.stringify(item.source)]);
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
