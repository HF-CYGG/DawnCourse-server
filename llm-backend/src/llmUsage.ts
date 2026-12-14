/**
 * 文件说明：LLM 调用的用量、成本记账与每日预算闸门。
 *
 * docker-compose 一直配着 LLM_SUMMARY_COST_PER_CALL / LLM_SCRIPT_COST_PER_CALL，
 * 但代码从未读取，token 与花费完全不可见——也就无从判断一次自动修复到底值不值。
 * 这里把「每次调用记一笔 + 按天汇总 + 超预算拒绝自动触发」补齐。
 */

import { config } from "./config.js";
import { query } from "./db.js";
import { log } from "./log.js";

export type LlmTarget = "summary" | "script";

export interface LlmUsageRecord {
  issueId?: string;
  jobId?: string;
  round?: number;
  target: LlmTarget;
  provider: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  ok: boolean;
  errorCode?: string;
}

/**
 * 估算单次调用成本。
 *
 * 供应商回传的 usage 字段口径不一，这里采用「按次计价」这一最保守也最容易配置的模型：
 * 管理员按自己实际的模型单价折算成每次调用的平均成本填进环境变量即可。
 */
export function estimateCallCost(target: LlmTarget): number {
  const perCall = target === "summary" ? config.llmSummaryCostPerCall : config.llmScriptCostPerCall;
  return Number.isFinite(perCall) && perCall > 0 ? perCall : 0;
}

export async function recordLlmUsage(record: LlmUsageRecord): Promise<void> {
  const promptTokens = safeCount(record.promptTokens);
  const completionTokens = safeCount(record.completionTokens);
  try {
    await query(
      `INSERT INTO llm_usage_logs(issue_id, job_id, round, target, provider, model, prompt_tokens, completion_tokens,
         total_tokens, estimated_cost, latency_ms, ok, error_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        record.issueId || null,
        record.jobId || null,
        Math.max(0, Math.floor(record.round || 0)),
        record.target,
        record.provider || "",
        record.model || "",
        promptTokens,
        completionTokens,
        promptTokens + completionTokens,
        estimateCallCost(record.target),
        Math.max(0, Math.floor(record.latencyMs || 0)),
        record.ok === true,
        record.errorCode || null
      ]
    );
  } catch (error) {
    // 记账失败绝不能中断修复流程本身。
    log.warn("failed to record llm usage", { target: record.target, error: error instanceof Error ? error.message : String(error) });
  }
}

export interface DailyUsageSummary {
  calls: number;
  totalTokens: number;
  estimatedCost: number;
}

export async function getTodayUsage(): Promise<DailyUsageSummary> {
  const result = await query<{ calls: string; total_tokens: string; estimated_cost: string }>(
    `SELECT COUNT(*) AS calls,
            COALESCE(SUM(total_tokens), 0) AS total_tokens,
            COALESCE(SUM(estimated_cost), 0) AS estimated_cost
     FROM llm_usage_logs
     WHERE created_at >= date_trunc('day', now())`
  );
  const row = result.rows[0];
  return {
    calls: Number(row?.calls || 0),
    totalTokens: Number(row?.total_tokens || 0),
    estimatedCost: Number(row?.estimated_cost || 0)
  };
}

/**
 * 每日预算闸门。
 *
 * budget <= 0 表示不限。返回 blocked 时调用方应拒绝「自动触发」的修复，
 * 但管理端的强制修复仍可显式绕过——预算是防跑飞的护栏，不是硬锁。
 */
export async function checkDailyBudget(budget: number): Promise<{ blocked: boolean; usage: DailyUsageSummary; budget: number }> {
  const usage = await getTodayUsage();
  if (!Number.isFinite(budget) || budget <= 0) return { blocked: false, usage, budget: 0 };
  return { blocked: usage.estimatedCost >= budget, usage, budget };
}

function safeCount(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}
