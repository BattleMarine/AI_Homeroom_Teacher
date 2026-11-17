-- 데이터 변환은 동일 트랜잭션의 TypeScript hook에서 수행한다. 단독 실행하지 않는다.
CREATE TABLE course_access (
  course_id varchar(200) PRIMARY KEY REFERENCES courses(id),
  source_url text NOT NULL
);
CREATE TABLE lesson_access (
  lesson_id varchar(200) PRIMARY KEY REFERENCES lessons(id),
  source_url text NOT NULL
);

ALTER TABLE learning_source_registration_keys RENAME COLUMN content_hash TO request_hash;
ALTER TABLE learning_source_registration_keys ADD COLUMN request_schema varchar(64);
ALTER TABLE learning_source_registration_keys ADD CONSTRAINT learning_source_registration_keys_request_hash_check
  CHECK (request_hash ~ '^[a-f0-9]{64}$') NOT VALID;
ALTER TABLE learning_source_registration_keys ADD CONSTRAINT learning_source_registration_keys_request_schema_check
  CHECK (request_schema IN ('legacy-source-draft-v1','source-metadata-access-request-v1')) NOT VALID;
ALTER TABLE learning_plan_proposals ADD COLUMN request_hash varchar(64);
ALTER TABLE learning_plan_proposals ADD COLUMN capability varchar(20);
ALTER TABLE learning_plan_proposals ADD COLUMN expiration_reason text;

ALTER TABLE learning_plan_proposals ADD CONSTRAINT learning_plan_proposals_capability_check
  CHECK (capability IN ('legacy','sources-v1')) NOT VALID;
ALTER TABLE learning_plan_proposals ADD CONSTRAINT learning_plan_proposals_request_hash_check
  CHECK (request_hash ~ '^[a-f0-9]{64}$') NOT VALID;
ALTER TABLE learning_plan_proposals ADD CONSTRAINT learning_plan_proposals_receipt_check CHECK (
  status <> 'confirmed' OR (jsonb_typeof(result_json) = 'object'
    AND result_json ?& ARRAY['schema','planRevision','completionRevision','metadataHash']
    AND (result_json - ARRAY['schema','planRevision','completionRevision','metadataHash']) = '{}'::jsonb
    AND result_json->>'schema' = 'confirmation-receipt-v1'
    AND jsonb_typeof(result_json->'planRevision') = 'number'
    AND jsonb_typeof(result_json->'completionRevision') = 'number'
    AND result_json->>'metadataHash' ~ '^[a-f0-9]{64}$')
) NOT VALID;
