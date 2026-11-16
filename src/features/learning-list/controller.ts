import { learningListApi, LearningListError, validDuplicates, type LearningListApi } from "./api";
import { emptyDraft, metadataOnlyDraft } from "./draft";
import type { Binding, RegisterResponse, ReviewResponse, SourceDraft, SourceIssue } from "./types";
import { publicSourceUrlIssues } from "../../../apps/api/src/learning-source/learning-source.public-url";

type Attempt = { draft: SourceDraft; idempotencyKey: string; duplicateConfirmation?: string; metadataOnly?: boolean };
export type LearningListState = { draft: SourceDraft; review: ReviewResponse | null; attempt: Attempt | null;
  registered: RegisterResponse | null; issues: SourceIssue[]; error: string; busy: "review" | "register" | null;
  duplicateAccepted: boolean; needsDuplicateReconfirmation: boolean; reviewInput: SourceDraft | null; metadataOnlyReview: boolean };
function initial(): LearningListState { return { draft: emptyDraft(), review: null, attempt: null, registered: null, issues: [], error: "", busy: null, duplicateAccepted: false, needsDuplicateReconfirmation: false, reviewInput: null, metadataOnlyReview: false }; }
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
    state.draft = copy(draft); state.review = null; state.reviewInput = null; state.metadataOnlyReview = false; state.registered = null; state.issues = []; state.error = ""; state.duplicateAccepted = false; state.needsDuplicateReconfirmation = false;
    return true;
  }
  cancelReview(): boolean { const state = this.current(); if (!state || state.busy || (state.attempt && !state.needsDuplicateReconfirmation)) return false;
    state.review = null; state.reviewInput = null; state.metadataOnlyReview = false; state.attempt = null; state.duplicateAccepted = false; state.needsDuplicateReconfirmation = false; state.error = ""; return true; }
  confirmDuplicate(): boolean {
    const state = this.current(); if (!state?.review || state.busy || (state.attempt && !state.needsDuplicateReconfirmation)) return false;
    state.duplicateAccepted = true;
    if (state.attempt && state.needsDuplicateReconfirmation) {
      const confirmation = state.review.duplicates.confirmation;
      state.attempt = { ...state.attempt, duplicateConfirmation: confirmation ?? undefined };
      state.needsDuplicateReconfirmation = false;
    }
    state.error = ""; return true;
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
  async review(options?: { metadataOnly?: boolean }) {
    const state = this.current(); if (!state) return;
    if (options?.metadataOnly && state.attempt) { state.error = "결과가 불명확한 등록을 먼저 같은 내용으로 확인해주세요."; return; }
    const input = state.attempt?.draft ?? (options?.metadataOnly ? metadataOnlyDraft(state.draft) : state.draft);
    const issues = publicSourceUrlIssues(input);
    if (issues.length) { state.issues = issues; state.error = "검증되지 않은 링크가 있어 전송하지 않았습니다. 입력은 유지됩니다."; return; }
    const request = this.start("review"); if (!request) return;
    const draft = copy(input);
    request.state.review = null; request.state.reviewInput = null;
    try {
      const metadataOnly = !!(request.state.attempt?.metadataOnly ?? options?.metadataOnly);
      const result = await this.api.review(request.binding.bindingToken, draft, request.abort.signal, metadataOnly);
      if (!this.active(request)) return;
      if (result.kind !== "reviewed" || result.stateChanged !== false || !result.reviewToken || !(result.metadataHash || result.contentHash) || !result.draft || !validDuplicates(result.duplicates)) throw new Error("중복 확인을 포함한 검토 결과를 확인하지 못했습니다.");
      request.state.review = copy(result);
      request.state.reviewInput = copy(draft); request.state.metadataOnlyReview = !!(request.state.attempt?.metadataOnly ?? options?.metadataOnly);
      if (!request.state.attempt) request.state.duplicateAccepted = false;
    } catch (error) { this.fail(request, error); } finally { this.finish(request); }
  }
  async register() {
    const state = this.current();
    if (!state?.review || !state.reviewInput || state.registered || this.abort) return;
    if (state.needsDuplicateReconfirmation || (!state.attempt && state.review.duplicates.matches.length > 0 && !state.duplicateAccepted)) {
      state.error = "기존 목록을 확인하고 별도 등록을 명시적으로 선택해주세요."; return;
    }
    const issues = publicSourceUrlIssues(state.attempt?.draft ?? state.reviewInput);
    if (issues.length) { state.issues = issues; state.error = "검증되지 않은 링크가 있어 전송하지 않았습니다. 입력은 유지됩니다."; return; }
    const request = this.start("register"); if (!request) return;
    const attempt = request.state.attempt ?? { draft: copy(request.state.reviewInput!), idempotencyKey: this.createKey(), metadataOnly: request.state.metadataOnlyReview,
      ...(request.state.review!.duplicates.matches.length && request.state.review!.duplicates.confirmation ? { duplicateConfirmation: request.state.review!.duplicates.confirmation } : {}) };
    request.state.attempt = attempt;
    try {
      const result = await this.api.register(request.binding.bindingToken, copy(attempt.draft), request.state.review!.reviewToken,
        attempt.idempotencyKey, request.abort.signal, attempt.duplicateConfirmation, attempt.metadataOnly);
      if (!this.active(request)) return;
      if (result.kind !== "registered" || result.planChanged !== false || typeof result.replayed !== "boolean" ||
        !result.source?.sourceId || !result.source.versionId || result.source.ownerStudentId !== request.binding.studentId) {
        throw new Error("등록 결과를 확인하지 못했습니다. 같은 내용과 키로 재시도해주세요.");
      }
      request.state.registered = copy(result); request.state.attempt = null;
    } catch (error) {
      this.fail(request, error);
      if (this.active(request) && error instanceof LearningListError && error.status === 409 && error.code === "SOURCE_DUPLICATE_CONFIRMATION_REQUIRED") {
        request.state.duplicateAccepted = false; request.state.needsDuplicateReconfirmation = true;
        if (error.duplicates && request.state.review) request.state.review = { ...request.state.review, duplicates: copy(error.duplicates) };
        else request.state.review = null;
        request.state.error = "기존 목록이 바뀌어 다시 확인해야 합니다. 같은 시도의 내용과 키는 유지됩니다.";
      }
    } finally { this.finish(request); }
  }
}
