import { randomUUID } from "node:crypto";
import { markProposalSaveEntry } from "./learning-plan.proposal-boundary.js";
import { learningPlanConfirmationView } from "./learning-plan.confirm-view.js";
import { learningPlanMetadataHash, normalizeLearningPlanMetadataInputs, normalizeLearningPlanMetadataSources,
  projectLearningPlanCandidateMetadata, projectLearningPlanCatalogMetadata } from "./learning-plan.metadata.js";
import { LearningPlanInputError, addPlanDays, lastLearningPlanEstimateDate, normalizeLearningPlanDays, seoulToday, validPlanDate,
  type LearningPlanConditions, type LearningPlanStudyConditions } from "./learning-plan.calendar.js";
import { normalizeLearningPlanCatalogs } from "./learning-plan.catalog.js";
import { scheduleLearningPlan, type LearningPlanScheduleResult } from "./learning-plan.scheduler.js";
import { validateLearningPlanSegments } from "./learning-plan.validation.js";
import { sourceSelectionsOf, splitLearningPlanSourceSelections } from "./learning-plan.sources.js";
import { effectiveLearningPositionSeconds, sameLearningStartPoint } from "../learning-source/learning-source.start-point.js";
import type { LearningPlanSourceSelection, LearningPlanFormat } from "./learning-plan.repository.js";
import { LearningPlanRepositoryError, type LearningPlanBasis, type LearningPlanCandidate, type LearningPlanJsonObject,
  type LearningPlanReadBasisResult, type LearningPlanRepository, type LearningPlanSelection, type LearningPlanStoredItem } from "./learning-plan.repository.js";

export type CreateLearningPlanInput = {
  sourceSelections?: LearningPlanSourceSelection[];
  studentId: string; selections: LearningPlanSelection[]; startDate?: string; deadlineDate: string;
  availableSecondsPerDay: number; dateOverrides?: Array<{ date: string; totalSeconds: number }>;
  restWeekdays?: number[]; maxItemsPerDay?: number;
};
export type EstimateLearningPlanInput = Omit<CreateLearningPlanInput, "deadlineDate"> & { deadlineDate?: string };
export type RebalanceLearningPlanInput = {
  sourceSelections?: LearningPlanSourceSelection[];
  studentId: string; planId: string; expectedBasis: LearningPlanBasis; fromDate?: string; selections?: LearningPlanSelection[];
  deadlineDate?: string; availableSecondsPerDay?: number; preserveToday?: boolean; dateOverrides?: Array<{ date: string; totalSeconds: number }>;
  restWeekdays?: number[]; maxItemsPerDay?: number | null;
  dateOverrideUpdates?: LearningPlanConditions["dateOverrides"];
  todayTime?: { mode: "total" | "additional"; seconds: number };
  forceRebalance?: boolean;
};
export type AdjustLearningPlanInput = { studentId: string; planId: string; expectedBasis: LearningPlanBasis;
  moves: Array<{ segmentKey: string; date: string; order: number }> };

/** 조회 결과가 비어 있는 경우만 식별하며 기존 도구의 NOT_FOUND 계약은 유지한다. */
export class CurrentLearningPlanNotFoundError extends LearningPlanRepositoryError {
  constructor() { super("NOT_FOUND", "학습 계획이 없습니다."); }
}

