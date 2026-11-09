-- 개인 원본 목록은 기존 카탈로그와 학습 계획을 변경하지 않는다.
CREATE TABLE learning_sources (
  id uuid PRIMARY KEY,
  owner_student_id varchar(100) NOT NULL REFERENCES students(id),
  created_at timestamptz NOT NULL,
  UNIQUE (owner_student_id, id)
);

CREATE TABLE learning_source_versions (
  id uuid PRIMARY KEY,
  source_id uuid NOT NULL REFERENCES learning_sources(id),
  version_number integer NOT NULL CHECK (version_number > 0),
  title text NOT NULL,
  subject_code text NOT NULL,
  source_json jsonb NOT NULL,
  content_hash varchar(64) NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (source_id, version_number),
  UNIQUE (source_id, id)
);

CREATE TABLE learning_source_items (
  id uuid PRIMARY KEY,
  version_id uuid NOT NULL REFERENCES learning_source_versions(id),
  title text NOT NULL,
  sequence integer NOT NULL CHECK (sequence BETWEEN 0 AND 100000),
  duration_seconds integer NOT NULL CHECK (duration_seconds > 0),
  source_json jsonb NOT NULL,
  UNIQUE (version_id, sequence)
);

CREATE TABLE learning_source_registration_keys (
  owner_student_id varchar(100) NOT NULL,
  idempotency_key varchar(200) NOT NULL,
  content_hash varchar(64) NOT NULL,
  source_id uuid NOT NULL,
  version_id uuid NOT NULL,
  PRIMARY KEY (owner_student_id, idempotency_key),
  FOREIGN KEY (owner_student_id, source_id) REFERENCES learning_sources(owner_student_id, id),
  FOREIGN KEY (source_id, version_id) REFERENCES learning_source_versions(source_id, id)
);
