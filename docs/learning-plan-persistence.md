# 전체 학습 계획 저장 계약

전체 계획·예정 구간·실제 진도·소비 시간·피드백의 PostgreSQL 저장 기준이다. 편성 엔진·HTTP·실제 서버 재시작 또는 로드맵 전체 완료를 의미하지 않는다. 실행·안전 지침은 [DB 운영](./database-operations.md), 편성 정책은 [학습 계획 로드맵](./learning-plan-roadmap.md)을 따른다.

## 저장 범위

`apps/api/src/learning-plan/learning-plan.repository.ts`가 저장 DTO·메서드·예상 오류·단일 30분 TTL의 기준이다. 호출자는 도메인 검증을 끝낸 후보를 전달한다. 저장층은 미결 조건을 기본값으로 채우거나 최초 생성·부분 조정·재편성을 대신 계산하지 않는다.

`0007_learning_plans.sql`은 기존 과목별 저장과 분리된 전체 계획을 도입한다. `0008_learning_plan_segments_and_progress.sql`은 0007을 수정하지 않고 구간·실제 진도·일별 소비·별도 피드백을 추가한다. 기존 학생·카탈로그·과목별 커리큘럼·피드백은 변경하지 않는다. 적용 여부는 각 환경의 migration 이력으로 확인한다. 테스트 실행기는 개발 DB에 migration을 자동 적용하지 않는다.

| 테이블 | 책임 |
| --- | --- |
| `learning_plans` | 학생당 전체 계획 1개, 현재 버전 포인터, 계획·실행 revision |
| `learning_plan_versions` | 당시 조건·카탈로그·포함/제외 근거·날짜별 초 한도·배치·변경 이유의 불변 snapshot |
| `learning_plan_items` | 안정적 itemKey·원본 항목 snapshot·실제 위치·최초 이월 DATE |
| `learning_plan_assignments` | 버전별 segmentKey·예정 DATE·순서·시작/종료 위치·예정 초 |
| `learning_plan_completions` | 실제 종료의 최초 시각·당시 실행 revision. 신규 payload는 null |
| `learning_plan_feedbacks` | 최초 제출된 피드백·제출 시각·실행 revision, 제출 후 불변 |
| `learning_plan_completion_keys` | 수락한 피드백 재시도 key의 항목 귀속 |
| `learning_plan_progress_events` | 실제 위치·소비 초·DB 서울 날짜·요청/최초 결과·멱등 key |
| `learning_plan_proposals` | 서버 후보·최초 basis·DB 생성/만료 시각·상태·확정 결과 |

계획·버전·항목의 composite FK로 교차 귀속을 차단한다. 구간 PK는 `(version_id,segment_key)`이며 동일 itemKey/lessonId를 날짜별로 나눌 수 있다. 구간 길이는 종료 위치−시작 위치와 같아야 한다. 원본 강의 길이와 실제 위치는 별도다. repository는 버전·완료·피드백·event를 수정/삭제하지 않는다. 직접 SQL 운영 권한의 인증·권한 분리는 이번 범위가 아니다.

## 원자성·조회·재시도

