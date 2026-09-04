import { config } from "./config.js";
import { getRuntimePlatformConfig } from "./runtimeConfig.js";
import { RunnerRequest, RunnerResponse } from "./types.js";

/**
 * 沙箱调用客户端。
 *
 * 重要约定：本文件产出的错误码必须与「脚本自身失败」的错误码区分开。
 * 修复流程的基线判据是「所有样本都失败 == 故障复现成功」，如果 runner 宕机、
 * 超时或返回非法响应被混同为脚本失败，runner 一挂就会让每个 issue 都误判为
 * 复现成功并继续调用大模型。repair.ts 的 isInfrastructureFailure 依赖这里的编码。
 */
const RUNNER_MAX_ATTEMPTS = 2;

export async function runScript(request: RunnerRequest): Promise<RunnerResponse> {
  const runtime = await getRuntimePlatformConfig();
  const url = `${runtime.runnerUrl.replace(/\/$/, "")}/run`;
  const budgetMs = Math.max(request.timeoutMs || runtime.runnerTimeoutMs, 1000) + 2000;

  let last: RunnerResponse | null = null;
  for (let attempt = 1; attempt <= RUNNER_MAX_ATTEMPTS; attempt += 1) {
    const result = await callRunner(url, request, budgetMs);
    if (!result.retryable) return result.response;
    last = result.response;
    if (attempt < RUNNER_MAX_ATTEMPTS) {
      // 沙箱并发超限（503）与瞬时不可达值得退避后再试一次
      await sleep(300 * attempt);
    }
  }
  return last as RunnerResponse;
}

async function callRunner(
  url: string,
  request: RunnerRequest,
  budgetMs: number
): Promise<{ response: RunnerResponse; retryable: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(config.runnerToken ? { "X-Runner-Token": config.runnerToken } : {})
      },
      body: JSON.stringify({ memoryLimitMb: config.runnerMemoryLimitMb, ...request }),
      signal: controller.signal
    });
    const text = await response.text();
    if (!response.ok) {
      return {
        response: infrastructureFailure(`http_${response.status}`, safeMessage(text) || "runner request failed"),
        // 503 = 沙箱并发已满，稍后重试有意义；其余状态码重试没有价值
        retryable: response.status === 503
      };
    }
    try {
      return { response: JSON.parse(text || "{}") as RunnerResponse, retryable: false };
    } catch {
      return { response: infrastructureFailure("runner_bad_response", safeMessage(text) || "runner returned malformed json"), retryable: false };
    }
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return {
      response: aborted
        ? infrastructureFailure("runner_request_timeout", "runner did not respond within the request budget", "timeout")
        : infrastructureFailure("runner_unreachable", error instanceof Error ? error.message : String(error)),
      retryable: !aborted
    };
  } finally {
    clearTimeout(timer);
  }
}

function infrastructureFailure(errorCode: string, errorMessage: string, status: RunnerResponse["status"] = "failed"): RunnerResponse {
  return {
    ok: false,
    status,
    durationMs: 0,
    schemaValid: false,
    resultCount: 0,
    errorCode,
    errorMessage
  };
}

function safeMessage(text: string): string {
  if (!text) return "";
  try {
    const json = JSON.parse(text) as { errorMessage?: unknown; msg?: unknown };
    const message = json?.errorMessage ?? json?.msg;
    return message ? String(message).slice(0, 500) : text.slice(0, 500);
  } catch {
    return text.slice(0, 500);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
