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

import { query } from "./db.js";
import { addIssueEvent, setIssueStage } from "./events.js";
import { log } from "./log.js";
import { REPAIR_JOB_HEARTBEAT_MS, resumeQueuedRepairJob } from "./repair.js";

/** 心跳静默超过这个倍数即判定作业已死。 */
const HEARTBEAT_MISS_FACTOR = 12;

/** 云端解析任务的最长存活时间，超过即判失联。 */
const CLOUD_TASK_STALE_MS = 30 * 60 * 1000;

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

let timer: NodeJS.Timeout | null = null;

type QueryLike = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[]; rowCount?: number | null }>;

/** 可替换的外部依赖，供测试注入。 */
export interface RepairSchedulerDependencies {
  query?: QueryLike;
  addIssueEvent?: typeof addIssueEvent;
  setIssueStage?: typeof setIssueStage;
  resumeQueuedRepairJob?: typeof resumeQueuedRepairJob;
}

export function startRepairScheduler(): void {
  if (timer) return;
  // 启动时先扫一遍：进程刚重启，上一轮留下的僵尸作业都在这个时刻等着被回收
  void sweep().catch((error) => log.error("initial repair sweep failed", { error: String(error) }));
  timer = setInterval(() => {
    void sweep().catch((error) => log.error("repair sweep failed", { error: String(error) }));
  }, SWEEP_INTERVAL_MS);
  timer.unref?.();
}

export function stopRepairScheduler(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

export async function sweep(deps: RepairSchedulerDependencies = {}): Promise<{ recovered: number; resumed: number; cloudTasks: number }> {
  const recovered = await recoverStaleRepairJobs(deps);
  const resumed = await resumeQueuedJobs(deps);
  const cloudTasks = await recoverStaleCloudParseTasks(deps);
  return { recovered, resumed, cloudTasks };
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
