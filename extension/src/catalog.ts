declare const __EXTENSION_API_ORIGIN__: string;
import { isVerifiedPublicSourceUrl } from "../../apps/api/src/learning-source/learning-source.public-url";

type Course = { id: string; title: string };
type Lesson = { id: string; courseId: string; title: string };
export type Catalog = { course: Course; lessons: Lesson[] };
export type PublicCatalogAccess = { sourceUrl: string | null; items: Array<{ itemId: string; url: string | null }> };
export type ApiErrorKind = "network" | "http" | "response";
export class ApiError extends Error {
  constructor(public kind: ApiErrorKind, message: string) { super(message); }
}
const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 1000;
const id = (value: unknown): value is string => typeof value === "string" && /^[\p{L}\p{N}_-]{1,200}$/u.test(value);
function course(value: unknown): value is Course {
  return object(value) && id(value.id) && text(value.title);
}
function lesson(value: unknown): value is Lesson {
  return object(value) && id(value.id) && id(value.courseId) && text(value.title);
}
export function ebsiLink(value: unknown): string | null {
  return isVerifiedPublicSourceUrl(value) ? value.trim() : null;
}
async function get(path: string, signal: AbortSignal): Promise<unknown> {
  let response: Response;
  try { response = await fetch(__EXTENSION_API_ORIGIN__ + path, { method: "GET", credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) }); }
  catch { throw new ApiError("network", "서버에 연결하지 못했습니다. 연결 상태를 확인한 뒤 다시 읽어주세요."); }
  if (!response.ok) throw new ApiError("http", `서버가 요청을 거절했습니다. (HTTP ${response.status}) 다시 읽어주세요.`);
  try { return await response.json(); }
  catch { throw new ApiError("response", "서버 응답을 읽을 수 없습니다. 다시 읽어주세요."); }
}
const invalid = (): never => { throw new ApiError("response", "서버 응답 형식이 올바르지 않습니다. 다시 읽어주세요."); };
export async function readHealth(signal: AbortSignal): Promise<void> {
  const value = await get("/api/health", signal);
  if (!object(value) || value.status !== "ok" || value.service !== "ai-homeroom-api") invalid();
}
export async function readCourses(signal: AbortSignal): Promise<Course[]> {
  const value = await get("/api/course-catalogs", signal);
  if (!object(value) || !Array.isArray(value.courses) || !value.courses.every(course) || new Set(value.courses.map(entry => entry.id)).size !== value.courses.length) return invalid();
  return value.courses;
}
export async function readCatalog(courseId: string, signal: AbortSignal): Promise<Catalog> {
  if (!id(courseId)) return invalid();
  const value = await get("/api/course-catalogs/" + encodeURIComponent(courseId), signal);
  if (!object(value) || !object(value.courseCatalog) || !course(value.courseCatalog.course) ||
    value.courseCatalog.course.id !== courseId || !Array.isArray(value.courseCatalog.lessons) ||
    !value.courseCatalog.lessons.every(lesson) || value.courseCatalog.lessons.some(entry => entry.courseId !== courseId) ||
    new Set(value.courseCatalog.lessons.map(entry => entry.id)).size !== value.courseCatalog.lessons.length) return invalid();
  return { course: value.courseCatalog.course, lessons: value.courseCatalog.lessons };
}
export async function readPublicCatalogAccess(courseId: string, signal: AbortSignal): Promise<PublicCatalogAccess> {
  if (!id(courseId)) return invalid();
  const value = await get(`/api/course-catalogs/${encodeURIComponent(courseId)}/access`, signal);
  if (!object(value) || !object(value.access) || !(value.access.sourceUrl === null || typeof value.access.sourceUrl === "string") ||
    !Array.isArray(value.access.items) || !value.access.items.every(item => object(item) && id(item.itemId) && (item.url === null || typeof item.url === "string")) ||
    new Set(value.access.items.map(item => item.itemId)).size !== value.access.items.length) return invalid();
  return { sourceUrl: value.access.sourceUrl, items: value.access.items as PublicCatalogAccess["items"] };
}