export function createLearningPlanService(repository: LearningPlanRepository, now: () => Date = () => new Date(), format: LearningPlanFormat = "legacy") {
  async function readMetadataBasis(input: Parameters<LearningPlanRepository["readBasis"]>[0]) {
    const read = await repository.readBasis(input);
    if (input.sourceSelections !== undefined && !Array.isArray(read.sourceSnapshots))
      throw new LearningPlanInputError("INVALID_SOURCE_SNAPSHOT", "선택한 원본의 실제 메타데이터가 누락되었습니다.");
    const sources = normalizeLearningPlanMetadataSources(read.sourceSnapshots ?? []).sourceSnapshots;
    const catalogs = projectLearningPlanCatalogMetadata(read.catalogSnapshot);
    return { ...read, sourceSnapshots: sources, catalogSnapshot: catalogs,
      basis: { ...read.basis, catalogHash: learningPlanMetadataHash(sources, catalogs) } };
  }
  function sourcesOf(basis: LearningPlanReadBasisResult) {
    if (basis.version?.candidate.format === "sources-v1" && !Array.isArray(basis.sourceSnapshots)) throw new LearningPlanInputError("INVALID_SOURCE_SNAPSHOT", "개인 원본의 조회 기준이 누락되어 있습니다.");
    return basis.sourceSnapshots ?? [];
  }
  const assertFormat = (candidate: { format?: string }) => {
    if (candidate.format === "sources-v1" && format === "legacy") throw new LearningPlanInputError("PLAN_FORMAT_UNSUPPORTED", "이 계획은 해당 도구에서 지원하지 않습니다. 계획 유형에 맞는 화면을 사용해주세요.");
  };
  const selectionsOf = (snapshot: LearningPlanReadBasisResult["catalogSnapshot"]) => snapshot.map(({ subjectCode, catalog }) => ({ subjectCode, courseId: catalog.course.id }));
  async function current(studentId: string, planId?: string) {
    const read = await repository.readPlan({ studentId, planId });
    if (!read) throw new CurrentLearningPlanNotFoundError();
    assertFormat(read.version.candidate);
    const basis = await readMetadataBasis({ studentId, planId: read.plan.planId, selections: selectionsOf(read.version.candidate.catalogSnapshot),
      ...(read.version.candidate.format === "sources-v1" ? { sourceSelections: sourceSelectionsOf(read.version.candidate.sourceSnapshots ?? []) } : {}) });
    if (!basis.plan || read.plan.currentVersionId !== basis.plan.currentVersionId || read.plan.planRevision !== basis.plan.planRevision || read.plan.completionRevision !== basis.plan.completionRevision) {
      throw new LearningPlanRepositoryError("BASIS_CONFLICT", "조회 도중 학습 상태가 변경됐습니다. 다시 조회하세요.");
    }
    return basis;
  }
  function checkBasis(expected: LearningPlanBasis, actual: LearningPlanBasis) {
    if (expected.planId !== actual.planId || expected.currentVersionId !== actual.currentVersionId || expected.planRevision !== actual.planRevision ||
      expected.completionRevision !== actual.completionRevision || expected.catalogHash !== actual.catalogHash) throw new LearningPlanRepositoryError("BASIS_CONFLICT", "계획·진도 또는 카탈로그 기준이 오래됐습니다.");
  }
  function snapshot(basis: LearningPlanReadBasisResult) {
    return { progress: basis.progress.map(({ itemKey, positionSeconds }) => ({ itemKey, positionSeconds })), dailyUsage: basis.dailyUsage.map((entry) => ({ ...entry })) };
  }
  function candidateItems(basis: LearningPlanReadBasisResult, reference?: LearningPlanReadBasisResult, carryDate = seoulToday(now())) {
    for (const selection of basis.catalogSnapshot) {
      if (selection.subjectCode !== selection.catalog.course.primarySubject) throw new LearningPlanInputError("SUBJECT_COURSE_MISMATCH", "선택 과목 식별자는 실제 강좌의 primarySubject와 일치해야 합니다.");
    }
    const normalized = format === "sources-v1" ? normalizeLearningPlanMetadataInputs(sourcesOf(basis), basis.catalogSnapshot) : !basis.catalogSnapshot.length && reference
      ? { kind: "normalized" as const, items: [], excludedItems: [], totalDurationSeconds: 0 }
      : normalizeLearningPlanCatalogs(basis.catalogSnapshot, ["lecture", "mock_exam"]);
    if (normalized.kind !== "normalized") throw new LearningPlanInputError("INVALID_CATALOG", normalized.issues.map((issue) => issue.message).join(" "));
    const previous = reference?.version?.candidate;
    const actual = new Map(basis.progress.map((entry) => [entry.itemKey, entry.positionSeconds]));
    const positions = new Map(previous?.items.map(item => [item.itemKey, effectiveLearningPositionSeconds(item, actual.get(item.itemKey))]));
    const carry = new Map(basis.progress.filter((p) => p.carryoverSinceDate).map((p) => [p.itemKey, p.carryoverSinceDate!]));
    for (const item of previous?.items ?? []) if (item.carryoverSinceDate && !carry.has(item.itemKey)) carry.set(item.itemKey, item.carryoverSinceDate);
    const preservedCarry = new Set(carry.keys());
    for (const assignment of previous?.assignments ?? []) {
      if (!preservedCarry.has(assignment.itemKey) && assignment.date < carryDate && assignment.endOffsetSeconds > (positions.get(assignment.itemKey) ?? 0)) {
        const first = carry.get(assignment.itemKey);
        if (!first || assignment.date < first) carry.set(assignment.itemKey, assignment.date);
      }
    }
    const items = normalized.items.map((item): LearningPlanStoredItem => {
      const prior = previous?.items.find((old) => old.lessonId === item.lessonId && old.courseId === item.courseId);
      if (item.reference && !prior && basis.historicalItems.some((old) => old.reference?.sourceId === item.reference!.sourceId)) {
        throw new LearningPlanInputError("REENROLLMENT_SELECTION_REQUIRED", "개인 원본의 재등록·버전 승계는 현재 지원하지 않습니다.");
      }
      if (!prior && basis.historicalItems.some((old) => old.courseId === item.courseId)) {
        throw new LearningPlanInputError("REENROLLMENT_SELECTION_REQUIRED", "제거했던 강좌의 재등록은 이어가기 또는 새로 시작 선택이 필요하며 현재 미지원입니다.");
      }
      if (prior && (prior.durationSeconds !== item.durationSeconds || prior.sequence !== item.sequence || prior.subjectCode !== item.subjectCode || prior.lessonType !== item.lessonType)) {
        throw new LearningPlanInputError("CATALOG_ITEM_CHANGED", "기존 학습 항목의 카탈로그 초·순서·과목이 변경됐습니다. 기록을 임의로 바꾸지 않습니다.");
      }
      if (prior && !sameLearningStartPoint(prior.startPoint, item.startPoint))
        throw new LearningPlanInputError("CATALOG_ITEM_CHANGED", "등록된 시작점은 기존 계획에서 바꿀 수 없습니다.");
      const itemKey = prior?.itemKey ?? randomUUID();
      return { ...item, itemKey, carryoverSinceDate: carry.get(itemKey) ?? prior?.carryoverSinceDate ?? null };
    });
    const activeKeys = new Set(items.map((item) => item.itemKey));
    return { items, normalized, carryoverCandidates: [...carry].filter(([key]) => activeKeys.has(key))
      .map(([itemKey, carryoverSinceDate]) => ({ itemKey, carryoverSinceDate })) };
  }
  function planInput(items: LearningPlanStoredItem[], basis: LearningPlanReadBasisResult, conditions: LearningPlanConditions) {
    const keys = new Set(items.map((item) => item.itemKey));
    return { items, days: normalizeLearningPlanDays(conditions, basis.dailyUsage), progress: basis.progress.filter((entry) => keys.has(entry.itemKey)), dailyUsage: basis.dailyUsage };
  }
  function planningAlternatives(result: Extract<LearningPlanScheduleResult, { kind: "not-plannable" }>, conditions: LearningPlanConditions,
    schedule: (conditions: LearningPlanConditions) => LearningPlanScheduleResult) {
    // 기한 대안은 동일 제약으로 실제 계산해 본 날짜만 제공한다.
    let possibleDeadlineDate: string | null = null;
    if (conditions.availableSecondsPerDay > 0 && (conditions.restWeekdays?.length ?? 0) < 7) {
      let extension = Math.max(1, Math.ceil(result.shortageSeconds / conditions.availableSecondsPerDay));
      for (let attempt = 0; attempt < 8 && extension <= 3650; attempt++, extension *= 2) {
        try {
          const deadline = addPlanDays(conditions.deadlineDate, extension);
          if (schedule({ ...conditions, deadlineDate: deadline }).kind === "scheduled") { possibleDeadlineDate = deadline; break; }
        } catch (error) { if (!(error instanceof LearningPlanInputError)) throw error; break; }
      }
    } else {
      const latestSupported = lastLearningPlanEstimateDate(conditions.startDate);
      const lastExtraDate = conditions.dateOverrides.filter(({ date, totalSeconds }) =>
        totalSeconds > 0 && date > conditions.deadlineDate && date <= latestSupported).map(({ date }) => date).sort().at(-1);
      if (lastExtraDate && schedule({ ...conditions, deadlineDate: lastExtraDate }).kind === "scheduled") possibleDeadlineDate = lastExtraDate;
    }
    return [
      ...(result.code === "INSUFFICIENT_DAILY_ITEM_CAPACITY" ? [] : [
        { kind: "increase-time" as const, additionalCapacitySecondsLowerBound: result.shortageSeconds, sufficientByItself: false as const },
      ]),
      ...(possibleDeadlineDate ? [{ kind: "extend-deadline" as const, deadlineDate: possibleDeadlineDate, deadlineIsMinimum: false as const }] : []),
    ];
  }
  async function selectedMetadata(input: Pick<CreateLearningPlanInput, "studentId" | "sourceSelections" | "selections">) {
    if (format === "sources-v1" && !input.sourceSelections?.length) throw new LearningPlanInputError("INVALID_SOURCE_SELECTION", "개인 원본을 선택해주세요.");
    return readMetadataBasis({ studentId: input.studentId, ...(format === "sources-v1"
      ? splitLearningPlanSourceSelections(input.sourceSelections!) : { selections: input.selections }) });
  }
  async function propose(studentId: string, basis: LearningPlanReadBasisResult, conditions: LearningPlanConditions, kind: "create" | "rebalance", reference?: LearningPlanReadBasisResult,
    scheduleFromDate = conditions.startDate) {
    const prepared = candidateItems(basis, reference, seoulToday(now()));
    const input = planInput(prepared.items, basis, conditions);
    if (scheduleFromDate > conditions.deadlineDate) throw new LearningPlanInputError("INVALID_DATE_RANGE", "재편성할 시작일이 마감일을 지났습니다.");
    // 날짜 예외를 일부 바꾸는 경우 기존 계획 시작일은 유지하고 남은 날짜에만 배정한다.
    const schedule = (plan: ReturnType<typeof planInput>) => scheduleLearningPlan({ ...plan, days: plan.days.filter(({ date }) => date >= scheduleFromDate) });
    const result = schedule(input);
    if (result.kind !== "scheduled") {
      return { ...result, alternatives: planningAlternatives(result, conditions, (candidate) => schedule(planInput(prepared.items, basis, candidate))),
        proposal: null };
    }
    const candidate: LearningPlanCandidate = { snapshotSchema: "metadata-v1", items: prepared.items, assignments: result.assignments, normalizedDays: input.days,
      ...(format === "sources-v1" ? { format, sourceSnapshots: normalizeLearningPlanMetadataSources(sourcesOf(basis)).sourceSnapshots } : {}),
      conditions: conditions as unknown as LearningPlanJsonObject, catalogSnapshot: basis.catalogSnapshot,
      excludedItems: prepared.normalized.excludedItems, progressSnapshot: snapshot(basis), carryoverCandidates: prepared.carryoverCandidates };
    const diff = calculateDiff(reference?.version?.candidate, candidate);
    markProposalSaveEntry();
    const proposal = await repository.saveProposal({ studentId, expectedBasis: basis.basis, kind,
      scope: { fromDate: scheduleFromDate, deadlineDate: conditions.deadlineDate, selectedCourseIds: basis.catalogSnapshot.map((s) => s.catalog.course.id),
        ...(format === "sources-v1" ? { sourceSelections: sourceSelectionsOf(basis.sourceSnapshots ?? [], basis.catalogSnapshot) } : {}) },
      reason: kind === "create" ? "실제 강의 전체의 날짜별 계획 생성" : "실제 잔여 진도·이월·변경 조건으로 전체 재편성", diff, candidate });
    return { kind: "proposed" as const, proposal, candidate, diff, warnings: result.warnings };
  }
  return {
    async create(input: CreateLearningPlanInput) {
      const basis = await selectedMetadata(input);
      if (basis.plan) throw new LearningPlanRepositoryError("INVALID_STATE", "전체 계획이 이미 있습니다. 기존 계획 재편성을 사용하세요.");
      const conditions = applyStudyConditionChanges({ startDate: input.startDate ?? seoulToday(now()), deadlineDate: input.deadlineDate,
        availableSecondsPerDay: input.availableSecondsPerDay, dateOverrides: input.dateOverrides ?? [] }, input);
      return propose(input.studentId, basis, conditions, "create");
    },
    async estimate(input: EstimateLearningPlanInput) {
      const basis = await selectedMetadata(input);
      if (basis.version) assertFormat(basis.version.candidate);
      const today = seoulToday(now());
      const startDate = input.startDate ?? today;
      const conditions: LearningPlanStudyConditions & { deadlineDate?: string } = applyStudyConditionChanges({
        startDate, availableSecondsPerDay: input.availableSecondsPerDay, dateOverrides: input.dateOverrides ?? [],
        ...(input.deadlineDate === undefined ? {} : { deadlineDate: input.deadlineDate }),
      }, input);
      const deadlineDate = input.deadlineDate ?? lastLearningPlanEstimateDate(startDate);
      const prepared = candidateItems(basis, basis.version ? basis : undefined, today);
      const estimateInput = planInput(prepared.items, basis, { ...conditions, deadlineDate });
      const result = scheduleLearningPlan(estimateInput, { preferEarlier: input.deadlineDate === undefined });
      if (result.kind === "not-plannable") {
        const alternatives = input.deadlineDate === undefined ? [] : planningAlternatives(result, { ...conditions, deadlineDate },
          (candidate) => scheduleLearningPlan(planInput(prepared.items, basis, candidate)));
        return { ...result, conditions, evaluatedUntil: deadlineDate, alternatives, proposal: null };
      }
      const completionDate = result.assignments.at(-1)?.date ?? null;
      return { ...result, kind: "estimated" as const, conditions, completionDate,
        studyDayCount: new Set(result.assignments.map(({ date }) => date)).size,
        calendarDayCount: completionDate === null ? 0 : estimateInput.days.findIndex(({ date }) => date === completionDate) + 1 };
    },
    async rebalance(input: RebalanceLearningPlanInput, { skipUnchangedUsualLimit = false, preserveStartDate = false,
      excludeSelection }: { skipUnchangedUsualLimit?: boolean; preserveStartDate?: boolean; excludeSelection?: LearningPlanSourceSelection } = {}) {
      if (input.preserveToday && (input.availableSecondsPerDay === undefined || input.todayTime !== undefined))
        throw new LearningPlanInputError("INVALID_TIME", "오늘 한도 유지는 평소 한도 변경과 함께 지정하고 오늘 시간 변경과 같이 쓸 수 없습니다.");
      const reference = await current(input.studentId, input.planId);
      checkBasis(input.expectedBasis, reference.basis);
      const old = readConditions(reference.version!.candidate.conditions);
      const selections = input.selections ?? selectionsOf(reference.version!.candidate.catalogSnapshot);
      const previousSources = sourceSelectionsOf(reference.version!.candidate.sourceSnapshots ?? [], reference.catalogSnapshot);
      let selectedSources = input.sourceSelections ?? previousSources;
      if (excludeSelection) {
        // 직접 제외는 현재 확정된 목록의 같은 버전이나 같은 과목과 강좌만 받는다.
        selectedSources = previousSources.filter(choice => !(choice.kind === "user" && excludeSelection.kind === "user"
          ? choice.sourceId === excludeSelection.sourceId && choice.versionId === excludeSelection.versionId
          : choice.kind === "catalog" && excludeSelection.kind === "catalog" && choice.courseId === excludeSelection.courseId && choice.subjectCode === excludeSelection.subjectCode));
        if (selectedSources.length === previousSources.length)
          throw new LearningPlanInputError("INVALID_SOURCE_SELECTION", "현재 계획에 있는 목록이나 강좌를 다시 선택해주세요.");
      }
      const basis = await readMetadataBasis({ studentId: input.studentId, planId: input.planId,
        ...(format === "sources-v1" ? splitLearningPlanSourceSelections(selectedSources) : { selections }) });
      // 새 선택 카탈로그 hash는 서버가 계산한다. 양 revision과 현재 버전은 기존 호출자 기준을 지킨다.
      checkBasis({ ...reference.basis, catalogHash: basis.basis.catalogHash }, basis.basis);
      const today = seoulToday(now());
      const updates = input.dateOverrideUpdates;
      const preserveWindow = updates !== undefined || preserveStartDate || excludeSelection !== undefined;
      const startDate = input.fromDate ?? (preserveWindow ? old.startDate : today);
      const deadlineDate = input.deadlineDate ?? old.deadlineDate;
      const scheduleFromDate = preserveWindow && startDate < today ? today : startDate;
      const dateOverrides = updates === undefined ? input.dateOverrides ?? old.dateOverrides : mergeDateOverrideUpdates(old.dateOverrides, input.dateOverrides, updates, scheduleFromDate, deadlineDate);
      const conditions = applyStudyConditionChanges({ ...old, startDate, deadlineDate, availableSecondsPerDay: input.availableSecondsPerDay ?? old.availableSecondsPerDay, dateOverrides }, input);
      if (input.preserveToday) {
        const previousToday = reference.version!.candidate.normalizedDays.find(day => day.date === today);
        if (!previousToday || today < scheduleFromDate || today > deadlineDate)
          throw new LearningPlanInputError("INVALID_DATE_RANGE", "오늘 한도를 유지하려면 오늘이 현재 일정과 변경 일정에 포함되어야 합니다.");
        const todayOverrides = dateOverrides.filter(entry => entry.date === today);
        if (todayOverrides.some(entry => entry.totalSeconds !== previousToday.capacitySeconds))
          throw new LearningPlanInputError("INVALID_DATE_OVERRIDE", "오늘 한도 유지와 다른 오늘 예외를 함께 요청할 수 없습니다.");
        const [nextToday] = normalizeLearningPlanDays({ ...conditions, startDate: today, deadlineDate: today, dateOverrides: todayOverrides });
        if (nextToday.capacitySeconds !== previousToday.capacitySeconds)
          conditions.dateOverrides = [...dateOverrides, { date: today, totalSeconds: previousToday.capacitySeconds }];
      }
      if (input.todayTime) {
        const spent = basis.dailyUsage.find((entry) => entry.studyDate === today)?.spentSeconds ?? 0;
        const totalSeconds = input.todayTime.seconds + (input.todayTime.mode === "additional" ? spent : 0);
        conditions.dateOverrides = [...conditions.dateOverrides.filter((entry) => entry.date !== today), { date: today, totalSeconds }];
      }
      if (skipUnchangedUsualLimit && !input.forceRebalance && input.availableSecondsPerDay === old.availableSecondsPerDay &&
        (input.fromDate === undefined || input.fromDate === old.startDate) && deadlineDate === old.deadlineDate &&
        basis.basis.catalogHash === reference.basis.catalogHash && sameDateOverrides(conditions.dateOverrides, old.dateOverrides) &&
        conditions.maxItemsPerDay === old.maxItemsPerDay &&
        sameRestWeekdays(conditions.restWeekdays, old.restWeekdays)) {
        return { kind: "no-change" as const, code: "UNCHANGED_USUAL_LIMIT", message: "평소 하루 한도가 이미 같은 값이라 계획을 변경하지 않았습니다.",
          stateChanged: false as const, proposal: null };
      }
      return propose(input.studentId, basis, conditions, "rebalance", reference, scheduleFromDate);
    },
    async adjust(input: AdjustLearningPlanInput) {
      const basis = await current(input.studentId, input.planId);
      checkBasis(input.expectedBasis, basis.basis);
      const previous = basis.version!.candidate;
      if (format === "sources-v1" && previous.format !== "sources-v1") throw new LearningPlanInputError("PLAN_FORMAT_UNSUPPORTED", "기존 계획은 먼저 전체 재편성 제안으로 공통 원본 형식에 전환해주세요.");
      const conditions = readConditions(previous.conditions);
      const prepared = candidateItems(basis, basis);
      const actual = new Map(basis.progress.map((p) => [p.itemKey, p.positionSeconds]));
      const positions = new Map(prepared.items.map(item => [item.itemKey, effectiveLearningPositionSeconds(item, actual.get(item.itemKey))]));
      const scope = new Set(input.moves.map((move) => move.segmentKey));
      const outside = previous.assignments.filter((a) => !scope.has(a.segmentKey) && (positions.get(a.itemKey) ?? 0) > a.startOffsetSeconds);
      if (outside.length) return { kind: "conflict" as const, code: "ADJUSTMENT_CONFLICT", issues: [{ code: "EXECUTION_SCOPE_CONFLICT",
        message: "실제 진도 보정이 필요한 구간이 이동 범위 밖에 있습니다. 별도 전체 재편성을 요청하세요.", segmentKeys: outside.map((a) => a.segmentKey) }], proposal: null };
      const assignments = previous.assignments.filter((a) => a.endOffsetSeconds > (positions.get(a.itemKey) ?? 0)).map((a) => {
        const start = Math.max(a.startOffsetSeconds, positions.get(a.itemKey) ?? 0);
        return { ...a, startOffsetSeconds: start, durationSeconds: a.endOffsetSeconds - start };
      });
      const moved = new Set<string>();
      for (const move of input.moves) {
        if (moved.has(move.segmentKey)) throw new LearningPlanInputError("DUPLICATE_MOVE", "같은 예정 구간을 중복 이동할 수 없습니다.");
        moved.add(move.segmentKey);
        const assignment = assignments.find((a) => a.segmentKey === move.segmentKey);
        if (!assignment) throw new LearningPlanInputError("UNKNOWN_SEGMENT", "미완료 예정 구간을 지정하세요.");
        Object.assign(assignment, { date: move.date, order: move.order });
      }
      const scheduleInput = planInput(prepared.items, basis, conditions);
      const validation = validateLearningPlanSegments({ ...scheduleInput, assignments });
      if (validation.kind !== "valid") return { kind: "conflict" as const, code: "ADJUSTMENT_CONFLICT", issues: validation.issues, proposal: null };
      const candidate = projectLearningPlanCandidateMetadata({ ...previous, items: prepared.items, catalogSnapshot: basis.catalogSnapshot,
        ...(format === "sources-v1" ? { sourceSnapshots: basis.sourceSnapshots } : {}),
        assignments, normalizedDays: scheduleInput.days, progressSnapshot: snapshot(basis), carryoverCandidates: prepared.carryoverCandidates });
      const diff = calculateDiff(previous, candidate);
      markProposalSaveEntry();
      const proposal = await repository.saveProposal({ studentId: input.studentId, expectedBasis: basis.basis, kind: "adjust",
        scope: { moves: input.moves }, reason: "명시한 예정 구간의 이동·교환", candidate, diff });
      return { kind: "proposed" as const, proposal, candidate, diff, warnings: [] };
    },
    async confirm(input: Parameters<LearningPlanRepository["confirmProposal"]>[0]) {
      const result = await repository.confirmProposal({ ...input, expectedFormat: format });
      return learningPlanConfirmationView(result);
    },
    async recordProgress(input: Parameters<LearningPlanRepository["recordProgress"]>[0]) {
      await current(input.studentId, input.planId);
      return repository.recordProgress(input);
    },
    async feedback(input: { studentId: string; planId: string; itemKey: string; idempotencyKey: string; feedback: LearningPlanJsonObject }) {
      await current(input.studentId, input.planId);
      return repository.recordCompletion({ ...input, payload: input.feedback });
    },
    async read(input: { studentId: string; planId?: string; date?: string; versionId?: string }) {
      if (input.date && !validPlanDate(input.date)) throw new LearningPlanInputError("INVALID_DATE", "유효한 조회 날짜가 필요합니다.");
      const basis = await current(input.studentId, input.planId);
      const historical = input.versionId ? await repository.readPlan({ ...input, planId: basis.plan!.planId }) : undefined;
      if (input.versionId && !historical) throw new LearningPlanRepositoryError("NOT_FOUND", "버전이 없습니다.");
      if (historical) checkBasis({ ...basis.basis, catalogHash: basis.basis.catalogHash }, { ...basis.basis,
        currentVersionId: historical.plan.currentVersionId, planRevision: historical.plan.planRevision, completionRevision: historical.plan.completionRevision });
      const originalVersion = historical?.version ?? basis.version!;
      const version = { ...originalVersion, candidate: projectLearningPlanCandidateMetadata(originalVersion.candidate),
        catalogHash: learningPlanMetadataHash(originalVersion.candidate.sourceSnapshots ?? [], originalVersion.candidate.catalogSnapshot) };
      assertFormat(version.candidate);
      const assignments = version.candidate.assignments.filter((a) => !input.date || a.date === input.date)
        .sort((a, b) => a.date.localeCompare(b.date) || a.order - b.order);
      return { plan: basis.plan, basis: basis.basis, version, assignments, completions: basis.completions,
        progress: basis.progress, dailyUsage: basis.dailyUsage, historicalItems: basis.historicalItems,
        days: version.candidate.normalizedDays.filter((day) => !input.date || day.date === input.date).map((day) => {
          const spentSeconds = basis.dailyUsage.find((entry) => entry.studyDate === day.date)?.spentSeconds ?? 0;
          return { date: day.date, totalSeconds: day.capacitySeconds, spentSeconds, remainingSeconds: Math.max(0, day.capacitySeconds - spentSeconds),
            ...(day.maxItemsPerDay === undefined ? {} : { maxItemsPerDay: day.maxItemsPerDay }),
            scheduledSeconds: assignments.filter((a) => a.date === day.date).reduce((sum, a) => sum + a.durationSeconds, 0) };
        }) };
    },
  };
}

