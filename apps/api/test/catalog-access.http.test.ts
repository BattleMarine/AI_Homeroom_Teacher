import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { registerLearningSourceRoutes } from "../src/learning-source/learning-source.routes.js";
import { createStudentBinding } from "../src/llm-chat/student-binding.js";
import type { CourseCatalogAccessRepository } from "../src/course-catalog/course-catalog.access.js";

const publicUrl = "https://www.ebsi.co.kr/";
function fixture(repository: CourseCatalogAccessRepository) {
  const app = Fastify(), binding = createStudentBinding();
  let metadataReads = 0, studentChecks = 0;
  registerLearningSourceRoutes(app, { binding, directory: { async listStudentTargets() { return []; },
    async assertStudentExists(id) { assert.equal(id, "fixture-student"); studentChecks++; } },
    catalogAccess: repository, catalog: { async listCourses() { throw new Error("사용하지 않는 조회"); },
      async getCourseCatalog() { metadataReads++; throw new Error("access 조회는 metadata 저장소를 읽지 않는다."); },
      async getDefaultCourseCatalog() { throw new Error("사용하지 않는 조회"); } } });
  const token = binding.issue("fixture-student").bindingToken;
  return { app, token, metadataReads: () => metadataReads, studentChecks: () => studentChecks,
    post: (courseId: string, bindingToken = token) => app.inject({ method: "POST", url: `/api/learning-sources/catalogs/${courseId}/access/query`, payload: { bindingToken } }) };
}

test("카탈로그 별도 access HTTP는 학생 검증 후 공개 주소·실제 항목ID만 반환", async () => {
  const f = fixture({ async readCourseAccess(courseId) {
    assert.equal(courseId, "course-1");
    return { sourceUrl: publicUrl, items: [{ itemId: "lesson-1", url: null }, { itemId: "lesson-2", url: "https://private.invalid/player?token=synthetic" }] };
  } });
  try {
    const response = await f.post("course-1"); assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { access: { sourceUrl: publicUrl, items: [{ itemId: "lesson-1", url: null }, { itemId: "lesson-2", url: null }] } });
    assert.equal(response.headers["cache-control"], "no-store"); assert.equal(f.metadataReads(), 0); assert.equal(f.studentChecks(), 1);
  } finally { await f.app.close(); }
});

test("카탈로그 access 부재404와 주소 없는 정상강좌200을 구분", async () => {
  const f = fixture({ async readCourseAccess(courseId) { return courseId === "missing" ? undefined : { sourceUrl: null, items: [{ itemId: "lesson-1", url: null }] }; } });
  try {
    assert.equal((await f.post("missing")).statusCode, 404);
    const response = await f.post("course-1"); assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { access: { sourceUrl: null, items: [{ itemId: "lesson-1", url: null }] } });
    assert.equal(f.metadataReads(), 0);
  } finally { await f.app.close(); }
});

test("학생 선택 전 공개 GET도 같은 별도 저장소로200/404/503을 구분", async () => {
  const f = fixture({ async readCourseAccess(courseId) {
    if (courseId === "missing") return undefined;
    if (courseId === "unavailable") throw new Error("접근 저장소 장애");
    return { sourceUrl: publicUrl, items: [{ itemId: "lesson-1", url: null }] };
  } });
  try {
    const get = (courseId: string) => f.app.inject({ method: "GET", url: `/api/course-catalogs/${courseId}/access` });
    const response = await get("course-1"); assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { access: { sourceUrl: publicUrl, items: [{ itemId: "lesson-1", url: null }] } });
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal((await get("missing")).statusCode, 404); assert.equal((await get("unavailable")).statusCode, 503);
    assert.equal(f.studentChecks(), 0); assert.equal(f.metadataReads(), 0);
  } finally { await f.app.close(); }
});

test("access 저장소 장애는503으로 알리고 기존metadata/raw/mock으로 대체하지 않음", async () => {
  const f = fixture({ async readCourseAccess() { throw new Error("DB fixture 장애"); } });
  try {
    const response = await f.post("course-1"); assert.equal(response.statusCode, 503);
    assert.equal(response.json().code, "SOURCE_ACCESS_UNAVAILABLE"); assert.equal(f.metadataReads(), 0);
  } finally { await f.app.close(); }
});

test("학생 binding 실패는 access 저장소 호출 전에 차단", async () => {
  let calls = 0;
  const f = fixture({ async readCourseAccess() { calls++; return undefined; } });
  try {
    assert.equal((await f.post("course-1", "invalid")).statusCode, 401); assert.equal(calls, 0); assert.equal(f.studentChecks(), 0);
  } finally { await f.app.close(); }
});

test("접근 항목ID에 실행 주소가 잘못 저장되어도 원문을 노출하거나 raw로 대체하지 않음", async () => {
  const marker = "synthetic-private-token";
  const f = fixture({ async readCourseAccess() { return { sourceUrl: null,
    items: [{ itemId: `https://private.invalid/player?token=${marker}`, url: null }] }; } });
  try {
    const response = await f.post("course-1"); assert.equal(response.statusCode, 503);
    assert.equal(response.body.includes(marker), false); assert.equal(f.metadataReads(), 0);
  } finally { await f.app.close(); }
});