- 기존 학생이 필요하며 unknown 학생은 `NOT_FOUND`다. 조회·제안 저장은 학생이나 현재 계획을 암묵 생성하지 않는다. 최초 기준은 plan/version 부재와 revision 0을 포함한다.
- basis는 planId/currentVersionId, planRevision, completionRevision, 요청한 선택 카탈로그의 canonical hash다. completionRevision은 호환 필드명이며 실제 진도 event와 첫 별도 피드백도 증가시키는 **실행 revision**이다. 선택 hash와 과거 버전 hash를 구분한다.
- `readBasis`와 `readPlan`은 일관된 읽기 전용 snapshot이다. 제안·확정·진도·피드백은 학생 단위 transaction lock을 공유한다. 제안 저장과 확정에서 basis·실제 카탈로그·진도/소비 snapshot을 재검사한다. 카탈로그 행 추가/변경도 막도록 두 카탈로그 테이블을 보수적으로 SHARE 잠금한다.
- 확정은 서버 저장 후보만 사용하며 새 버전·항목·구간·최초 이월 기준일·현재 포인터·계획 revision·확정 결과를 한 트랜잭션으로 저장한다. 실패는 전체 롤백한다. 저장 중 만료는 후보 저장을 되돌리고 `expired`만 남긴다.
- 정확한 확정 재시도는 학생·제안·최초 basis를 검사한 뒤 당시 결과를 반환한다. 이후 revision 변화나 시간 경과를 이유로 정확한 재시도를 재적용하거나 충돌 처리하지 않는다.
- `readPlan(versionId)`의 일정/조건과 progressSnapshot은 당시 불변 snapshot이다. progress·dailyUsage·historicalItems·completions는 별도 현재 실제 기록이며 제외한 과목도 포함한다. 과거 lessonId를 새 itemKey에 합치지 않는다. DATE는 SQL `to_char`로 키를 복원한다.
- 신규 후보는 실제 `progressSnapshot:{progress:[{itemKey,positionSeconds}],dailyUsage:[{studyDate,spentSeconds}]}`를 그대로 포함한다. 항목 순서는 무관하지만 누락·중복·허위 값은 거부한다. 구간은 실제 위치부터 원본 끝까지 연속이어야 하고 누락·중복·이미 수강한 구간 재배정을 거부한다.
- normalizedDays.capacitySeconds는 **하루 총한도**다. 순수 구간 검증기에 dailyUsage를 별도로 전달해 한 번만 차감한다. 이미 소비한 시간이 한도보다 크면 추가 배정은 0이며 과거 소비를 줄이지 않는다.
- 이월 후보는 기존 현재 버전의 과거 미완료 구간 중 최초 날짜와 대조한다. 제안만으로 실제 이월을 만들지 않는다. 확정 후 최초 날짜를 바꾸거나 null로 초기화하지 않으며, 제외한 항목의 진도·이월도 보존한다. 우선 배치 계산은 도메인 책임이다.
- 실제 카탈로그 참조·초·커버리지·순서는 순수 구간 검증기로 방어한다. 재등록의 이어가기/새로 시작 및 완료 승계는 미결이며 저장층에서 임의 결정하지 않는다.

## 구형 저장 형식의 일회성 전환

2026-11-17 사용자가 `538b586` 체크포인트 이후 구형 주소·저장 형식의 정리를 승인했다. **이 절이 운영 기준이며 승인된 개발 DB의 일회성 전환과 통합 검증을 마쳤다.** 학습 기록을 보존하기 위한 영구적인 이중 저장·구형 스냅샷 해석을 유지하는 대신, 검증한 일회성 전환으로 불필요한 호환 경로를 정리했다.

- Git 커밋은 DB 백업이 아니다. 실제 대상의 읽기 전용 집계, Git 밖 로컬 백업, 별도 DB의 실제 복원과 스키마·전체 행·이력 대조를 먼저 완료한다. 대상·복구·주소 분류가 불명확하면 실제 DB 변경을 중지하고 보고한다.
- 신규 migration을 추가하고 기존 migration 역사는 수정하지 않는다. 일반 공개 강좌 링크는 필요한 접근 정보로 별도 저장하며, 개인 실행 주소와 불필요한 중복 주소를 정리한다. 미확인 주소를 개인 주소로 단정하지 않는다.
- 원본·항목·계획·버전의 ID, 제목·순서·시간·선수 관계와 배정 의미를 보존한다. 실제 부분 위치·완료·첫 피드백·실사용·최초 이월일·학생 격리·멱등 기록을 삭제하거나 재생성하지 않는다. 자유 텍스트에 URL이 있다는 이유로 제목·설명을 통째로 지우지 않는다.
- 원본 해시·저장 스냅샷·제안 기준·확정 결과를 함께 일관되게 전환한다. 안전하게 변환할 수 없는 미확정 제안은 명시적으로 만료하고 재제안을 안내한다. 이미 확정된 최초 요청의 재시도는 재적용 없이 보존하며, 필요한 최소 요청 검증 근거와 구형 상세 자료를 구분한다.
- 전용 DB에서 이전·신규 자료, 전환 재실행, 오류 롤백, 주소 없는 생성·재편성·부분 조정, 구형 제안 재시도와 실제 프로세스 재시작을 먼저 검증한다. 복구 검증과 전용 DB 검사가 끝난 경우에만 승인된 개발 DB 전환을 진행한다.
- 실제 적용은 동시 쓰기를 배제하고 원자성·실패 롤백·사후 SQL 검증을 확보한다. 실패 후 사용자의 후속 쓰기를 덮어쓰는 자동 전체 복원은 하지 않는다. 호환 코드 제거와 최종 커밋은 전환 검증 이후이며 체크포인트와 분리한다.

