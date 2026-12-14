import path from "node:path";
import { fileURLToPath } from "node:url";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(moduleDir, "..");

function parseBoolEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

export const config = {
  port: Number(process.env.PORT || 8080),
  databaseUrl:
    process.env.DATABASE_URL ||
    "postgres://dawn:dawn@postgres:5432/dawn_course",
  redisUrl: process.env.REDIS_URL || "redis://redis:6379",
  runnerUrl: process.env.RUNNER_URL || "http://script-runner:8090",
  scriptOutputDir: process.env.SCRIPT_OUTPUT_DIR || "/shared/parsers",
  legacyScriptDirs: (process.env.LEGACY_SCRIPT_OUTPUT_DIRS || "/shared/scripts/parsers,/shared/scripts/js,/shared/scripts/runtime")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean),
  publicBaseUrl: process.env.PUBLIC_BASE_URL || "",
  /** 运维台发布或热切线路后同步落盘的静态 version.json 路径（挂载于持久卷，供 Nginx 与老客户端零停机兜底） */
  appVersionJsonOutputPath: process.env.APP_VERSION_JSON_PATH || "/shared/parsers/app_version.json",
  /** 首次初始化 app_releases 表时读取的镜像内置静态 version.json 种子路径 */
  appVersionJsonSeedPath: process.env.APP_VERSION_JSON_SEED_PATH || "/usr/share/nginx/html/version.json",
  /** GitHub Actions 全自动发版同步接口鉴权令牌（未配置时拒绝外部 CI 写入） */
  appReleaseSyncToken: process.env.APP_RELEASE_SYNC_TOKEN || "",
  /** 默认对外扫码下载落地页地址 */
  appDownloadPageUrl: process.env.APP_DOWNLOAD_PAGE_URL || "https://yyh163.xyz/download",
  backendMirrorLogFile: process.env.BACKEND_MIRROR_LOG_FILE || "/shared/parsers/llm-backend.log",
  nginxAccessLogFile: process.env.NGINX_ACCESS_LOG_FILE || "/shared/parsers/nginx_access.log",
  nginxErrorLogFile: process.env.NGINX_ERROR_LOG_FILE || "/shared/parsers/nginx_error.log",
  runtimeLogReadBytes: Math.max(64 * 1024, Number(process.env.RUNTIME_LOG_READ_BYTES || 8 * 1024 * 1024)),
  adminLogBufferLimit: Math.max(50, Number(process.env.ADMIN_LOG_BUFFER_LIMIT || 300)),
  metricsFile: process.env.SCHOOL_METRICS_FILE || "/shared/parsers/metrics/school_metrics.txt",
  maxContentLength: Number(process.env.MAX_CONTENT_LENGTH || 200000),
  /** 默认 1 条有效脱敏上报即可进入自动修复，避免小众学校长期卡在等待队列 */
  minQueueSize: Math.max(1, Number(process.env.MIN_QUEUE_SIZE || 1)),
  /** 单条上报后的短防抖窗口（毫秒，默认 15s；设 0 则立即触发），用于合并同校瞬时并发上报 */
  repairDebounceMs: Math.max(0, Number(process.env.REPAIR_DEBOUNCE_MS ?? 15000)),
  /** 质量分达标时自动推校内灰度 */
  autoCanaryEnabled: parseBoolEnv(process.env.AUTO_CANARY_ENABLED, true),
  /** 自动推校内灰度的最低解析质量分（0-100） */
  autoCanaryMinScore: Math.max(1, Math.min(100, Number(process.env.AUTO_CANARY_MIN_SCORE || 70))),
  /** 自动校内灰度放量比例（起步阶段用户基数较小，默认 100% 推给该校测试轨道；规模增长后可热调为 10-30%） */
  autoCanaryRolloutPercent: Math.max(1, Math.min(100, Number(process.env.AUTO_CANARY_ROLLOUT_PERCENT || 100))),
  /** 单样本修复默认锁定校级作用域（scope_kind=school），杜绝单校特例污染全局系统脚本 */
  singleSampleForceSchoolScope: parseBoolEnv(process.env.SINGLE_SAMPLE_FORCE_SCHOOL_SCOPE, true),
  /** 单校每日自动修复次数上限（0 表示不限），防止异常上报刷爆模型额度 */
  maxDailyAutoRepairsPerSchool: Math.max(0, Number(process.env.MAX_DAILY_AUTO_REPAIRS_PER_SCHOOL ?? 5)),
  /** 客户端激活失败率过高时的自动熔断回滚守护开关 */
  autoRollbackEnabled: parseBoolEnv(process.env.AUTO_ROLLBACK_ENABLED, true),
  /** 触发自动回滚所需的最小激活/失败事件总数（适配起步阶段小基数，默认 3） */
  autoRollbackMinEvents: Math.max(1, Number(process.env.AUTO_ROLLBACK_MIN_EVENTS || 3)),
  /** 自动回滚异常率阈值（0.1-1.0，默认 0.5 即 50%） */
  autoRollbackFailureRate: Math.max(0.1, Math.min(1, Number(process.env.AUTO_ROLLBACK_FAILURE_RATE || 0.5))),
  repairTimeoutMs: Number(process.env.REPAIR_TIMEOUT_MS || 600000),
  runnerTimeoutMs: Number(process.env.RUNNER_TIMEOUT_MS || 5000),
  runnerToken: process.env.RUNNER_TOKEN || "",
  runnerMemoryLimitMb: Number(process.env.RUNNER_MEMORY_LIMIT_MB || 128),
  maxRepairRounds: Number(process.env.MAX_REPAIR_ROUNDS || 3),
  maxRepairAttempts: Number(process.env.MAX_REPAIR_ATTEMPTS || 5),
  maxConcurrentRepairJobs: Number(process.env.MAX_CONCURRENT_REPAIR_JOBS || 2),
  repairSampleConcurrency: Number(process.env.REPAIR_SAMPLE_CONCURRENCY || 3),
  dailyLlmBudget: Number(process.env.DAILY_LLM_BUDGET || 0),
  llmSummaryCostPerCall: Number(process.env.LLM_SUMMARY_COST_PER_CALL || 0),
  llmScriptCostPerCall: Number(process.env.LLM_SCRIPT_COST_PER_CALL || 0),
  adminUsername: process.env.ADMIN_USERNAME || "admin",
  adminPassword: process.env.ADMIN_PASSWORD || "admin",
  adminSessionTtlMs: Number(process.env.ADMIN_SESSION_TTL_MS || 43200000),
  signPrivateKey: process.env.SCRIPT_SIGN_PRIVATE_KEY || process.env.SCRIPT_SIGN_KEY || "",
  verifyPublicKey: process.env.SCRIPT_VERIFY_PUBLIC_KEY || "",
  llmSummary: {
    provider: process.env.LLM_SUMMARY_PROVIDER || "gpt",
    model: process.env.LLM_SUMMARY_MODEL || "gpt-4o-mini",
    apiKey: process.env.LLM_SUMMARY_API_KEY || "",
    baseUrl: process.env.LLM_SUMMARY_BASE_URL || "",
    timeoutMs: Number(process.env.LLM_SUMMARY_TIMEOUT_MS || process.env.LLM_TIMEOUT_MS || 30000)
  },
  llmScript: {
    provider: process.env.LLM_SCRIPT_PROVIDER || "gpt",
    model: process.env.LLM_SCRIPT_MODEL || "gpt-4o",
    apiKey: process.env.LLM_SCRIPT_API_KEY || "",
    baseUrl: process.env.LLM_SCRIPT_BASE_URL || "",
    timeoutMs: Number(process.env.LLM_SCRIPT_TIMEOUT_MS || process.env.LLM_TIMEOUT_MS || 60000)
  },
  migrationsDir: process.env.MIGRATIONS_DIR || path.join(rootDir, "migrations")
};
