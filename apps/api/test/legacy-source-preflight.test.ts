import assert from "node:assert/strict";
import test from "node:test";
import type { PoolClient } from "pg";
import { inspectLegacySources, LegacySourcePreflightError } from "../src/db/legacy-source-preflight.js";
import { legacySourceDraftHash } from "../src/db/legacy-plan-fingerprints.js";

function fixture(url: string | null) {
  const metadata = (value: string | null) => ({ providerId: null, providerName: null, externalId: null, url: value });
  const draft = { title: "예시", subjectCode: "과목", orderConfirmed: true,
    source: metadata(url), items: [{ title: "항목", sequence: 1, durationSeconds: 60, source: metadata(null) }] };
  const row = { source_id: "source", owner_student_id: "owner", version_id: "version", version_number: 1,
    title: draft.title, subject_code: draft.subjectCode, source_json: draft.source,
    content_hash: legacySourceDraftHash(draft), items: draft.items.map(item => ({ ...item, itemId: "item" })) };
  return row;
}
function db(row: ReturnType<typeof fixture>) {
  return { query: async () => ({ rows: [row] }) } as unknown as Pick<PoolClient, "query">;
}
test("기존 원본의 해시와 공개 주소를 확인하며 제목을 변경하지 않는다", async () => {
  const row = fixture("https://www.ebsi.co.kr/"), before = structuredClone(row);
  assert.deepEqual(await inspectLegacySources(db(row)), { versions: 1, items: 1, publicUrls: 1 });
  assert.deepEqual(row, before);
});
test("사적인 주소는 분리 대상으로 식별하고 판별 불가 주소와 원형 해시 불일치를 차단한다", async () => {
  const secret = "https://example.invalid/path?token=synthetic";
  assert.deepEqual(await inspectLegacySources(db(fixture(secret))), { versions: 1, items: 1, publicUrls: 0 });
  await assert.rejects(inspectLegacySources(db(fixture("https://example.invalid/path"))), LegacySourcePreflightError);
  const changed = fixture(null); changed.items[0].durationSeconds++;
  await assert.rejects(inspectLegacySources(db(changed)), LegacySourcePreflightError);
});

test("자유 텍스트에 링크처럼 보이는 문장이 있어도 사전검사는 치환하거나 삭제하지 않는다", async () => {
  const title = "참고 문장 https://example.invalid/fixture";
  const row = { ...fixture(null), title };
  row.content_hash = legacySourceDraftHash({ title, subjectCode: row.subject_code, orderConfirmed: true,
    source: row.source_json, items: row.items });
  assert.deepEqual(await inspectLegacySources(db(row)), { versions: 1, items: 1, publicUrls: 0 });
  assert.equal(row.title, title);
});
