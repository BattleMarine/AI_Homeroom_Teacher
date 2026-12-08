import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export type DialogueScenario = { id: string; fixtureFrom?: string; steps: { user?: string; event?: string }[] };
type ExternalScenario = DialogueScenario & { name: string; fixtureFrom: string; check: string; expectation?: Record<string, unknown> };

/** 기대값은 사전 봉인과 별도 채점을 위한 데이터다. 실행기는 발화와 허용된 fixture 이벤트만 사용한다. */
export function readExternalDialogueCorpus(bytes: Buffer, expectedSha256: string, seoulDate: string, fixtures: readonly DialogueScenario[]) {
  assert.match(expectedSha256, /^[0-9a-f]{64}$/i, "외부 코퍼스의 SHA-256을 명시해주세요.");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  assert.equal(sha256, expectedSha256.toLowerCase(), "외부 코퍼스가 봉인한 SHA-256과 일치하지 않습니다.");
  const corpus = JSON.parse(bytes.toString("utf8")) as { schemaVersion: number; seoulDate: string; scenarios: ExternalScenario[] };
  assert.ok(corpus && typeof corpus === "object", "외부 코퍼스의 루트는 객체여야 합니다.");
  assert.equal(corpus.schemaVersion, 1, "외부 코퍼스 schemaVersion은 1이어야 합니다.");
  assert.equal(corpus.seoulDate, seoulDate, "외부 코퍼스의 고정 서울일이 다릅니다.");
  assert.ok(Array.isArray(corpus.scenarios) && corpus.scenarios.length > 0, "외부 코퍼스에 사례가 없습니다.");
  const fixtureById = new Map(fixtures.map(item => [item.id, item]));
  const used = new Set<string>();
  for (const item of corpus.scenarios) {
    assert.ok(item && typeof item.id === "string" && /^[A-Z][A-Z0-9-]{1,31}$/.test(item.id) &&
      !fixtureById.has(item.id) && !/^H(?:0[1-9]|1[0-2])$/.test(item.id) && !used.has(item.id), "외부 사례 ID가 비어 있거나 기존 ID와 겹칩니다.");
    used.add(item.id);
    assert.ok(typeof item.name === "string" && item.name.trim() && typeof item.check === "string" && item.check.trim(),
      `${item.id}의 이름과 독립 판정 기준이 필요합니다.`);
    assert.ok(item.expectation === undefined || item.expectation !== null && typeof item.expectation === "object" && !Array.isArray(item.expectation),
      `${item.id}의 구조화 기대값은 객체여야 합니다.`);
    const fixture = fixtureById.get(item.fixtureFrom);
    assert.ok(fixture, `${item.id}에 지원하는 fixtureFrom이 필요합니다.`);
    assert.ok(Array.isArray(item.steps) && item.steps.some(step => typeof step?.user === "string" && step.user.trim()),
      `${item.id}에 사용자 발화가 필요합니다.`);
    for (const [index, step] of item.steps.entries()) {
      const user = step && typeof step.user === "string" && step.user.trim() && step.user.length <= 4000 && step.event === undefined;
      const fixtureEvent = step && typeof step.event === "string" && step.user === undefined && fixture.steps[index]?.event === step.event;
      assert.ok(user || fixtureEvent, `${item.id}/${index + 1}은 사용자 발화 또는 같은 template 단계의 fixture 이벤트여야 합니다.`);
    }
  }
  return { scenarios: corpus.scenarios, sha256 };
}
