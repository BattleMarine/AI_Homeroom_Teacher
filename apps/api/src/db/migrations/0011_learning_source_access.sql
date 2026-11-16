-- 기존 원본·해시·계획을 수정하지 않고 공개 접근 정보만 별도로 보존한다.
CREATE TABLE learning_source_access (
  owner_student_id varchar(100) NOT NULL,
  source_id uuid NOT NULL,
  version_id uuid NOT NULL,
  access_json jsonb NOT NULL,
  access_revision integer NOT NULL CONSTRAINT learning_source_access_revision_check CHECK (access_revision > 0),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (version_id),
  FOREIGN KEY (owner_student_id, source_id) REFERENCES learning_sources(owner_student_id, id),
  FOREIGN KEY (source_id, version_id) REFERENCES learning_source_versions(source_id, id),
  CONSTRAINT learning_source_access_json_check CHECK (jsonb_typeof(access_json) = 'object')
);
