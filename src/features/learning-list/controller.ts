import { learningListApi, LearningListError, validDuplicates, type LearningListApi } from "./api";
import { draftAccess, emptyDraft, metadataOnlyDraft } from "./draft";
import type { Binding, RegisterResponse, RestoredDuplicate, ReviewResponse, SourceAccessInput, SourceDraft, SourceIssue, UserSource } from "./types";
import { publicSourceUrlIssues } from "../../../apps/api/src/learning-source/learning-source.public-url";

type Attempt = { draft: SourceDraft; idempotencyKey: string; duplicateConfirmation?: string; metadataOnly?: boolean; access?: SourceAccessInput; excludeAccess?: boolean };
export type LearningListState = { draft: SourceDraft; review: ReviewResponse | null; attempt: Attempt | null;
  registered: RegisterResponse | null; restored: UserSource | null; issues: SourceIssue[]; error: string; busy: "review" | "register" | "restore" | null;
  duplicateAccepted: boolean; needsDuplicateReconfirmation: boolean; reviewInput: SourceDraft | null; reviewAccess?: SourceAccessInput; metadataOnlyReview: boolean };
function initial(): LearningListState { return { draft: emptyDraft(), review: null, attempt: null, registered: null, restored: null, issues: [], error: "", busy: null, duplicateAccepted: false, needsDuplicateReconfirmation: false, reviewInput: null, reviewAccess: undefined, metadataOnlyReview: false }; }
const copy = <T>(value: T): T => structuredClone(value);
function verifyReview(result: ReviewResponse) {
  if (result.kind !== "reviewed" || result.stateChanged !== false || !result.reviewToken || !result.metadataHash || !result.draft || !validDuplicates(result.duplicates))
    throw new Error("중복 확인을 포함한 검토 결과를 확인하지 못했습니다.");
}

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
    if (state?.busy) {
      if (state.busy === "restore") {
        state.review = null; state.error = "숨김 해제 결과를 확인하지 못했습니다. 목록을 다시 조회해주세요.";
      } else state.error = state.attempt ? "등록 결과를 확인하지 못했습니다. 같은 기록으로 재시도해주세요." : "검토가 중단됐습니다.";
      state.busy = null;
    }
  }
  setDraft(draft: SourceDraft): boolean {
    const state = this.current();
    if (!state || state.attempt || state.busy === "restore") return false;
    this.cancel();
    state.draft = copy(draft); state.review = null; state.reviewInput = null; state.reviewAccess = undefined; state.metadataOnlyReview = false; state.registered = null; state.restored = null; state.issues = []; state.error = ""; state.duplicateAccepted = false; state.needsDuplicateReconfirmation = false;
    return true;
  }
  cancelReview(): boolean { const state = this.current(); if (!state || state.busy || (state.attempt && !state.needsDuplicateReconfirmation)) return false;
    state.review = null; state.reviewInput = null; state.reviewAccess = undefined; state.metadataOnlyReview = false; state.attempt = null; state.restored = null; state.duplicateAccepted = false; state.needsDuplicateReconfirmation = false; state.error = ""; return true; }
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
  private start(kind: NonNullable<LearningListState["busy"]>) {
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
    const input = state.attempt?.draft ?? metadataOnlyDraft(state.draft);
    const access = state.attempt ? state.attempt.access : options?.metadataOnly ? undefined : draftAccess(state.draft);
    // 새 일반 검토는 원 입력을 검사해 행 위치를 보존한다. 명시적 주소 제외는 제외된 사본만 검사한다.
    const issues = state.attempt ? [...publicSourceUrlIssues(input), ...publicSourceUrlIssues(access)]
      : publicSourceUrlIssues(options?.metadataOnly ? input : state.draft);
    if (issues.length) { state.issues = issues; state.error = "검증되지 않은 링크가 있어 전송하지 않았습니다. 입력은 유지됩니다."; return; }
    const request = this.start("review"); if (!request) return;
    const draft = copy(input); const frozenAccess = copy(access);
    // 기존 검토 결과는 새 검토가 성공했을 때만 교체한다. 미확정 등록의 원 토큰을 잃지 않는다.
    try {
      const metadataOnly = request.state.attempt ? !!request.state.attempt.metadataOnly : true;
      const result = await this.api.review(request.binding.bindingToken, draft, request.abort.signal, metadataOnly, frozenAccess);
      if (!this.active(request)) return;
      verifyReview(result);
      request.state.review = copy(result); request.state.restored = null;
      request.state.reviewInput = copy(draft); request.state.reviewAccess = copy(frozenAccess);
      request.state.metadataOnlyReview = request.state.attempt ? !!request.state.attempt.excludeAccess : !!options?.metadataOnly;
      if (!request.state.attempt) request.state.duplicateAccepted = false;
    } catch (error) {
      this.fail(request, error);
      if (this.active(request) && request.state.attempt && !request.state.attempt.metadataOnly && error instanceof LearningListError &&
        ["ACCESS_SEPARATION_REQUIRED", "INVALID_REQUEST", "INVALID_SOURCE_DRAFT"].includes(error.code)) {
        request.state.error = "기존 형식의 등록 시도를 서버가 처리하지 못했습니다. 같은 시도의 내용과 키는 유지됩니다. 등록 목록을 직접 조회해 결과를 확인해주세요.";
      }
    } finally { this.finish(request); }
  }
  async restoreDuplicate(sourceId: string, versionId: string): Promise<RestoredDuplicate | null> {
    const state = this.current(), review = state?.review;
    if (!state || !review || !state.reviewInput || state.attempt || state.registered || !review.duplicates.matches.some(match =>
      match.sourceId === sourceId && match.versionId === versionId && match.hidden && match.matchedBy.sameComposition)) return null;
    const request = this.start("restore"); if (!request) return null;
    const { binding: { bindingToken, studentId }, abort: { signal } } = request;
    state.restored = null; state.duplicateAccepted = false;
    let restored = false;
    try {
      if ((await this.api.restore(bindingToken, review.reviewToken, copy(review.draft), sourceId, versionId, signal)).restored !== true)
        throw new Error("목록의 숨김 해제 결과를 확인하지 못했습니다.");
      restored = true;
      if (!this.active(request)) return null;
      const [{ sources }, { source }] = await Promise.all([
        this.api.query(bindingToken, signal), this.api.queryVersion(bindingToken, sourceId, versionId, signal),
      ]);
      if (!this.active(request)) return null;
      if (!Array.isArray(sources) || sources.some(item => item.ownerStudentId !== studentId) ||
        !sources.some(item => item.sourceId === sourceId && item.versionId === versionId) || source?.ownerStudentId !== studentId ||
        source.sourceId !== sourceId || source.versionId !== versionId || !Array.isArray(source.items))
        throw new Error("숨김 해제한 목록의 학생 또는 버전이 일치하지 않습니다.");

      // 숨김 여부가 바뀌면 별도 등록에 쓰는 중복 확인 기준도 다시 받는다.
      const current = await this.api.review(bindingToken, copy(state.reviewInput), signal, true, copy(state.reviewAccess));
      if (!this.active(request)) return null;
      verifyReview(current);
      if (current.metadataHash !== review.metadataHash || !current.duplicates.matches.some(match =>
        match.sourceId === sourceId && match.versionId === versionId && match.matchedBy.sameComposition && !match.hidden))
        throw new Error("목록의 최신 상태를 확인하지 못했습니다.");
      state.review = copy(current); state.restored = copy(source);
      return copy({ source, sources });
    } catch (error) {
      this.fail(request, error);
      if (this.active(request) && restored) {
        state.review = null;
        state.error = "숨김 해제는 저장됐지만 새 목록 상태를 확인하지 못했습니다. 등록 목록을 다시 조회하거나 새로 검토해주세요.";
      }
      return null;
    } finally { this.finish(request); }
  }
  async register() {
    const state = this.current();
    if (!state?.review || !state.reviewInput || state.registered || this.abort) return;
    if (state.needsDuplicateReconfirmation || (!state.attempt && state.review.duplicates.matches.length > 0 && !state.duplicateAccepted)) {
      state.error = "기존 목록을 확인하고 별도 등록을 명시적으로 선택해주세요."; return;
    }
    const issues = [...publicSourceUrlIssues(state.attempt?.draft ?? state.reviewInput), ...publicSourceUrlIssues(state.attempt ? state.attempt.access : state.reviewAccess)];
    if (issues.length) { state.issues = issues; state.error = "검증되지 않은 링크가 있어 전송하지 않았습니다. 입력은 유지됩니다."; return; }
    const request = this.start("register"); if (!request) return;
    const attempt = request.state.attempt ?? { draft: copy(request.state.reviewInput!), access: copy(request.state.reviewAccess), idempotencyKey: this.createKey(), metadataOnly: true, excludeAccess: request.state.metadataOnlyReview,
      ...(request.state.review!.duplicates.matches.length && request.state.review!.duplicates.confirmation ? { duplicateConfirmation: request.state.review!.duplicates.confirmation } : {}) };
    request.state.attempt = attempt;
    try {
      const result = await this.api.register(request.binding.bindingToken, copy(attempt.draft), request.state.review!.reviewToken,
        attempt.idempotencyKey, request.abort.signal, attempt.duplicateConfirmation, attempt.metadataOnly, copy(attempt.access));
      if (!this.active(request)) return;
      if (result.kind !== "registered" || result.planChanged !== false || typeof result.replayed !== "boolean" ||
        !result.source?.sourceId || !result.source.versionId || result.source.ownerStudentId !== request.binding.studentId) {
        throw new Error("등록 결과를 확인하지 못했습니다. 같은 내용과 키로 재시도해주세요.");
      }
      request.state.registered = copy(result); request.state.attempt = null;
    } catch (error) {
      this.fail(request, error);
      if (this.active(request) && error instanceof LearningListError && !attempt.metadataOnly &&
        ["ACCESS_SEPARATION_REQUIRED", "INVALID_REQUEST", "INVALID_SOURCE_DRAFT"].includes(error.code)) {
        request.state.error = "기존 형식의 등록 시도를 서버가 처리하지 못했습니다. 같은 시도의 내용과 키는 유지됩니다. 등록 목록을 직접 조회해 결과를 확인해주세요.";
      }
      if (this.active(request) && error instanceof LearningListError && error.status === 409 && error.code === "SOURCE_DUPLICATE_CONFIRMATION_REQUIRED") {
        request.state.duplicateAccepted = false; request.state.needsDuplicateReconfirmation = true;
        if (error.duplicates && request.state.review) request.state.review = { ...request.state.review, duplicates: copy(error.duplicates) };
        else request.state.review = null;
        request.state.error = "기존 목록이 바뀌어 다시 확인해야 합니다. 같은 시도의 내용과 키는 유지됩니다.";
      }
    } finally { this.finish(request); }
  }
}
