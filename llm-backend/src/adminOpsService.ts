/**
 * 文件说明：运维后台核心增强业务服务。
 *
 * 集中封装：
 * 1. 全景总览监控的真实 PostgreSQL 聚合统计（替代旧版空壳 loadAdminStats）；
 * 2. 在线沙箱调试台（静态门禁 + script-runner 试跑 + 质量分评估）；
 * 3. 黄金回归用例库 CRUD 与批量回归执行；
 * 4. 学校档案健康度（含 183 天 stale 巡检）与学校脚本绑定管理；
 * 5. LLM 成本用量、操作审计与基础设施组件健康探活。
 */

import { inspectCandidateScript } from "./candidateGate.js";
import { config } from "./config.js";
import { query } from "./db.js";
import { publishAdminEvent } from "./eventBus.js";
import { getTodayUsage } from "./llmUsage.js";
import { evaluateParseQuality } from "./qualityGate.js";
import { getActiveScriptContent } from "./registry.js";
import { publicModelErrorCode } from "./repair.js";
import { runScript } from "./runnerClient.js";
import { getRuntimeModelConfig, getRuntimePlatformConfig, getSigningStatus } from "./runtimeConfig.js";
import { TargetType } from "./types.js";
import { id, normalizeSystemType, safeSegment, scriptId, sha256 } from "./utils.js";

/** 服务端进程真实启动时间戳。 */
export const SERVER_STARTED_AT = Date.now();

/** 借鉴 campus-edu-mcp：超过 183 天未验证的学校/脚本标记为 stale 提示复核。 */
const STALE_VERIFY_DAYS = 183;

