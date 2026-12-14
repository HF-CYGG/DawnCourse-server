import { config } from "./config.js";
import { query } from "./db.js";
import { publishAdminEvent } from "./eventBus.js";
import { addIssueEvent, setIssueStage } from "./events.js";
import { aggregateQualityReports, evaluateParseQuality } from "./qualityGate.js";
import { createPendingRelease, getActiveScriptContent } from "./registry.js";
import { resolveScriptRepairWorkflow } from "./repairWorkflow.js";
import { runScript } from "./runnerClient.js";
import { getRuntimeModelConfig, getRuntimePlatformConfig, ModelRuntimeConfig, PlatformRuntimeConfig } from "./runtimeConfig.js";
import { publishScriptRelease } from "./scriptReleaseAdminService.js";
import { RepairStage, RunnerResponse, TargetType } from "./types.js";
import { id, limitString, scriptId } from "./utils.js";
import { log } from "./log.js";
import { inspectCandidateScript } from "./candidateGate.js";
import { buildDiagnosisPrompt, buildRepairPrompt, PreviousAttempt } from "./repairPrompt.js";
import { checkDailyBudget, LlmTarget, recordLlmUsage } from "./llmUsage.js";
import { mapWithLimit, Semaphore } from "./concurrency.js";

interface IssueRow {
  issue_id: string;
  school_id: string | null;
  school_system_type: string | null;
  source_url_host?: string | null;
  repair_domain: string;
  target_type: TargetType;
  affected_script_id: string;
  affected_script_name: string;
  affected_category: string;
  affected_version: number;
  sample_count: number;
  failure_type: string;
  repair_attempt_count?: number;
  next_repair_at?: string | Date | null;
  auto_repair_state?: string;
}

/**
 * 新学校/未知教务系统冷启动解析器模板：
 * 当数据库中尚无该系统的 active 基线脚本时，作为脚手架喂给大模型生成首个校级专属脚本。
 */
const COLD_START_PARSER_TEMPLATE = `/**
 * Dawn Course 校级专属解析器冷启动模板
 * 宿主会注入 common_parser_utils.js 中的工具函数；仅允许纯 JS，不可访问 document/fetch/require。
 */
function scheduleHtmlParser(html) {
  if (!html || typeof html !== "string") return [];
  var courses = [];
  // TODO: 根据页面脱敏样本结构解析每门课程，字段要求：
  // { name, teacher, location, dayOfWeek(1-7), startSection, duration, startWeek, endWeek, weekType(0=全,1=单,2=双) }
  return courses;
}
`;

interface SampleRow {
  sample_id: string;
  sanitized_content: string;
  /** 黄金用例才有：候选脚本在该样本上至少要产出多少条结果 */
  min_result_count?: number;
}

type MinimalRunnerReport = Pick<RunnerResponse, "ok" | "schemaValid" | "resultCount" | "errorCode" | "errorMessage">;

/**
 * 全局修复作业闸门。
 *
 * 没有它时，多个 issue 同时达标会一起拉起作业，并发打爆模型配额与沙箱容器。
 * 拿不到名额的作业留在 queued，由 repairScheduler 出队。
 */
const repairJobSemaphore = new Semaphore(config.maxConcurrentRepairJobs);

/** 作业租约心跳间隔；repairScheduler 按 3 倍于此的静默时长判定作业已死。 */
export const REPAIR_JOB_HEARTBEAT_MS = 15000;

/**
 * 属于「基础设施故障」而非「脚本失败」的错误码。
 *
 * 这个区分是必须的：baseline 阶段的判据是「所有样本都跑失败 == 故障复现成功」，
 * 如果 runner 容器宕机、超时或返回非法响应也被算作脚本失败，那么 runner 一挂，
 * 每个 issue 都会被判定为「复现成功」并继续调用大模型，白白烧钱且必然在候选阶段全灭。
 */
const INFRASTRUCTURE_ERROR_CODES = new Set([
  "runner_unreachable",
  "runner_request_timeout",
  "runner_bad_response",
  "runner_server_error",
  "harness_missing",
  "invalid_payload"
]);

export function isInfrastructureFailure(report: MinimalRunnerReport | null | undefined): boolean {
  if (!report) return false;
  const code = String(report.errorCode || "");
  if (INFRASTRUCTURE_ERROR_CODES.has(code)) return true;
  // runnerClient 对 runner 返回的非 2xx 统一编码为 http_<status>，都属于沙箱服务本身的问题
  return /^http_\d{3}$/.test(code);
}

export function getAutoRepairBlockedReason(issue: Pick<IssueRow, "repair_domain" | "target_type"> | null | undefined): string {
  if (!issue) return "issue not found";
  if (issue.target_type === "none") return "failure type is not script-repairable";
  if (issue.repair_domain === "LOGIN_OR_CAPTCHA" || issue.repair_domain === "NON_TIMETABLE_PAGE") {
    return "failure type is not script-repairable";
  }
  // 分类器已把云端兜底解析失败标记为不进入自动修复（shouldAutoRepair=false），
  // 此处必须同口径拦截，否则管理端「重试 / 立即修复」能把一个没有对应脚本可修的
  // issue 推进脚本修复链路。
  if (issue.repair_domain === "CLOUD_PARSE_FAILURE" || issue.target_type === "cloud_parse") {
    return "failure type is not script-repairable";
  }
  return "";
}

export function summarizeBaselineReportsForTest(reports: MinimalRunnerReport[]): { reproduced: boolean; infrastructureError: boolean } {
  if (reports.some(isInfrastructureFailure)) return { reproduced: false, infrastructureError: true };
  return { reproduced: reports.length > 0 && reports.every((report) => !isRunnerPass(report)), infrastructureError: false };
}

export function summarizeCandidateReportsForTest(reports: MinimalRunnerReport[]): { passed: boolean; infrastructureError: boolean } {
  if (reports.some(isInfrastructureFailure)) return { passed: false, infrastructureError: true };
  return { passed: reports.length > 0 && reports.every(isRunnerPass), infrastructureError: false };
}

export type RegressionStatus = "no_baseline" | "passed" | "failed" | "infrastructure_error";

/**
 * 回归判定。
 *
 * 与旧实现的差别：没有回归用例时不再报告成「通过」，而是显式的 `no_baseline`。
 * 作业仍然继续（否则新脚本永远发不出去），但产出的 release 会被标记为未经回归验证，
 * 由管理端在发布前二次确认。
 */
export function summarizeRegressionReportsForTest(reports: MinimalRunnerReport[]): { status: RegressionStatus; passed: boolean } {
  if (!reports.length) return { status: "no_baseline", passed: true };
  if (reports.some(isInfrastructureFailure)) return { status: "infrastructure_error", passed: false };
  return reports.every(isRunnerPass) ? { status: "passed", passed: true } : { status: "failed", passed: false };
}

/**
 * 自动修复失败后的退避时长。
 *
 * 触发是事件驱动的：只要 sample_count 达标，每一次新的失败上报都会再拉起一次作业。
 * 没有退避时，一个修不好的 issue 会随着上报量反复消耗模型额度。
 */
export function computeBackoffMs(attempt: number, infrastructure = false): number {
  const normalized = Math.max(1, Math.floor(attempt));
  if (infrastructure) {
    // 基础设施故障通常几分钟内自愈，退避窗口要短得多，否则 runner 恢复后要等几小时才重试
    const ladder = [60_000, 300_000, 900_000];
    return ladder[Math.min(normalized, ladder.length) - 1];
  }
  const ladder = [10 * 60_000, 60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000];
  return ladder[Math.min(normalized, ladder.length) - 1];
}

