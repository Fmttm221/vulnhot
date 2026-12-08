CREATE INDEX CONCURRENTLY IF NOT EXISTS poc_cve_desc_trgm_idx
  ON poc_cve USING gin (description gin_trgm_ops);
