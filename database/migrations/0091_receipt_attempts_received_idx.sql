CREATE INDEX CONCURRENTLY IF NOT EXISTS receipt_attempts_received_service_model_started_idx
  ON receipt_attempts (service, model, started_at DESC)
  WHERE status = 'received';