export interface RepairAdmissionInput {
  issue: Pick<IssueRow, "repair_domain" | "target_type"> &
    Partial<Pick<IssueRow, "repair_attempt_count" | "next_repair_at" | "auto_repair_state">>;
  hasPendingRelease: boolean;
  maxRepairAttempts: number;
  budgetBlocked: boolean;
  /** 单校今日自动修复次数是否已触顶（防单条即修模式下被异常上报刷爆额度） */
  schoolDailyLimitBlocked?: boolean;
  /** 管理端强制修复：绕过退避、待审与预算，但仍受分类准入约束 */
  bypassThrottle: boolean;
  now?: number;
}

/**
 * 自动修复准入判断。
 *
 * 抽成纯函数是为了能直接对「退避窗口内不触发」「已有待审候选不重复修」这类不变量写测试，
 * 而不必拉起数据库。
 */
export function resolveRepairAdmission(input: RepairAdmissionInput | null | undefined): { allowed: boolean; reason?: string } {
  if (!input || !input.issue) return { allowed: false, reason: "issue not found" };
  const blocked = getAutoRepairBlockedReason(input.issue);
  if (blocked) return { allowed: false, reason: blocked };
  if (input.bypassThrottle) return { allowed: true };

  if (input.hasPendingRelease) return { allowed: false, reason: "pending_release_awaiting_review" };
  if (input.issue.auto_repair_state === "needs_human") return { allowed: false, reason: "needs_human_review" };

  const attempts = Number(input.issue.repair_attempt_count || 0);
  if (attempts >= Math.max(1, input.maxRepairAttempts)) return { allowed: false, reason: "max_repair_attempts_reached" };

  const now = input.now ?? Date.now();
  const nextAt = input.issue.next_repair_at ? new Date(input.issue.next_repair_at).getTime() : 0;
  if (Number.isFinite(nextAt) && nextAt > now) return { allowed: false, reason: "repair_backoff_window" };

  if (input.schoolDailyLimitBlocked) return { allowed: false, reason: "school_daily_auto_repair_limit_reached" };
  if (input.budgetBlocked) return { allowed: false, reason: "daily_llm_budget_exhausted" };
  return { allowed: true };
}

export async function startRepairJob(
  issueId: string,
  options: { actor?: string; bypassMinQueue?: boolean } = {}
): Promise<{ jobId: string; started: boolean; queued?: boolean; reason?: string }> {
  const actor = options.actor || "system";
  const bypassThrottle = options.bypassMinQueue === true;
  const issue = await loadIssue(issueId);
  const runtime = await getRuntimePlatformConfig();

  const budget = bypassThrottle ? { blocked: false } : await checkDailyBudget(runtime.dailyLlmBudget);
  const schoolDailyLimitBlocked =
    bypassThrottle || !issue?.school_id || !Number(runtime.maxDailyAutoRepairsPerSchool || 0)
      ? false
      : await isSchoolDailyRepairLimitExceeded(issue.school_id, Number(runtime.maxDailyAutoRepairsPerSchool || 0));
  const hasPendingRelease = issue ? await hasPendingReleaseForIssue(issueId) : false;
  const admission = resolveRepairAdmission({
    issue: issue as IssueRow,
    hasPendingRelease,
    maxRepairAttempts: runtime.maxRepairAttempts,
    budgetBlocked: budget.blocked,
    schoolDailyLimitBlocked,
    bypassThrottle
  });

  if (!admission.allowed) {
    const reason = admission.reason || "repair_not_admitted";
    if (issue) {
      await addIssueEvent({ issueId, stage: currentStageFor(reason), level: "warning", actor, message: `auto repair skipped: ${reason}` });
      if (reason === "failure type is not script-repairable") {
        await setIssueStage(issueId, "ISSUE_MERGED", "repair blocked", reason);
      }
    }
    return { jobId: "", started: false, reason };
  }

  // 作业互斥改由数据库部分唯一索引 uq_repair_jobs_active_issue 保证。
  // 旧实现用 pg_try_advisory_lock：那是会话级锁，而 db.query 走连接池，
  // 加锁与解锁几乎必然落在不同连接上，解锁静默失败、锁随连接空闲才释放。
  const jobId = id("job");
  try {
    await query(
      `INSERT INTO repair_jobs(job_id, issue_id, status, bypass_min_queue, actor, started_at, heartbeat_at, current_stage, attempt)
       VALUES ($1,$2,'queued',$3,$4,now(),now(),'SAMPLE_READY',$5)`,
      [jobId, issueId, bypassThrottle, actor, Number(issue?.repair_attempt_count || 0) + 1]
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      await addIssueEvent({ issueId, stage: "SAMPLE_READY", level: "warning", actor, message: "repair job already running" });
      return { jobId: "", started: false, reason: "repair_job_already_running" };
    }
    throw error;
  }

  const release = repairJobSemaphore.tryAcquire();
  if (!release) {
    // 名额已满：作业留在 queued，由 repairScheduler 在有空位时出队，避免直接丢弃触发。
    await addIssueEvent({
      issueId,
      jobId,
      stage: "SAMPLE_READY",
      level: "info",
      actor,
      message: `repair job queued: ${repairJobSemaphore.inFlight} job(s) already running`
    });
    return { jobId, started: true, queued: true };
  }

  void executeRepairJob(issueId, jobId, { actor, bypassMinQueue: bypassThrottle }).finally(release);
  return { jobId, started: true, queued: false };
}

/** 供 repairScheduler 出队时复用：作业行已存在，只需拿名额并执行。 */
export async function resumeQueuedRepairJob(issueId: string, jobId: string, actor: string, bypassMinQueue: boolean): Promise<boolean> {
  const release = repairJobSemaphore.tryAcquire();
  if (!release) return false;
  void executeRepairJob(issueId, jobId, { actor, bypassMinQueue }).finally(release);
  return true;
}

export async function runReplayOnly(issueId: string, actor = "admin"): Promise<{ ok: boolean; reason?: string; reportId?: string }> {
  const issue = await loadIssue(issueId);
  const samples = await loadSamples(issueId, 1);
  const sample = samples[0];
  if (!issue || !sample) return { ok: false, reason: "missing_issue_or_sample" };
  const active = await getActiveScriptContent(issue.affected_category, issue.affected_script_name);
  if (!active) return { ok: false, reason: "missing_active_script" };

  await addIssueEvent({ issueId, stage: "REPLAY_BASELINE", actor, message: "baseline replay started", meta: { script: issue.affected_script_name } });
  const startedAt = Date.now();
  const runtime = await getRuntimePlatformConfig();
  const report = await runScript({
    scriptContent: active.content,
    dependencies: await loadScriptDependencies(issue.affected_category, issue.affected_script_name),
    harnessSource: await loadHarnessSource(),
    sampleContent: sample.sanitized_content,
    targetType: issue.target_type,
    timeoutMs: runtime.runnerTimeoutMs
  });
  const reportId = await saveRunnerReport({
    issueId,
    scriptId: issue.affected_script_id,
    releaseId: active.releaseId,
    sampleId: sample.sample_id,
    targetType: issue.target_type,
    report
  });
  if (isInfrastructureFailure(report)) {
    await addIssueEvent({
      issueId,
      stage: "REPLAY_BASELINE",
      level: "error",
      actor,
      durationMs: Date.now() - startedAt,
      message: "baseline replay hit an infrastructure error",
      meta: { reportId, report }
    });
    return { ok: false, reason: "infrastructure_error", reportId };
  }
  const ok = !isRunnerPass(report);
  await addIssueEvent({
    issueId,
    stage: "REPLAY_BASELINE",
    level: ok ? "info" : "warning",
    actor,
    durationMs: Date.now() - startedAt,
    message: ok ? "baseline failure reproduced" : "baseline did not reproduce failure",
    meta: { reportId, report }
  });
  return { ok, reason: ok ? undefined : "baseline_not_reproduced", reportId };
}