공동 설계의 단일 저장 표현은 `metadata-v1`이다. 자유 텍스트 원문은 학습 데이터와 canonical 해시에 보존하고, 구조적인 `url`·`sourceUrl`·`playbackTargetId`만 접근 정보와 분리한다. HTTP·모델에는 주소 구간을 보호한 사본을 제공한다. 보호가 발생한 응답의 바깥 `metadataProjection` 표식은 표시 사본임을 나타내며, 이를 canonical 본문으로 다시 저장하거나 표시 문자열에서 해시를 재산출하지 않는다.

| 대상 | 일회성 전환 후 계약 |
| --- | --- |
| 원본 버전 | `content_hash`는 주소 없는 canonical 목록 해시. 실제 원문·항목·귀속 검증을 유지하고 운영 DTO에는 원형 해시·생성 시각의 복제를 넣지 않음 |
| 등록 키 | 원래 `content_hash`를 `request_hash`로 옮기고 `request_schema`로 당시 규약을 구분. 기존 `legacy-source-draft-v1` 지문은 정확한 옛 요청 재생에만 사용. 새 `source-metadata-access-request-v1`은 학생·정규화 메타데이터·접근정보에 결속하며 검토 토큰·결속 토큰·중복 확인값은 제외 |
| 제안 | `request_hash`와 `capability`로 최초 학생·제안 ID·전체 basis·기능 범위를 검증. 도메인 `learning-plan-confirm-request-v1`과 canonical 요청의 SHA256이며, 전환 후 basis에서 최초 요청을 추정하지 않음 |
| 확정 영수증 | `result_json`은 `confirmation-receipt-v1`, 당시 `planRevision`·`completionRevision`·`metadataHash`만 보존. 기존 target/confirmed version FK와 확정 시각을 활용하고 중복 후보는 동일성 검사 후 제거. 원요청 검증 후 역사 버전으로 응답을 복구하며 최신 header로 당시 revision을 바꾸지 않음 |
| 공개 접근정보 | `course_access(course_id,source_url)`와 `lesson_access(lesson_id,source_url)`로 공개 주소를 별도 보존. 원래 카탈로그의 주소·재생 표식 열은 제거하며 seed가 만든 모의 표식을 실제 제공처 식별자로 옮기지 않음 |

확정 당시 계획 revision은 역사 버전 번호 및 최초 요청 계획 revision+1과 같아야 하고, 실행 revision은 최초 요청과 같아야 한다. 개인 주소를 원지문 검증을 위해 다시 보내도록 강제하지 않는다. 직접 원본 ID·등록 목록을 조회해 복구할 수 있다. 새 키의 raw 주소 등록은 허용하지 않으며, 공개 주소를 포함한 구형 요청의 얇은 규약은 기존 키의 읽기 전용 재생에만 남긴다.

