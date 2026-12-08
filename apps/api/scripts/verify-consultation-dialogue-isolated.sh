#!/usr/bin/env bash
set -euo pipefail
unset TEST_DATABASE_URL DATABASE_URL
dialogue_source_root=${CONSULTATION_DIALOGUE_SOURCE_ROOT:-src}
[[ $dialogue_source_root =~ ^(src|test-results/consultation-dialogue/baseline-[a-z0-9-]+/src)$ && -f "$dialogue_source_root/db/migrate.ts" ]]
if [[ ${1:-} == --generalization ]]; then [[ $dialogue_source_root == src ]]; fi
if [[ $dialogue_source_root != src ]]; then
  # 사본의 모듈 상대경로가 가리키는 위치에 같은 공개 카탈로그를 둔다.
  dialogue_catalog_root="$(dirname "$(dirname "$(dirname "$dialogue_source_root")")")/data/course-catalog"
  mkdir -p "$dialogue_catalog_root"
  for catalog in ebsi-2026-suneungwanseong-namchiyeol-math-calculus.json \
    ebsi-2027-suneungwanseong-choeseohee-korean-language-media.json ebsi-2027-suneungwanseong-kimjehee-english.json; do
    if [[ ! -f "$dialogue_catalog_root/$catalog" ]]; then
      cp --no-clobber "../../data/course-catalog/$catalog" "$dialogue_catalog_root/$catalog"
    fi
    cmp -s "../../data/course-catalog/$catalog" "$dialogue_catalog_root/$catalog"
  done
fi
fixture_key=$(tr -d '-' </proc/sys/kernel/random/uuid)
fixture_db="test_learning_plan_${fixture_key}"
fixture_image=$(docker image inspect postgres:latest --format '{{.Id}}')
[[ $fixture_db =~ ^test_learning_plan_[a-f0-9]{32}$ && $fixture_image =~ ^sha256:[a-f0-9]{64}$ ]]
fixture_secret=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')
fixture_container=""
cleanup_fixture() {
  if [[ $fixture_container =~ ^[a-f0-9]{64}$ ]] &&
     [[ "$(docker inspect --format '{{index .Config.Labels "consultation-dialogue"}}' "$fixture_container" 2>/dev/null)" == "$fixture_key" ]]; then
    if [[ "$(docker inspect --format '{{.State.Running}}' "$fixture_container")" == true ]]; then
      docker stop "$fixture_container" >/dev/null
    else
      docker rm "$fixture_container" >/dev/null
    fi
    echo '격리 PostgreSQL 컨테이너 정리 완료'
  fi
}
trap cleanup_fixture EXIT
fixture_options=(--rm --pull never --name "$fixture_db" --label "consultation-dialogue=$fixture_key"
  --publish '127.0.0.1::5432' --tmpfs /var/lib/postgresql --env "POSTGRES_DB=$fixture_db" --env POSTGRES_PASSWORD)