/**
 * 作业执行外壳：负责心跳租约与总超时。
 *
 * config.repairTimeoutMs 此前定义了却从未被引用，作业实际没有任何总时长上限；
 * 叠加多轮迭代之后更需要一道硬闸。
 */
async function executeRepairJob(issueId: string, jobId: string, options: { actor: string; bypassMinQueue: boolean }): Promise<void> {
  const runtime = await getRuntimePlatformConfig();
  const heartbeat = setInterval(() => {
    void query("UPDATE repair_jobs SET heartbeat_at = now() WHERE job_id = $1", [jobId]).catch(() => undefined);
  }, REPAIR_JOB_HEARTBEAT_MS);
  heartbeat.unref?.();

  let timeoutHandle: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timeoutHandle = setTimeout(() => resolve("timeout"), Math.max(30_000, runtime.repairTimeoutMs));
    timeoutHandle.unref?.();
  });

  try {
    await query("UPDATE repair_jobs SET status = 'running', heartbeat_at = now() WHERE job_id = $1", [jobId]);
    const outcome = await Promise.race([runRepairJob(issueId, jobId, options, runtime).then(() => "done" as const), timeout]);
    if (outcome === "timeout") {
      log.warn("repair job exceeded total timeout", { issueId, jobId, repairTimeoutMs: runtime.repairTimeoutMs });
      await failJob(jobId, issueId, "RUNNER_TESTED", "repair_timeout", { type: "timeout", retryable: true });
    }
  } catch (error) {
    await failJob(jobId, issueId, "RUNNER_TESTED", error instanceof Error ? error.message : String(error), {
      type: "unexpected",
      retryable: true
    });
  } finally {
    clearInterval(heartbeat);
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

async function runRepairJob(
  issueId: string,
  jobId: string,
  options: { actor: string; bypassMinQueue: boolean },
  runtime: PlatformRuntimeConfig
): Promise<void> {
  const actor = options.actor;
  try {
    const issue = await loadIssue(issueId);
    if (!issue) throw new Error("issue_not_found");
    const blockedReason = getAutoRepairBlockedReason(issue);
    if (blockedReason) {
      await failJob(jobId, issueId, "ISSUE_MERGED", blockedReason, { type: "not_repairable", retryable: false });
      return;
    }

    if (!options.bypassMinQueue && Number(issue.sample_count || 0) < runtime.minQueueSize) {
      await addIssueEvent({
        issueId,
        jobId,
        stage: "SAMPLE_READY",
        level: "info",
        actor,
        message: `waiting for ${runtime.minQueueSize} authorized samples`
      });
      await query("UPDATE repair_jobs SET status = 'waiting', finished_at = now() WHERE job_id = $1", [jobId]);
      return;
    }

    const sampleLimit = Math.max(1, Math.min(5, Math.max(runtime.minQueueSize, 3)));
    const samples = await loadSamples(issueId, sampleLimit);
    if (!samples.length) {
      await failJob(jobId, issueId, "SAMPLE_READY", "missing_authorized_sample", { type: "missing_input", retryable: false });
      return;
    }

    const active = await getActiveScriptContent(issue.affected_category, issue.affected_script_name);
    const isColdStart = !active && (issue.target_type === "parser" || issue.affected_category === "parsers");
    if (!active && !isColdStart) {
      await failJob(jobId, issueId, "REPLAY_BASELINE", "missing_active_script", { type: "missing_input", retryable: false });
      return;
    }

    const baseScriptContent = active?.content || COLD_START_PARSER_TEMPLATE;
    const harnessSource = await loadHarnessSource();
    const dependencies = await loadScriptDependencies(issue.affected_category, issue.affected_script_name);

    // ---------------- 基线复现（冷启动模式跳过旧脚本复现，直接进入新脚本生成） ----------------
    await setJobStage(jobId, "REPLAY_BASELINE");
    await setIssueStage(issueId, "REPLAY_BASELINE", isColdStart ? "cold start generation" : "baseline replay running");
    const baselineStartedAt = Date.now();
    let baselineRuns: Array<{ sample: SampleRow; report: RunnerResponse; reportId: string }> = [];
    if (isColdStart) {
      await addIssueEvent({
        issueId,
        jobId,
        stage: "REPLAY_BASELINE",
        level: "info",
        actor,
        message: "未找到现存基线脚本，进入新学校/新教务冷启动生成模式",
        meta: { targetType: issue.target_type, sampleCount: samples.length, coldStart: true }
      });
    } else {
      await addIssueEvent({
        issueId,
        jobId,
        stage: "REPLAY_BASELINE",
        actor,
        message: "baseline replay started",
        meta: { targetType: issue.target_type, sampleCount: samples.length }
      });
      baselineRuns = await runScriptForSamples({
        issue,
        issueId,
        jobId,
        scriptContent: baseScriptContent,
        releaseId: active?.releaseId,
        samples,
        harnessSource,
        dependencies,
        timeoutMs: runtime.runnerTimeoutMs
      });
      const baselineSummary = summarizeBaselineReportsForTest(baselineRuns.map((item) => item.report));
      if (baselineSummary.infrastructureError) {
        await addIssueEvent({
          issueId,
          jobId,
          stage: "REPLAY_BASELINE",
          level: "error",
          actor,
          durationMs: Date.now() - baselineStartedAt,
          message: "baseline replay hit an infrastructure error; skipping model call",
          meta: { reports: baselineRuns.map((item) => item.report) }
        });
        await failJob(jobId, issueId, "REPLAY_BASELINE", "infrastructure_error", { type: "infrastructure", retryable: true });
        return;
      }
      await addIssueEvent({
        issueId,
        jobId,
        stage: "REPLAY_BASELINE",
        level: baselineSummary.reproduced ? "info" : "warning",
        actor,
        durationMs: Date.now() - baselineStartedAt,
        message: baselineSummary.reproduced
          ? "baseline failure reproduced on selected samples"
          : "baseline did not reproduce failure on every selected sample",
        meta: { reportIds: baselineRuns.map((item) => item.reportId), reports: baselineRuns.map((item) => item.report) }
      });
      if (!baselineSummary.reproduced) {
        await failJob(jobId, issueId, "REPLAY_BASELINE", "baseline_not_reproduced", { type: "not_reproduced", retryable: false });
        return;
      }
    }

    // ---------------- 诊断 ----------------
    await setJobStage(jobId, "DIAGNOSED");
    await setIssueStage(issueId, "DIAGNOSED", "diagnosing");
    const diagnoseStartedAt = Date.now();
    const firstBaseline = baselineRuns[0]?.report;
    const diagnosis = await diagnose(issue, samples[0].sanitized_content, baseScriptContent, firstBaseline, { issueId, jobId, actor });
    await addIssueEvent({
      issueId,
      jobId,
      stage: "DIAGNOSED",
      level: diagnosis.degraded ? "warning" : "info",
      actor,
      durationMs: Date.now() - diagnoseStartedAt,
      message: diagnosis.degraded ? "repair diagnosis degraded to heuristic summary" : "repair diagnosis generated",
      meta: { diagnosis: limitString(diagnosis.summary, 2000), degraded: diagnosis.degraded, error: diagnosis.error, coldStart: isColdStart }
    });

    // ---------------- 多轮生成 + 沙箱验证 + 质量分评估 ----------------
    const maxRounds = Math.max(1, runtime.maxRepairRounds);
    const minAutoCanaryScore = Math.max(1, Math.min(100, Number(runtime.autoCanaryMinScore ?? 70)));
    const previousAttempts: PreviousAttempt[] = [];
    let accepted: {
      script: string;
      summary: string;
      reportIds: string[];
      qualityReport: ReturnType<typeof aggregateQualityReports>;
    } | null = null;
    let lastFailure = "candidate_invalid";

    for (let round = 1; round <= maxRounds; round += 1) {
      await setJobStage(jobId, "PATCH_GENERATED", round);
      await setIssueStage(issueId, "PATCH_GENERATED", `generating candidate (round ${round}/${maxRounds})`);
      const generateStartedAt = Date.now();
      const candidate = await generateCandidate({
        issue,
        oldScript: baseScriptContent,
        sample: samples[0].sanitized_content,
        diagnosis: diagnosis.summary,
        harnessSource,
        dependencies,
        previousAttempts,
        round,
        jobId
      });

      if (!candidate.script.trim()) {
        lastFailure = candidate.error || "candidate_empty";
        await addIssueEvent({
          issueId,
          jobId,
          stage: "PATCH_GENERATED",
          level: "error",
          actor,
          durationMs: Date.now() - generateStartedAt,
          message: `candidate generation failed (round ${round}): ${lastFailure}`,
          meta: { round }
        });
        // 模型未配置或密钥错误时再试也是徒劳，直接结束
        if (candidate.error === "script_repair_model_not_configured") {
          await failJob(jobId, issueId, "PATCH_GENERATED", lastFailure, { type: "config", retryable: false });
          return;
        }
        previousAttempts.push({ round, errorCode: lastFailure, errorMessage: candidate.summary });
        continue;
      }

      // 静态门禁：语法、体积、截断、危险 API、入口函数。命中即拒，不消耗沙箱资源。
      const gate = inspectCandidateScript({
        script: candidate.script,
        targetType: issue.target_type,
        category: issue.affected_category,
        previousScript: isColdStart ? "" : baseScriptContent
      });
      if (!gate.ok) {
        lastFailure = gate.code || "candidate_rejected";
        await addIssueEvent({
          issueId,
          jobId,
          stage: "PATCH_GENERATED",
          level: "warning",
          actor,
          durationMs: Date.now() - generateStartedAt,
          message: `candidate rejected by static gate (round ${round}): ${lastFailure}`,
          meta: { round, reasons: gate.reasons }
        });
        previousAttempts.push({ round, gateReasons: gate.reasons, errorCode: gate.code });
        continue;
      }

      await addIssueEvent({
        issueId,
        jobId,
        stage: "PATCH_GENERATED",
        actor,
        durationMs: Date.now() - generateStartedAt,
        message: `candidate script generated (round ${round}/${maxRounds})`,
        meta: { round, summary: limitString(candidate.summary, 1000) }
      });

      await setJobStage(jobId, "RUNNER_TESTED", round);
      await setIssueStage(issueId, "RUNNER_TESTED", `candidate test running (round ${round}/${maxRounds})`);
      const testStartedAt = Date.now();
      const candidateRuns = await runScriptForSamples({
        issue,
        issueId,
        jobId,
        scriptContent: candidate.script,
        samples,
        harnessSource,
        dependencies,
        timeoutMs: Math.max(runtime.runnerTimeoutMs, 10000)
      });
      const candidateSummary = summarizeCandidateReportsForTest(candidateRuns.map((item) => item.report));
      if (candidateSummary.infrastructureError) {
        await addIssueEvent({
          issueId,
          jobId,
          stage: "RUNNER_TESTED",
          level: "error",
          actor,
          durationMs: Date.now() - testStartedAt,
          message: "candidate test hit an infrastructure error",
          meta: { round, reports: candidateRuns.map((item) => item.report) }
        });
        await failJob(jobId, issueId, "RUNNER_TESTED", "infrastructure_error", { type: "infrastructure", retryable: true });
        return;
      }

      if (candidateSummary.passed) {
        const qualityReport = aggregateQualityReports(
          candidateRuns.map((item) => evaluateParseQuality(item.report, minAutoCanaryScore)),
          minAutoCanaryScore
        );
        await addIssueEvent({
          issueId,
          jobId,
          stage: "RUNNER_TESTED",
          actor,
          durationMs: Date.now() - testStartedAt,
          message: `candidate passed issue sample tests (round ${round}) — ${qualityReport.summary}`,
          meta: { round, reportIds: candidateRuns.map((item) => item.reportId), qualityReport }
        });
        accepted = {
          script: candidate.script,
          summary: candidate.summary,
          reportIds: candidateRuns.map((item) => item.reportId),
          qualityReport
        };
        break;
      }

      const failed = candidateRuns.find((item) => !isRunnerPass(item.report))?.report;
      lastFailure = failed?.errorCode || failed?.errorMessage || "candidate_invalid";
      await addIssueEvent({
        issueId,
        jobId,
        stage: "RUNNER_TESTED",
        level: "warning",
        actor,
        durationMs: Date.now() - testStartedAt,
        message: `candidate failed runner test on issue samples (round ${round}/${maxRounds})`,
        meta: { round, reportIds: candidateRuns.map((item) => item.reportId), reports: candidateRuns.map((item) => item.report) }
      });
      previousAttempts.push({
        round,
        errorCode: failed?.errorCode,
        errorMessage: limitString(failed?.errorMessage, 400),
        resultCount: failed?.resultCount,
        consoleTail: (failed?.console || []).slice(-5).map((line) => limitString(line, 200))
      });
    }

    if (!accepted) {
      await failJob(jobId, issueId, "RUNNER_TESTED", `candidate_failed_after_${maxRounds}_rounds: ${lastFailure}`, {
        type: "candidate_rejected",
        retryable: true
      });
      return;
    }

    // ---------------- 回归（黄金用例，否决性） ----------------
    await setJobStage(jobId, "REGRESSION_TESTED");
    await setIssueStage(issueId, "REGRESSION_TESTED", "regression tested");
    const regressionStartedAt = Date.now();
    const goldenSamples = await loadGoldenSamples(issue, 10);
    const regressionRuns = goldenSamples.length
      ? await runScriptForSamples({
          issue,
          issueId,
          jobId,
          scriptContent: accepted.script,
          samples: goldenSamples,
          harnessSource,
          dependencies,
          timeoutMs: Math.max(runtime.runnerTimeoutMs, 10000)
        })
      : [];
    const regressionSummary = summarizeRegressionReportsForTest(regressionRuns.map((item) => item.report));
    await addIssueEvent({
      issueId,
      jobId,
      stage: "REGRESSION_TESTED",
      level: regressionSummary.status === "passed" ? "info" : regressionSummary.passed ? "warning" : "error",
      actor,
      durationMs: Date.now() - regressionStartedAt,
      message: `regression: ${regressionSummary.status}`,
      meta: { reportIds: regressionRuns.map((item) => item.reportId), sampleCount: goldenSamples.length }
    });
    if (!regressionSummary.passed) {
      const reason = regressionSummary.status === "infrastructure_error" ? "infrastructure_error" : "regression_failed";
      await failJob(jobId, issueId, "REGRESSION_TESTED", reason, {
        type: regressionSummary.status === "infrastructure_error" ? "infrastructure" : "regression",
        retryable: regressionSummary.status === "infrastructure_error"
      });
      return;
    }

    // ---------------- 扩展验证（其它 issue 的失败样本，仅供参考，不否决） ----------------
    const extendedSamples = await loadExtendedSamples(issue, issueId, 10);
    const extendedRuns = extendedSamples.length
      ? await runScriptForSamples({
          issue,
          issueId,
          jobId,
          scriptContent: accepted.script,
          samples: extendedSamples,
          harnessSource,
          dependencies,
          timeoutMs: Math.max(runtime.runnerTimeoutMs, 10000)
        })
      : [];
    const extendedPassed = extendedRuns.filter((item) => isRunnerPass(item.report)).length;
    if (extendedRuns.length) {
      await addIssueEvent({
        issueId,
        jobId,
        stage: "REGRESSION_TESTED",
        level: "info",
        actor,
        message: `extended verification: ${extendedPassed}/${extendedRuns.length} 条同脚本历史失败样本也被修好（仅供参考，不作为发布门槛）`,
        meta: { reportIds: extendedRuns.map((item) => item.reportId) }
      });
    }

    // ---------------- 产出待审候选 & 单样本作用域隔离 ----------------
    const forceSchoolScope = isColdStart || (samples.length === 1 && runtime.singleSampleForceSchoolScope !== false);
    const effectiveSchoolId = forceSchoolScope
      ? String(issue.school_id || issue.source_url_host || issue.issue_id || "").trim()
      : String(issue.school_id || "").trim();

    const created = await createPendingRelease({
      issueId,
      scriptId: issue.affected_script_id || scriptId(issue.affected_category, issue.affected_script_name),
      targetType: issue.target_type,
      category: issue.affected_category,
      name: issue.affected_script_name,
      content: accepted.script,
      parentReleaseId: active?.releaseId,
      changelog: `${isColdStart ? "Cold-start" : "Auto repair"} from ${issueId} (score ${accepted.qualityReport.score}): ${accepted.summary || diagnosis.summary}`,
      testReportId: accepted.reportIds[accepted.reportIds.length - 1],
      actor,
      schoolId: effectiveSchoolId,
      schoolSystemType: issue.school_system_type || "",
      validationStatus: regressionSummary.status === "no_baseline" ? "no_baseline" : "passed",
      qualityScore: accepted.qualityReport.score,
      validationReport: {
        quality: accepted.qualityReport,
        regressionStatus: regressionSummary.status,
        goldenCount: goldenSamples.length,
        extendedPassed,
        extendedTotal: extendedRuns.length,
        coldStart: isColdStart,
        sampleCount: samples.length
      }
    });
    const releaseId = created.releaseId;

    // ---------------- 质量分达标自动推送校内灰度（起步阶段适配小用户基数） ----------------
    let autoPublishedCanary = false;
    const autoCanaryEnabled = runtime.autoCanaryEnabled !== false;
    const rolloutPercent = Math.max(1, Math.min(100, Number(runtime.autoCanaryRolloutPercent ?? 100)));
    if (autoCanaryEnabled && created.scopeKind === "school" && accepted.qualityReport.score >= minAutoCanaryScore) {
      try {
        await publishScriptRelease(releaseId, "canary", rolloutPercent, "auto-canary-gate", {
          acknowledgeNoBaseline: true,
          allowFullSchoolCanary: true,
          autoPublished: true
        });
        autoPublishedCanary = true;
        await setIssueStage(issueId, "CANARY", `auto canary published (${rolloutPercent}%, score=${accepted.qualityReport.score})`);
        await addIssueEvent({
          issueId,
          jobId,
          stage: "CANARY",
          level: "info",
          actor: "auto-canary-gate",
          source: "auto-canary-gate",
          message: `解析质量分 ${accepted.qualityReport.score} >= 阈值 ${minAutoCanaryScore}，已自动推送校内灰度（${rolloutPercent}% 测试放量，仅影响本校）`,
          meta: {
            releaseId,
            scriptKey: created.scriptKey,
            rolloutPercent,
            qualityScore: accepted.qualityReport.score
          }
        });
        if (effectiveSchoolId) {
          await query(
            "UPDATE school_profiles SET health_status = 'canary', last_verified_at = now(), updated_at = now() WHERE school_id = $1",
            [effectiveSchoolId]
          ).catch(() => undefined);
        }
      } catch (publishError) {
        log.warn("auto canary publish failed, keeping release in pending", {
          issueId,
          releaseId,
          error: publishError instanceof Error ? publishError.message : String(publishError)
        });
        await addIssueEvent({
          issueId,
          jobId,
          stage: "PENDING_REVIEW",
          level: "warning",
          actor: "auto-canary-gate",
          message: `自动推校内灰度失败，已保留为待审核：${publishError instanceof Error ? publishError.message : String(publishError)}`
        });
      }
    }

    await query(
      `UPDATE repair_issues
       SET repair_attempt_count = 0, next_repair_at = NULL, auto_repair_state = 'enabled', updated_at = now()
       WHERE issue_id = $1`,
      [issueId]
    );
    // 限定 status = 'running'：作业若已被总超时或孤儿回收判定为 failed，
    // 后台仍在跑的这一轮不能再把它改回 completed。
    await query("UPDATE repair_jobs SET status = 'completed', finished_at = now(), meta_json = $2::jsonb WHERE job_id = $1 AND status = 'running'", [
      jobId,
      JSON.stringify({
        releaseId,
        rounds: previousAttempts.length + 1,
        qualityScore: accepted.qualityReport.score,
        autoPublishedCanary,
        rolloutPercent: autoPublishedCanary ? rolloutPercent : 0,
        coldStart: isColdStart,
        baselineReportIds: baselineRuns.map((item) => item.reportId),
        candidateReportIds: accepted.reportIds,
        regressionReportIds: regressionRuns.map((item) => item.reportId),
        regressionStatus: regressionSummary.status,
        extendedPassed,
        extendedTotal: extendedRuns.length
      })
    ]);
    publishAdminEvent("repair.job_updated", {
      jobId,
      issueId,
      status: "completed",
      releaseId,
      qualityScore: accepted.qualityReport.score,
      autoPublishedCanary
    });
    log.info("repair job completed", {
      issueId,
      jobId,
      releaseId,
      rounds: previousAttempts.length + 1,
      qualityScore: accepted.qualityReport.score,
      autoPublishedCanary
    });
  } catch (error) {
    await failJob(jobId, issueId, "RUNNER_TESTED", error instanceof Error ? error.message : String(error), {
      type: "unexpected",
      retryable: true
    });
  }
}

/**
 * 故障诊断。
 *
 * 旧实现是一句字符串拼接的桩函数，规划中的「低成本模型先出诊断、再交由高成本模型改脚本」
 * 从未落地（runtimeConfig 里的 patchGuidanceTimeoutMs 一直空转）。
 * 这里真正调用 summary 模型；模型未配置或调用失败时降级回原来的启发式摘要，绝不阻断修复。
 */
async function diagnose(
  issue: IssueRow,
  sample: string,
  oldScript: string,
  baseline: RunnerResponse | undefined,
  ctx: { issueId: string; jobId: string; actor: string }
): Promise<{ summary: string; degraded: boolean; error?: string }> {
  const baselineError = baseline?.errorMessage || baseline?.errorCode || "empty result";
  const heuristic = `${issue.repair_domain} ${issue.affected_script_name} failed: ${limitString(baselineError, 160)}. Sample chars=${sample.length}.`;

  const cfg = await getRuntimeModelConfig("summary");
  if (!cfg.apiKey || !cfg.model) {
    return { summary: heuristic, degraded: true, error: "summary_model_not_configured" };
  }

  const prompt = buildDiagnosisPrompt({
    targetType: issue.target_type,
    scriptName: issue.affected_script_name,
    repairDomain: issue.repair_domain,
    baselineErrorCode: baseline?.errorCode || "",
    baselineErrorMessage: baseline?.errorMessage || "",
    consoleTail: (baseline?.console || []).slice(-5).map((line) => limitString(line, 200)),
    sample,
    oldScript
  });

  const response = await callModel(cfg, "summary", prompt, { issueId: ctx.issueId, jobId: ctx.jobId, round: 0 });
  if (!response.ok || !response.text.trim()) {
    return { summary: heuristic, degraded: true, error: response.error || "diagnosis_empty" };
  }

  const parsed = parseDiagnosis(response.text);
  return parsed ? { summary: `${parsed}\n\n（基线报错：${limitString(baselineError, 160)}）`, degraded: false } : { summary: heuristic, degraded: true, error: "diagnosis_not_parseable" };
}

export function parseDiagnosis(text: string): string {
  const trimmed = stripCodeFence(text);
  try {
    const json = JSON.parse(trimmed) as { rootCause?: unknown; pageChanges?: unknown; fixHints?: unknown };
    const parts: string[] = [];
    if (json.rootCause) parts.push(`根因：${String(json.rootCause)}`);
    if (Array.isArray(json.pageChanges) && json.pageChanges.length) {
      parts.push(`页面变化：${json.pageChanges.map((item) => String(item)).join("；")}`);
    }
    if (Array.isArray(json.fixHints) && json.fixHints.length) {
      parts.push(`修改建议：${json.fixHints.map((item) => String(item)).join("；")}`);
    }
    return parts.join("\n");
  } catch {
    // 诊断是辅助信息，模型没给出 JSON 时直接用其自然语言输出，比降级成模板串更有价值
    return limitString(trimmed, 2000);
  }
}

async function generateCandidate(input: {
  issue: IssueRow;
  oldScript: string;
  sample: string;
  diagnosis: string;
  harnessSource: string;
  dependencies: Array<{ name: string; content: string }>;
  previousAttempts: PreviousAttempt[];
  round: number;
  jobId: string;
}): Promise<{ script: string; summary: string; error?: string }> {
  const cfg = await getRuntimeModelConfig("script");
  if (!cfg.apiKey || !cfg.model) {
    return { script: "", summary: "model not configured", error: "script_repair_model_not_configured" };
  }
  const workflow = resolveScriptRepairWorkflow({
    repairDomain: input.issue.repair_domain,
    targetType: input.issue.target_type,
    category: input.issue.affected_category
  });
  const prompt = buildRepairPrompt({
    workflow,
    targetType: input.issue.target_type,
    scriptName: input.issue.affected_script_name,
    category: input.issue.affected_category,
    diagnosis: input.diagnosis,
    sample: input.sample,
    oldScript: input.oldScript,
    harnessSource: input.harnessSource,
    dependencies: input.dependencies,
    previousAttempts: input.previousAttempts
  });

  const response = await callModel(cfg, "script", prompt, {
    issueId: input.issue.issue_id,
    jobId: input.jobId,
    round: input.round
  });
  if (!response.ok) return { script: "", summary: response.error || "model failed", error: response.error || "model_failed" };
  const parsed = parseCandidate(response.text);
  return parsed.script ? parsed : { script: "", summary: parsed.summary, error: "candidate_not_parseable" };
}

/** 判定 HTTP 状态码是否值得重试：429 限流与 5xx 服务端错误可重试，其余 4xx 是请求本身有问题。 */
function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status < 600);
}

