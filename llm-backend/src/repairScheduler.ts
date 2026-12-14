/**
 * 文件说明：修复作业的后台维护定时器。
 *
 * 修复作业是 fire-and-forget 的异步任务，进程重启、容器被杀、未捕获异常都会让
 * repair_jobs 里的记录永久停留在 running——旧实现没有任何回收路径，而 issue 上的
 * 部分唯一索引又会因此永远拒绝新的修复作业，等于该 issue 从此再也修不了。
 *
 * 这里承担三件事：
 * 1. 回收心跳超时的僵尸作业；
 * 2. 把因并发闸门排队的作业在有空位时接上；
 * 3. 回收云端兜底解析里同样会因重启而失联的 processing 任务。
 */

import { runAutoRollbackSweep } from "./autoRollbackGuard.js";
import { query } from "./db.js";
import { addIssueEvent, setIssueStage } from "./events.js";
import { log } from "./log.js";
import { REPAIR_JOB_HEARTBEAT_MS, resumeQueuedRepairJob, startRepairJob } from "./repair.js";

/** 心跳静默超过这个倍数即判定作业已死。 */
const HEARTBEAT_MISS_FACTOR = 12;

/** 云端解析任务的最长存活时间，超过即判失联。 */
const CLOUD_TASK_STALE_MS = 30 * 60 * 1000;

/** 轻量调度周期：及时拉起到期的短防抖工单与排队作业。 */
const FAST_SWEEP_INTERVAL_MS = 15 * 1000;

/** 常规维护周期：回收僵尸作业、云端失联任务并执行自动熔断回滚巡检。 */
const SWEEP_INTERVAL_MS = 60 * 1000;

let timer: NodeJS.Timeout | null = null;
let fastTimer: NodeJS.Timeout | null = null;

type QueryLike = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[]; rowCount?: number | null }>;

/** 可替换的外部依赖，供测试注入。 */
export interface RepairSchedulerDependencies {
  query?: QueryLike;
  addIssueEvent?: typeof addIssueEvent;
  setIssueStage?: typeof setIssueStage;
  resumeQueuedRepairJob?: typeof resumeQueuedRepairJob;
  startRepairJob?: typeof startRepairJob;
  runAutoRollbackSweep?: typeof runAutoRollbackSweep;
}

export function startRepairScheduler(): void {
  if (timer) return;
  // 启动时先扫一遍：进程刚重启，上一轮留下的僵尸作业和到期的防抖工单都在这个时刻等着被处理
  void runFullMaintenanceTick().catch((error) => log.error("initial repair sweep failed", { error: String(error) }));
  timer = setInterval(() => {
    void runFullMaintenanceTick().catch((error) => log.error("repair sweep failed", { error: String(error) }));
  }, SWEEP_INTERVAL_MS);
  timer.unref?.();

  fastTimer = setInterval(() => {
    void Promise.all([resumeDebouncedIssues(), resumeQueuedJobs()]).catch((error) =>
      log.error("fast repair sweep failed", { error: String(error) })
    );
  }, FAST_SWEEP_INTERVAL_MS);
  fastTimer.unref?.();
}

export function stopRepairScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  if (fastTimer) {
    clearInterval(fastTimer);
    fastTimer = null;
  }
}

/** 保持原三字段返回契约兼容既有单测；完整维护周期请调用 runFullMaintenanceTick。 */
export async function sweep(deps: RepairSchedulerDependencies = {}): Promise<{ recovered: number; resumed: number; cloudTasks: number }> {
  const recovered = await recoverStaleRepairJobs(deps);
  const resumed = await resumeQueuedJobs(deps);
  const cloudTasks = await recoverStaleCloudParseTasks(deps);
  return { recovered, resumed, cloudTasks };
}

/** 完整维护巡检：涵盖僵尸作业回收、短防抖工单拉起、排队作业续跑、云端失联回收及自动熔断回滚。 */
export async function runFullMaintenanceTick(
  deps: RepairSchedulerDependencies = {}
): Promise<{ recovered: number; debounced: number; resumed: number; cloudTasks: number; rolledBack: number }> {
  const base = await sweep(deps);
  const debounced = await resumeDebouncedIssues(deps);
  const rollbackFn = deps.runAutoRollbackSweep || (deps.query ? undefined : runAutoRollbackSweep);
  const rollbackResult = rollbackFn ? await rollbackFn() : { checked: 0, rolledBack: 0 };
  return { ...base, debounced, rolledBack: rollbackResult.rolledBack };
}

