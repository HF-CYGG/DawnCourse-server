/**
 * 文件说明：修复作业与云端解析任务的孤儿回收。
 *
 * 修复作业是 fire-and-forget 的：进程重启、容器被杀、未捕获异常都会让 repair_jobs
 * 永久停留在 running。叠加「同一 issue 至多一个在跑作业」的部分唯一索引之后，
 * 一条僵尸记录会让该 issue 从此再也无法启动修复——所以回收不是锦上添花，是必需品。
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  recoverStaleCloudParseTasks,
  recoverStaleRepairJobs,
  resumeQueuedJobs,
  sweep
} from "../dist/repairScheduler.js";

function makeQuery(handlers) {
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    for (const [marker, result] of handlers) {
      if (sql.includes(marker)) return result;
    }
    return { rows: [], rowCount: 0 };
  };
  return { query, calls };
}

test("心跳超时的 running 作业被标记失败并写入时间线", async () => {
  const events = [];
  const stages = [];
  const { query, calls } = makeQuery([
    ["UPDATE repair_jobs", { rows: [{ job_id: "job-1", issue_id: "issue-1", current_stage: "PATCH_GENERATED" }], rowCount: 1 }]
  ]);

  const recovered = await recoverStaleRepairJobs({
    query,
    addIssueEvent: async (event) => events.push(event),
    setIssueStage: async (issueId, stage, result, error) => stages.push({ issueId, stage, result, error })
  });

  assert.equal(recovered, 1);

  // 回收 SQL 必须只命中 running 且心跳过期的作业
  const recoverSql = calls[0].sql;
  assert.match(recoverSql, /status = 'running'/);
  assert.match(recoverSql, /heartbeat_at/);
  assert.match(recoverSql, /error_type = 'orphaned'/);

  // 时间线要能解释「作业为什么没了」，且阶段保留作业当时所处的真实阶段
  assert.equal(events.length, 1);
  assert.equal(events[0].issueId, "issue-1");
  assert.equal(events[0].stage, "PATCH_GENERATED");
  assert.equal(events[0].level, "error");
  assert.deepEqual(stages, [
    { issueId: "issue-1", stage: "PATCH_GENERATED", result: "repair failed", error: "orphaned_job_recovered" }
  ]);

  // 遗留任务不是这个 issue 的锅，只给短退避，且不能覆盖已转人工的状态
  const backoffCall = calls.find((call) => call.sql.includes("UPDATE repair_issues"));
  assert.ok(backoffCall, "expected a backoff update for the affected issue");
  assert.match(backoffCall.sql, /auto_repair_state <> 'needs_human'/);
});

test("没有僵尸作业时不产生任何副作用", async () => {
  const events = [];
  const { query } = makeQuery([]);
  const recovered = await recoverStaleRepairJobs({
    query,
    addIssueEvent: async (event) => events.push(event),
    setIssueStage: async () => {}
  });
  assert.equal(recovered, 0);
  assert.equal(events.length, 0);
});

test("排队作业按创建顺序出队，闸门满了就停在原地", async () => {
  const { query } = makeQuery([
    [
      "FROM repair_jobs",
      {
        rows: [
          { job_id: "job-1", issue_id: "issue-1", actor: "collector", bypass_min_queue: false },
          { job_id: "job-2", issue_id: "issue-2", actor: "admin", bypass_min_queue: true },
          { job_id: "job-3", issue_id: "issue-3", actor: "collector", bypass_min_queue: false }
        ],
        rowCount: 3
      }
    ]
  ]);

  const started = [];
  // 模拟并发闸门只剩两个名额
  const resumed = await resumeQueuedJobs({
    query,
    resumeQueuedRepairJob: async (issueId, jobId, actor, bypass) => {
      if (started.length >= 2) return false;
      started.push({ issueId, jobId, actor, bypass });
      return true;
    }
  });

  assert.equal(resumed, 2);
  assert.deepEqual(
    started.map((item) => item.jobId),
    ["job-1", "job-2"]
  );
  assert.equal(started[1].bypass, true);
});

test("重启后失联的云端解析任务被判失败，不再永远停在 processing", async () => {
  // runCloudParseTask 在内存 Map 里查不到任务就直接 return，
  // 因此已持久化的 processing 任务在进程重启后不会被继续执行。
  const { query, calls } = makeQuery([["UPDATE cloud_parse_tasks", { rows: [], rowCount: 4 }]]);
  const recovered = await recoverStaleCloudParseTasks({ query });
  assert.equal(recovered, 4);
  assert.match(calls[0].sql, /status IN \('pending', 'processing'\)/);
  assert.match(calls[0].sql, /updated_at </);
});

test("sweep 汇总三类回收结果", async () => {
  const { query } = makeQuery([
    ["UPDATE repair_jobs", { rows: [], rowCount: 0 }],
    ["FROM repair_jobs", { rows: [], rowCount: 0 }],
    ["UPDATE cloud_parse_tasks", { rows: [], rowCount: 2 }]
  ]);
  const result = await sweep({ query, addIssueEvent: async () => {}, setIssueStage: async () => {} });
  assert.deepEqual(result, { recovered: 0, resumed: 0, cloudTasks: 2 });
});
