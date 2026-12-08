-- 대화 전문 없이 목록 버전에 연결된 구조화 상담 조건만 보존한다.
CREATE TABLE plan_consultations (
  student_id varchar(100) NOT NULL,
  id uuid NOT NULL,
  source_id uuid NOT NULL,
  version_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  state_json jsonb NOT NULL CHECK (jsonb_typeof(state_json) = 'object'),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (student_id, id),
  FOREIGN KEY (student_id, source_id) REFERENCES learning_sources(owner_student_id, id),
  FOREIGN KEY (source_id, version_id) REFERENCES learning_source_versions(source_id, id)
);