/** 旧记录可能是上游原文，仅允许透出受控的错误码。 */
export function publicModelErrorCode(value: unknown): string {
  if (typeof value === "string" && (
    value === "model_timeout" || value === "model_request_failed" ||
    (value.length === 8 && /^http_[1-5]\d{2}$/.test(value))
  )) {
    return value;
  }
  return "model_failed";
}

const MODEL_MAX_RETRIES = 2;

/**
 * 调用 OpenAI 兼容接口。
 *
 * 相比旧实现补齐了四件事：限流/5xx 的指数退避重试、max_tokens 上限（缺它时模型
 * 输出会被静默截断成半截 JSON）、json_object 响应格式，以及 usage 记账。
 */
async function callModel(
  cfg: ModelRuntimeConfig,
  target: LlmTarget,
  prompt: string,
  ctx: { issueId?: string; jobId?: string; round?: number }
): Promise<{ ok: boolean; text: string; error?: string }> {
  let lastError = "model_failed";
  for (let attempt = 0; attempt <= MODEL_MAX_RETRIES; attempt += 1) {
    const startedAt = Date.now();
    const result = await callOpenAiCompatible(cfg, prompt);
    await recordLlmUsage({
      issueId: ctx.issueId,
      jobId: ctx.jobId,
      round: ctx.round,
      target,
      provider: cfg.provider,
      model: cfg.model,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      latencyMs: Date.now() - startedAt,
      ok: result.ok,
      errorCode: result.error
    });

    if (result.ok) return { ok: true, text: result.text };
    lastError = result.error || "model_failed";
    if (!result.retryable || attempt === MODEL_MAX_RETRIES) break;

    // 指数退避 + 抖动，避免多个作业在限流后同一时刻齐刷刷重试
    const backoff = 500 * 2 ** attempt + Math.floor(Math.random() * 300);
    log.warn("llm call failed, retrying", { target, attempt: attempt + 1, error: lastError, backoff });
    await sleep(backoff);
  }
  return { ok: false, text: "", error: lastError };
}

