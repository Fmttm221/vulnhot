CREATE INDEX CONCURRENTLY IF NOT EXISTS receipt_attempts_failed_service_started_idx
  ON receipt_attempts (service, started_at DESC)
  WHERE status = 'failed' AND error IS NOT NULL;
