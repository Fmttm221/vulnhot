-- 每个项目带上平台侧的「情报」字段（简介、服务状态原文、变更时间、测试窗口等），
-- 页面直接展示，不用再回源；平台改字段只需改适配器的 parse。
ALTER TABLE src_projects ADD COLUMN IF NOT EXISTS meta jsonb;