/** 拾起已到期的短防抖工单（即使进程重启也能确保单条上报按时进入修复）。 */
export async function resumeDebouncedIssues(deps: RepairSchedulerDependencies = {}): Promise<number> {
  const queryFn = (deps.query || query) as QueryLike;
  const startFn = deps.startRepairJob || startRepairJob;
  const result = await queryFn<{ issue_id: string }>(
    `UPDATE repair_issues
     SET auto_repair_state = 'enabled', next_repair_at = NULL, updated_at = now()
     WHERE auto_repair_state = 'debouncing'
       AND (next_repair_at IS NULL OR next_repair_at <= now())
     RETURNING issue_id`
  );
  let startedCount = 0;
  for (const row of result.rows) {
    const res = await startFn(row.issue_id, { actor: "repair-scheduler", bypassMinQueue: false });
    if (res.started) startedCount += 1;
  }
  if (startedCount) log.info("started debounced repair issues", { count: startedCount });
  return startedCount;
}

/**
 * 回收心跳超时的 running 作业。
 *
 * 标成 failed 而不是直接删除：管理端时间线需要看到「作业因进程中断而失败」，
 * 否则 issue 会停在某个中间阶段且没有任何解释。
 */
export async function recoverStaleRepairJobs(deps: RepairSchedulerDependencies = {}): Promise<number> {
  const queryFn = (deps.query || query) as QueryLike;
  const addIssueEventFn = deps.addIssueEvent || addIssueEvent;
  const setIssueStageFn = deps.setIssueStage || setIssueStage;
  const staleMs = REPAIR_JOB_HEARTBEAT_MS * HEARTBEAT_MISS_FACTOR;
  const result = await queryFn<{ job_id: string; issue_id: string; current_stage: string | null }>(
    `UPDATE repair_jobs
     SET status = 'failed',
         finished_at = now(),
         error_summary = 'orphaned: job heartbeat expired',
         error_type = 'orphaned',
         retryable = true
     WHERE status = 'running'
       AND COALESCE(heartbeat_at, started_at, created_at) < now() - ($1::bigint * interval '1 millisecond')
     RETURNING job_id, issue_id, current_stage`,
    [staleMs]
  );

  for (const row of result.rows) {
    const stage = (row.current_stage || "RUNNER_TESTED") as string;
    await addIssueEventFn({
      issueId: row.issue_id,
      jobId: row.job_id,
      stage,
      level: "error",
      source: "repair-scheduler",
      message: "修复作业心跳超时，判定为进程中断遗留任务并已回收"
    });
    await setIssueStageFn(row.issue_id, stage, "repair failed", "orphaned_job_recovered");
    // 遗留任务不是这个 issue 的锅，给一个短退避让它尽快能再排一次
    await queryFn(
      `UPDATE repair_issues
       SET auto_repair_state = 'backoff', next_repair_at = now() + interval '5 minutes', updated_at = now()
       WHERE issue_id = $1 AND auto_repair_state <> 'needs_human'`,
      [row.issue_id]
    );
  }

  if (result.rows.length) log.warn("recovered orphaned repair jobs", { count: result.rows.length });
  return result.rows.length;
}

/** 把因并发闸门排队的作业接上；拿不到名额就留到下一轮。 */
export async function resumeQueuedJobs(deps: RepairSchedulerDependencies = {}): Promise<number> {
  const queryFn = (deps.query || query) as QueryLike;
  const resumeFn = deps.resumeQueuedRepairJob || resumeQueuedRepairJob;
  const result = await queryFn<{ job_id: string; issue_id: string; actor: string; bypass_min_queue: boolean }>(
    `SELECT job_id, issue_id, actor, bypass_min_queue
     FROM repair_jobs
     WHERE status = 'queued'
     ORDER BY created_at ASC
     LIMIT 20`
  );

  let resumed = 0;
  for (const row of result.rows) {
    const started = await resumeFn(row.issue_id, row.job_id, row.actor || "system", row.bypass_min_queue === true);
    if (!started) break;
    resumed += 1;
  }
  if (resumed) log.info("resumed queued repair jobs", { count: resumed });
  return resumed;
}

/**
 * 回收失联的云端兜底解析任务。
 *
 * runCloudParseTask 在内存 Map 里查不到任务就直接返回，因此进程重启后所有已持久化的
 * processing 任务都不会被继续执行，会永远停在 processing 让客户端一直轮询。
 */
export async function recoverStaleCloudParseTasks(deps: RepairSchedulerDependencies = {}): Promise<number> {
  const queryFn = (deps.query || query) as QueryLike;
  const result = await queryFn(
    `UPDATE cloud_parse_tasks
     SET status = 'failed',
         error_text = COALESCE(error_text, '任务因服务重启而中断，请重新发起'),
         completed_at = now(),
         updated_at = now()
     WHERE status IN ('pending', 'processing')
       AND updated_at < now() - ($1::bigint * interval '1 millisecond')`,
    [CLOUD_TASK_STALE_MS]
  );
  const count = result.rowCount || 0;
  if (count) log.warn("recovered stale cloud parse tasks", { count });
  return count;
}