기존 독립 접근 저장 행은 명시한 `null`까지 현재 기준이다. 오래된 원본·스냅샷의 주소를 합쳐 삭제한 링크를 되살리지 않는다. 검증된 공개 주소는 보존하고 명백한 개인 실행 주소는 정리하며, 판별할 수 없는 적용 데이터의 주소는 추정 삭제하지 않고 전환을 중지한다. 의미를 안전하게 전환할 수 없는 미확정 제안은 원요청 지문과 만료·재제안 근거를 남긴다.

공개 강좌의 학생 선택 전 읽기는 `GET /api/course-catalogs/:courseId/access`에서 제공한다. 학습 도구의 결속된 POST 접근 조회와 같은 저장소를 사용하되, 공개 카탈로그의 기존 기능에 학생 결속을 새로 강제하지 않는다. 링크 없음은 정상 200, 강좌 부재는 404, 접근 저장 장애는 503으로 구분한다.

2026-11-17 적용·검증 결과:

- Git 밖의 제한된 로컬 디렉터리에 dump와 manifest를 보관하고 다른 PostgreSQL DB에 실제 복원했다. 원본 29개 테이블의 전체 행·migration 이력·시퀀스가 일치했다. 스키마는 CHECK 제약 12곳의 배열 cast 표기를 정규화했을 때 동등했으며 dump 문자열의 바이트 동일성을 주장하지 않는다. WSL 원본과 Windows 별도 사본의 파일 해시도 일치한다. 실제 백업 위치·복구 근거는 Git에서 제외한 로컬 비밀 기록으로 관리한다.
- 실제 전환 직전 정확한 DB·클러스터 식별을 확인하고 기존 29개 테이블을 잠갔다. 백업의 전체 행 지문과 일치한 뒤 `0011`·`0012`를 적용했다. 제품 변환기를 사용하지 않는 독립 감사의 28개 기록·의미 영역, 기존 migration 이력, 최초 확정 요청 지문과 당시 두 revision을 같은 트랜잭션에서 다시 대조한 뒤 확정했다.
- 기존 계획 1개·역사 버전 3개와 실제 기록은 보존했다. 확정 제안 3개는 역사 버전과 간결한 영수증으로 유지했고 기한이 지난 대기 제안 1개는 만료·재제안 사유를 남겼다. 새 트랜잭션의 사후 감사도 28개 영역에서 일치했다. 원본의 강좌 3개·항목 129개의 빈 링크를 임의로 보정하지 않았으며, seed가 만든 모의 재생 표식만 제거했다.
- API 기본 회귀 224건, 전용 DB의 기존 계획·원본·주소·혼합 회귀 46건과 기존 커리큘럼 DB 검사 10건, 전환·사전검사·저장소·공개 카탈로그 검사 5건이 통과했다. 기본 회귀에는 대상 식별 안전장치 4건이 포함된다. HTTP는 전환 6개·현재 메타데이터 분리 4개·원본 등록 8개 검사 그룹에서 독립 SQL과 대조하고 자체 자료 정리 후 원래 행 보존을 확인했다.
- 실제 개발 DB에서도 새 서버를 다른 PID로 두 번 기동해 역사 버전 3개·공개 강좌 3개를 읽었으며 실행 전후 32개 테이블의 전체 행 지문이 같았다. 웹·확장 타입 검사와 빌드, 목록·공개 접근 단위 회귀를 통과했다. 재검토 실패 시 기존 등록 본문·키·토큰의 정확한 재시도 경로를 보존했다.

실제 모델 호출, 설치된 확장 교체·저장 동작과 디자인 변경은 이번에 실행하지 않았다. 별도 민감 요청 파생 파일의 내보내기는 자동 승인 검토에서 거절되어 실행하지 않았고, 원요청 검증은 전환 트랜잭션의 메모리 대조와 전용 DB 재생 검사로 확인했다. 자동 전체 복원은 수행하지 않았다. 다른 DB에 이 결과를 자동 적용하거나 미구현 사이트 수집의 완료 근거로 사용하지 않는다.

## 메타데이터와 접근 정보 분리

