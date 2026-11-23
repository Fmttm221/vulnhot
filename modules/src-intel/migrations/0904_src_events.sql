-- 国内 SRC 上新监控（modules/src-intel）：只记变化本身（new / changed / gone），
-- 页面时间轴直接读这张表，不重复存项目详情。
CREATE TABLE IF NOT EXISTS src_events (
  id          bigserial PRIMARY KEY,
  project_id  bigint NOT NULL REFERENCES src_projects(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
