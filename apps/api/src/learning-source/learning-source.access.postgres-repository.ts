import type { Pool, PoolClient } from "pg";
import { isVerifiedPublicSourceUrl } from "./learning-source.public-url.js";
import type { LearningSourceAccess } from "./learning-source.types.js";

export class LearningSourceAccessError extends Error {
  constructor(public code: "NOT_FOUND" | "INVALID_CANDIDATE" | "ACCESS_REVISION_CONFLICT", message: string) { super(message); }
}
type Address = { sourceUrl: string | null; items: Array<{ itemId: string; url: string | null }> };
type AccessRef = { studentId: string; sourceId: string; versionId: string };
type LegacyRow = { source_json: { url?: unknown } | null; items: Array<{ itemId: string; url: unknown }> };
const validUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const publicUrl = (value: unknown) => typeof value === "string" && isVerifiedPublicSourceUrl(value) ? value : null;

/** 원본 JSON은 손대지 않고 공개 주소만 투영하거나 버전별 독립 revision으로 교체한다. */
export function createPostgresLearningSourceAccessRepository(pool: Pool) {
  async function transaction<T>(action: (client: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
      const value = await action(client); await client.query("COMMIT"); return value;
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
  async function legacy(client: PoolClient, ref: AccessRef): Promise<LegacyRow> {
    if (!validUuid(ref.sourceId) || !validUuid(ref.versionId)) throw new LearningSourceAccessError("NOT_FOUND", "목록을 찾을 수 없습니다.");
    const result = await client.query<LegacyRow>(`SELECT v.source_json,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('itemId',i.id,'url',i.source_json->'url') ORDER BY i.sequence)
        FROM learning_source_items i WHERE i.version_id=v.id),'[]'::jsonb) AS items
      FROM learning_sources s JOIN learning_source_versions v ON v.source_id=s.id
      JOIN students st ON st.id=s.owner_student_id AND st.status IN ('active','demo')
      WHERE s.owner_student_id=$1 AND s.id=$2 AND v.id=$3`, [ref.studentId, ref.sourceId, ref.versionId]);
    if (!result.rowCount) throw new LearningSourceAccessError("NOT_FOUND", "목록을 찾을 수 없습니다.");
    return result.rows[0];
  }
  function validate(access: Address) {
    if (!access || typeof access !== "object" || Array.isArray(access) || !Array.isArray(access.items) || access.items.length > 1000 ||
      (access.sourceUrl !== null && !isVerifiedPublicSourceUrl(access.sourceUrl)))
      throw new LearningSourceAccessError("INVALID_CANDIDATE", "공개 접근 정보가 유효하지 않습니다.");
    const seen = new Set<string>();
    for (const item of access.items) {
      if (!item || typeof item.itemId !== "string" || !validUuid(item.itemId) || seen.has(item.itemId.toLowerCase()) ||
        (item.url !== null && !isVerifiedPublicSourceUrl(item.url)))
        throw new LearningSourceAccessError("INVALID_CANDIDATE", "공개 접근 항목이 유효하지 않습니다.");
      seen.add(item.itemId.toLowerCase());
    }
  }
  return {
    async readAccess(ref: AccessRef): Promise<LearningSourceAccess> {
      return transaction(async client => {
        const original = await legacy(client, ref);
        const stored = await client.query<{ access_json: Address; access_revision: number }>(
          "SELECT access_json,access_revision FROM learning_source_access WHERE owner_student_id=$1 AND source_id=$2 AND version_id=$3",
          [ref.studentId, ref.sourceId, ref.versionId]);
        if (stored.rowCount) {
          const data = stored.rows[0];
          // 잘못된 저장 자료도 미검증 주소를 응답으로 전달하지 않는다.
          return { revision: data.access_revision, sourceUrl: publicUrl(data.access_json.sourceUrl),
            items: original.items.map(item => ({ itemId: item.itemId,
              url: publicUrl(data.access_json.items.find(value => value.itemId === item.itemId)?.url) })) };
        }
        return { revision: 0, sourceUrl: publicUrl(original.source_json?.url),
          items: original.items.map(item => ({ itemId: item.itemId, url: publicUrl(item.url) })) };
      }, true);
    },
    async replaceAccess(input: AccessRef & { expectedRevision: number; access: Address }): Promise<LearningSourceAccess> {
      const safe = structuredClone(input);
      if (!Number.isSafeInteger(safe.expectedRevision) || safe.expectedRevision < 0 || safe.expectedRevision >= 2147483647)
        throw new LearningSourceAccessError("INVALID_CANDIDATE", "접근 정보 기준이 유효하지 않습니다.");
      validate(safe.access);
      return transaction(async client => {
        const original = await legacy(client, safe);
        const allowed = new Set(original.items.map(item => item.itemId));
        if (safe.access.items.some(item => !allowed.has(item.itemId.toLowerCase())))
          throw new LearningSourceAccessError("INVALID_CANDIDATE", "원본에 없는 접근 항목입니다.");
        const byId = new Map(safe.access.items.map(item => [item.itemId.toLowerCase(), item.url?.trim() ?? null]));
        const access: Address = { sourceUrl: safe.access.sourceUrl?.trim() ?? null,
          items: original.items.map(item => ({ itemId: item.itemId, url: byId.get(item.itemId) ?? null })) };
        const params = [safe.studentId, safe.sourceId, safe.versionId, JSON.stringify(access)];
        const result = safe.expectedRevision === 0
          ? await client.query<{ access_revision: number }>(`INSERT INTO learning_source_access(owner_student_id,source_id,version_id,access_json,access_revision,updated_at)
              VALUES($1,$2,$3,$4,1,clock_timestamp()) ON CONFLICT(version_id) DO NOTHING RETURNING access_revision`, params)
          : await client.query<{ access_revision: number }>(`UPDATE learning_source_access SET access_json=$4,access_revision=access_revision+1,updated_at=clock_timestamp()
              WHERE owner_student_id=$1 AND source_id=$2 AND version_id=$3 AND access_revision=$5 RETURNING access_revision`, [...params, safe.expectedRevision]);
        if (!result.rowCount) throw new LearningSourceAccessError("ACCESS_REVISION_CONFLICT", "접근 정보가 변경되었습니다. 다시 조회해주세요.");
        return { revision: result.rows[0].access_revision, ...access };
      });
    },
  };
}
