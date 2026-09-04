-- 修复编排加固：作业租约与互斥、自动修复退避、LLM 成本记账、回归黄金用例，
-- 以及一批「代码实际查询用得到、但一直缺失」的索引与数据库层不变量。

-- ---------------------------------------------------------------------------
-- 1. repair_jobs：心跳租约 + 轮次 + 阶段，并用部分唯一索引取代会话级咨询锁
-- ---------------------------------------------------------------------------
ALTER TABLE repair_jobs
  ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS current_stage TEXT,
  ADD COLUMN IF NOT EXISTS round INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS attempt INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS error_type TEXT,
  ADD COLUMN IF NOT EXISTS retryable BOOLEAN NOT NULL DEFAULT false;

-- 旧实现用 pg_try_advisory_lock（会话级）做互斥，且 runRepairJob 是 fire-and-forget，
-- 进程重启后作业会永久停留在 running。建唯一索引前先把这些僵尸作业收敛掉，
-- 否则同一 issue 的历史僵尸会直接阻塞索引创建。
UPDATE repair_jobs
SET status = 'failed',
    finished_at = COALESCE(finished_at, now()),
    error_summary = COALESCE(error_summary, 'orphaned_by_migration_009'),
    error_type = COALESCE(error_type, 'orphaned'),
    retryable = true
WHERE status IN ('queued', 'running');

CREATE UNIQUE INDEX IF NOT EXISTS uq_repair_jobs_active_issue
  ON repair_jobs(issue_id)
  WHERE status IN ('queued', 'running');

CREATE INDEX IF NOT EXISTS idx_repair_jobs_status_heartbeat
  ON repair_jobs(status, heartbeat_at);

CREATE INDEX IF NOT EXISTS idx_repair_jobs_issue_created
  ON repair_jobs(issue_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 2. repair_issues：自动修复次数、退避窗口与人工接管状态
-- ---------------------------------------------------------------------------
ALTER TABLE repair_issues
  ADD COLUMN IF NOT EXISTS repair_attempt_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_repair_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS auto_repair_state TEXT NOT NULL DEFAULT 'enabled';

ALTER TABLE repair_issues
  DROP CONSTRAINT IF EXISTS chk_repair_issues_auto_repair_state;
ALTER TABLE repair_issues
  ADD CONSTRAINT chk_repair_issues_auto_repair_state
  CHECK (auto_repair_state IN ('enabled', 'backoff', 'needs_human'));

-- 管理端主列表按 last_seen_at DESC 排序（admin.ts 的 repair/issues 路由），此前无索引全表排序。
CREATE INDEX IF NOT EXISTS idx_repair_issues_last_seen_at
  ON repair_issues(last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_repair_issues_next_repair
  ON repair_issues(auto_repair_state, next_repair_at);

-- ---------------------------------------------------------------------------
-- 3. LLM 用量与成本记账
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS llm_usage_logs (
  id BIGSERIAL PRIMARY KEY,
  issue_id TEXT,
  job_id TEXT,
  round INT NOT NULL DEFAULT 0,
  target TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  prompt_tokens INT NOT NULL DEFAULT 0,
  completion_tokens INT NOT NULL DEFAULT 0,
  total_tokens INT NOT NULL DEFAULT 0,
  estimated_cost NUMERIC(12, 6) NOT NULL DEFAULT 0,
  latency_ms INT NOT NULL DEFAULT 0,
  ok BOOLEAN NOT NULL DEFAULT false,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_llm_usage_logs_created_at ON llm_usage_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_usage_logs_issue ON llm_usage_logs(issue_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 4. 回归黄金用例：候选脚本必须全部通过的、来自历史验证成功场景的样本
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS repair_golden_samples (
  id BIGSERIAL PRIMARY KEY,
  golden_id TEXT UNIQUE NOT NULL,
  script_id TEXT NOT NULL,
  category TEXT NOT NULL,
  name TEXT NOT NULL,
  target_type TEXT NOT NULL,
  school_id TEXT NOT NULL DEFAULT '',
  school_system_type TEXT NOT NULL DEFAULT '',
  sanitized_content TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  min_result_count INT NOT NULL DEFAULT 1,
  source_issue_id TEXT,
  source_release_id TEXT,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_repair_golden_samples_script_content
  ON repair_golden_samples(script_id, content_sha256);

CREATE INDEX IF NOT EXISTS idx_repair_golden_samples_script
  ON repair_golden_samples(script_id, enabled);

-- ---------------------------------------------------------------------------
-- 5. script_releases：把「同一 scriptKey 至多一个在线 active」下沉为数据库不变量
--    此前这条不变量只由 publishScriptRelease 的 UPDATE 顺序维持，数据库层零兜底。
-- ---------------------------------------------------------------------------
WITH ranked AS (
  SELECT release_id,
         row_number() OVER (PARTITION BY script_key ORDER BY version DESC, id DESC) AS rn
  FROM script_releases
  WHERE release_stage = 'active' AND status = 'enabled' AND kill_switch = false
)
UPDATE script_releases r
SET release_stage = 'rolled_back',
    rollout_percent = 0
FROM ranked
WHERE r.release_id = ranked.release_id AND ranked.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS uq_script_releases_single_active
  ON script_releases(script_key)
  WHERE release_stage = 'active' AND status = 'enabled' AND kill_switch = false;

ALTER TABLE script_releases
  DROP CONSTRAINT IF EXISTS chk_script_releases_rollout_percent;
ALTER TABLE script_releases
  ADD CONSTRAINT chk_script_releases_rollout_percent
  CHECK (rollout_percent BETWEEN 0 AND 100);

-- 修复流程会把「无黄金用例可回归」的候选标成 no_baseline，发布时需要管理端二次确认。
UPDATE script_releases
SET validation_status = 'passed'
WHERE validation_status NOT IN ('passed', 'failed', 'no_baseline');

ALTER TABLE script_releases
  DROP CONSTRAINT IF EXISTS chk_script_releases_validation_status;
ALTER TABLE script_releases
  ADD CONSTRAINT chk_script_releases_validation_status
  CHECK (validation_status IN ('passed', 'failed', 'no_baseline'));

-- ---------------------------------------------------------------------------
-- 6. 补齐管理端与修复流程实际使用、但一直缺失的索引
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_runner_reports_issue
  ON runner_reports(issue_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_script_releases_issue
  ON script_releases(issue_id);
