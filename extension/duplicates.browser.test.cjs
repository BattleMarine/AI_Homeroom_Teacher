// 제공처 ID 중복 UI의 일반 Edge/API 대역 검사. 실제 API·DB·사이트 검사와 구분한다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);
async function main() {
  const browser = await chromium.launch({ executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage(); let missing = true, duplicateMode = "matches", wrongOwner = true; const writes = [], paths = [], pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    const metadata = { providerId: "ebsi", providerName: "EBSi", externalId: "S123", url: null };
    const source = { kind: "user", sourceId: "source-one", versionId: "version-one", versionNumber: 1, ownerStudentId: "fixture-A", title: "기존 목록", subjectCode: "수학", source: metadata,
      items: [{ itemId: "item-one", title: "기존 강의", sequence: 1, durationSeconds: 120, source: metadata }] };
    const duplicate = confirmation => ({ status: "unidentified", matches: [{ sourceId: source.sourceId, versionId: source.versionId, title: source.title,
      matchedBy: { course: false, items: [{ providerId: "ebsi", externalId: "LS123" }] } }], confirmation });
    await page.route("**/api/**", async route => {
      const path = new URL(route.request().url()).pathname; const body = route.request().method() === "POST" ? route.request().postDataJSON() : null;
      if (!path.startsWith("/api/")) return route.continue();
      paths.push(path);
      const reply = (json, status = 200) => route.fulfill({ status, json });
      if (path === "/api/health") return reply({ status: "ok", service: "ai-homeroom-api" });
      if (path === "/api/course-catalogs") return reply({ courses: [] });
      if (path === "/api/llm-chat/students") return reply({ students: [{ studentId: "fixture-A" }] });
      if (path === "/api/llm-chat/bind") return reply({ studentId: "fixture-A", bindingToken: "fixture-binding" });
      if (path === "/api/source-learning-plans/current") return reply({ code: "LEARNING_PLAN_NOT_FOUND", message: "없음" }, 404);
      if (path === "/api/learning-sources/source-one/versions/version-one/query") return reply({ source: wrongOwner ? { ...source, ownerStudentId: "other" } : source });
      if (path === "/api/learning-sources/query") return reply({ sources: [source] });
      if (path === "/api/learning-source-reviews") { const { url: _url, ...identity } = metadata; return reply({ kind: "reviewed", snapshotSchema: "metadata-v1", draft: { ...body.draft, source: identity,
        items: body.draft.items.map(item => ({ ...item, source: identity })) }, metadataHash: "fixture", reviewToken: "review", stateChanged: false,
        ...(missing ? {} : { duplicates: duplicateMode === "checked-empty" ? { status: "checked", matches: [], confirmation: null }
          : duplicateMode === "unidentified-empty" ? { status: "unidentified", matches: [], confirmation: null } : duplicate("a".repeat(64)) }) }); }
      if (path === "/api/learning-sources") { writes.push(body);
        if (writes.length === 1) return route.abort();
        if (writes.length === 2) return reply({ code: "SOURCE_DUPLICATE_CONFIRMATION_REQUIRED", message: "기존 목록이 변경됨", duplicates: duplicate("b".repeat(64)) }, 409);
        return reply({ kind: "registered", source, replayed: false, planChanged: false }); }
      throw new Error("예상하지 못한 요청");
    });
    const web = process.env.EXTENSION_TEST_MODE === "web";
    await page.goto(process.env.EXTENSION_TEST_PAGE + (web ? "?view=lists" : ""), { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.getByLabel(web ? "학습할 학생" : "학생 선택", { exact: !web }).selectOption("fixture-A");
    if (!web) await page.getByText("직접 학습 목록 등록·조회", { exact: true }).click();
    await page.getByLabel("목록 제목").fill("직접 입력 초안"); await page.getByLabel("과목 또는 분류").fill("수학");
    await page.getByLabel("목록 제공처 ID (선택)").fill("ebsi"); await page.getByLabel("목록 외부 ID (선택)").fill("S123");
    await page.getByRole("button", { name: "항목 추가" }).click(); await page.getByLabel("강의 제목", { exact: true }).fill("강의");
    await page.getByLabel("명시 순서").fill("1"); await page.getByLabel("소요 시간(초)").fill("120");
    await page.getByLabel("강의 제공처 ID (선택)").fill("ebsi"); await page.getByLabel("강의 외부 ID (선택)").fill("LS123");
    await page.getByLabel("명시된 학습 순서를 확인했습니다").check(); await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByText(/중복 확인을 포함한 검토 결과를 확인하지 못했습니다/).waitFor({ timeout: 5000 }).catch(async error => {
      console.error("검토 오류:", await page.getByRole("alert").allTextContents(), paths, pageErrors,
        await page.getByRole("region", { name: "직접 목록 입력" }).innerText().catch(() => "없음")); throw error;
    });
    assert.equal(await page.getByRole("button", { name: "검토한 목록 등록" }).count(), 0); assert.equal(writes.length, 0);
    missing = false; duplicateMode = "checked-empty"; await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByText(/검토한 조건에 맞는 기존 목록이 없습니다/).waitFor();
    assert.equal(await page.getByRole("button", { name: "검토한 목록 등록" }).isEnabled(), true);
    await page.getByRole("button", { name: "중복 확인 취소" }).click();
    duplicateMode = "unidentified-empty"; await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByText(/불완전해 식별자 중복은 모두 확인할 수 없습니다/).waitFor();
    assert.equal(await page.getByRole("button", { name: "검토한 목록 등록" }).isEnabled(), true);
    await page.getByRole("button", { name: "중복 확인 취소" }).click();
    duplicateMode = "matches"; await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByRole("region", { name: "기존 목록 중복 확인" }).waitFor();
    await page.getByText(/불완전해 식별자 중복은 모두 확인할 수 없습니다/).waitFor();
    await page.getByText(/강좌 ID 미확인 · 항목 ID 1개 겹침/).waitFor();
    assert.equal(await page.getByRole("button", { name: "검토한 목록 등록" }).isDisabled(), true);
    await page.getByRole("button", { name: "기존 목록 상세 확인" }).click();
    await page.getByText(/기존 원본을 확인하지 못했습니다/).waitFor();
    assert.equal(await page.getByRole("button", { name: "이 원본을 계획 선택에 사용" }).count(), 0);
    wrongOwner = false; await page.getByRole("button", { name: "기존 목록 상세 확인" }).click();
    await page.getByText(/기존 강의 · 순서 1/).waitFor();
    await page.getByRole("button", { name: "이 원본을 계획 선택에 사용" }).click();
    await page.getByText(/확인한 기존 원본을 계획 선택에 표시했습니다/).waitFor();
    assert.equal(await page.getByLabel("목록 제목").inputValue(), "직접 입력 초안");
    assert.equal(await page.getByRole("region", { name: "개인 목록 계획" }).getByLabel(/기존 목록.*수학/).isChecked(), true);
    assert.equal(writes.length, 0);
    await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByRole("button", { name: "중복 확인 취소" }).click();
    assert.equal(await page.getByLabel("목록 제목").inputValue(), "직접 입력 초안"); assert.equal(writes.length, 0);
    await page.getByRole("button", { name: "목록 검토", exact: true }).click();
    await page.getByRole("button", { name: "기존 목록과 별도 원본 등록 확인" }).click();
    await page.getByRole("button", { name: "검토한 목록 등록" }).click(); await page.getByRole("button", { name: "같은 목록 등록 재시도" }).waitFor();
    assert.equal(writes.length, 1); assert.equal(await page.getByRole("button", { name: "기존 목록과 별도 원본 등록 확인" }).isDisabled(), true);
    await page.getByRole("button", { name: "같은 목록 등록 재시도" }).click();
    await page.getByText(/기존 목록이 바뀌어 다시 확인해야 합니다/).waitFor();
    assert.equal(await page.getByRole("button", { name: "같은 목록 등록 재시도" }).isDisabled(), true);
    await page.getByRole("button", { name: "변경된 후보 확인 후 같은 시도 재개" }).click();
    await page.getByRole("button", { name: "같은 목록 등록 재시도" }).click();
    await page.getByText(/목록이 등록됐습니다/).waitFor();
    assert.equal(writes.length, 3); assert.equal(writes[0].idempotencyKey, writes[1].idempotencyKey); assert.equal(writes[0].idempotencyKey, writes[2].idempotencyKey);
    assert.deepEqual(writes[0].draft, writes[2].draft); assert.equal(writes[0].duplicateConfirmation, writes[1].duplicateConfirmation);
    assert.notEqual(writes[1].duplicateConfirmation, writes[2].duplicateConfirmation);
    console.log("중복 확인 실패 차단·소유자 확인·재사용/취소·명시 신규·유실/409 동일 키 통과 (API 대역)");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