if [[ ${CONSULTATION_DIALOGUE_REQUIRE_ALIGNED_CLOCK:-0} == 1 ]]; then
  [[ ${CONSULTATION_DIALOGUE_STUDY_DATE_SEED:-native} == native ]]
  [[ ${CONSULTATION_DIALOGUE_RUN_ID:-} =~ ^[a-z0-9-]{6,60}$ ]]
  [[ $(uname -m) == x86_64 && $(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$fixture_image") == linux/amd64 ]]
  clock_artifacts="test-results/consultation-dialogue/${CONSULTATION_DIALOGUE_RUN_ID}-clock"
  mkdir -p "${clock_artifacts%/*}"
  mkdir -- "$clock_artifacts"
  gcc -O2 -fPIC -shared -Wall -Wextra -Werror -Wl,-z,defs \
    -o "$clock_artifacts/postgres-clock.so" scripts/consultation-dialogue-postgres-clock.c
  clock_anchor=$(date -u -d '2026-12-08 03:00:00' +%s)
  clock_offset=$((clock_anchor - $(date -u +%s)))
  [[ $clock_offset -ge -2678400 && $clock_offset -le 2678400 ]]
  export CONSULTATION_DIALOGUE_CLOCK_OFFSET_SECONDS="$clock_offset"
  fixture_container=$(POSTGRES_PASSWORD="$fixture_secret" docker create "${fixture_options[@]}" \
    --env "DIALOGUE_POSTGRES_REALTIME_OFFSET=$clock_offset" --env "LD_PRELOAD=/tmp/dialogue-postgres-clock.so" "$fixture_image")
  [[ $fixture_container =~ ^[a-f0-9]{64}$ ]]
  docker cp "$clock_artifacts/postgres-clock.so" "$fixture_container:/tmp/dialogue-postgres-clock.so"
  docker start "$fixture_container" >/dev/null
  printf '격리 PostgreSQL 프로세스 벽시각 오프셋 %s초\n' "$clock_offset"
else
  fixture_container=$(POSTGRES_PASSWORD="$fixture_secret" docker run --detach "${fixture_options[@]}" "$fixture_image")
fi
[[ $fixture_container =~ ^[a-f0-9]{64}$ ]]
fixture_port=$(docker inspect --format '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}' "$fixture_container")
[[ $fixture_port =~ ^[0-9]{1,5}$ ]]
export TEST_DATABASE_URL="postgresql://postgres:${fixture_secret}@127.0.0.1:${fixture_port}/${fixture_db}"
export DATABASE_URL="$TEST_DATABASE_URL"
node --input-type=module - "$fixture_db" <<'JS'
import { Pool } from "pg";
import { setTimeout as delay } from "node:timers/promises";
const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 500 });
try {
  for (let attempt = 0; attempt < 50; attempt++) {
    const result = await pool.query("SELECT current_database() AS database").catch(() => null);
    if (result?.rows[0]?.database === process.argv[2]) process.exit(0);
    await delay(200);
  }
  throw new Error("격리 PostgreSQL 준비 기한을 넘었습니다.");
} finally { await pool.end(); }
JS
if [[ ${CONSULTATION_DIALOGUE_REQUIRE_ALIGNED_CLOCK:-0} == 1 ]]; then
  node --input-type=module - "$fixture_db" <<'JS'
import assert from "node:assert/strict";
import { Pool } from "pg";
const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 1000 });
const client = await pool.connect();
try {
  await client.query(`CREATE TEMP TABLE dialogue_clock_smoke (
    transaction_time timestamptz NOT NULL DEFAULT NOW(), realtime timestamptz NOT NULL DEFAULT clock_timestamp())`);
  const { rows: [clock] } = await client.query(`INSERT INTO dialogue_clock_smoke DEFAULT VALUES RETURNING
    current_database() AS database, transaction_time, realtime,
    to_char(transaction_time AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD') AS transaction_day,
    to_char(realtime AT TIME ZONE 'Asia/Seoul','YYYY-MM-DD') AS realtime_day`);
  assert.equal(clock.database, process.argv[2]);
  assert.equal(clock.transaction_day, "2026-12-08");
  assert.equal(clock.realtime_day, "2026-12-08");
  const expectedTime = Date.now() + Number(process.env.CONSULTATION_DIALOGUE_CLOCK_OFFSET_SECONDS) * 1000;
  assert.ok(Math.abs(clock.realtime.getTime() - expectedTime) < 10000, "벽시각 오프셋이 PostgreSQL에 반영되지 않았습니다.");
  await client.query("SELECT pg_sleep(0.15)");
  const { rows: [after] } = await client.query("SELECT clock_timestamp() AS realtime");
  const elapsed = after.realtime.getTime() - clock.realtime.getTime();
  assert.ok(elapsed >= 100 && elapsed < 10000, "PostgreSQL 검증 시계의 진행이 벽시각과 맞지 않습니다.");
  console.log(JSON.stringify({ transactionDefaultUtc: clock.transaction_time, realtimeDefaultUtc: clock.realtime,
    realtimeSeoulDay: clock.realtime_day, elapsedMs: elapsed, hostUtc: new Date() }));
} finally { client.release(); await pool.end(); }
JS
  if [[ ${1:-} == --clock-only ]]; then exit 0; fi
elif [[ ${1:-} == --clock-only ]]; then
  echo '격리 시계 점검에는 CONSULTATION_DIALOGUE_REQUIRE_ALIGNED_CLOCK=1이 필요합니다.' >&2
  exit 1
fi
node --import tsx "$dialogue_source_root/db/migrate.ts" >/dev/null
if [[ ${1:-} == --fixture-only ]]; then
  node --import tsx scripts/verify-consultation-dialogue.ts --fixture-only
elif [[ ${1:-} == --today-control ]]; then
  node --import tsx scripts/verify-consultation-today-control.ts
elif [[ ${1:-} == --generalization ]]; then
  node --import tsx scripts/verify-consultation-dialogue-generalization.ts
else
  node --env-file=../../.env.llm.local --import tsx scripts/verify-consultation-dialogue.ts
fi
