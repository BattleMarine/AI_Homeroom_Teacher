// 조사된 DOM 구조의 합성 자료를 사용하는 오프라인 검사다. 실제 사이트 취득 검증과 구분한다.
const assert = require("node:assert/strict");
const { chromium } = require(process.env.EXTENSION_TEST_PLAYWRIGHT);

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.EXTENSION_TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(process.env.EXTENSION_TEST_PAGE);
    const results = await page.evaluate(async () => {
      const { readEbsiCoursePage } = await import("/extension/src/ebsi-page-draft.ts");
      const pageUrl = "https://www.ebsi.co.kr/ebs/lms/lmsx/retrieveSbjtDtl.ebs?courseId=S123";
      const row = (id, title, time) => `<li class="tbody"><p class="title">${title}<span class="flag_caption">자막</span></p><p class="info"><span>강의시간 ${time}</span></p><a class="donut_play" href="javascript:popupLectureMedia('${id}');">재생</a></li>`;
      const parse = (rows, url = pageUrl, id = "S123") => readEbsiCoursePage(new DOMParser().parseFromString(`<div class="tit_wrap"><h2 class="tit">합성 강좌</h2></div><p>총 강의 1강</p><div class="board_list2 type1 board_series_list">${rows}</div>`, "text/html"), id, url);
      return {
        observed: parse(row("LS10", "오리엔테이션", "9:36") + row("LS20", "첫 강의", "45:36")),
        incomplete: parse(row("LS10", "첫 강의", "") + row("LS10", "두 번째", "00:00")),
        wrongCourse: parse(row("LS10", "강의", "1:00"), pageUrl, "S456"),
        privateUrl: parse(row("LS10", "강의", "1:00"), pageUrl + "&session=synthetic-secret"),
        malformed: parse(row("LS10", "강의", "0:99")),
      };
    });
    const { observed, incomplete, wrongCourse, privateUrl, malformed } = results;
    assert.equal(observed.observedRows, 2);
    assert.equal(observed.completeness, "unknown");
    assert.equal(observed.usagePermission, "unconfirmed");
    assert.equal(observed.draft.orderConfirmed, false);
    assert.deepEqual(observed.draft.items.map(item => [item.title, item.sequence, item.durationSeconds, item.source.externalId]), [["오리엔테이션", 1, 576, "LS10"], ["첫 강의", 2, 2736, "LS20"]]);
    assert.ok(observed.issues.some(issue => issue.code === "COMPLETENESS_UNKNOWN"));
    assert.equal(observed.draft.source.url, undefined);
    assert.ok(observed.draft.items.every(item => item.source.url === undefined));
    assert.equal(incomplete.completeness, "partial");
    assert.ok(incomplete.issues.some(issue => issue.code === "DUPLICATE_LECTURE_ID"));
    assert.ok(incomplete.issues.some(issue => issue.code === "MISSING_DURATION"));
    for (const value of [wrongCourse, privateUrl]) {
      assert.equal(value.observedRows, 0);
      assert.ok(value.issues.some(issue => issue.code === "COURSE_CONTEXT_CHANGED"));
    }
    assert.ok(!JSON.stringify(privateUrl).includes("synthetic-secret"));
    assert.ok(malformed.issues.some(issue => issue.code === "MISSING_DURATION"));
    console.log("EBSi 합성 DOM의 제목·시간·ID·불명/부분·강좌 변경·URL 미반환 검사 통과");
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
