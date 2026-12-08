-- 기존 목록은 시작 위치 선택이 없는 상태를 그대로 유지한다.
ALTER TABLE learning_source_items
  ADD COLUMN start_point_mode varchar(10),
  ADD COLUMN start_point_position_seconds integer,
  ADD CONSTRAINT learning_source_items_start_point_check CHECK (
    (start_point_mode IS NULL AND start_point_position_seconds IS NULL)
    OR (
      start_point_mode IS NOT NULL AND start_point_position_seconds IS NOT NULL
      AND (
        (start_point_mode = 'from-start' AND start_point_position_seconds = 0)
        OR (start_point_mode = 'resume' AND start_point_position_seconds BETWEEN 0 AND duration_seconds)
      )
    )
  );
