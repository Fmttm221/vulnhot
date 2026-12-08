CREATE INDEX CONCURRENTLY IF NOT EXISTS poc_cve_id_pattern_idx
  ON poc_cve (cve_id text_pattern_ops, poc_count DESC);