function applyStudyConditionChanges<T extends LearningPlanStudyConditions>(conditions: T,
  changes: { restWeekdays?: number[]; maxItemsPerDay?: number | null }): T {
  const next = { ...conditions };
  if (changes.restWeekdays !== undefined) {
    if (Array.isArray(changes.restWeekdays) && changes.restWeekdays.length === 0) delete next.restWeekdays;
    else next.restWeekdays = Array.isArray(changes.restWeekdays) ? [...changes.restWeekdays].sort((a, b) => a - b) : changes.restWeekdays;
  }
  if (changes.maxItemsPerDay === null) delete next.maxItemsPerDay;
  else if (changes.maxItemsPerDay !== undefined) next.maxItemsPerDay = changes.maxItemsPerDay;
  return next;
}

function sameRestWeekdays(left: number[] = [], right: number[] = []) {
  if (!Array.isArray(left) || left.length !== right.length) return false;
  const expected = [...right].sort((a, b) => a - b);
  return [...left].sort((a, b) => a - b).every((day, index) => day === expected[index]);
}

function mergeDateOverrideUpdates(existing: LearningPlanConditions["dateOverrides"], replacement: LearningPlanConditions["dateOverrides"] | undefined,
  updates: LearningPlanConditions["dateOverrides"], earliestDate: string, deadlineDate: string) {
  if (replacement !== undefined) throw new LearningPlanInputError("INVALID_DATE_OVERRIDE", "날짜 예외 전체 교체와 일부 갱신은 동시에 요청할 수 없습니다.");
  const dates = new Set(updates.map(({ date }) => date));
  if (dates.size === 0 || dates.size !== updates.length || updates.some(({ date }) => date < earliestDate || date > deadlineDate)) {
    throw new LearningPlanInputError("INVALID_DATE_OVERRIDE", "재편성 기간 안에서 갱신할 날짜 예외를 중복 없이 지정해주세요.");
  }
  return [...existing.filter(({ date }) => !dates.has(date)), ...updates].sort((a, b) => a.date.localeCompare(b.date));
}