운영 저장과 응답의 학습 스냅샷은 `snapshotSchema: "metadata-v1"` 하나를 사용한다. `format`은 공개 과목 전용과 개인·혼합 원본의 기능 범위를 구분한다. 구형 스냅샷 해석과 주소를 포함하는 옛 해시는 일회성 DB 전환 모듈로 격리하고, 운영 경로에는 기존 키의 정확한 재시도를 확인하는 요청 지문만 남긴다. 체크포인트 당시의 raw 보존·nullable 영수증 계약은 위 전환으로 대체됐다.

목록 검토·등록은 URL 키가 없는 `draft`와 선택적 `access:{sourceUrl,items:[{sequence,url}]}`를 받는다. `metadataOnly: true`는 기존 호출 호환 표식이며 본문은 항상 메타데이터다. 검토 토큰은 검토한 입력에 결속하고, 등록 키의 새 요청 지문은 학생·메타데이터·접근 정보의 포함 여부와 값을 함께 검사한다. 원본 조회·등록 응답에는 원형 `contentHash`나 생성 시각을 복제하지 않는다. 구형 재시도의 입력·키를 새 형식으로 자동 변경하지 않는다.

| 별도 접근 API | 입력·결과 |
| --- | --- |
| `POST /api/learning-sources/:sourceId/versions/:versionId/access/query` | `bindingToken`. 같은 학생의 원본·버전과 검증된 공개 접근 정보만 반환 |
| `POST /api/learning-sources/:sourceId/versions/:versionId/access/replace` | `bindingToken`, `expectedRevision`, `access:{sourceUrl,items:[{itemId,url}]}`. 해당 버전 소속 항목만 허용하고 전체 접근 정보를 원자적으로 대체 |
| `GET /api/course-catalogs/:courseId/access` | 학생 선택 전에도 공개 카탈로그 접근 정보 조회 |
| `POST /api/learning-sources/catalogs/:courseId/access/query` | `bindingToken`. 위 공개 조회와 같은 접근 저장소 사용 |

사용자 접근 응답은 `{access:{revision,sourceUrl,items:[{itemId,url}]}}`이며 카탈로그 접근 응답에는 갱신 revision이 없다. 별도 사용자 접근 행이 없으면 revision 0과 빈 주소를 반환한다. 명시 삭제한 링크를 옛 본문에서 복원하지 않는다. 접근 정보의 CAS 변경은 계획·실행 revision과 메타데이터 해시를 바꾸지 않는다. 계획 조회·편성은 접근 저장소를 읽지 않으며 링크 조회 장애의 재시도는 학습 기록과 분리한다.

