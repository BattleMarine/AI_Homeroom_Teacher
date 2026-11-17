import type { PoolClient } from "pg";
import type { LegacySourceMetadata, LegacyUserLearningSource } from "./legacy-types.js";
import { classifyLegacyAddress } from "./legacy-address.js";
import { legacySourceContentHash } from "./legacy-plan-fingerprints.js";

export class LegacySourcePreflightError extends Error {
  constructor() {
    super("기존 학습 원본의 무결성 또는 접근 정보를 확인할 수 없습니다. 원본을 보존하고 전환을 중지합니다.");
    this.name = "LegacySourcePreflightError";
  }
}

type SourceRow = { source_id: string; owner_student_id: string; version_id: string; version_number: number;
  title: string; subject_code: string; source_json: LegacySourceMetadata; content_hash: string;
  items: LegacyUserLearningSource["items"] };

/** 저장된 원본 해시를 먼저 확인한다. 본문과 주소는 호출 결과·오류에 노출하지 않는다. */
export async function inspectLegacySources(client: Pick<PoolClient, "query">): Promise<{ versions: number; items: number; publicUrls: number }> {
  try {
    const result = await client.query<SourceRow>(`SELECT s.id AS source_id,s.owner_student_id,v.id AS version_id,v.version_number,
      v.title,v.subject_code,v.source_json,v.content_hash,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('itemId',i.id,'title',i.title,'sequence',i.sequence,
        'durationSeconds',i.duration_seconds,'source',i.source_json) ORDER BY i.sequence)
        FROM learning_source_items i WHERE i.version_id=v.id),'[]'::jsonb) AS items
      FROM learning_sources s JOIN learning_source_versions v ON v.source_id=s.id`);
    let items = 0, publicUrls = 0;
    for (const row of result.rows) {
      if (row.version_number !== 1 || !row.source_id || !row.version_id || !row.owner_student_id) throw new LegacySourcePreflightError();
      const source: LegacyUserLearningSource = { kind: "user", sourceId: row.source_id, versionId: row.version_id, versionNumber: 1,
        ownerStudentId: row.owner_student_id, visibility: "private", title: row.title, subjectCode: row.subject_code,
        source: row.source_json, items: row.items, contentHash: row.content_hash, createdAt: "" };
      if (legacySourceContentHash(source) !== row.content_hash) throw new LegacySourcePreflightError();
      for (const metadata of [row.source_json, ...row.items.map(item => item.source)]) {
        if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)
          || Object.keys(metadata).some(key => !["providerId", "providerName", "externalId", "url"].includes(key)))
          throw new LegacySourcePreflightError();
        const url = metadata?.url;
        if (url === undefined || url === null || url === "") continue;
        const address = classifyLegacyAddress(url);
        if (address.kind === "unknown") throw new LegacySourcePreflightError();
        if (address.kind === "public") publicUrls++;
      }
      items += row.items.length;
    }
    return { versions: result.rows.length, items, publicUrls };
  } catch {
    throw new LegacySourcePreflightError();
  }
}
