import type { PoolClient } from "pg";
import { classifyLegacyAddress } from "./legacy-address.js";

/** 일회성 전환 전 검사다. 원본을 변경하거나 주소·식별자를 오류에 포함하지 않는다. */
export class LegacyCatalogAccessPreflightError extends Error {
  constructor() {
    super("기존 카탈로그의 접근 정보가 확인된 공개 주소 또는 기존 모의 표식이 아닙니다. 원본을 보존하고 전환을 중지합니다.");
    this.name = "LegacyCatalogAccessPreflightError";
  }
}

export type LegacyCatalogAccessCounts = {
  courseUrls: { empty: number; verifiedPublic: number; private: number; rejected: number };
  lessonUrls: { empty: number; verifiedPublic: number; private: number; rejected: number };
  playbackTargets: { empty: number; seedMock: number; rejected: number };
};

type CourseRow = { source_url: string | null };
type LessonRow = { id: string; source_url: string | null; playback_target_id: string | null };

function countUrl(value: unknown, counts: LegacyCatalogAccessCounts["courseUrls"]) {
  const address = classifyLegacyAddress(value);
  if (address.kind === "empty") counts.empty++;
  else if (address.kind === "public") counts.verifiedPublic++;
  else if (address.kind === "private") counts.private++;
  else counts.rejected++;
}

/** 반환값은 건수뿐이며, 호출자가 사용하는 트랜잭션에서 일관된 원본을 읽는다. */
export async function inspectLegacyCatalogAccess(client: Pick<PoolClient, "query">): Promise<LegacyCatalogAccessCounts> {
  const counts: LegacyCatalogAccessCounts = {
    courseUrls: { empty: 0, verifiedPublic: 0, private: 0, rejected: 0 },
    lessonUrls: { empty: 0, verifiedPublic: 0, private: 0, rejected: 0 },
    playbackTargets: { empty: 0, seedMock: 0, rejected: 0 },
  };
  const courses = await client.query<CourseRow>("SELECT source_url FROM courses");
  const lessons = await client.query<LessonRow>("SELECT id, source_url, playback_target_id FROM lessons");
  for (const row of courses.rows) countUrl(row.source_url, counts.courseUrls);
  for (const row of lessons.rows) {
    countUrl(row.source_url, counts.lessonUrls);
    if (row.playback_target_id === null || row.playback_target_id === "") counts.playbackTargets.empty++;
    else if (row.playback_target_id === `mock-video:${row.id}`) counts.playbackTargets.seedMock++;
    else counts.playbackTargets.rejected++;
  }
  return counts;
}

export function requireSafeLegacyCatalogAccess(counts: LegacyCatalogAccessCounts): void {
  if (counts.courseUrls.rejected || counts.lessonUrls.rejected || counts.playbackTargets.rejected) {
    throw new LegacyCatalogAccessPreflightError();
  }
}
