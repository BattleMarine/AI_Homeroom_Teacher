-- 기존 카탈로그 참조와 개인 원본 참조를 한 계획 항목에서 구분한다.
ALTER TABLE learning_source_items ADD CONSTRAINT learning_source_items_version_id_key UNIQUE (version_id,id);
ALTER TABLE learning_plan_items ALTER COLUMN lesson_id DROP NOT NULL;
ALTER TABLE learning_plan_items ADD COLUMN source_owner_student_id varchar(100);
ALTER TABLE learning_plan_items ADD COLUMN source_id uuid;
ALTER TABLE learning_plan_items ADD COLUMN source_version_id uuid;
ALTER TABLE learning_plan_items ADD COLUMN source_item_id uuid;
ALTER TABLE learning_plan_items ADD CONSTRAINT learning_plan_items_reference_check CHECK (
  (lesson_id IS NOT NULL AND source_owner_student_id IS NULL AND source_id IS NULL AND source_version_id IS NULL AND source_item_id IS NULL)
  OR (lesson_id IS NULL AND source_owner_student_id IS NOT NULL AND source_id IS NOT NULL AND source_version_id IS NOT NULL AND source_item_id IS NOT NULL)
);
ALTER TABLE learning_plan_items ADD CONSTRAINT learning_plan_items_owner_plan_fk FOREIGN KEY (source_owner_student_id,plan_id) REFERENCES learning_plans(student_id,id);
ALTER TABLE learning_plan_items ADD CONSTRAINT learning_plan_items_owner_source_fk FOREIGN KEY (source_owner_student_id,source_id) REFERENCES learning_sources(owner_student_id,id);
ALTER TABLE learning_plan_items ADD CONSTRAINT learning_plan_items_source_version_fk FOREIGN KEY (source_id,source_version_id) REFERENCES learning_source_versions(source_id,id);
ALTER TABLE learning_plan_items ADD CONSTRAINT learning_plan_items_source_item_fk FOREIGN KEY (source_version_id,source_item_id) REFERENCES learning_source_items(version_id,id);
