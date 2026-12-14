/**
 * 文件说明：灰度/新发布脚本的自动熔断与回滚守护器。
 *
 * 配合「质量分达标自动推校内灰度」机制，定时巡检客户端上报的
 * script_activation_metrics：一旦发现灰度或近 24 小时新发布版本的失败/隔离/回滚率
 * 超出阈值，立即自动回滚至父版本（无父版本则打开 kill_switch 停用），
 * 并同步写入审计日志、Issue 事件与 SSE 实时告警。
 */

import { query } from "./db.js";
import { publishAdminEvent } from "./eventBus.js";
import { addIssueEvent, setIssueStage } from "./events.js";
import { log } from "./log.js";
import { getRuntimePlatformConfig } from "./runtimeConfig.js";
import { disableScriptRelease, rollbackScriptRelease } from "./scriptReleaseAdminService.js";

export interface ReleaseActivationSnapshot {
  releaseId: string;
  scriptKey: string;
  name: string;
  version: number;
  releaseStage: string;
  parentReleaseId: string;
  issueId: string;
  activated: number;
  trialPassed: number;
  failed: number;
  quarantined: number;
  rolledBack: number;
}

export interface AutoRollbackPolicy {
  enabled: boolean;
  minEvents: number;
  failureRate: number;
}

export interface AutoRollbackDecision {
  shouldRollback: boolean;
  reason: string;
  totalEvents: number;
  badEvents: number;
  badRate: number;
}

/** 纯函数决策：判断单个 release 是否命中自动熔断回滚线。 */
export function evaluateAutoRollback(
  snapshot: ReleaseActivationSnapshot,
  policy: AutoRollbackPolicy
): AutoRollbackDecision {
  const goodEvents = Math.max(0, Number(snapshot.activated || 0)) + Math.max(0, Number(snapshot.trialPassed || 0));
  const badEvents =
    Math.max(0, Number(snapshot.failed || 0)) +
    Math.max(0, Number(snapshot.quarantined || 0)) +
    Math.max(0, Number(snapshot.rolledBack || 0));
  const totalEvents = goodEvents + badEvents;
  const badRate = totalEvents > 0 ? badEvents / totalEvents : 0;

  if (!policy.enabled) {
    return { shouldRollback: false, reason: "disabled", totalEvents, badEvents, badRate };
  }
  const minEvents = Math.max(1, Math.floor(policy.minEvents || 3));
  const threshold = Math.max(0.1, Math.min(1, Number(policy.failureRate || 0.5)));

  if (totalEvents < minEvents) {
    return { shouldRollback: false, reason: "insufficient_events", totalEvents, badEvents, badRate };
  }
  if (badEvents >= minEvents && goodEvents === 0) {
    return {
      shouldRollback: true,
      reason: `连续异常 ${badEvents} 次且无成功激活`,
      totalEvents,
      badEvents,
      badRate
    };
  }
  if (badRate >= threshold) {
    return {
      shouldRollback: true,
      reason: `异常率 ${Math.round(badRate * 100)}%（${badEvents}/${totalEvents}）超过熔断线 ${Math.round(threshold * 100)}%`,
      totalEvents,
      badEvents,
      badRate
    };
  }
  return { shouldRollback: false, reason: "healthy", totalEvents, badEvents, badRate };
}

type QueryLike = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[]; rowCount?: number | null }>;

export interface AutoRollbackDeps {
  query?: QueryLike;
  getRuntimePlatformConfig?: typeof getRuntimePlatformConfig;
  rollbackScriptRelease?: typeof rollbackScriptRelease;
  disableScriptRelease?: typeof disableScriptRelease;
  addIssueEvent?: typeof addIssueEvent;
  setIssueStage?: typeof setIssueStage;
}