async function callOpenAiCompatible(
  cfg: ModelRuntimeConfig,
  prompt: string
): Promise<{ ok: boolean; text: string; error?: string; retryable: boolean; usage: { promptTokens: number; completionTokens: number } }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const response = await fetch(chatCompletionsUrl(cfg.provider, cfg.baseUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: "system", content: "You output strict JSON only." },
          { role: "user", content: prompt }
        ],
        temperature: 0.2,
        max_tokens: MODEL_MAX_OUTPUT_TOKENS,
        response_format: { type: "json_object" },
        ...parseExtraBody(cfg.extraBody)
      }),
      signal: controller.signal
    });
    const json = (await response.json().catch(() => ({}))) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const usage = {
      promptTokens: Number(json?.usage?.prompt_tokens || 0),
      completionTokens: Number(json?.usage?.completion_tokens || 0)
    };
    if (!response.ok) {
      return {
        ok: false,
        text: "",
        error: `http_${response.status}`,
        retryable: isRetryableStatus(response.status),
        usage
      };
    }
    return { ok: true, text: String(json?.choices?.[0]?.message?.content || ""), retryable: false, usage };
  } catch (error) {
    const aborted = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    return {
      ok: false,
      text: "",
      error: aborted ? "model_timeout" : "model_request_failed",
      // 超时与网络抖动都值得再试一次
      retryable: true,
      usage: { promptTokens: 0, completionTokens: 0 }
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 模型输出上限。不设时供应商会在默认长度处截断，产出半截 JSON。 */
const MODEL_MAX_OUTPUT_TOKENS = Number(process.env.LLM_MAX_OUTPUT_TOKENS || 8000);

function parseExtraBody(value: string): Record<string, unknown> {
  if (!value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function chatCompletionsUrl(provider: string, baseUrl: string): string {
  const base = (baseUrl || "").replace(/\/$/, "");
  if (!base) return "https://api.openai.com/v1/chat/completions";
  if (/\/chat\/completions$/.test(base)) return base;
  if (provider === "deepseek") return `${base}/chat/completions`;
  if (provider === "qwen" || base.includes("dashscope.aliyuncs.com")) {
    return `${base.endsWith("/v1") ? base : `${base}/v1`}/chat/completions`;
  }
  return `${base.endsWith("/v1") ? base : `${base}/v1`}/chat/completions`;
}

function stripCodeFence(text: string): string {
  return text
    .trim()
    .replace(/^```json/i, "")
    .replace(/^```/i, "")
    .replace(/```$/i, "")
    .trim();
}

/**
 * 解析模型返回的候选脚本。
 *
 * 关键变化：JSON 解析失败时**只**接受围栏代码块。旧实现会把模型的整段自然语言原样
 * 当作脚本内容签名落库，一旦模型解释而非输出代码，就会产出一个必然跑不通的 release。
 */
export function parseCandidate(text: string): { script: string; summary: string } {
  try {
    const json = JSON.parse(stripCodeFence(text)) as {
      proposedScript?: unknown;
      script?: unknown;
      patchSummary?: unknown;
      diagnosis?: unknown;
    };
    return {
      script: String(json.proposedScript || json.script || ""),
      summary: String(json.patchSummary || json.diagnosis || "candidate generated")
    };
  } catch {
    // 注意要在原文里找围栏，不能用 stripCodeFence 的结果：
    // 它会把结尾的 ``` 去掉，导致「解释文字 + 围栏代码块」这种输出永远匹配不上。
    const fenced = /```(?:javascript|js)\s*([\s\S]*?)```/i.exec(text);
    if (fenced?.[1]?.trim()) {
      return { script: fenced[1], summary: "candidate extracted from fenced code block" };
    }
    return { script: "", summary: "model output is neither valid JSON nor a fenced javascript block" };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function loadIssue(issueId: string): Promise<IssueRow | null> {
  const result = await query<IssueRow>("SELECT * FROM repair_issues WHERE issue_id = $1", [issueId]);
  return result.rows[0] || null;
}

async function hasPendingReleaseForIssue(issueId: string): Promise<boolean> {
  const result = await query("SELECT 1 FROM script_releases WHERE issue_id = $1 AND release_stage = 'pending' LIMIT 1", [issueId]);
  return (result.rowCount || 0) > 0;
}

/** 统计单校今日自动修复作业数，防止单条即修模式下单校异常刷爆 LLM 额度。 */
async function isSchoolDailyRepairLimitExceeded(schoolId: string, limit: number): Promise<boolean> {
  const result = await query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM repair_jobs j
     JOIN repair_issues i ON i.issue_id = j.issue_id
     WHERE i.school_id = $1
       AND j.bypass_min_queue = false
       AND j.created_at >= date_trunc('day', now())`,
    [schoolId]
  );
  return Number(result.rows[0]?.cnt || 0) >= limit;
}

async function loadSamples(issueId: string, limit: number): Promise<SampleRow[]> {
  const result = await query<SampleRow>(
    "SELECT sample_id, sanitized_content FROM failure_samples WHERE issue_id = $1 AND has_user_consent = true AND sanitized_content <> '' ORDER BY created_at DESC LIMIT $2",
    [issueId, Math.max(1, limit)]
  );
  return result.rows;
}

/**
 * 回归黄金用例：来自历史上验证通过的场景，候选脚本必须全部跑通。
 *
 * 与旧的「其它 issue 的失败样本」相比，这才是真正的回归基线——用失败样本做回归，
 * 等于要求一次修复顺便修好所有其它学校的同类故障，会大量误杀本来可用的候选。
 */
async function loadGoldenSamples(issue: IssueRow, limit: number): Promise<SampleRow[]> {
  const result = await query<SampleRow>(
    `SELECT golden_id AS sample_id, sanitized_content, min_result_count
     FROM repair_golden_samples
     WHERE script_id = $1 AND enabled = true
       AND ($2 = '' OR school_system_type = '' OR school_system_type = $2)
     ORDER BY created_at DESC
     LIMIT $3`,
    [issue.affected_script_id, issue.school_system_type || "", Math.max(1, limit)]
  );
  return result.rows;
}

/** 扩展验证样本：同脚本、其它 issue 的失败样本。只用于观测「顺带修好了多少」，不否决发布。 */
async function loadExtendedSamples(issue: IssueRow, issueId: string, limit: number): Promise<SampleRow[]> {
  const result = await query<SampleRow>(
    `SELECT fs.sample_id, fs.sanitized_content
     FROM failure_samples fs
     JOIN repair_issues ri ON ri.issue_id = fs.issue_id
     WHERE fs.issue_id <> $1
       AND fs.has_user_consent = true
       AND fs.sanitized_content <> ''
       AND ri.affected_script_id = $2
       AND ($3 = '' OR ri.school_system_type = $3)
       AND ($4 = '' OR ri.school_id = $4)
     ORDER BY fs.created_at DESC
     LIMIT $5`,
    [issueId, issue.affected_script_id, issue.school_system_type || "", issue.school_id || "", Math.max(1, limit)]
  );
  return result.rows;
}

/** 共享执行契约的脚本标识 */
const SCRIPT_HOST_CATEGORY = "runtime";
const SCRIPT_HOST_NAME = "script_host.js";
/** 所有解析器共用的工具库，必须与脚本一同注入沙箱 */
const COMMON_PARSER_UTILS = "common_parser_utils.js";

/**
 * 读取当前对外服务的共享执行契约源码。
 *
 * 沙箱使用与客户端同一版本的 harness，才能保证「沙箱跑通 == 设备跑通」。
 */
async function loadHarnessSource(): Promise<string> {
  const harness = await getActiveScriptContent(SCRIPT_HOST_CATEGORY, SCRIPT_HOST_NAME);
  return harness?.content || "";
}

/**
 * 解析脚本依赖。
 *
 * 规则与客户端保持一致：parsers 分类的脚本统一前置 common_parser_utils.js。
 */
async function loadScriptDependencies(category: string, name: string): Promise<Array<{ name: string; content: string }>> {
  if (category !== "parsers" || name === COMMON_PARSER_UTILS) return [];
  const common = await getActiveScriptContent("parsers", COMMON_PARSER_UTILS);
  return common?.content ? [{ name: COMMON_PARSER_UTILS, content: common.content }] : [];
}

async function runScriptForSamples(input: {
  issue: IssueRow;
  issueId: string;
  jobId: string;
  scriptContent: string;
  releaseId?: string;
  samples: SampleRow[];
  harnessSource: string;
  dependencies: Array<{ name: string; content: string }>;
  timeoutMs: number;
}): Promise<Array<{ sample: SampleRow; report: RunnerResponse; reportId: string }>> {
  // 样本之间互不依赖，限流并发即可；串行时一个 10 样本的作业要等十次沙箱往返。
  return mapWithLimit(input.samples, config.repairSampleConcurrency, async (sample) => {
    const report = await runScript({
      scriptContent: input.scriptContent,
      dependencies: input.dependencies,
      harnessSource: input.harnessSource,
      sampleContent: sample.sanitized_content,
      targetType: input.issue.target_type,
      timeoutMs: input.timeoutMs,
      memoryLimitMb: config.runnerMemoryLimitMb
    });
    const effective = applyMinResultCount(report, sample.min_result_count);
    const reportId = await saveRunnerReport({
      issueId: input.issueId,
      jobId: input.jobId,
      scriptId: input.issue.affected_script_id,
      releaseId: input.releaseId,
      sampleId: sample.sample_id,
      targetType: input.issue.target_type,
      report: effective
    });
    return { sample, report: effective, reportId };
  });
}

/** 黄金用例可以指定结果数下限：产出条数低于历史水位同样算回归失败。 */
function applyMinResultCount(report: RunnerResponse, minResultCount?: number): RunnerResponse {
  const floor = Number(minResultCount || 0);
  if (!floor || !report.ok || Number(report.resultCount || 0) >= floor) return report;
  return {
    ...report,
    ok: false,
    status: "failed",
    errorCode: report.errorCode || "result_count_below_baseline",
    errorMessage: report.errorMessage || `expected at least ${floor} results, got ${report.resultCount}`
  };
}

async function saveRunnerReport(input: {
  issueId: string;
  jobId?: string;
  scriptId: string;
  releaseId?: string;
  sampleId?: string;
  targetType: string;
  report: RunnerResponse;
}): Promise<string> {
  const reportId = id("rr");
  await query(
    `INSERT INTO runner_reports(report_id, issue_id, job_id, script_id, release_id, sample_id, target_type, success, schema_valid,
      result_count, duration_ms, error_code, error_message, report_json)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb)`,
    [
      reportId,
      input.issueId,
      input.jobId || null,
      input.scriptId,
      input.releaseId || null,
      input.sampleId || null,
      input.targetType,
      input.report.ok === true,
      input.report.schemaValid === true,
      Number(input.report.resultCount || 0),
      Number(input.report.durationMs || 0),
      input.report.errorCode || null,
      input.report.errorMessage || null,
      JSON.stringify(input.report)
    ]
  );
  return reportId;
}

function isRunnerPass(report: MinimalRunnerReport): boolean {
  return report.ok === true && report.schemaValid === true && Number(report.resultCount || 0) > 0;
}

async function setJobStage(jobId: string, stage: RepairStage, round = 0): Promise<void> {
  await query("UPDATE repair_jobs SET current_stage = $2, round = GREATEST(round, $3), heartbeat_at = now() WHERE job_id = $1", [
    jobId,
    stage,
    round
  ]);
}

/**
 * 作业失败收尾。
 *
 * 相比旧实现的两个关键修正：
 * 1. 阶段由调用方传入，不再一律记成 RUNNER_TESTED——此前 baseline 未复现、缺样本、
 *    模型未配置等失败在时间线上全都显示为「沙箱测试失败」；
 * 2. 失败结构化为 {type, retryable}，并据此推进 issue 的退避窗口与人工接管状态。
 */
export async function failJob(
  jobId: string,
  issueId: string,
  stage: RepairStage,
  reason: string,
  options: { type: string; retryable: boolean }
): Promise<void> {
  await addIssueEvent({ issueId, jobId, stage, level: "error", message: `auto repair failed: ${reason}`, meta: { type: options.type, retryable: options.retryable } });
  await setIssueStage(issueId, stage, "repair failed", reason);
  await query(
    `UPDATE repair_jobs SET status = 'failed', finished_at = now(), current_stage = $3, error_summary = $2,
       error_type = $4, retryable = $5
     WHERE job_id = $1`,
    [jobId, limitString(reason, 500), stage, options.type, options.retryable]
  );
  await applyFailureBackoff(issueId, options);
}

export type FailureDisposition = "human" | "wait" | "infra_backoff" | "retry";

/**
 * 把失败类型映射为处置方式。
 *
 * 不能简单地按「可重试 / 不可重试」二分：
 * - 缺样本、基线未复现，都不是候选脚本的问题，也不该消耗该 issue 的自动修复次数配额，
 *   更不该因此永久转人工——过一阵子有了新样本就该能再试；
 * - 基础设施故障（runner 宕机、作业超时）同理，只需要一个很短的退避；
 * - 只有分类上就不该修、以及模型未配置这类「不改配置就永远失败」的情况才转人工。
 */
export function resolveFailureDisposition(type: string, retryable: boolean): FailureDisposition {
  if (type === "not_repairable" || type === "config") return "human";
  if (type === "infrastructure" || type === "timeout") return "infra_backoff";
  if (type === "missing_input" || type === "not_reproduced") return "wait";
  return retryable ? "retry" : "human";
}

/** 缺样本 / 基线未复现时的等待窗口：等新的失败上报进来再说。 */
const WAIT_FOR_INPUT_BACKOFF_MS = 6 * 60 * 60_000;

async function applyFailureBackoff(issueId: string, options: { type: string; retryable: boolean }): Promise<void> {
  const runtime = await getRuntimePlatformConfig();
  const disposition = resolveFailureDisposition(options.type, options.retryable);

  if (disposition === "human") {
    await query(
      `UPDATE repair_issues SET auto_repair_state = 'needs_human', next_repair_at = NULL, updated_at = now() WHERE issue_id = $1`,
      [issueId]
    );
    return;
  }

  const current = await query<{ repair_attempt_count: number }>(
    "SELECT repair_attempt_count FROM repair_issues WHERE issue_id = $1",
    [issueId]
  );
  const previousAttempts = Number(current.rows[0]?.repair_attempt_count || 0);

  // 只有「候选确实没修好」才算一次自动修复尝试
  const countsAsAttempt = disposition === "retry";
  const attempt = previousAttempts + (countsAsAttempt ? 1 : 0);
  const backoffMs =
    disposition === "infra_backoff"
      ? computeBackoffMs(attempt || 1, true)
      : disposition === "wait"
        ? WAIT_FOR_INPUT_BACKOFF_MS
        : computeBackoffMs(attempt, false);
  const exhausted = countsAsAttempt && attempt >= Math.max(1, runtime.maxRepairAttempts);

  await query(
    `UPDATE repair_issues
     SET repair_attempt_count = $2,
         next_repair_at = now() + ($3::bigint * interval '1 millisecond'),
         auto_repair_state = $4,
         updated_at = now()
     WHERE issue_id = $1`,
    [issueId, attempt, backoffMs, exhausted ? "needs_human" : "backoff"]
  );

  if (exhausted) {
    await addIssueEvent({
      issueId,
      stage: "RUNNER_TESTED",
      level: "warning",
      message: `自动修复连续失败 ${attempt} 次，已转人工处理，不再自动触发`
    });
  }
}

/** 准入拒绝时挂在哪个阶段上记事件，让时间线读起来符合直觉。 */
function currentStageFor(reason: string): RepairStage {
  if (reason === "failure type is not script-repairable" || reason === "issue not found") return "ISSUE_MERGED";
  return "SAMPLE_READY";
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: string }).code === "23505");
}
