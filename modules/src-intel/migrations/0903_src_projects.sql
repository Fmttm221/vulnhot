-- 国内 SRC 上新监控（modules/src-intel）：各平台的项目条目，第一次见到就插入，
-- 之后的 name / 赏金 / 状态变化只更新这一行，变化本身记在 src_events。
CREATE TABLE IF NOT EXISTS src_projects (
  id            bigserial PRIMARY KEY,
  source_key    text NOT NULL,
  external_id   text NOT NULL,
  name          text NOT NULL,
  url           text,
  reward_min    numeric(12,2),
  reward_max    numeric(12,2),
  status        text NOT NULL DEFAULT 'open',
  first_seen    timestamptz NOT NULL DEFAULT now(),
  last_seen     timestamptz NOT NULL DEFAULT now(),
  changed_at    timestamptz,
  UNIQUE (source_key, external_id)
);
