import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { projectLearningPlanSourceMetadata, assertSafeMetadata, hashLearningSourceMetadataDraft } from "../src/learning-source/learning-source.metadata.js";
import { learningPlanMetadataHash, projectLearningPlanCatalogMetadata, projectLearningPlanCandidateMetadata } from "../src/learning-plan/learning-plan.metadata.js";
import { createFileCourseCatalogRepository } from "../src/course-catalog/course-catalog.file-repository.js";
import { createMetadataSourceFixture } from "./helpers/canonical-source-fixture.js";

const privateUrl = "https://private.invalid/player?sig=metadata-fixture";
const source = () => createMetadataSourceFixture({ sourceId: randomUUID(), versionId: randomUUID(), ownerStudentId: "fixture-student",
  title: "기초 학습", subjectCode: "검증", items: [{ itemId: randomUUID(), title: "첫 강의", sequence: 1, durationSeconds: 120 }] });

test("단일 metadata snapshot은 주소/원형 hash/감사 시각을 받지 않고 별도 접근 상태에 독립", () => {
  const original = source(), before = structuredClone(original), baseline = learningPlanMetadataHash([original]);
  assert.deepEqual(projectLearningPlanSourceMetadata(original), original);
  for (const extra of [{ source: { ...original.source, url: null } }, { contentHash: "a".repeat(64) }, { createdAt: "2026-11-17" }])
    assert.throws(() => projectLearningPlanSourceMetadata({ ...original, ...extra } as any));
  const access = { sourceUrl: privateUrl }; access.sourceUrl = "https://www.ebsi.co.kr/";
  assert.equal(learningPlanMetadataHash([original]), baseline); assert.deepEqual(original, before);
});
test("메타데이터 시간/순서/소유·항목 식별자 변조는 기존 hash에서 감지", () => {
  const original = source();
  const mutations = [
    (s: ReturnType<typeof source>) => { s.items[0].durationSeconds++; },
    (s: ReturnType<typeof source>) => { s.items[0].sequence++; },
    (s: ReturnType<typeof source>) => { s.ownerStudentId = "other"; },
    (s: ReturnType<typeof source>) => { s.items[0].itemId = randomUUID(); },
  ];
  for (const mutate of mutations) {
    const changed = structuredClone(original); mutate(changed);
    assert.throws(() => projectLearningPlanSourceMetadata(changed), (e: any) => e.code === "SOURCE_CONTENT_CHANGED");
    const rehashed = createMetadataSourceFixture(changed);
    assert.notEqual(learningPlanMetadataHash([rehashed]), learningPlanMetadataHash([original]));
  }
  const text = createMetadataSourceFixture({ ...original, title: `설명 ${privateUrl} 이후` });
  assert.equal(projectLearningPlanSourceMetadata(text).title, text.title);
});
test("카탈로그 metadata는 명시 접근키를 거절하고 실제 초·순서 변경을 해시에 반영", async () => {
  const catalog = await createFileCourseCatalogRepository().getDefaultCourseCatalog(), before = structuredClone(catalog);
  const baseline = [{ subjectCode: catalog.course.primarySubject, catalog }];
  assertSafeMetadata(projectLearningPlanCatalogMetadata(baseline));
  for (const key of ["sourceUrl", "playbackTargetId"]) {
    const changed = structuredClone(baseline); (changed[0].catalog.lessons[0] as any)[key] = null;
    assert.throws(() => learningPlanMetadataHash([], changed));
  }
  const changed = structuredClone(baseline); changed[0].catalog.lessons[0].duration.seconds++;
  assert.notEqual(learningPlanMetadataHash([], changed), learningPlanMetadataHash([], baseline)); assert.deepEqual(catalog, before);
});
test("metadata 구조 검사는 중첩 접근키/표시 사본을 거절하되 원문 텍스트를 바꾸지 않음", () => {
  for (const value of [{ url: null }, { sourceUrl: null }, { playbackTargetId: null }, { contentHash: "a".repeat(64) },
    { provider: { extra: { url: privateUrl } } }, { conditions: { extra: { sourceUrl: privateUrl } } }])
    assert.throws(() => assertSafeMetadata(value));
  assertSafeMetadata({ title: privateUrl }); assertSafeMetadata({ title: "1. Introduction" });
  assert.throws(() => projectLearningPlanCandidateMetadata({ snapshotSchema: "metadata-v1", items: [], assignments: [], catalogSnapshot: [],
    normalizedDays: [], conditions: { extra: { url: privateUrl } }, excludedItems: [], progressSnapshot: null, carryoverCandidates: [] }));
  const s = source();
  assert.match(hashLearningSourceMetadataDraft({ title: s.title, subjectCode: s.subjectCode, source: s.source, orderConfirmed: true,
    items: s.items.map(({ itemId: _id, ...item }) => item) }), /^[a-f0-9]{64}$/);
});
