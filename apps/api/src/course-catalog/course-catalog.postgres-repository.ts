import type { Pool } from "pg";
import type { CourseCatalogRepository } from "./course-catalog.types.js";
import { createPostgresCourseCatalogMetadataRepository } from "./course-catalog.metadata.postgres-repository.js";

/** 기존 호출 이름을 유지하되 접근 주소 없이 단일 메타데이터만 조회한다. */
export function createPostgresCourseCatalogRepository(pool: Pool): CourseCatalogRepository {
  return createPostgresCourseCatalogMetadataRepository(pool);
}
