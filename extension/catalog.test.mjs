import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, ebsiLink, readHealth, readCourses, readCatalog, readPublicCatalogAccess } from "./src/catalog.ts";

globalThis.__EXTENSION_API_ORIGIN__ = "https://example.invalid";
const signal = new AbortController().signal;
const course = { id: "course-1", title: "강좌" };
const lesson = { id: "lesson-1", courseId: "course-1", title: "강의" };
test("EBSi HTTPS 링크만 허용하고 위장 주소와 사용자 정보는 거절", () => {
  assert.ok(ebsiLink("https://www.ebsi.co.kr/"));
  assert.ok(ebsiLink("https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123"));
  for (const value of [null, "", "javascript:alert(1)", "http://www.ebsi.co.kr/", "https://ebsi.co.kr.example.org/", "https://user@ebsi.co.kr/", "https://ebsi.co.kr:444/", "https://www.ebsi.co.kr/course", "https://www.ebsi.co.kr/ebs/lms/player/retrieveLmsPlayerHtml5.ebs?lessonId=LS123"]) assert.equal(ebsiLink(value), null);
});
test("정상 읽기는 GET만 사용하며 쿠키와 리디렉션을 허용하지 않음", async () => {
  const original = globalThis.fetch; const requests = [];
  globalThis.fetch = async (url, options) => { requests.push({ url, options });
    if (url.endsWith("/health")) return Response.json({ status: "ok", service: "ai-homeroom-api" });
    if (url.endsWith("/course-catalogs")) return Response.json({ courses: [course] });
    return Response.json({ courseCatalog: { course, lessons: [lesson] } }); };
  try {
    await readHealth(signal); assert.equal((await readCourses(signal)).length, 1); assert.equal((await readCatalog(course.id, signal)).lessons.length, 1);
    for (const request of requests) { assert.equal(request.options.method, "GET"); assert.equal(request.options.credentials, "omit"); assert.equal(request.options.redirect, "error"); }
  } finally { globalThis.fetch = original; }
});
test("네트워크·HTTP·형식 오류 및 다른 강좌 강의는 구분해 거절", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new Error("offline"); };
    await assert.rejects(readHealth(signal), error => error instanceof ApiError && error.kind === "network");
    globalThis.fetch = async () => new Response("", { status: 503 });
    await assert.rejects(readHealth(signal), error => error.kind === "http");
    globalThis.fetch = async () => new Response("invalid");
    await assert.rejects(readHealth(signal), error => error.kind === "response");
    globalThis.fetch = async () => Response.json({ courseCatalog: { course, lessons: [{ ...lesson, courseId: "other" }] } });
    await assert.rejects(readCatalog(course.id, signal), error => error.kind === "response");
    await assert.rejects(readCatalog("../bad", signal), error => error.kind === "response");
  } finally { globalThis.fetch = original; }
});
test("학생 결속 없는 공개 접근정보를 별도 조회하고 형식과 오류를 구분", async () => {
  const original = globalThis.fetch; let request;
  try {
    globalThis.fetch = async (url, options) => { request = { url, options }; return Response.json({ access: { sourceUrl: null, items: [{ itemId: "lesson-1", url: null }] } }); };
    assert.deepEqual(await readPublicCatalogAccess("course-1", signal), { sourceUrl: null, items: [{ itemId: "lesson-1", url: null }] });
    assert.ok(request.url.endsWith("/api/course-catalogs/course-1/access")); assert.equal(request.options.method, "GET");
    assert.equal(request.options.credentials, "omit"); assert.equal(request.options.body, undefined);
    globalThis.fetch = async () => new Response("", { status: 503 });
    await assert.rejects(readPublicCatalogAccess("course-1", signal), error => error.kind === "http");
    globalThis.fetch = async () => Response.json({ access: { sourceUrl: null, items: [{ itemId: "lesson", url: null }, { itemId: "lesson", url: null }] } });
    await assert.rejects(readPublicCatalogAccess("course-1", signal), error => error.kind === "response");
  } finally { globalThis.fetch = original; }
});
