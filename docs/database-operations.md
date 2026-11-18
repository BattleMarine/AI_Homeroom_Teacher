# PostgreSQL 개발 운영

현재 코드의 DB 실행·복구 안내다. 기존 과목별 스키마가 새 전체 일정 설계의 정답이라는 뜻은 아니다. 구조의 실제 기준은 `apps/api/src/db/schema.ts`와 `migrations/`다.

## 준비와 실행

1. [개발환경 안내](./local-development-bootstrap-guide.md)에 따라 `.env.db.local`을 준비한다.
2. Docker Desktop을 실행한다. 기존 DB를 사용할 때는 접속 대상과 데이터 보존 여부를 먼저 확인한다.
3. 저장소 compose를 사용할 경우:

```bash
docker compose --env-file .env.db.local up -d db
docker compose ps
```

이미 별도 컨테이너를 사용한다면 중복 생성하지 않는다. 포트·volume·이미지는 `compose.yaml`을 기준으로 확인한다. 기존 volume의 비밀번호는 환경 파일 수정만으로 바뀌지 않는다.

## 마이그레이션·seed

DB 관리 명령은 API 개발 실행기와 달리 `.env.db.local`을 자동으로 읽지 않는다. 신뢰하는 로컬 파일을 셸에 로드하거나 안전하게 DATABASE_URL을 전달한다.

WSL Bash 예시:

```bash
set -a
source .env.db.local
set +a
pnpm --filter @ai-homeroom/api db:check
pnpm --filter @ai-homeroom/api db:migrate
pnpm --filter @ai-homeroom/api db:seed
```

PowerShell에서도 같은 환경 변수가 필요하다. 비밀번호를 명령문·히스토리·출력에 직접 적지 말고 로컬 환경 파일을 안전하게 로드한다.

- `db:check`: 연결 확인이며 스키마·제품 기능 전체 검증이 아니다.
- `db:migrate`: 현재 브랜치의 SQL migration을 적용한다. 적용 이력이나 SQL을 수동 조작하지 않는다.
- `db:seed`: 카탈로그와 검증용 초기 데이터를 적재한다. 새 검증 DB에서 먼저 사용하고 기존 DB에는 변경 범위·멱등성을 확인한 뒤 적용한다.

`db:migrate`는 초기 설치와 기존 자료의 전환을 구분한다. 환경 파일을 로드한 위 표준 명령을 사용하며, 신규 설치를 허용하는 별도 CLI 플래그는 없다.

| 실행 전 대상 상태 | 처리 |
| --- | --- |
| 기본 `public` 스키마 외 사용자 스키마·객체가 없는 새 DB | DB 이름이나 테스트 허용 변수 없이 전체 migration을 한 트랜잭션에서 초기 설치 |
| 현재 migration이 모두 적용된 DB | 기존 자료를 다시 전환하지 않고 재실행 종료 |
| 일부 이력·스키마 또는 학생·카탈로그·자료 등이 남은 DB | 빈 계획만으로 신규 설치로 취급하지 않음. 일반 개발 DB의 미적용 `0012`는 승인 없는 전환을 거절하고 이번 실행 전체를 롤백 |

빈 상태는 이력 테이블 생성 전에 관계·함수·타입·확장·대형 객체 등을 포함해 검사한다. 기본 시스템 객체와 기본 `public`만 허용하며 빈 사용자 스키마, 빈 이력 테이블, 뷰나 시퀀스만 있는 대상도 신규 DB가 아니다. 새 설치 근거는 같은 연결·트랜잭션에서만 유효하다. 설치 도중 실패하면 새 스키마와 이력도 함께 롤백하고, 성공 메시지는 커밋 후 출력한다. seed는 설치 완료 뒤 별도로 실행한다.

