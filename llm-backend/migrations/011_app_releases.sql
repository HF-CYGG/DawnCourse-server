-- 文件说明：App APK 分发与版本灰度管理数据表。
-- 支持 Stable/Beta 双通道、百分比灰度放量、最小支持版本精准强更、
-- 多镜像线路热切（CNB / GitCode / GitHub）以及分 ABI 安装包元数据管理。

CREATE TABLE IF NOT EXISTS app_releases (
  release_id TEXT PRIMARY KEY,
  version_code INTEGER NOT NULL CHECK (version_code > 0),
  version_name TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'stable' CHECK (channel IN ('stable', 'beta')),
  update_type TEXT NOT NULL DEFAULT 'standard' CHECK (update_type IN ('standard', 'bugfix', 'security', 'feature', 'major')),
  title TEXT NOT NULL DEFAULT '',
  update_content TEXT NOT NULL DEFAULT '',
  release_date TEXT NOT NULL DEFAULT '',
  force_update BOOLEAN NOT NULL DEFAULT FALSE,
  min_supported_version_code INTEGER NOT NULL DEFAULT 0 CHECK (min_supported_version_code >= 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'canary', 'active', 'paused', 'archived')),
  rollout_percent INTEGER NOT NULL DEFAULT 100 CHECK (rollout_percent BETWEEN 0 AND 100),
  download_page_url TEXT NOT NULL DEFAULT '',
  universal_sha256 TEXT NOT NULL DEFAULT '',
  universal_file_size BIGINT NOT NULL DEFAULT 0 CHECK (universal_file_size >= 0),
  mirrors_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  abi_packages_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT NOT NULL DEFAULT 'system',
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (channel, version_code)
);

CREATE INDEX IF NOT EXISTS idx_app_releases_channel_status_ver
  ON app_releases (channel, status, version_code DESC);