/** 聚合总览看板所需的全部真实指标，任何单表查询异常均做安全降级以防白屏。 */
export async function loadRichAdminStats(includeDiagnostics: boolean): Promise<Record<string, unknown>> {
  const runtime = await getRuntimePlatformConfig().catch(() => ({
    dailyLlmBudget: config.dailyLlmBudget,
    minQueueSize: config.minQueueSize
  }));

  const [
    issueStatsRes,
    sessionTotalsRes,
    sessionBySystemRes,
    sessionByFailureRes,
    sessionTrendRes,
    schoolRowsRes,
    recentFailuresRes,
    releaseStatsRes,
    pullStatsRes,
    scriptAnalyticsRes,
    activationTotalsRes,
    goldenCountRes,
    runningJobsRes,
    rollback24hRes,
    todayUsage
  ] = await Promise.all([
    query<{
      total: number;
      open_count: number;
      needs_human: number;
      debouncing: number;
      backoff: number;
    }>(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE current_stage NOT IN ('ACTIVE', 'DISABLED', 'ROLLED_BACK'))::int AS open_count,
         COUNT(*) FILTER (WHERE auto_repair_state = 'needs_human')::int AS needs_human,
         COUNT(*) FILTER (WHERE auto_repair_state = 'debouncing')::int AS debouncing,
         COUNT(*) FILTER (WHERE auto_repair_state = 'backoff')::int AS backoff
       FROM repair_issues`
    ),
    query<{ final_success: boolean; count: number }>(
      `SELECT final_success, COUNT(*)::int AS count FROM parse_sessions GROUP BY final_success`
    ),
    query<{ school_system_type: string; success_count: number; failure_count: number }>(
      `SELECT COALESCE(NULLIF(school_system_type, ''), 'UNKNOWN') AS school_system_type,
              COUNT(*) FILTER (WHERE final_success = true)::int AS success_count,
              COUNT(*) FILTER (WHERE final_success = false)::int AS failure_count
       FROM parse_sessions
       GROUP BY 1`
    ),
    query<{ failure_type: string; count: number }>(
      `SELECT COALESCE(NULLIF(final_failure_type, ''), 'unknown') AS failure_type,
              COUNT(*)::int AS count
       FROM parse_sessions
       WHERE final_success = false
       GROUP BY 1
       ORDER BY count DESC
       LIMIT 20`
    ),
    query<{ day: string; total: number; success: number; failure: number }>(
      `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE final_success = true)::int AS success,
              COUNT(*) FILTER (WHERE final_success = false)::int AS failure
       FROM parse_sessions
       WHERE created_at >= now() - interval '7 days'
       GROUP BY 1
       ORDER BY 1 ASC`
    ),
    query<Record<string, unknown>>(
      `SELECT
         COALESCE(NULLIF(ps.school_id, ''), ps.source_url_host, 'unknown') AS school_id,
         MAX(NULLIF(ps.school_name, '')) AS school_name,
         MAX(NULLIF(ps.school_system_type, '')) AS school_system_type,
         COUNT(*)::int AS total_sessions,
         COUNT(*) FILTER (WHERE ps.final_success = true)::int AS success_count,
         COUNT(*) FILTER (WHERE ps.final_success = false)::int AS failure_count,
         MAX(ps.updated_at) AS last_seen_at
       FROM parse_sessions ps
       GROUP BY 1
       ORDER BY failure_count DESC, total_sessions DESC
       LIMIT 200`
    ),
    query<Record<string, unknown>>(
      `SELECT ps.parse_session_id, ps.school_id, ps.school_name, ps.school_system_type,
              ps.final_failure_type, ps.repair_domain, ps.source_url_host, ps.updated_at,
              ri.affected_script_name, CASE WHEN $1 THEN ri.last_error END AS last_error, ri.issue_id
       FROM parse_sessions ps
       LEFT JOIN repair_issues ri ON ri.issue_id = ps.issue_id
       WHERE ps.final_success = false
       ORDER BY ps.updated_at DESC
       LIMIT 60`,
      [includeDiagnostics]
    ),
    query<{
      pending_count: number;
      canary_count: number;
      active_count: number;
      auto_published_count: number;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE release_stage = 'pending')::int AS pending_count,
         COUNT(*) FILTER (WHERE release_stage = 'canary' AND status = 'enabled' AND kill_switch = false)::int AS canary_count,
         COUNT(*) FILTER (WHERE release_stage = 'active' AND status = 'enabled' AND kill_switch = false)::int AS active_count,
         COUNT(*) FILTER (WHERE auto_published = true AND release_stage IN ('canary', 'active'))::int AS auto_published_count
       FROM script_releases`
    ),
    query<Record<string, unknown>>(
      `SELECT script_name, category,
              SUM(pull_count)::bigint AS total_pulls,
              SUM(pull_count) FILTER (WHERE source IN ('release_staging', 'cloud', 'catalog_pin'))::bigint AS cloud_pulls,
              SUM(pull_count) FILTER (WHERE source NOT IN ('release_staging', 'cloud', 'catalog_pin'))::bigint AS local_pulls,
              SUM(unique_task_count)::bigint AS unique_tasks,
              MAX(last_pull_at) AS last_pull_at
       FROM script_pull_metrics
       GROUP BY script_name, category
       ORDER BY total_pulls DESC
       LIMIT 100`
    ).catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
    query<Record<string, unknown>>(
      `SELECT parser_name,
              COUNT(*) FILTER (WHERE success = true)::int AS success_count,
              COUNT(*) FILTER (WHERE success = false)::int AS failure_count,
              MAX(created_at) AS last_seen_at
       FROM parser_attempts
       GROUP BY parser_name
       ORDER BY (COUNT(*)) DESC
       LIMIT 100`
    ),
    query<Record<string, unknown>>(
      `SELECT
         COALESCE(SUM(event_count) FILTER (WHERE event_type = 'verified'), 0)::bigint AS verified,
         COALESCE(SUM(event_count) FILTER (WHERE event_type = 'trial_passed'), 0)::bigint AS trial_passed,
         COALESCE(SUM(event_count) FILTER (WHERE event_type = 'activated'), 0)::bigint AS activated,
         COALESCE(SUM(event_count) FILTER (WHERE event_type = 'failed'), 0)::bigint AS failed,
         COALESCE(SUM(event_count) FILTER (WHERE event_type = 'quarantined'), 0)::bigint AS quarantined,
         COALESCE(SUM(event_count) FILTER (WHERE event_type = 'rolled_back'), 0)::bigint AS rolled_back
       FROM script_activation_metrics
       WHERE metric_date >= CURRENT_DATE - 7`
    ),
    query<{ count: number }>("SELECT COUNT(*)::int AS count FROM repair_golden_samples WHERE enabled = true").catch(() => ({
      rows: [{ count: 0 }]
    })),
    query<{ count: number }>("SELECT COUNT(*)::int AS count FROM repair_jobs WHERE status IN ('queued', 'running')"),
    query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM audit_logs
       WHERE action IN ('rollback_release', 'disable_release')
         AND created_at >= now() - interval '24 hours'`
    ),
    getTodayUsage().catch(() => ({ calls: 0, totalTokens: 0, estimatedCost: 0 }))
  ]);

  const successCount = Number(sessionTotalsRes.rows.find((row) => row.final_success === true)?.count || 0);
  const failureCount = Number(sessionTotalsRes.rows.find((row) => row.final_success === false)?.count || 0);
  const totalCount = successCount + failureCount;
  const successRate = totalCount > 0 ? successCount / totalCount : 0;

  const bySystem: Record<string, { successCount: number; failureCount: number; totalCount: number; successRate: number }> = {};
  for (const row of sessionBySystemRes.rows) {
    const s = Number(row.success_count || 0);
    const f = Number(row.failure_count || 0);
    const t = s + f;
    bySystem[row.school_system_type] = { successCount: s, failureCount: f, totalCount: t, successRate: t > 0 ? s / t : 0 };
  }

  const byFailureType: Record<string, number> = {};
  for (const row of sessionByFailureRes.rows) {
    byFailureType[row.failure_type] = Number(row.count || 0);
  }

  const byScript: Record<string, { successCount: number; failureCount: number; totalCount: number; successRate: number; updatedAt: number }> = {};
  for (const row of scriptAnalyticsRes.rows) {
    const name = String(row.parser_name || "unknown.js");
    const s = Number(row.success_count || 0);
    const f = Number(row.failure_count || 0);
    const t = s + f;
    byScript[name] = {
      successCount: s,
      failureCount: f,
      totalCount: t,
      successRate: t > 0 ? s / t : 0,
      updatedAt: row.last_seen_at ? new Date(String(row.last_seen_at)).getTime() : 0
    };
  }

  const schools: Record<string, Record<string, unknown>> = {};
  for (const row of schoolRowsRes.rows) {
    const schoolId = String(row.school_id || "unknown");
    const s = Number(row.success_count || 0);
    const f = Number(row.failure_count || 0);
    const t = Number(row.total_sessions || s + f);
    schools[schoolId] = {
      schoolId,
      schoolName: String(row.school_name || schoolId),
      schoolSystemType: String(row.school_system_type || "UNKNOWN"),
      totalSessions: t,
      successCount: s,
      failureCount: f,
      successRate: t > 0 ? s / t : 0,
      updatedAt: row.last_seen_at ? new Date(String(row.last_seen_at)).getTime() : 0
    };
  }

  const failures = recentFailuresRes.rows.map((row) => ({
    sessionId: String(row.parse_session_id || ""),
    issueId: String(row.issue_id || ""),
    schoolId: String(row.school_id || row.source_url_host || ""),
    schoolName: String(row.school_name || row.school_id || row.source_url_host || "未命名学校"),
    schoolSystemType: String(row.school_system_type || "UNKNOWN"),
    scriptName: String(row.affected_script_name || "-"),
    failureType: String(row.final_failure_type || "parser_failure"),
    repairDomain: String(row.repair_domain || ""),
    reason: String(row.last_error || row.final_failure_type || ""),
    ts: row.updated_at ? new Date(String(row.updated_at)).getTime() : 0
  }));

  const scriptPulls = pullStatsRes.rows.map((row) => {
    const total = Number(row.total_pulls || 0);
    const cloud = Number(row.cloud_pulls || 0);
    const local = Number(row.local_pulls || 0);
    return {
      scriptName: String(row.script_name || ""),
      category: String(row.category || "parsers"),
      totalPulls: total,
      cloudPulls: cloud,
      localPulls: local,
      uniqueTasks: Number(row.unique_tasks || 0),
      cloudRatio: total > 0 ? cloud / total : 0,
      updatedAt: row.last_pull_at ? new Date(String(row.last_pull_at)).getTime() : 0
    };
  });

  const trend7d = sessionTrendRes.rows.map((row) => {
    const t = Number(row.total || 0);
    const s = Number(row.success || 0);
    return {
      date: row.day,
      total: t,
      success: s,
      failure: Number(row.failure || 0),
      successRate: t > 0 ? s / t : 0
    };
  });

  const issueStats = issueStatsRes.rows[0] || { total: 0, open_count: 0, needs_human: 0, debouncing: 0, backoff: 0 };
  const releaseStats = releaseStatsRes.rows[0] || { pending_count: 0, canary_count: 0, active_count: 0, auto_published_count: 0 };
  const actRow = activationTotalsRes.rows[0] || {};
  const activationSummary = {
    verified: Number(actRow.verified || 0),
    trialPassed: Number(actRow.trial_passed || 0),
    activated: Number(actRow.activated || 0),
    failed: Number(actRow.failed || 0),
    quarantined: Number(actRow.quarantined || 0),
    rolledBack: Number(actRow.rolled_back || 0)
  };

  const scriptSessionFeedback = {
    totals: { successCount, failureCount, totalCount, successRate },
    bySystem,
    byFailureType,
    byScript
  };

  return {
    serverStartedAt: SERVER_STARTED_AT,
    latestMetricsAt: Date.now(),
    metricsFile: config.metricsFile,
    repairIssueCount: Number(issueStats.total || 0),
    summary: {
      totalSessions: totalCount,
      successSessions: successCount,
      failureSessions: failureCount,
      successRate,
      openIssues: Number(issueStats.open_count || 0),
      needsHumanIssues: Number(issueStats.needs_human || 0),
      debouncingIssues: Number(issueStats.debouncing || 0),
      backoffIssues: Number(issueStats.backoff || 0),
      pendingReleases: Number(releaseStats.pending_count || 0),
      canaryReleases: Number(releaseStats.canary_count || 0),
      activeReleases: Number(releaseStats.active_count || 0),
      autoPublishedReleases: Number(releaseStats.auto_published_count || 0),
      goldenSampleCount: Number(goldenCountRes.rows[0]?.count || 0),
      runningJobs: Number(runningJobsRes.rows[0]?.count || 0),
      rollbackCount24h: Number(rollback24hRes.rows[0]?.count || 0),
      todayLlmCalls: todayUsage.calls,
      todayLlmTokens: todayUsage.totalTokens,
      todayLlmCost: todayUsage.estimatedCost,
      dailyLlmBudget: Number(runtime.dailyLlmBudget || 0),
      minQueueSize: Number(runtime.minQueueSize || 1)
    },
    trend7d,
    activationSummary,
    schools,
    failures,
    scriptPulls,
    scriptParseFeedback: byScript,
    scriptSessionFeedback,
    sessionScriptAnalytics: scriptSessionFeedback
  };
}

/** 探测 Postgres、script-runner、签名密钥、模型配置的实时健康状态。 */
export async function checkPlatformComponentsHealth(): Promise<Record<string, unknown>> {
  const runtime = await getRuntimePlatformConfig();
  const [summaryCfg, scriptCfg] = await Promise.all([
    getRuntimeModelConfig("summary"),
    getRuntimeModelConfig("script")
  ]);

  let postgresOk = false;
  let postgresLatencyMs = 0;
  const pgStart = Date.now();
  try {
    await query("SELECT 1");
    postgresOk = true;
    postgresLatencyMs = Date.now() - pgStart;
  } catch {
    postgresOk = false;
    postgresLatencyMs = Date.now() - pgStart;
  }

  let runnerOk = false;
  let runnerLatencyMs = 0;
  let runnerError = "";
  const runnerStart = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`${runtime.runnerUrl.replace(/\/$/, "")}/health`, { signal: controller.signal });
    runnerOk = res.ok;
    runnerLatencyMs = Date.now() - runnerStart;
    if (!res.ok) runnerError = `HTTP ${res.status}`;
  } catch (error) {
    runnerOk = false;
    runnerLatencyMs = Date.now() - runnerStart;
    runnerError = error instanceof Error ? error.message : String(error);
  } finally {
    clearTimeout(timer);
  }

  const signing = getSigningStatus();
  return {
    uptimeMs: Date.now() - SERVER_STARTED_AT,
    startedAt: SERVER_STARTED_AT,
    postgres: { ok: postgresOk, latencyMs: postgresLatencyMs },
    runner: { ok: runnerOk, latencyMs: runnerLatencyMs, url: runtime.runnerUrl, error: runnerError },
    signing: { ok: Boolean(signing.configured), generated: Boolean(signing.generated) },
    models: {
      summaryConfigured: Boolean(summaryCfg.apiKey && summaryCfg.model),
      summaryModel: summaryCfg.model || "",
      scriptConfigured: Boolean(scriptCfg.apiKey && scriptCfg.model),
      scriptModel: scriptCfg.model || ""
    }
  };
}

/** 在线沙箱调试台：执行静态门禁 + script-runner 试跑 + 质量分评估。 */
export async function runSandboxPlayground(input: {
  scriptContent: string;
  sampleId?: string;
  goldenId?: string;
  sampleContent?: string;
  targetType?: string;
  category?: string;
  scriptName?: string;
}): Promise<Record<string, unknown>> {
  const scriptContent = String(input.scriptContent || "");
  const category = String(input.category || "parsers").trim() || "parsers";
  const targetType = (String(input.targetType || (category === "parsers" ? "parser" : "navigation")).trim() || "parser") as TargetType;

  const gate = inspectCandidateScript({
    script: scriptContent,
    targetType,
    category
  });

  let sampleContent = String(input.sampleContent || "");
  let sampleSource = "custom";
  if (!sampleContent.trim() && input.sampleId) {
    const row = await query<{ sanitized_content: string }>(
      "SELECT sanitized_content FROM failure_samples WHERE sample_id = $1 LIMIT 1",
      [input.sampleId]
    );
    sampleContent = String(row.rows[0]?.sanitized_content || "");
    sampleSource = `failure_sample:${input.sampleId}`;
  } else if (!sampleContent.trim() && input.goldenId) {
    const row = await query<{ sanitized_content: string }>(
      "SELECT sanitized_content FROM repair_golden_samples WHERE golden_id = $1 LIMIT 1",
      [input.goldenId]
    );
    sampleContent = String(row.rows[0]?.sanitized_content || "");
    sampleSource = `golden_sample:${input.goldenId}`;
  }

  if (!gate.ok) {
    return {
      ok: false,
      sampleSource,
      gate,
      report: null,
      quality: evaluateParseQuality({ ok: false, schemaValid: false, resultCount: 0 }),
      coursesPreview: []
    };
  }
  if (!sampleContent.trim()) {
    return {
      ok: false,
      sampleSource,
      gate,
      error: "请先选择一条脱敏样本或粘贴脱敏页面内容",
      report: null,
      quality: null,
      coursesPreview: []
    };
  }

  const runtime = await getRuntimePlatformConfig();
  const harness = await getActiveScriptContent("runtime", "script_host.js");
  const dependencies: Array<{ name: string; content: string }> = [];
  if (category === "parsers" && input.scriptName !== "common_parser_utils.js") {
    const common = await getActiveScriptContent("parsers", "common_parser_utils.js");
    if (common?.content) dependencies.push({ name: "common_parser_utils.js", content: common.content });
  }

  const report = await runScript({
    scriptContent,
    dependencies,
    harnessSource: harness?.content || "",
    sampleContent,
    targetType,
    timeoutMs: Math.max(runtime.runnerTimeoutMs, 10000),
    memoryLimitMb: config.runnerMemoryLimitMb
  });
  const quality = evaluateParseQuality(report, Number(runtime.autoCanaryMinScore ?? 70));
  const coursesPreview = extractPreviewCourses(report.result);

  return {
    ok: report.ok && report.schemaValid,
    sampleSource,
    sampleLength: sampleContent.length,
    gate,
    report,
    quality,
    coursesPreview
  };
}

function extractPreviewCourses(raw: unknown): unknown[] {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) return value.slice(0, 100);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["courses", "courseInfos", "timetable", "data", "list"]) {
      if (Array.isArray(obj[key])) return (obj[key] as unknown[]).slice(0, 100);
    }
  }
  return [];
}

/** 列出黄金回归用例及按脚本的覆盖统计。 */
export async function listGoldenSamples(filterScriptId = ""): Promise<Record<string, unknown>> {
  const [samplesRes, coverageRes] = await Promise.all([
    query<Record<string, unknown>>(
      `SELECT golden_id, script_id, category, name, target_type, school_id, school_system_type,
              content_sha256, min_result_count, source_issue_id, source_release_id, enabled,
              created_by, created_at, length(sanitized_content) AS content_length,
              left(sanitized_content, 400) AS preview
       FROM repair_golden_samples
       WHERE ($1 = '' OR script_id = $1 OR name = $1)
       ORDER BY created_at DESC
       LIMIT 300`,
      [filterScriptId.trim()]
    ),
    query<Record<string, unknown>>(
      `SELECT r.script_id, r.name, r.category,
              COUNT(g.golden_id) FILTER (WHERE g.enabled = true)::int AS golden_count
       FROM (
         SELECT DISTINCT script_id, name, category FROM script_releases WHERE release_stage IN ('active', 'canary')
       ) r
       LEFT JOIN repair_golden_samples g ON g.script_id = r.script_id
       GROUP BY r.script_id, r.name, r.category
       ORDER BY golden_count ASC, r.name ASC`
    )
  ]);

  return {
    list: samplesRes.rows.map((row) => ({
      goldenId: String(row.golden_id),
      scriptId: String(row.script_id),
      category: String(row.category),
      name: String(row.name),
      targetType: String(row.target_type),
      schoolId: String(row.school_id || ""),
      schoolSystemType: String(row.school_system_type || ""),
      contentSha256: String(row.content_sha256 || ""),
      minResultCount: Number(row.min_result_count || 1),
      sourceIssueId: String(row.source_issue_id || ""),
      sourceReleaseId: String(row.source_release_id || ""),
      enabled: Boolean(row.enabled),
      createdBy: String(row.created_by || ""),
      createdAt: row.created_at ? new Date(String(row.created_at)).getTime() : 0,
      contentLength: Number(row.content_length || 0),
      preview: String(row.preview || "")
    })),
    coverage: coverageRes.rows.map((row) => ({
      scriptId: String(row.script_id),
      name: String(row.name),
      category: String(row.category),
      goldenCount: Number(row.golden_count || 0)
    }))
  };
}

/** 创建或从历史脱敏样本一键升格为黄金回归用例。 */
export async function createOrPromoteGoldenSample(
  input: {
    sampleId?: string;
    scriptName?: string;
    category?: string;
    targetType?: string;
    schoolId?: string;
    schoolSystemType?: string;
    sanitizedContent?: string;
    minResultCount?: number;
    sourceIssueId?: string;
    sourceReleaseId?: string;
  },
  actor: string
): Promise<Record<string, unknown>> {
  let content = String(input.sanitizedContent || "");
  let schoolId = String(input.schoolId || "").trim();
  let schoolSystemType = normalizeSystemType(input.schoolSystemType || "");
  let sourceIssueId = String(input.sourceIssueId || "").trim();
  let scriptName = String(input.scriptName || "").trim();
  let category = String(input.category || "parsers").trim() || "parsers";
  let targetType = String(input.targetType || "parser").trim() || "parser";

  if (input.sampleId) {
    const sampleRes = await query<Record<string, unknown>>(
      `SELECT fs.sanitized_content, fs.school_id, fs.school_system_type, fs.issue_id,
              ri.affected_script_name, ri.affected_category, ri.target_type
       FROM failure_samples fs
       LEFT JOIN repair_issues ri ON ri.issue_id = fs.issue_id
       WHERE fs.sample_id = $1 LIMIT 1`,
      [input.sampleId]
    );
    const sample = sampleRes.rows[0];
    if (!sample) throw new Error("sample_not_found");
    content = String(sample.sanitized_content || "");
    schoolId = schoolId || String(sample.school_id || "");
    schoolSystemType = schoolSystemType !== "UNKNOWN" ? schoolSystemType : normalizeSystemType(String(sample.school_system_type || ""));
    sourceIssueId = sourceIssueId || String(sample.issue_id || "");
    scriptName = scriptName || String(sample.affected_script_name || "zhengfang.js");
    category = String(sample.affected_category || category);
    targetType = String(sample.target_type || targetType);
  }

  if (!content.trim()) throw new Error("sanitized_content_required");
  if (!safeSegment(scriptName)) throw new Error("invalid_script_name");

  const sid = scriptId(category, scriptName);
  const hash = sha256(content);
  const goldenId = id("gold");
  const minResultCount = Math.max(1, Math.floor(Number(input.minResultCount || 1)));

  await query(
    `INSERT INTO repair_golden_samples(
       golden_id, script_id, category, name, target_type, school_id, school_system_type,
       sanitized_content, content_sha256, min_result_count, source_issue_id, source_release_id, enabled, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,$13)
     ON CONFLICT (script_id, content_sha256)
     DO UPDATE SET enabled = true, min_result_count = EXCLUDED.min_result_count`,
    [
      goldenId,
      sid,
      category,
      scriptName,
      targetType,
      schoolId,
      schoolSystemType === "UNKNOWN" ? "" : schoolSystemType,
      content,
      hash,
      minResultCount,
      sourceIssueId || null,
      input.sourceReleaseId || null,
      actor
    ]
  );

  await query(
    "INSERT INTO audit_logs(actor, action, target_type, target_id, detail_json) VALUES ($1,'create_golden_sample','golden_sample',$2,$3::jsonb)",
    [actor, goldenId, JSON.stringify({ scriptId: sid, scriptName, schoolId, minResultCount, sourceSampleId: input.sampleId || "" })]
  );

  return { goldenId, scriptId: sid, scriptName, contentSha256: hash, minResultCount };
}

/** 对指定 release 立即执行全部匹配黄金用例回归测试。 */
export async function runGoldenSuiteForRelease(releaseId: string, actor: string): Promise<Record<string, unknown>> {
  const relRes = await query<Record<string, unknown>>(
    `SELECT r.release_id, r.script_id, r.category, r.name, r.target_type, r.school_system_type, a.content
     FROM script_releases r
     JOIN script_artifacts a ON a.release_id = r.release_id
     WHERE r.release_id = $1 LIMIT 1`,
    [releaseId]
  );
  const rel = relRes.rows[0];
  if (!rel) throw new Error("release_not_found");

  const goldenRes = await query<Record<string, unknown>>(
    `SELECT golden_id, school_id, school_system_type, sanitized_content, min_result_count
     FROM repair_golden_samples
     WHERE script_id = $1 AND enabled = true
     ORDER BY created_at DESC LIMIT 20`,
    [rel.script_id]
  );

  const runtime = await getRuntimePlatformConfig();
  const harness = await getActiveScriptContent("runtime", "script_host.js");
  const dependencies: Array<{ name: string; content: string }> = [];
  if (rel.category === "parsers" && rel.name !== "common_parser_utils.js") {
    const common = await getActiveScriptContent("parsers", "common_parser_utils.js");
    if (common?.content) dependencies.push({ name: "common_parser_utils.js", content: common.content });
  }

  const results: Array<Record<string, unknown>> = [];
  for (const g of goldenRes.rows) {
    const report = await runScript({
      scriptContent: String(rel.content || ""),
      dependencies,
      harnessSource: harness?.content || "",
      sampleContent: String(g.sanitized_content || ""),
      targetType: String(rel.target_type || "parser") as TargetType,
      timeoutMs: Math.max(runtime.runnerTimeoutMs, 10000),
      memoryLimitMb: config.runnerMemoryLimitMb
    });
    const minCount = Number(g.min_result_count || 1);
    const passed = report.ok && report.schemaValid && Number(report.resultCount || 0) >= minCount;
    const quality = evaluateParseQuality(report, Number(runtime.autoCanaryMinScore ?? 70));
    results.push({
      goldenId: String(g.golden_id),
      schoolId: String(g.school_id || ""),
      passed,
      minResultCount: minCount,
      resultCount: report.resultCount,
      durationMs: report.durationMs,
      qualityScore: quality.score,
      errorCode: report.errorCode || "",
      errorMessage: report.errorMessage || ""
    });
  }

  const total = results.length;
  const passedCount = results.filter((item) => item.passed).length;
  const nextValidationStatus = total === 0 ? "no_baseline" : passedCount === total ? "passed" : "failed";
  await query(
    `UPDATE script_releases
     SET validation_status = $2, last_verified_at = now()
     WHERE release_id = $1`,
    [releaseId, nextValidationStatus]
  );
  await query(
    "INSERT INTO audit_logs(actor, action, target_type, target_id, detail_json) VALUES ($1,'run_golden_suite','script_release',$2,$3::jsonb)",
    [actor, releaseId, JSON.stringify({ total, passedCount, nextValidationStatus })]
  );
  publishAdminEvent("release.changed", { releaseId, validationStatus: nextValidationStatus, actor });

  return { releaseId, total, passedCount, validationStatus: nextValidationStatus, results };
}

/** 查询增强版学校档案、脚本覆盖状态与 183 天保鲜状态（借鉴 campus-edu-mcp）。 */
export async function listSchoolGovernanceProfiles(): Promise<Array<Record<string, unknown>>> {
  const rows = await query<Record<string, unknown>>(
    `SELECT sp.school_id, sp.school_name, sp.school_system_type, sp.source_hosts_json, sp.status,
            sp.health_status, sp.last_verified_at, sp.created_from_issue_id, sp.updated_at,
            COALESCE(samples.sample_count, 0)::int AS sample_count,
            COALESCE(issues.open_issue_count, 0)::int AS open_issue_count,
            generic_release.release_id AS generic_release_id,
            generic_release.name AS generic_script_name,
            generic_release.version AS generic_version,
            school_release.release_id AS school_release_id,
            school_release.name AS school_script_name,
            school_release.version AS school_version,
            school_release.release_stage AS school_release_stage,
            school_release.validation_status AS school_validation_status,
            school_release.quality_score AS school_quality_score,
            binding.binding_id,
            binding.script_id AS bound_script_id,
            binding.release_id AS bound_release_id,
            binding.selection_policy AS bound_policy,
            binding.priority AS bound_priority
     FROM school_profiles sp
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS sample_count FROM failure_samples fs
       WHERE fs.school_id = sp.school_id AND fs.has_user_consent = true AND fs.sanitized_content <> ''
     ) samples ON true
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS open_issue_count FROM repair_issues ri
       WHERE ri.school_id = sp.school_id AND ri.current_stage NOT IN ('ACTIVE', 'DISABLED', 'ROLLED_BACK')
     ) issues ON true
     LEFT JOIN LATERAL (
       SELECT release_id, name, version FROM script_releases
       WHERE category = 'parsers' AND scope_kind = 'system' AND scope_id = sp.school_system_type
         AND release_stage IN ('active', 'canary') AND status = 'enabled' AND kill_switch = false
       ORDER BY CASE WHEN release_stage = 'active' THEN 2 ELSE 1 END DESC, version DESC LIMIT 1
     ) generic_release ON true
     LEFT JOIN LATERAL (
       SELECT release_id, name, version, release_stage, validation_status, quality_score FROM script_releases
       WHERE category = 'parsers' AND scope_kind = 'school' AND scope_id = sp.school_id
       ORDER BY created_at DESC LIMIT 1
     ) school_release ON true
     LEFT JOIN LATERAL (
       SELECT binding_id, script_id, release_id, selection_policy, priority FROM school_script_bindings
       WHERE school_id = sp.school_id AND enabled = true
       ORDER BY priority DESC, updated_at DESC LIMIT 1
     ) binding ON true
     ORDER BY open_issue_count DESC, sample_count DESC, sp.updated_at DESC
     LIMIT 500`
  );

  const staleCutoff = Date.now() - STALE_VERIFY_DAYS * 24 * 60 * 60 * 1000;
  return rows.rows.map((row) => {
    const lastVerifiedAt = row.last_verified_at ? new Date(String(row.last_verified_at)).getTime() : 0;
    const schoolStage = String(row.school_release_stage || "");
    let healthBadge = "unmatched";
    if (schoolStage === "active") {
      healthBadge = lastVerifiedAt > 0 && lastVerifiedAt < staleCutoff ? "stale" : "verified";
    } else if (schoolStage === "canary") {
      healthBadge = "canary";
    } else if (schoolStage === "pending") {
      healthBadge = "experimental";
    } else if (row.generic_release_id) {
      healthBadge = "system_covered";
    }

    return {
      schoolId: String(row.school_id || ""),
      schoolName: String(row.school_name || row.school_id || ""),
      schoolSystemType: String(row.school_system_type || "UNKNOWN"),
      sourceHosts: Array.isArray(row.source_hosts_json) ? row.source_hosts_json : [],
      status: String(row.status || "reported"),
      healthBadge,
      lastVerifiedAt,
      sampleCount: Number(row.sample_count || 0),
      openIssueCount: Number(row.open_issue_count || 0),
      createdFromIssueId: String(row.created_from_issue_id || ""),
      updatedAt: row.updated_at ? new Date(String(row.updated_at)).getTime() : 0,
      genericRelease: row.generic_release_id
        ? {
            releaseId: String(row.generic_release_id),
            name: String(row.generic_script_name || ""),
            version: Number(row.generic_version || 0)
          }
        : null,
      schoolRelease: row.school_release_id
        ? {
            releaseId: String(row.school_release_id),
            name: String(row.school_script_name || ""),
            version: Number(row.school_version || 0),
            stage: schoolStage,
            validationStatus: String(row.school_validation_status || ""),
            qualityScore: Number(row.school_quality_score || 0)
          }
        : null,
      binding: row.binding_id
        ? {
            bindingId: String(row.binding_id),
            scriptId: String(row.bound_script_id || ""),
            releaseId: String(row.bound_release_id || ""),
            selectionPolicy: String(row.bound_policy || "school_binding"),
            priority: Number(row.bound_priority || 100)
          }
        : null
    };
  });
}

/** 聚合 LLM 用量趋势与明细。 */
export async function loadLlmUsageReport(days = 14): Promise<Record<string, unknown>> {
  const safeDays = Math.max(1, Math.min(90, Math.floor(days)));
  const runtime = await getRuntimePlatformConfig();
  const [today, dailyRes, byTargetRes, recentRes] = await Promise.all([
    getTodayUsage(),
    query<Record<string, unknown>>(
      `SELECT to_char(date_trunc('day', created_at), 'YYYY-MM-DD') AS day,
              COUNT(*)::int AS calls,
              COUNT(*) FILTER (WHERE ok = true)::int AS ok_calls,
              COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
              COALESCE(SUM(estimated_cost), 0)::numeric AS estimated_cost,
              COALESCE(AVG(latency_ms), 0)::int AS avg_latency_ms
       FROM llm_usage_logs
       WHERE created_at >= now() - ($1::int * interval '1 day')
       GROUP BY 1
       ORDER BY 1 ASC`,
      [safeDays]
    ),
    query<Record<string, unknown>>(
      `SELECT target, provider, model,
              COUNT(*)::int AS calls,
              COUNT(*) FILTER (WHERE ok = true)::int AS ok_calls,
              COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
              COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
              COALESCE(SUM(estimated_cost), 0)::numeric AS estimated_cost,
              COALESCE(AVG(latency_ms), 0)::int AS avg_latency_ms
       FROM llm_usage_logs
       WHERE created_at >= now() - ($1::int * interval '1 day')
       GROUP BY target, provider, model
       ORDER BY calls DESC`,
      [safeDays]
    ),
    query<Record<string, unknown>>(
      `SELECT id, issue_id, job_id, round, target, provider, model, prompt_tokens, completion_tokens,
              total_tokens, estimated_cost, latency_ms, ok, error_code, created_at
       FROM llm_usage_logs
       ORDER BY created_at DESC
       LIMIT 100`
    )
  ]);

  return {
    today,
    dailyBudget: Number(runtime.dailyLlmBudget || 0),
    daily: dailyRes.rows.map((row) => ({
      date: String(row.day),
      calls: Number(row.calls || 0),
      okCalls: Number(row.ok_calls || 0),
      totalTokens: Number(row.total_tokens || 0),
      estimatedCost: Number(row.estimated_cost || 0),
      avgLatencyMs: Number(row.avg_latency_ms || 0)
    })),
    byModel: byTargetRes.rows.map((row) => ({
      target: String(row.target),
      provider: String(row.provider || ""),
      model: String(row.model || ""),
      calls: Number(row.calls || 0),
      okCalls: Number(row.ok_calls || 0),
      promptTokens: Number(row.prompt_tokens || 0),
      completionTokens: Number(row.completion_tokens || 0),
      totalTokens: Number(row.total_tokens || 0),
      estimatedCost: Number(row.estimated_cost || 0),
      avgLatencyMs: Number(row.avg_latency_ms || 0)
    })),
    recent: recentRes.rows.map((row) => ({
      id: Number(row.id),
      issueId: String(row.issue_id || ""),
      jobId: String(row.job_id || ""),
      round: Number(row.round || 0),
      target: String(row.target || ""),
      provider: String(row.provider || ""),
      model: String(row.model || ""),
      promptTokens: Number(row.prompt_tokens || 0),
      completionTokens: Number(row.completion_tokens || 0),
      totalTokens: Number(row.total_tokens || 0),
      estimatedCost: Number(row.estimated_cost || 0),
      latencyMs: Number(row.latency_ms || 0),
      ok: Boolean(row.ok),
      errorCode: row.ok ? "" : publicModelErrorCode(row.error_code),
      createdAt: row.created_at ? new Date(String(row.created_at)).getTime() : 0
    }))
  };
}
