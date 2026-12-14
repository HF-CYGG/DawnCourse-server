/**
 * 文件说明：自动修复准入与退避策略的回归测试。
 *
 * 触发是事件驱动的：只要授权样本数达到阈值，之后**每一条**新的失败上报都会再拉起一次
 * 完整修复作业。在补上这套准入判断之前，一个修不好的 issue 会随着上报量无限次调用大模型——
 * 既没有冷却，也没有次数上限，也不会因为「已经有候选在等人审」而停下来。
 */

import assert from "node:assert/strict";
import test from "node:test";
import {
  computeBackoffMs,
  getAutoRepairBlockedReason,
  resolveFailureDisposition,
  resolveRepairAdmission
} from "../dist/repair.js";

const baseIssue = {
  repair_domain: "PARSER_FAILURE",
  target_type: "parser",
  repair_attempt_count: 0,
  next_repair_at: null,
  auto_repair_state: "enabled"
};

function admit(overrides = {}) {
  return resolveRepairAdmission({
    issue: { ...baseIssue, ...(overrides.issue || {}) },
    hasPendingRelease: overrides.hasPendingRelease ?? false,
    maxRepairAttempts: overrides.maxRepairAttempts ?? 5,
    budgetBlocked: overrides.budgetBlocked ?? false,
    bypassThrottle: overrides.bypassThrottle ?? false,
    now: overrides.now ?? Date.parse("2026-09-04T00:00:00Z")
  });
}

test("常规可修复问题放行", () => {
  assert.deepEqual(admit(), { allowed: true });
});

test("已有待审候选时不再重复触发", () => {
  // 否则每来一条上报就再生成一个内容相近的 pending release，堆满发布队列。
  assert.deepEqual(admit({ hasPendingRelease: true }), {
    allowed: false,
    reason: "pending_release_awaiting_review"
  });
});

test("退避窗口内不触发", () => {
  const now = Date.parse("2026-09-04T00:00:00Z");
  assert.deepEqual(
    admit({ issue: { next_repair_at: new Date(now + 60_000).toISOString(), auto_repair_state: "backoff" }, now }),
    { allowed: false, reason: "repair_backoff_window" }
  );
  // 窗口过去之后自动恢复
  assert.deepEqual(
    admit({ issue: { next_repair_at: new Date(now - 1).toISOString(), auto_repair_state: "backoff" }, now }),
    { allowed: true }
  );
});

test("达到最大尝试次数后转人工，不再自动触发", () => {
  assert.deepEqual(admit({ issue: { repair_attempt_count: 5 }, maxRepairAttempts: 5 }), {
    allowed: false,
    reason: "max_repair_attempts_reached"
  });
  assert.deepEqual(admit({ issue: { auto_repair_state: "needs_human" } }), {
    allowed: false,
    reason: "needs_human_review"
  });
});

test("超出每日模型预算时拒绝自动触发", () => {
  assert.deepEqual(admit({ budgetBlocked: true }), { allowed: false, reason: "daily_llm_budget_exhausted" });
});

test("管理端强制修复可绕过限流，但绕不过分类准入", () => {
  assert.deepEqual(
    admit({
      bypassThrottle: true,
      hasPendingRelease: true,
      budgetBlocked: true,
      issue: { auto_repair_state: "needs_human", repair_attempt_count: 99 }
    }),
    { allowed: true }
  );

  // 分类上就不该进入脚本修复的问题，强制修复同样拦住
  assert.deepEqual(admit({ bypassThrottle: true, issue: { target_type: "none", repair_domain: "NON_TIMETABLE_PAGE" } }), {
    allowed: false,
    reason: "failure type is not script-repairable"
  });
});

test("云端兜底解析失败与分类器口径一致地被拦住", () => {
  // classifier 把 CLOUD_PARSE_FAILURE 标为 shouldAutoRepair=false，
  // 但旧的 getAutoRepairBlockedReason 只拦 target_type=none 与登录/非课表页，
  // 于是管理端「重试 / 立即修复」能把一个没有对应脚本可修的问题推进修复链路。
  assert.equal(
    getAutoRepairBlockedReason({ repair_domain: "CLOUD_PARSE_FAILURE", target_type: "cloud_parse" }),
    "failure type is not script-repairable"
  );
  assert.equal(getAutoRepairBlockedReason(null), "issue not found");
  assert.equal(getAutoRepairBlockedReason({ repair_domain: "PARSER_FAILURE", target_type: "parser" }), "");
});

test("退避阶梯随失败次数递增，基础设施故障用更短的窗口", () => {
  assert.equal(computeBackoffMs(1), 10 * 60_000);
  assert.equal(computeBackoffMs(2), 60 * 60_000);
  assert.equal(computeBackoffMs(3), 6 * 60 * 60_000);
  assert.equal(computeBackoffMs(4), 24 * 60 * 60_000);
  // 超出阶梯长度时保持在最长窗口
  assert.equal(computeBackoffMs(99), 24 * 60 * 60_000);

  // runner 宕机通常几分钟内自愈，不该让 issue 等上几小时
  assert.equal(computeBackoffMs(1, true), 60_000);
  assert.equal(computeBackoffMs(99, true), 900_000);
});

test("失败处置按原因分流，而不是简单二分成「重试 / 转人工」", () => {
  // 分类上就不该修、模型没配置：不改配置永远失败，直接转人工
  assert.equal(resolveFailureDisposition("not_repairable", false), "human");
  assert.equal(resolveFailureDisposition("config", false), "human");

  // runner 宕机 / 作业超时：不是这个问题的锅，用很短的退避等基础设施自愈
  assert.equal(resolveFailureDisposition("infrastructure", true), "infra_backoff");
  assert.equal(resolveFailureDisposition("timeout", true), "infra_backoff");

  // 缺样本、基线未复现：同样不是候选脚本的问题，等新的上报进来再试，
  // 不能因此永久转人工，也不该消耗该 issue 的自动修复次数配额
  assert.equal(resolveFailureDisposition("missing_input", false), "wait");
  assert.equal(resolveFailureDisposition("not_reproduced", false), "wait");

  // 候选确实没修好 / 回归挂了：才算一次真正的自动修复尝试
  assert.equal(resolveFailureDisposition("candidate_rejected", true), "retry");
  assert.equal(resolveFailureDisposition("regression", true), "retry");
});
