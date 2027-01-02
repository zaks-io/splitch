-- SPL-914: the minute sweep finds App deletions that crossed the D1 boundary but
-- did not finish cleanup. Completed records are kept, so only unfinished ones are indexed.
CREATE INDEX app_deletion_sagas_unfinished_idx
  ON app_deletion_sagas(updated_at)
  WHERE phase = 'd1_deleted';
