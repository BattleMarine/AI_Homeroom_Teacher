#!/usr/bin/env bash
set -euo pipefail
fixture_key=$(tr -d '-' </proc/sys/kernel/random/uuid)
fixture_db="test_learning_plan_${fixture_key}"
fixture_image=$(docker image inspect postgres:latest --format '{{.Id}}')
[[ $fixture_db =~ ^test_learning_plan_[a-f0-9]{32}$ && $fixture_image =~ ^sha256:[a-f0-9]{64}$ ]]
fixture_secret=$(node -p 'require("node:crypto").randomBytes(24).toString("hex")')
fixture_container=""
cleanup_fixture() {
  if [[ $fixture_container =~ ^[a-f0-9]{64}$ ]] &&
     [[ "$(docker inspect --format '{{index .Config.Labels "consultation-verify"}}' "$fixture_container" 2>/dev/null)" == "$fixture_key" ]]; then
    docker stop "$fixture_container" >/dev/null
  fi
}
trap cleanup_fixture EXIT
fixture_container=$(POSTGRES_PASSWORD="$fixture_secret" docker run --detach --rm --pull never --name "$fixture_db" --label "consultation-verify=$fixture_key" \
  --publish '127.0.0.1::5432' --tmpfs /var/lib/postgresql --env "POSTGRES_DB=$fixture_db" --env POSTGRES_PASSWORD "$fixture_image")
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
node --import tsx src/db/migrate.ts >/dev/null
node --import tsx scripts/verify-consultation-storage.ts
node --import tsx scripts/verify-plan-consultation-memo.ts