function sameDateOverrides(left: LearningPlanConditions["dateOverrides"], right: LearningPlanConditions["dateOverrides"]) {
  const byDate = new Map(left.map(({ date, totalSeconds }) => [date, totalSeconds]));
  return left.length === right.length && byDate.size === left.length && right.every(({ date, totalSeconds }) => byDate.get(date) === totalSeconds);
}

function readConditions(value: LearningPlanJsonObject): LearningPlanConditions {
  if (typeof value.startDate !== "string" || typeof value.deadlineDate !== "string" || typeof value.availableSecondsPerDay !== "number" || !Array.isArray(value.dateOverrides)) {
    throw new LearningPlanInputError("UNSUPPORTED_LEGACY_CONDITIONS", "이 버전은 새 날짜·총시간 조건 계약을 제공하지 않습니다.");
  }
  const conditions = value as unknown as LearningPlanConditions;
  normalizeLearningPlanDays(conditions);
  return structuredClone(conditions);
}
function calculateDiff(previous: LearningPlanCandidate | undefined, candidate: LearningPlanCandidate): LearningPlanJsonObject {
  const before = new Map((previous?.assignments ?? []).map((a) => [a.segmentKey, a]));
  const after = new Map(candidate.assignments.map((a) => [a.segmentKey, a]));
  const changed = new Set([...before.keys(), ...after.keys()].filter((key) => JSON.stringify(before.get(key)) !== JSON.stringify(after.get(key))));
  return { changedSegmentKeys: [...changed], affectedDates: [...new Set([...before, ...after].filter(([key]) => changed.has(key)).map(([, a]) => a.date))].sort(),
    ...(candidate.format === "sources-v1" ? {
      addedSourceIds: (candidate.sourceSnapshots ?? []).filter((source) => !previous?.sourceSnapshots?.some((old) => old.sourceId === source.sourceId)).map((source) => source.sourceId),
      removedSourceIds: (previous?.sourceSnapshots ?? []).filter((source) => !candidate.sourceSnapshots?.some((next) => next.sourceId === source.sourceId)).map((source) => source.sourceId),
    } : {}),
    addedCourseIds: candidate.catalogSnapshot.filter((s) => !previous?.catalogSnapshot.some((old) => old.catalog.course.id === s.catalog.course.id)).map((s) => s.catalog.course.id),
    removedCourseIds: (previous?.catalogSnapshot ?? []).filter((s) => !candidate.catalogSnapshot.some((next) => next.catalog.course.id === s.catalog.course.id)).map((s) => s.catalog.course.id),
    deadlineDate: candidate.conditions.deadlineDate ?? null, conditionsChanged: JSON.stringify(previous?.conditions) !== JSON.stringify(candidate.conditions),
    noChange: changed.size === 0 && JSON.stringify(previous?.conditions) === JSON.stringify(candidate.conditions) };
}
