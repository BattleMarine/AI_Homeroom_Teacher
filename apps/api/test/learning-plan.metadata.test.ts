import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { normalizeLearningSourceDraft } from "../src/learning-source/learning-source.normalize.js";
import { projectLearningPlanSourceMetadata, assertSafeMetadata, hashLearningSourceMetadataDraft } from "../src/learning-source/learning-source.metadata.js";
import { learningPlanMetadataHash, projectLearningPlanCatalogMetadata, projectLearningPlanCandidateMetadata } from "../src/learning-plan/learning-plan.metadata.js";
import { learningPlanSourceHash } from "../src/learning-plan/learning-plan.sources.js";
import { learningPlanCatalogHash } from "../src/learning-plan/learning-plan.catalog-basis.js";
import { createFileCourseCatalogRepository } from "../src/course-catalog/course-catalog.file-repository.js";
import type { UserLearningSource } from "../src/learning-source/learning-source.types.js";
import type { LearningPlanCandidate } from "../src/learning-plan/learning-plan.repository.js";

const publicUnknown = "https://unknown.invalid/public-course";
const privateUrl = "https://private.invalid/player?sig=metadata-fixture";
const draft = { title: "기초 학습", subjectCode: "검증", orderConfirmed: true as const,
  source: { providerId: "fixture", externalId: "course-1" }, items: [{ title: "첫 강의", sequence: 1, durationSeconds: 120 }] };
function source(url: string | null = null): UserLearningSource {
  const normalized = normalizeLearningSourceDraft({ ...draft, source: { ...draft.source, url } }); assert.equal(normalized.kind, "valid");
  if (normalized.kind !== "valid") throw new Error("검사 입력 오류");
  return { ...normalized.draft, kind: "user", sourceId: randomUUID(), versionId: randomUUID(), versionNumber: 1,
    ownerStudentId: "fixture-student", visibility: "private", contentHash: normalized.contentHash, createdAt: "2026-11-17T00:00:00Z",
    items: normalized.draft.items.map(item => ({ ...item, itemId: randomUUID() })) };
}
function withAddress(original: UserLearningSource, url: string | null) {
  const updated = { ...structuredClone(original), source: { ...original.source, url } };
  const normalized = normalizeLearningSourceDraft({ ...updated, orderConfirmed: true }); assert.equal(normalized.kind, "valid");
  if (normalized.kind !== "valid") throw new Error("검사 입력 오류");
  return { ...updated, contentHash: normalized.contentHash };
}
test("주소 없는 metadata snapshot은 구형 원형 hash 검증 뒤 생성되고 주소만 바뀌면 동일", () => {
  const raw = source(), before = structuredClone(raw), metadata = projectLearningPlanSourceMetadata(raw);
  assertSafeMetadata(metadata); assert.equal("contentHash" in metadata, false); assert.equal("createdAt" in metadata, false); assert.equal("url" in metadata.source, false);
  for (const url of [publicUnknown, privateUrl]) {
    const changed = withAddress(raw, url);
    assert.notEqual(changed.contentHash, raw.contentHash); assert.notEqual(learningPlanSourceHash([changed]), learningPlanSourceHash([raw]));
    assert.deepEqual(projectLearningPlanSourceMetadata(changed), metadata);
    assert.equal(learningPlanMetadataHash([changed]), learningPlanMetadataHash([raw]));
  }
  assert.deepEqual(raw, before); assert.deepEqual(projectLearningPlanSourceMetadata(metadata), metadata);
  const changedCreation = { ...raw, createdAt: "2025-01-01T00:00:00Z" }; assert.equal(learningPlanMetadataHash([changedCreation]), learningPlanMetadataHash([raw]));
});
test("원형 hash·메타데이터 시간/순서/소유·항목 식별자 변조는 감지", () => {
  const raw = source(privateUrl);
  for (const property of ["durationSeconds", "sequence"] as const) {
    const changed = structuredClone(raw); changed.items[0][property]++;
    assert.throws(() => projectLearningPlanSourceMetadata(changed), (e: any) => e.code === "SOURCE_CONTENT_CHANGED");
    const metadata = projectLearningPlanSourceMetadata(raw); metadata.items[0][property]++;
    assert.throws(() => projectLearningPlanSourceMetadata(metadata), (e: any) => e.code === "SOURCE_CONTENT_CHANGED");
  }
  assert.notEqual(learningPlanMetadataHash([{ ...raw, ownerStudentId: "other" }]), learningPlanMetadataHash([raw]));
  assert.notEqual(learningPlanMetadataHash([{ ...raw, items: raw.items.map(item => ({ ...item, itemId: randomUUID() })) }]), learningPlanMetadataHash([raw]));
  const text = { ...raw, title: privateUrl }; const normalized = normalizeLearningSourceDraft({ ...text, orderConfirmed: true });
  if (normalized.kind !== "valid") throw new Error("검사 입력 오류");
  assert.throws(() => projectLearningPlanSourceMetadata({ ...text, contentHash: normalized.contentHash }), (e: any) => e.code === "METADATA_REPAIR_REQUIRED");
});
test("카탈로그 metadata hash는 주소/재생타깃에 독립적이고 실제 초·순서에는 의존", async () => {
  const catalog = await createFileCourseCatalogRepository().getDefaultCourseCatalog(); const original = structuredClone(catalog);
  const baseline = [{ subjectCode: catalog.course.primarySubject, catalog }], changed = structuredClone(baseline);
  changed[0].catalog.course.sourceUrl = privateUrl; changed[0].catalog.lessons[0].sourceUrl = publicUnknown; changed[0].catalog.lessons[0].playbackTargetId = "private-execution-target";
  assert.notEqual(learningPlanCatalogHash(changed), learningPlanCatalogHash(baseline));
  assert.equal(learningPlanMetadataHash([], changed), learningPlanMetadataHash([], baseline));
  assertSafeMetadata(projectLearningPlanCatalogMetadata(changed)); assert.deepEqual(catalog, original);
  const time = structuredClone(changed); time[0].catalog.lessons[0].duration.seconds++;
  assert.notEqual(learningPlanMetadataHash([], time), learningPlanMetadataHash([], baseline));
});
test("metadata strict 계약은 공개 URL·null 접근키·중첩 extra를 허용하지 않음", () => {
  const publicUrl = "https://www.ebsi.co.kr/";
  for (const value of [{ url: publicUrl }, { sourceUrl: null }, { playbackTargetId: null }, { contentHash: "a".repeat(64) },
    { provider: { extra: { url: publicUrl } } }, { conditions: { extra: { sourceUrl: publicUrl } } }]) {
    assert.throws(() => assertSafeMetadata(value), (e: any) => e.code === "METADATA_REPAIR_REQUIRED");
  }
  const candidate = { items: [], assignments: [], catalogSnapshot: [], normalizedDays: [], conditions: { extra: { url: publicUrl } },
    excludedItems: [], progressSnapshot: { progress: [], dailyUsage: [] }, carryoverCandidates: [] } as LearningPlanCandidate;
  assert.throws(() => projectLearningPlanCandidateMetadata(candidate), (e: any) => e.code === "METADATA_REPAIR_REQUIRED");
  assertSafeMetadata({ sourceId: randomUUID(), metadataHash: "a".repeat(64), items: [], title: "1. Introduction" });
  const { url: _none, ...metadata } = source().source;
  const metadataDraft = { ...draft, source: metadata, items: draft.items.map(item => ({ ...item, source: metadata })) };
  assert.match(hashLearningSourceMetadataDraft(metadataDraft), /^[a-f0-9]{64}$/);
});
