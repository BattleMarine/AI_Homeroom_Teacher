// 실제 DB나 모델을 사용하지 않는 확정 응답 유실·영수증 대역 검증이다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.R3_PLAYWRIGHT_MODULE);
async function run(browser, listMode) {
  const page = await browser.newPage(); const bodies = []; let readFails = false;
  const basis = { planId: "plan", currentVersionId: "version-old", planRevision: 1, completionRevision: 0,
    ...(listMode ? { sourceHash: "a".repeat(64) } : { catalogHash: "a".repeat(64) }) };
  const candidate = { ...(listMode ? { format: "sources-v1", sourceSnapshots: [], normalizedDays: [{ date: "2026-11-17", capacitySeconds: 300 }] } : {}),
    catalogSnapshot: [], items: [], assignments: [], conditions: { startDate: "2026-11-17", deadlineDate: "2026-11-30", availableSecondsPerDay: 300, dateOverrides: [] } };
  const day = { date: "2026-11-17", totalSeconds: 300, spentSeconds: 0, scheduledSeconds: 0, remainingSeconds: 300, remainingScheduledSeconds: 0 };
  const plan = { plan: { studentId: "student", planId: "plan", planRevision: 1, completionRevision: 0 }, basis,
    version: { candidate, versionNumber: 1 }, assignments: [], completions: [], progress: [], days: [day],
    learningView: { todayDate: day.date, items: [], assignments: [], days: [day], today: { ...day, assignments: [], inPlanPeriod: true } } };
  const proposal = { proposalId: "proposal-original", studentId: "student", targetPlanId: "plan", expectedBasis: basis, expiresAt: "later" };
  const card = { ...(listMode ? { kind: "proposed" } : {}), proposal, candidate, diff: {}, warnings: [] };
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    const body = route.request().method() === "POST" ? route.request().postDataJSON() : {};
    const reply = (json, status = 200) => route.fulfill({ json, status });
    if (path === "/api/llm-chat/students") return reply({ students: [{ studentId: "student", hasLearningPlan: true }] });
    if (path === "/api/llm-chat/status") return reply({ configured: true, toolsEnabled: true });
    if (path === "/api/llm-chat/bind") return reply({ studentId: "student", bindingToken: "token", expiresAt: "later" });
    if (path === "/api/llm-chat/current" || path === "/api/source-learning-plans/current")
      return readFails ? reply({ code: "METADATA_REPAIR_REQUIRED", message: "메타데이터 복구 필요" }, 503) : reply(plan);
    if (path === "/api/source-learning-plans/proposals/rebalance") return reply(card);
    if (path === "/api/llm-chat/messages") return reply({ message: { role: "assistant", content: "제안을 확인해주세요." }, model: "fixture", proposalCards: [card], toolResults: [] });
    if (path === "/api/llm-chat/confirm" || path === "/api/source-learning-plans/proposals/proposal-original/confirm") {
      bodies.push(body); if (bodies.length === 1) return route.abort();
      readFails = true;
      return reply({ planId: "plan", replayed: true, basis: { ...basis, planRevision: 999 },
        version: { versionId: "version-new", planId: "plan", versionNumber: 2, kind: "rebalance", candidate: null },
        metadataUnavailable: { code: "METADATA_REPAIR_REQUIRED", message: "복구 안내" } });
    }
    throw new Error("예상하지 못한 요청: " + path);
  });
  await page.goto(process.env.R3_VERIFY_URL + (listMode ? "?view=lists" : "?view=llm"), { waitUntil: "domcontentloaded" });
  const select = page.getByLabel(listMode ? "학습할 학생" : "학생 선택 (로컬 개발용)");
  await select.locator("option[value='student']").waitFor({ state: "attached" }); await select.selectOption("student");
  if (listMode) {
    await page.getByRole("button", { name: "현재 계획 조회" }).click();
    await page.getByText("서버 계획 버전 1").waitFor();
    await page.getByRole("button", { name: "전체 재편성 제안" }).click();
  } else {
    await page.getByText("서버 계획 버전 1", { exact: false }).waitFor();
    await page.getByLabel("메시지", { exact: true }).fill("계획을 조정해줘");
    await page.getByRole("button", { name: "보내기", exact: true }).click();
  }
  const confirm = page.getByRole("button", { name: "변경안을 확인하고 적용" }); await confirm.click();
  if (listMode) await page.getByRole("button", { name: "같은 변경안 확정 재시도" }).waitFor();
  else await page.getByText(/확정 여부가 불명확/).waitFor();
  await page.getByRole("button", { name: listMode ? "같은 변경안 확정 재시도" : "변경안을 확인하고 적용" }).click();
  await page.getByText(/이미 확정된 변경안의 재시도 결과입니다/).waitFor();
  await page.getByText(/메타데이터 복구 필요/).first().waitFor();
  assert.equal(bodies.length, 2); assert.deepEqual(bodies[0], bodies[1]); assert.deepEqual(bodies[1].expectedBasis, basis);
  assert.equal(await page.getByText("서버 계획 버전 1", { exact: false }).count(), 1);
  assert.equal(await page.getByText("서버 계획 버전 2", { exact: false }).count(), 0);
  await page.close();
}
async function main() {
  const browser = await chromium.launch({ executablePath: process.env.R3_BROWSER_EXE, headless: true });
  try { await run(browser, true); await run(browser, false); console.log("두 화면 확정 응답 유실·동일 재시도·복구 영수증·마지막 계획 보존 통과 (API 대역)"); }
  finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
