import { learningListApi, LearningListError, type LearningListApi } from "./api";
import { emptyDraft } from "./draft";
import type { Binding, RegisterResponse, ReviewResponse, SourceDraft, SourceIssue } from "./types";

type Attempt = { draft: SourceDraft; idempotencyKey: string };
export type LearningListState = { draft: SourceDraft; review: ReviewResponse | null; attempt: Attempt | null;
  registered: RegisterResponse | null; issues: SourceIssue[]; error: string; busy: "review" | "register" | null };
function initial(): LearningListState { return { draft: emptyDraft(), review: null, attempt: null, registered: null, issues: [], error: "", busy: null }; }
const copy = <T>(value: T): T => structuredClone(value);

/** 학생별 초안과 불명확한 등록 시도를 메모리에 보존한다. 새로고침 후에는 복구되지 않는다. */
export class LearningListController {
  private states = new Map<string, LearningListState>();
  private binding: Binding | null = null;
  private abort: AbortController | null = null;
  private generation = 0;
  constructor(private api: LearningListApi = learningListApi, private createKey: () => string = () => crypto.randomUUID()) {}

  selectStudent(binding: Binding | null) {
    this.cancel();
    this.binding = binding ? { ...binding } : null;
    if (binding && !this.states.has(binding.studentId)) this.states.set(binding.studentId, initial());
  }
  private current() { return this.binding ? this.states.get(this.binding.studentId)! : null; }
  getState(): LearningListState | null { const state = this.current(); return state ? copy(state) : null; }
  private cancel() {
    this.generation++; this.abort?.abort(); this.abort = null;
    const state = this.current();
    if (state?.busy) { state.busy = null; state.error = state.attempt ? "등록 결과를 확인하지 못했습니다. 같은 기록으로 재시도해주세요." : "검토가 중단됐습니다."; }
  }
  setDraft(draft: SourceDraft): boolean {
    const state = this.current();
    if (!state || state.attempt) return false;
    this.cancel();
    state.draft = copy(draft); state.review = null; state.registered = null; state.issues = []; state.error = "";
    return true;
  }
  private start(kind: "review" | "register") {
    const state = this.current(); const binding = this.binding;
    if (!state || !binding || this.abort) return null;
    const abort = new AbortController(); this.abort = abort;
    state.busy = kind; state.error = ""; state.issues = [];
    return { state, binding: { ...binding }, abort, generation: this.generation };
  }
  private active(request: NonNullable<ReturnType<LearningListController["start"]>>) {
    return this.generation === request.generation && this.abort === request.abort;
  }
  private fail(request: NonNullable<ReturnType<LearningListController["start"]>>, failure: unknown) {
    if (!this.active(request)) return;
    request.state.error = failure instanceof Error ? failure.message : "목록 요청에 실패했습니다. 다시 시도해주세요.";
    request.state.issues = failure instanceof LearningListError ? copy(failure.issues) : [];
  }
  private finish(request: NonNullable<ReturnType<LearningListController["start"]>>) {
    if (this.active(request)) { request.state.busy = null; this.abort = null; }
  }
  async review() {
    const request = this.start("review"); if (!request) return;
    const draft = copy(request.state.attempt?.draft ?? request.state.draft);
    request.state.review = null;
    try {
      const result = await this.api.review(request.binding.bindingToken, draft, request.abort.signal);
      if (!this.active(request)) return;
      if (result.kind !== "reviewed" || result.stateChanged !== false || !result.reviewToken || !result.contentHash || !result.draft) throw new Error("검토 결과를 확인하지 못했습니다.");
      request.state.review = copy(result);
    } catch (error) { this.fail(request, error); } finally { this.finish(request); }
  }
  async register() {
    const state = this.current();
    if (!state?.review || state.registered || this.abort) return;
    const request = this.start("register"); if (!request) return;
    const attempt = request.state.attempt ?? { draft: copy(request.state.draft), idempotencyKey: this.createKey() };
    request.state.attempt = attempt;
    try {
      const result = await this.api.register(request.binding.bindingToken, copy(attempt.draft), request.state.review!.reviewToken,
        attempt.idempotencyKey, request.abort.signal);
      if (!this.active(request)) return;
      if (result.kind !== "registered" || result.planChanged !== false || typeof result.replayed !== "boolean" ||
        !result.source?.sourceId || !result.source.versionId || result.source.ownerStudentId !== request.binding.studentId) {
        throw new Error("등록 결과를 확인하지 못했습니다. 같은 내용과 키로 재시도해주세요.");
      }
      request.state.registered = copy(result); request.state.attempt = null;
    } catch (error) { this.fail(request, error); } finally { this.finish(request); }
  }
}