표준 CLI의 동시 실행은 트랜잭션 advisory lock으로 직렬화하고 잠금 뒤의 현재 상태를 다시 읽는다. 이 잠금은 별도 세션의 수동 DDL·seed·API 쓰기를 모두 차단하지 않으므로 설치 중에는 그런 작업을 중지한다. 기존 DB의 데이터를 지우거나 이력을 삭제해 신규 판정을 유도하지 않는다.

초기 설치 회귀는 `pnpm --filter @ai-homeroom/api test:db:bootstrap`으로 실행한다. 이 검사는 환경 파일의 개발·기존 전용 DB를 사용하지 않고, 로컬 `postgres:latest` 이미지의 ID를 고정해 임시 컨테이너와 자체 DB를 생성·정리한다. Docker와 해당 로컬 이미지가 필요하며 이미지나 의존성을 자동으로 내려받지 않는다.

`0012_metadata_transition.sql`은 SQL과 데이터 검증 hook을 같은 트랜잭션에서 실행해야 한다. 기존 자료를 가진 실제 대상의 일회성 전환은 복원까지 확인한 Git 밖 백업, 대상 DB·클러스터 식별, 쓰기 잠금과 독립 보존 대조를 갖춰 별도로 승인받아 수행한다. 명시 허용된 전용 테스트 DB의 전환 경로도 유지한다. 자세한 계약과 검사 명령은 [저장 형식 전환](./learning-plan-persistence.md#구형-저장-형식의-일회성-전환)을 따른다.

안정형·압축형·문제적용형 seed는 검증 자료이지 제품의 고정 계획 유형이 아니다.

## API 실행

```bash
pnpm dev:api
```

PostgreSQL 모드가 기본이며 실행기는 DB 연결과 현재 migration 누락을 검사한다. 실패하면 시작을 중단한다. 메모리 모드는 `pnpm dev:api-memory`로 명시한다.

브랜치 변경은 DB 스키마를 되돌리지 않는다. 이전 브랜치의 추가 migration·데이터가 남아 있다면 호환성을 확인하거나 별도 DB에서 이 브랜치를 검증한다. DB 삭제를 해결책으로 자동 실행하지 않는다.

## DB 테스트 안전 조건

현재 `apps/api/test/db.integration.test.ts`는 **DATABASE_URL**을 읽는다. 전용 테스트 URL 변수의 자동 분리를 가정하지 않는다. URL이 없으면 DB 테스트가 skip될 수 있으며 이것은 통과가 아니다.

1. 개발·실제 데이터와 분리된 테스트 전용 DB를 준비한다.
2. 별도 셸에서 DATABASE_URL을 해당 전용 DB로 지정한다. 실제 값은 출력하지 않는다.
3. 현재 migration·필요 seed와 테스트의 데이터 삭제 범위를 확인한다.
4. 아래 명령을 실행하고 통과·실패·skip·정리 결과를 구분해 보고한다.

```bash
pnpm --filter @ai-homeroom/api test:db
```

기존 테스트는 고정 fixture ID의 행을 삭제할 수 있다. 학생 ID만 다르면 안전하다고 가정하지 않는다. 검증 후 API를 실행할 때 테스트 DB 환경이 남아 있지 않은지 확인한다.

전체 일정 검사는 `.env.learning-plan-test.local`의 전용 DB 설정을 사용한다. 허용 변수·전용 DB 식별·정리 범위는 [저장 계약](./learning-plan-persistence.md)의 실행 조건을 따른다. 같은 DB에 쓰는 검사는 순차 실행하며 개발 API의 환경과 섞지 않는다.

실제 서버 프로세스를 사용하는 검증기는 작업 시작 시 현재 API 소스를 새로 빌드하고 `dist/server.js`를 실행한다. 빌드 준비 시간과 서버 spawn 뒤의 준비 시간을 구분하며 health 응답 제한20초는 유지한다. 실제 재시작은 같은 빌드의 다른 PID로 수행한다. API 빌드는 원본 SQL migration 파일을 실행 자산으로 복사할 뿐 DB에 적용하지 않는다. 자세한 변경·실패 이력은 [준비서](./provider-independent-learning-plan.md)의2026-11-02 보완 결과를 따른다.

```bash
pnpm --filter @ai-homeroom/api test:db:learning-plan
pnpm --filter @ai-homeroom/api verify:learning-plan
pnpm --filter @ai-homeroom/api verify:learning-plan:distribution-http
```

기간 분산 HTTP 검사는 실제 카탈로그 전체와 자체 생성한 가상학생으로 제안·확정·부분 수강·완료·피드백을 검증하고, API·독립 SQL·실제 서버 프로세스 재시작 결과를 대조한 뒤 자체 데이터를 정리한다. 모델은 호출하지 않는다. DB 없는 공개 파일 카탈로그 품질 검사는 `pnpm --filter @ai-homeroom/api verify:learning-plan:distribution`으로 실행한다. 지표·허용 편차·전후 결과는 [로드맵](./learning-plan-roadmap.md)의 기간 전체 분산 절을 따른다.

U1 개인 목록은 추가형 `0009_learning_sources.sql`을 전용 DB에 적용한 뒤 `pnpm --filter @ai-homeroom/api test:db:learning-sources`와 `pnpm --filter @ai-homeroom/api verify:learning-sources`를 순차 실행한다. 같은 전용 환경·대상 검사와 자체 가상학생 정리 원칙을 사용한다. 신규 원본·버전·항목·등록 키의 소유/멱등/롤백 및 기존 계획·기록 보존을 검사하며, 새 개인 목록의 계획 편성 연결 완료를 의미하지 않는다. 계약·실행 결과·개발 DB 이행 전 주의는 [범용화 준비서](./provider-independent-learning-plan.md)를 따른다.

U2 개인 목록 계획과 U3 혼합 계획은 전용 DB의 추가형 `0010_learning_plan_source_references.sql`까지 필요하다. 다음 검사는 같은 DB에서 순차 실행하고, 실제 개발 DB 이행과 구분한다.

```bash
pnpm --filter @ai-homeroom/api test:db:source-learning-plan
pnpm --filter @ai-homeroom/api verify:source-learning-plan
pnpm --filter @ai-homeroom/api test:db:mixed-learning-plan
pnpm --filter @ai-homeroom/api verify:mixed-learning-plan
pnpm --filter @ai-homeroom/api verify:tool-error-feedback
```

실제 모델 검사는 기본 회귀에 포함하지 않는다. `verify:mixed-learning-plan:llm`은 별도 로컬 LLM 설정과 `VERIFY_LLM_ALLOW_PROVIDER=1`을 요구한다. U3 최초12회와 사용자 추가 승인6회의 누적 한도는18회다. 후속 실행은 `VERIFY_U3_APPROVED_TOTAL=18`, `VERIFY_U3_PHASE=mixed-only`로 남은 혼합 단계만 검사한다. `docs/secrets/u3-provider-budget.json`의 로컬 장부에서 실패 포함·요청 전에 기록하며 재실행도 누적한다. 장부를 지워 한도를 초기화하지 않는다. 전송 범위·승인과 실행 결과는 [범용화 준비서](./provider-independent-learning-plan.md)의 U3 절을 따른다.

마감 시점의 U3 누계는17/18회다. 혼합 제안과 최종 설명에는 최소2회가 필요해 잔여1회로는 해당 검증을 완주할 수 없다. 선행 오류 정정의 별도2/6회는 마감 기록에서 확인한다.

## 중지·복구

일반 중지는 `docker compose stop db`를 사용한다. volume 삭제·DB 초기화·파괴적 migration은 대상과 복구 수단을 확인하고 사용자 승인 후 수행한다. 이 문서는 초기화를 자동 실행할 권한을 부여하지 않는다.

실제 접속 정보·dump·volume·로그는 Git에 넣지 않는다. DB 오류를 메모리 상태로 대체하지 말고 원인과 차단 조건을 보고한다.
