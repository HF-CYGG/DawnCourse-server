-- 云端脚本单条即修、质量分自动校内灰度、自动回滚守护与运维全面升级迁移。

-- 1. repair_issues：支持 debouncing 短防抖态及人工改判记录
ALTER TABLE repair_issues
  ADD COLUMN IF NOT EXISTS reclassified_by TEXT,
  ADD COLUMN IF NOT EXISTS reclassified_at TIMESTAMPTZ;

ALTER TABLE repair_issues
  DROP CONSTRAINT IF EXISTS chk_repair_issues_auto_repair_state;
ALTER TABLE repair_issues
  ADD CONSTRAINT chk_repair_issues_auto_repair_state
  CHECK (auto_repair_state IN ('enabled', 'debouncing', 'backoff', 'needs_human'));

-- 2. script_releases：记录解析质量分、是否由质量门禁自动推校内灰度及最近验证时间
ALTER TABLE script_releases
  ADD COLUMN IF NOT EXISTS quality_score INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS auto_published BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ;

-- 3. school_profiles：补充最近验证时间与健康状态，支持 verified/canary/experimental/stale/reported
ALTER TABLE school_profiles
  ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS health_status TEXT NOT NULL DEFAULT 'reported';

-- 4. admin_users：补充最小 RBAC 角色（admin / operator / viewer）
ALTER TABLE admin_users
  ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'admin';

ALTER TABLE admin_users
  DROP CONSTRAINT IF EXISTS chk_admin_users_role;
ALTER TABLE admin_users
  ADD CONSTRAINT chk_admin_users_role
  CHECK (role IN ('admin', 'operator', 'viewer'));

-- 5. 客户端脚本拉取统计表（承接 Android 端 /api/v1/script_pull 上报）
CREATE TABLE IF NOT EXISTS script_pull_metrics (
  metric_date DATE NOT NULL DEFAULT CURRENT_DATE,
  script_name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'parsers',
  source TEXT NOT NULL DEFAULT 'unknown',
  pull_count BIGINT NOT NULL DEFAULT 0,
  unique_task_count BIGINT NOT NULL DEFAULT 0,
  last_pull_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (metric_date, script_name, category, source)
);

CREATE INDEX IF NOT EXISTS idx_script_pull_metrics_date
  ON script_pull_metrics(metric_date DESC, last_pull_at DESC);

-- 6. 审计日志时间索引，加速运维审计检索
CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at
  ON audit_logs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_target
  ON audit_logs(target_type, target_id, created_at DESC);

-- 7. 平滑迁移旧版默认队列阈值（5 -> 1）：若历史系统配置保存过旧默认值 5，自动升级为单条即修默认值 1；
--    仅在首次应用 010 迁移时执行一次，不影响运维人员后续在后台主动修改的任意值。
UPDATE system_config
   SET value_json = jsonb_set(value_json, '{minQueueSize}', '1'::jsonb, true),
       updated_at = now()
 WHERE key = 'model_config'
   AND value_json ? 'minQueueSize'
   AND (value_json->>'minQueueSize') = '5';