/** 扫描所有灰度及近 24 小时新全量的脚本，命中熔断线即自动止损。 */
export async function runAutoRollbackSweep(deps: AutoRollbackDeps = {}): Promise<{ checked: number; rolledBack: number }> {
  const queryFn = (deps.query || query) as QueryLike;
  const getConfigFn = deps.getRuntimePlatformConfig || getRuntimePlatformConfig;
  const rollbackFn = deps.rollbackScriptRelease || rollbackScriptRelease;
  const disableFn = deps.disableScriptRelease || disableScriptRelease;
  const addEventFn = deps.addIssueEvent || addIssueEvent;
  const setStageFn = deps.setIssueStage || setIssueStage;

  const runtime = await getConfigFn();
  const policy: AutoRollbackPolicy = {
    enabled: runtime.autoRollbackEnabled ?? true,
    minEvents: runtime.autoRollbackMinEvents ?? 3,
    failureRate: runtime.autoRollbackFailureRate ?? 0.5
  };
  if (!policy.enabled) return { checked: 0, rolledBack: 0 };

  const rows = await queryFn<Record<string, unknown>>(
    `SELECT r.release_id, r.script_key, r.name, r.version, r.release_stage,
            COALESCE(r.parent_release_id, '') AS parent_release_id,
            COALESCE(r.issue_id, '') AS issue_id,
            COALESCE(SUM(m.event_count) FILTER (WHERE m.event_type = 'activated'), 0)::int AS activated,
            COALESCE(SUM(m.event_count) FILTER (WHERE m.event_type = 'trial_passed'), 0)::int AS trial_passed,
            COALESCE(SUM(m.event_count) FILTER (WHERE m.event_type = 'failed'), 0)::int AS failed,
            COALESCE(SUM(m.event_count) FILTER (WHERE m.event_type = 'quarantined'), 0)::int AS quarantined,
            COALESCE(SUM(m.event_count) FILTER (WHERE m.event_type = 'rolled_back'), 0)::int AS rolled_back
     FROM script_releases r
     JOIN script_activation_metrics m ON m.release_id = r.release_id
     WHERE r.status = 'enabled'
       AND r.kill_switch = false
       AND (
         r.release_stage = 'canary'
         OR (r.release_stage = 'active' AND r.published_at >= now() - interval '24 hours')
       )
     GROUP BY r.release_id, r.script_key, r.name, r.version, r.release_stage, r.parent_release_id, r.issue_id`
  );

  let rolledBack = 0;
  for (const row of rows.rows) {
    const snapshot: ReleaseActivationSnapshot = {
      releaseId: String(row.release_id || ""),
      scriptKey: String(row.script_key || ""),
      name: String(row.name || ""),
      version: Number(row.version || 0),
      releaseStage: String(row.release_stage || ""),
      parentReleaseId: String(row.parent_release_id || ""),
      issueId: String(row.issue_id || ""),
      activated: Number(row.activated || 0),
      trialPassed: Number(row.trial_passed || 0),
      failed: Number(row.failed || 0),
      quarantined: Number(row.quarantined || 0),
      rolledBack: Number(row.rolled_back || 0)
    };

    const decision = evaluateAutoRollback(snapshot, policy);
    if (!decision.shouldRollback) continue;

    try {
      const action = snapshot.parentReleaseId ? "rollback" : "disable";
      if (snapshot.parentReleaseId) {
        await rollbackFn(snapshot.releaseId, "auto-rollback-guard");
      } else {
        await disableFn(snapshot.releaseId, `自动熔断停用：${decision.reason}`, "auto-rollback-guard");
      }
      rolledBack += 1;
      if (snapshot.issueId) {
        const nextStage = action === "rollback" ? "ROLLED_BACK" : "DISABLED";
        await setStageFn(snapshot.issueId, nextStage, `auto ${action}: ${decision.reason}`);
        await addEventFn({
          issueId: snapshot.issueId,
          stage: nextStage,
          level: "error",
          actor: "auto-rollback-guard",
          source: "auto-rollback-guard",
          message: `自动回滚守护触发（${action}）：${decision.reason}`,
          meta: { releaseId: snapshot.releaseId, decision }
        });
      }
      publishAdminEvent("rollback.triggered", {
        releaseId: snapshot.releaseId,
        scriptKey: snapshot.scriptKey,
        name: snapshot.name,
        version: snapshot.version,
        action,
        reason: decision.reason,
        badEvents: decision.badEvents,
        totalEvents: decision.totalEvents
      });
      log.warn("auto rollback guard triggered", {
        releaseId: snapshot.releaseId,
        action,
        reason: decision.reason
      });
    } catch (error) {
      log.error("auto rollback guard execution failed", {
        releaseId: snapshot.releaseId,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  return { checked: rows.rows.length, rolledBack };
}
