import assert from "node:assert/strict";
import { test } from "node:test";

// 테스트 플래그에서만 fixture 주소를 주입한다. 실제 사이트나 브라우저를 읽지 않는다.
const fixture = process.env.EXTENSION_TEST_VIDEO_URL;
assert.ok(fixture, "격리된 테스트 영상 주소가 필요합니다.");
globalThis.__EXTENSION_TEST_VIDEO_URL__ = fixture;
const { readTestVideoPosition, testVideoEnabled } = await import("./src/test-video.ts");
test("명시적 읽기 시 정확한 테스트 탭의 단일 영상 위치만 수집", async () => {
  let tab = { id: 7, url: fixture }, reads = 0, queries = 0;
  globalThis.location = { href: fixture };
  globalThis.document = { querySelectorAll(selector) { assert.equal(selector, "video"); return [{ currentTime: 23.9 }]; } };
  globalThis.chrome = { tabs: { async query() { queries++; return [tab]; } }, scripting: { async executeScript({ target, func, args }) {
    reads++; assert.equal(target.tabId, 7); return [{ result: func(...args) }]; } } };
  assert.equal(testVideoEnabled, true); assert.equal(reads, 0); assert.equal(queries, 0);
  assert.equal(await readTestVideoPosition(), 23); assert.equal(reads, 1);
  tab = { id: 7, url: fixture + "?other=1" }; await assert.rejects(readTestVideoPosition); assert.equal(reads, 1);
  tab = { id: 7, url: fixture }; globalThis.location = { href: "https://unrelated.invalid/" };
  await assert.rejects(readTestVideoPosition); assert.equal(reads, 2);
  globalThis.location = { href: fixture }; globalThis.document = { querySelectorAll() { return [{ currentTime: 1 }, { currentTime: 2 }]; } };
  await assert.rejects(readTestVideoPosition);
  globalThis.document = { querySelectorAll() { return [{ currentTime: NaN }]; } }; await assert.rejects(readTestVideoPosition);
  let queried = 0; globalThis.chrome.tabs.query = async () => (++queried === 1 ? [tab] : [{ id: 8, url: fixture }]);
  globalThis.document = { querySelectorAll() { return [{ currentTime: 12 }]; } }; await assert.rejects(readTestVideoPosition);
});
