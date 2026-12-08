import type { Pool, PoolClient } from "pg";

export type ConsultationScope = { studentId: string; id: string; sourceId: string; versionId: string };
export type ConsultationRecord<T> = { revision: number; state: T };
export class ConsultationRepositoryError extends Error {
  constructor(public readonly code: "NOT_FOUND" | "CONFLICT" | "BUSY", message: string) { super(message); }
}
export interface ConsultationRepository<T> {
  load(scope: ConsultationScope): Promise<ConsultationRecord<T> | undefined>;
  exclusive<R>(scope: ConsultationScope, expectedRevision: number,
    action: (current: ConsultationRecord<T> | undefined, save: (state: T) => Promise<ConsultationRecord<T>>) => Promise<R>): Promise<R>;
}

const missing = () => new ConsultationRepositoryError("NOT_FOUND", "학생의 해당 목록 버전을 찾을 수 없습니다.");
const conflict = () => new ConsultationRepositoryError("CONFLICT", "상담 상태가 변경되었거나 목록 버전이 다릅니다. 다시 열어주세요.");
const busy = () => new ConsultationRepositoryError("BUSY", "이 상담의 이전 요청이 진행 중입니다.");

/** T는 호출자가 검증한 최소 구조화 상태다. 대화 전문이나 인증 정보를 넣지 않는다. */
export function createPostgresConsultationRepository<T>(pool: Pool): ConsultationRepository<T> {
  async function read(client: PoolClient, scope: ConsultationScope): Promise<ConsultationRecord<T> | undefined> {
    const accessible = await client.query(`SELECT 1 FROM students st
      JOIN learning_sources s ON s.owner_student_id=st.id
      JOIN learning_source_versions v ON v.source_id=s.id
      WHERE st.id=$1 AND st.status IN ('active','demo') AND s.id=$2 AND v.id=$3 AND s.hidden_at IS NULL`,
    [scope.studentId, scope.sourceId, scope.versionId]);
    if (!accessible.rowCount) throw missing();
    const result = await client.query<{ source_id: string; version_id: string; revision: number; state_json: T }>(
      "SELECT source_id,version_id,revision,state_json FROM plan_consultations WHERE student_id=$1 AND id=$2",
      [scope.studentId, scope.id]);
    const row = result.rows[0];
    if (!row) return undefined;
    if (row.source_id !== scope.sourceId || row.version_id !== scope.versionId) throw conflict();
    return { revision: row.revision, state: row.state_json };
  }
  return {
    async load(scope) {
      const client = await pool.connect();
      try { return await read(client, scope); } finally { client.release(); }
    },
    async exclusive(scope, expectedRevision, action) {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw conflict();
      const client = await pool.connect();
      let locked = false;
      let discard = false;
      try {
        const lock = await client.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
          [JSON.stringify(["plan-consultation", scope.studentId, scope.id])]);
        if (!lock.rows[0]?.locked) throw busy();
        locked = true;
        const current = await read(client, scope);
        if ((current?.revision ?? 0) !== expectedRevision) throw conflict();
        let saved = false;
        const result = await action(current, async state => {
          if (saved) throw conflict();
          saved = true;
          const json = JSON.stringify(state);
          if (!json || Array.isArray(state) || typeof state !== "object" || state === null) throw new Error("상담 상태가 유효하지 않습니다.");
          const update = expectedRevision === 0
            ? await client.query(`INSERT INTO plan_consultations(student_id,id,source_id,version_id,revision,state_json,updated_at)
              SELECT $1::varchar,$2::uuid,$3::uuid,$4::uuid,1,$5::jsonb,clock_timestamp() WHERE EXISTS (
                SELECT 1 FROM students st JOIN learning_sources s ON s.owner_student_id=st.id
                JOIN learning_source_versions v ON v.source_id=s.id WHERE st.id=$1 AND st.status IN ('active','demo')
                AND s.id=$3 AND v.id=$4 AND s.hidden_at IS NULL) ON CONFLICT DO NOTHING RETURNING revision`,
            [scope.studentId,scope.id,scope.sourceId,scope.versionId,json])
            : await client.query(`UPDATE plan_consultations SET revision=revision+1,state_json=$6::jsonb,updated_at=clock_timestamp()
              WHERE student_id=$1 AND id=$2 AND source_id=$3 AND version_id=$4 AND revision=$5 AND EXISTS (
                SELECT 1 FROM students st JOIN learning_sources s ON s.owner_student_id=st.id
                JOIN learning_source_versions v ON v.source_id=s.id WHERE st.id=$1 AND st.status IN ('active','demo')
                AND s.id=$3 AND v.id=$4 AND s.hidden_at IS NULL) RETURNING revision`,
            [scope.studentId,scope.id,scope.sourceId,scope.versionId,expectedRevision,json]);
          if (!update.rowCount) throw conflict();
          return { revision: expectedRevision + 1, state };
        });
        return result;
      } finally {
        if (locked) {
          try {
            const result = await client.query<{ unlocked: boolean }>("SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked",
              [JSON.stringify(["plan-consultation", scope.studentId, scope.id])]);
            if (!result.rows[0]?.unlocked) discard = true;
          } catch { discard = true; }
        }
        client.release(discard);
      }
    },
  };
}

/** 명시적인 메모리 모드와 테스트에만 사용하며 PostgreSQL 실패의 대체 저장소가 아니다. */
export function createMemoryConsultationRepository<T>(ownsVersion: (scope: ConsultationScope) => Promise<boolean>): ConsultationRepository<T> {
  const records = new Map<string, { sourceId: string; versionId: string; record: ConsultationRecord<T> }>();
  const locks = new Set<string>();
  const key = (scope: ConsultationScope) => JSON.stringify([scope.studentId, scope.id]);
  async function read(scope: ConsultationScope) {
    if (!await ownsVersion(scope)) throw missing();
    const found = records.get(key(scope));
    if (found && (found.sourceId !== scope.sourceId || found.versionId !== scope.versionId)) throw conflict();
    return found ? structuredClone(found.record) : undefined;
  }
  return {
    load: read,
    async exclusive(scope, expectedRevision, action) {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw conflict();
      const identity = key(scope);
      if (locks.has(identity)) throw busy();
      locks.add(identity);
      try {
        const current = await read(scope);
        if ((current?.revision ?? 0) !== expectedRevision) throw conflict();
        let saved = false;
        return await action(current, async state => {
          if (saved) throw conflict();
          saved = true;
          if (!await ownsVersion(scope)) throw missing();
          const record = structuredClone({ revision: expectedRevision + 1, state });
          records.set(identity, { sourceId: scope.sourceId, versionId: scope.versionId, record });
          return structuredClone(record);
        });
      } finally { locks.delete(identity); }
    },
  };
}