`0011_learning_source_access.sql`은 사용자 원본 접근 저장소만 추가한다. `0012_metadata_transition.sql`은 TS 전환 hook과 같은 트랜잭션에서 공개 접근 저장소·요청 지문·간결한 영수증을 추가하고 구형 자료를 검증·전환한 뒤 주소·모의 재생 표식 열을 제거한다. SQL 파일만 따로 실행하지 않는다. 일반 migration은 전체 빈 상태를 확인한 같은 트랜잭션의 신규 설치와 명시 허용된 전용 테스트 DB 전환을 지원한다. 부분 설치·기존 실제 DB의 미적용 `0012`는 신규 설치 예외로 통과하지 않는다. 기존 실제 DB의 전환에는 복원 확인된 백업, 대상 DB·클러스터 식별, 동시 쓰기 배제 및 동일 트랜잭션의 독립 보존 대조를 갖춘 별도 승인 절차가 필요하다. 상태별 표준 명령과 동시 실행 범위는 [DB 운영 안내](./database-operations.md#마이그레이션seed)를 따른다.

다음 명령은 `.env.learning-plan-test.local`의 전용 DB·명시 허용·대상 이름을 검사한다. 같은 DB의 쓰기 검사는 순차 실행하며 개발 DB 초기화나 자동 이행을 하지 않는다.

```bash
pnpm --filter @ai-homeroom/api test:db:metadata
pnpm --filter @ai-homeroom/api test:db:metadata-transition
pnpm --filter @ai-homeroom/api verify:metadata-separation
pnpm --filter @ai-homeroom/api verify:metadata-transition
```

`verify:metadata-separation`은 현재 형식의 실제 전체 카탈로그·주소 CAS·제안/확정·진도·재편성·부분 조정과 다른 PID 복구를 검사한다. `verify:metadata-transition`은 별도 임시 스키마에 구형 자료를 준비해 일회성 변환·재실행·기존 요청의 재생과 신규 혼합 계획을 검사한다. 두 검사 모두 API 결과를 독립 SQL과 대조하고 자체 자료만 정리한 뒤 원래 public 테이블의 전체 행 보존을 확인한다. 실제 모델은 호출하지 않는다.

## 실제 진도와 첫 피드백

`recordProgress`는 학생·계획·현재 itemKey와 안정적 idempotencyKey, positionSeconds, spentSeconds를 받는다. 위치는 원본 범위 안의 단조 증가 정수 초이고 같은 위치에서도 양수 소비 초를 기록할 수 있다. spentSeconds는 0~86400 정수 초이며 위치 차이로 추정하지 않는다. 위치와 소비가 모두 변하지 않는 event는 거부한다. 날짜는 DB 시각의 Asia/Seoul 날짜로 부여하며 호출자가 지정하지 않는다.

위치·event·일별 집계 근거·최초 실제 완료·선택적 종료 피드백·실행 revision을 원자적으로 저장한다. event 하나는 revision을 한 번 올리고 과거 제안의 basis를 무효화한다. 종료 위치에 도달했을 때만 최초 완료 시각을 생성하며 예정 구간 종료를 실제 완료로 간주하지 않는다.

- 진행 key는 `(planId,progress,key)`, 피드백 key는 `(planId,feedback,key)`로 namespace가 분리된다. 같은 문자열을 두 종류에 사용할 수 있다.
- 정확한 진행 key 재시도는 당시 event·날짜·결과를 반환하고 시간을 다시 더하지 않는다. 같은 key의 변경된 내용은 충돌한다. **같은 값에 새 진행 key를 붙이면 새 event**이므로 소비 시간이 추가된다. 호출자는 재시도에 동일 key를 유지해야 한다.
- 실제 종료 시 피드백을 생략하면 payload는 null이다. `{}`는 제출된 피드백이며 null과 다르다. 종료 event에 첫 피드백을 동봉할 수도 있다.
- `recordCompletion`은 명칭과 달리 **실제 종료 후 첫 피드백 제출만** 담당한다. 강제 완료·위치 변경·소비 시간 추정을 하지 않는다. 첫 별도 제출은 실행 revision을 한 번 올리며 실제 완료 시각은 보존한다.
- 같은 항목·canonical 피드백은 새 key도 alias로 보존하고 최초 결과를 반환한다. 다른 대상에 key 재사용 또는 다른 피드백 덮어쓰기는 충돌한다. 수정 API는 없다.

## 0007 데이터 이행

0008은 기존 whole 배치를 시작 0/종료 원본 길이/segmentKey=itemKey로 이행한다. 항목 원본은 최초 버전의 item snapshot에서 복구하며 출처가 없으면 migration 전체를 실패시킨다. 현재 카탈로그로 과거 메타데이터를 꾸미지 않는다.

기존 완료 항목은 실제 위치를 원본 끝으로 옮기고 제출된 피드백을 별도 테이블에 복사한다. 최초 완료 시각·기존 key·버전 JSON은 변경하지 않는다. 기록되지 않은 소비 시간을 추정해 event를 만들지 않는다. 조회 시 과거 whole 후보만 구간 view로 정규화하고 legacyNormalized를 표시하며 당시 미기록 progressSnapshot은 null로 반환한다. 원본 JSON을 다시 저장하지 않는다.

## 전용 DB 검증

### R3 로컬 학생 대상 조회

`apps/api/src/db/learning-plan-student-directory.ts`는 기존 학습 repository와 분리된 읽기 전용 directory다. `listStudentTargets()`는 활성 학생의 `{studentId,hasLearningPlan}`만 ID 순서로 반환하며 이름·학습 내용은 노출하지 않는다. hasLearningPlan은 현재 버전 포인터의 존재를 뜻한다. 제안만 생성된 학생은 false다. `assertStudentExists(studentId)`는 같은 활성 학생 집합을 검사하며 미존재·비활성은 NOT_FOUND, 잘못된 ID 형식은 INVALID_CANDIDATE다. 학생이나 계획을 암묵 생성하지 않는다.

이는 로컬 개발 selector용이며 인증 구현이 아니다. 학생 대상을 서버 대화 binding에 결속하고 목록·이름·실제 학생 ID를 LLM에 보내지 않는 책임은 백엔드에 있다. 신규 migration·학생 등록·영구 대화 저장은 추가하지 않는다.

`test/helpers/learning-plan-state-audit.ts`의 `readLearningPlanStateAudit(pool,studentId)`는 제안 행을 제외한 계획·버전·구간·실제 진도·피드백·event·key를 읽기 전용 일관 snapshot으로 반환한다. 통합 검증에서 대화의 제안 생성 전후 학습 상태 불변을 SQL로 대조할 수 있다. 검사 결과 자체를 모델 입력으로 전달하지 않는다.

### 실행

저장소 루트의 Git 제외 `.env.learning-plan-test.local`을 사용한다. 이전 환경 파일은 덮어쓰지 않는다. 테스트는 TEST_DATABASE_URL과 명시 허용을 요구하고 `test_learning_plan_` 전용 이름·migration 이력을 확인한다. 개발 DB URL을 테스트에 넣지 않는다.

API 폴더에서:

```bash
# 새 환경 파일이 없을 때만 새 DB를 생성한다. 기존 DB의 reset/drop/seed는 없다.
node --import tsx scripts/prepare-learning-plan-test-db.ts --allow-create-test-database
node --env-file=../../.env.learning-plan-test.local --import tsx src/db/migrate.ts
node --env-file=../../.env.learning-plan-test.local --import tsx --test test/learning-plan.repository.test.ts
# 위 저장 검증과 동시에 실행하지 않는다.
node --env-file=../../.env.learning-plan-test.local --import tsx --test test/learning-plan-student-directory.test.ts
```

같은 전용 DB 검사 명령을 저장소 루트에서 `pnpm --filter @ai-homeroom/api test:db:learning-plan`으로 실행할 수 있다. 기존 `test:db`와 비DB 기본 `test`는 별도 검사이며 이 테스트를 대신하지 않는다.

준비 fixture는 카탈로그만 적재하고 mock 재생 대상을 만들지 않는다. 테스트는 실제 카탈로그의 전체 강의를 사용하되 배치는 저장 경계 검사용 입력으로 만든다. 이것을 제품 편성 엔진의 결과로 간주하지 않는다. 무작위 테스트 학생만 정리하고 카탈로그 변경/실패 주입 trigger를 복구한다. 해당 DB에서 다른 검증을 동시에 실행하지 않는다.

저장 경계 검사는 기존18개에 구간·35분 실제 진도·동시 event 재시도·역행/범위·재수강 소비·피드백 null/첫 제출·하루 총한도의 단일 차감·과목 제외 후 이력·이월 보존/롤백·feedback 저장 실패/복구·0007 실데이터 이행/실패 롤백을 추가했다. 검사 후 자기 학생 행과 임시 schema/trigger/function을 정리하고 전체 카탈로그를 원본과 대조한다. 별도 연결의 복구는 확인하지만 실제 HTTP 서버 프로세스 재시작은 통합 검증 책임이다. URL 없는 skip은 DB 통과가 아니다.
