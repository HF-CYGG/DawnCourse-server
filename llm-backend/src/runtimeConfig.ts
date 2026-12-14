import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { query } from "./db.js";
import { log } from "./log.js";

export interface ModelRuntimeConfig {
  provider: string;
  model: string;
  apiKey: string;
  baseUrl: string;
  apiStyle: string;
  extraBody: string;
  timeoutMs: number;
}

export interface PlatformRuntimeConfig {
  publicBaseUrl: string;
  runnerUrl: string;
  minQueueSize: number;
  /** 单条上报后的短防抖窗口（毫秒，0 表示立即触发） */
  repairDebounceMs?: number;
  /** 质量分达标时自动推校内灰度 */
  autoCanaryEnabled?: boolean;
  /** 自动推校内灰度的最低质量分（0-100） */
  autoCanaryMinScore?: number;
  /** 自动校内灰度比例（1-100，起步阶段默认 100 便于立即推送测试） */
  autoCanaryRolloutPercent?: number;
  /** 单样本修复是否强制锁定校级作用域 */
  singleSampleForceSchoolScope?: boolean;
  /** 单校每日自动修复上限（0 表示不限） */
  maxDailyAutoRepairsPerSchool?: number;
  /** 是否开启自动回滚守护 */
  autoRollbackEnabled?: boolean;
  /** 自动回滚最小事件数 */
  autoRollbackMinEvents?: number;
  /** 自动回滚异常率阈值（0.1-1.0） */
  autoRollbackFailureRate?: number;
  runnerTimeoutMs: number;
  /** 单个修复作业内「生成候选 → 沙箱验证」最多迭代多少轮 */
  maxRepairRounds: number;
  /** 同一 issue 允许的自动修复失败次数，超过后转人工 */
  maxRepairAttempts: number;
  /** 同时运行的修复作业上限，避免多 issue 一起打爆模型与沙箱 */
  maxConcurrentRepairJobs: number;
  /** 单次修复作业的总时长上限 */
  repairTimeoutMs: number;
  /** 每日模型预算（估算成本），0 表示不限 */
  dailyLlmBudget: number;
}

interface SigningKeyPair {
  privateKey: string;
  publicKey: string;
  generated: boolean;
  privateKeyPath: string;
  publicKeyPath: string;
}

let cachedSigningKeyPair: SigningKeyPair | null = null;

export function ensureSigningKeyPair(): SigningKeyPair {
  if (cachedSigningKeyPair) return cachedSigningKeyPair;
  const keyDir = path.join(config.scriptOutputDir, "keys");
  const privateKeyPath = path.join(keyDir, "script_sign_private.pem");
  const publicKeyPath = path.join(keyDir, "script_sign_public.pem");
  fs.mkdirSync(keyDir, { recursive: true });

  const envPrivateKey = (config.signPrivateKey || "").replace(/\\n/g, "\n").trim();
  const envPublicKey = (config.verifyPublicKey || "").replace(/\\n/g, "\n").trim();
  if (envPrivateKey) {
    const publicKey = envPublicKey || crypto.createPublicKey(envPrivateKey).export({ type: "spki", format: "pem" }).toString();
    cachedSigningKeyPair = { privateKey: envPrivateKey, publicKey, generated: false, privateKeyPath: "env:SCRIPT_SIGN_PRIVATE_KEY", publicKeyPath: "env:SCRIPT_VERIFY_PUBLIC_KEY" };
    return cachedSigningKeyPair;
  }

  if (fs.existsSync(privateKeyPath) && fs.existsSync(publicKeyPath)) {
    cachedSigningKeyPair = {
      privateKey: fs.readFileSync(privateKeyPath, "utf8"),
      publicKey: fs.readFileSync(publicKeyPath, "utf8"),
      generated: false,
      privateKeyPath,
      publicKeyPath
    };
    return cachedSigningKeyPair;
  }

  const pair = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  fs.writeFileSync(privateKeyPath, pair.privateKey, { mode: 0o600 });
  fs.writeFileSync(publicKeyPath, pair.publicKey, { mode: 0o644 });
  cachedSigningKeyPair = {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    generated: true,
    privateKeyPath,
    publicKeyPath
  };
  log.info("generated script signing key pair", { publicKeyPath });
  return cachedSigningKeyPair;
}

export function getSigningStatus(): Record<string, unknown> {
  const pair = ensureSigningKeyPair();
  return {
    configured: true,
    generated: pair.generated,
    privateKeyPath: pair.privateKeyPath.startsWith("env:") ? pair.privateKeyPath : pair.privateKeyPath,
    publicKeyPath: pair.publicKeyPath,
    publicKey: pair.publicKey
  };
}

/**
 * `model_config` 的进程内短 TTL 缓存。
 *
 * 此前 getRuntimeModelConfig / getRuntimePlatformConfig 每次调用都查一次库，
 * 而 runnerClient 在每个样本执行前都会读一次平台配置——一个 10 样本的修复作业
 * 会平白多出十几次查询。管理端写配置时调用 invalidateRuntimeConfigCache 立即失效。
 */
const RUNTIME_CONFIG_CACHE_TTL_MS = 5000;
let cachedModelConfig: { value: Record<string, unknown>; expiresAt: number } | null = null;

export function invalidateRuntimeConfigCache(): void {
  cachedModelConfig = null;
}

async function loadModelConfigValue(): Promise<Record<string, unknown>> {
  const now = Date.now();
  if (cachedModelConfig && cachedModelConfig.expiresAt > now) return cachedModelConfig.value;
  const stored = await query<{ value_json: Record<string, unknown> }>("SELECT value_json FROM system_config WHERE key = 'model_config'");
  const value = stored.rows[0]?.value_json || {};
  cachedModelConfig = { value, expiresAt: now + RUNTIME_CONFIG_CACHE_TTL_MS };
  return value;
}

export async function getRuntimeModelConfig(target: "summary" | "script"): Promise<ModelRuntimeConfig> {
  const value = await loadModelConfigValue();
  const envCfg = target === "summary" ? config.llmSummary : config.llmScript;
  const prefix = target === "summary" ? "summary" : "script";
  return {
    provider: asString(value[`${prefix}ProviderRaw`], envCfg.provider),
    model: asString(value[`${prefix}ModelRaw`], envCfg.model),
    apiKey: asString(value[`${prefix}ApiKey`], envCfg.apiKey),
    baseUrl: asString(value[`${prefix}BaseUrl`], envCfg.baseUrl),
    apiStyle: asString(value[`${prefix}ApiStyleRaw`], "auto"),
    extraBody: asString(value[`${prefix}RequestExtraJson`], ""),
    timeoutMs: asNumber(value[`${prefix}TimeoutMs`], envCfg.timeoutMs)
  };
}

export async function getAdminConfigPayload(): Promise<Record<string, unknown>> {
  const value = await loadModelConfigValue();
  const summary = await getRuntimeModelConfig("summary");
  const script = await getRuntimeModelConfig("script");
  return {
    summaryProviderRaw: value.summaryProviderRaw || summary.provider,
    summaryModelRaw: value.summaryModelRaw || summary.model,
    summaryApiKey: value.summaryApiKey || summary.apiKey,
    summaryBaseUrl: value.summaryBaseUrl || summary.baseUrl,
    summaryApiStyleRaw: value.summaryApiStyleRaw || summary.apiStyle,
    summaryRequestExtraJson: value.summaryRequestExtraJson || summary.extraBody,
    summaryTimeoutMs: value.summaryTimeoutMs || summary.timeoutMs,
    patchGuidanceTimeoutMs: value.patchGuidanceTimeoutMs || summary.timeoutMs,
    scriptProviderRaw: value.scriptProviderRaw || script.provider,
    scriptModelRaw: value.scriptModelRaw || script.model,
    scriptApiKey: value.scriptApiKey || script.apiKey,
    scriptBaseUrl: value.scriptBaseUrl || script.baseUrl,
    scriptApiStyleRaw: value.scriptApiStyleRaw || script.apiStyle,
    scriptRequestExtraJson: value.scriptRequestExtraJson || script.extraBody,
    scriptTimeoutMs: value.scriptTimeoutMs || script.timeoutMs,
    modelAliasJson: value.modelAliasJson || "",
    usageEnabled: Boolean(value.usageEnabled),
    summaryUsageUrl: value.summaryUsageUrl || "",
    summaryCostUrl: value.summaryCostUrl || "",
    scriptUsageUrl: value.scriptUsageUrl || "",
    scriptCostUrl: value.scriptCostUrl || "",
    publicBaseUrl: value.publicBaseUrl || config.publicBaseUrl || "",
    runnerUrl: value.runnerUrl || config.runnerUrl,
    minQueueSize: asNumber(value.minQueueSize, config.minQueueSize),
    repairDebounceMs: asNumberOrZero(value.repairDebounceMs, config.repairDebounceMs),
    autoCanaryEnabled: asBoolean(value.autoCanaryEnabled, config.autoCanaryEnabled),
    autoCanaryMinScore: asNumber(value.autoCanaryMinScore, config.autoCanaryMinScore),
    autoCanaryRolloutPercent: Math.max(1, Math.min(100, asNumber(value.autoCanaryRolloutPercent, config.autoCanaryRolloutPercent))),
    singleSampleForceSchoolScope: asBoolean(value.singleSampleForceSchoolScope, config.singleSampleForceSchoolScope),
    maxDailyAutoRepairsPerSchool: asNumberOrZero(value.maxDailyAutoRepairsPerSchool, config.maxDailyAutoRepairsPerSchool),
    autoRollbackEnabled: asBoolean(value.autoRollbackEnabled, config.autoRollbackEnabled),
    autoRollbackMinEvents: asNumber(value.autoRollbackMinEvents, config.autoRollbackMinEvents),
    autoRollbackFailureRate: asRate(value.autoRollbackFailureRate, config.autoRollbackFailureRate),
    runnerTimeoutMs: asNumber(value.runnerTimeoutMs, config.runnerTimeoutMs),
    maxRepairRounds: asNumber(value.maxRepairRounds, config.maxRepairRounds),
    maxRepairAttempts: asNumber(value.maxRepairAttempts, config.maxRepairAttempts),
    maxConcurrentRepairJobs: asNumber(value.maxConcurrentRepairJobs, config.maxConcurrentRepairJobs),
    repairTimeoutMs: asNumber(value.repairTimeoutMs, config.repairTimeoutMs),
    dailyLlmBudget: asNumberOrZero(value.dailyLlmBudget, config.dailyLlmBudget),
    signing: getSigningStatus(),
    runtime: {
      databaseConfigured: Boolean(config.databaseUrl),
      redisConfigured: Boolean(config.redisUrl),
      runnerUrl: value.runnerUrl || config.runnerUrl,
      scriptOutputDir: config.scriptOutputDir,
      publicBaseUrl: value.publicBaseUrl || config.publicBaseUrl || "auto"
    }
  };
}

export async function getRuntimePlatformConfig(): Promise<PlatformRuntimeConfig> {
  const value = await loadModelConfigValue();
  return {
    publicBaseUrl: asString(value.publicBaseUrl, config.publicBaseUrl),
    runnerUrl: asString(value.runnerUrl, config.runnerUrl),
    minQueueSize: asNumber(value.minQueueSize, config.minQueueSize),
    repairDebounceMs: asNumberOrZero(value.repairDebounceMs, config.repairDebounceMs),
    autoCanaryEnabled: asBoolean(value.autoCanaryEnabled, config.autoCanaryEnabled),
    autoCanaryMinScore: Math.max(1, Math.min(100, asNumber(value.autoCanaryMinScore, config.autoCanaryMinScore))),
    autoCanaryRolloutPercent: Math.max(1, Math.min(100, asNumber(value.autoCanaryRolloutPercent, config.autoCanaryRolloutPercent))),
    singleSampleForceSchoolScope: asBoolean(value.singleSampleForceSchoolScope, config.singleSampleForceSchoolScope),
    maxDailyAutoRepairsPerSchool: asNumberOrZero(value.maxDailyAutoRepairsPerSchool, config.maxDailyAutoRepairsPerSchool),
    autoRollbackEnabled: asBoolean(value.autoRollbackEnabled, config.autoRollbackEnabled),
    autoRollbackMinEvents: asNumber(value.autoRollbackMinEvents, config.autoRollbackMinEvents),
    autoRollbackFailureRate: asRate(value.autoRollbackFailureRate, config.autoRollbackFailureRate),
    runnerTimeoutMs: asNumber(value.runnerTimeoutMs, config.runnerTimeoutMs),
    maxRepairRounds: asNumber(value.maxRepairRounds, config.maxRepairRounds),
    maxRepairAttempts: asNumber(value.maxRepairAttempts, config.maxRepairAttempts),
    maxConcurrentRepairJobs: asNumber(value.maxConcurrentRepairJobs, config.maxConcurrentRepairJobs),
    repairTimeoutMs: asNumber(value.repairTimeoutMs, config.repairTimeoutMs),
    dailyLlmBudget: asNumberOrZero(value.dailyLlmBudget, config.dailyLlmBudget)
  };
}

export async function getManifestPublicBaseUrl(host?: string): Promise<string> {
  const runtime = await getRuntimePlatformConfig();
  return (runtime.publicBaseUrl || (host ? `http://${host}` : "")).replace(/\/$/, "");
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

/** 与 asNumber 的区别：允许显式配置为 0（预算与防抖类配置用 0 表示关闭/不限）。 */
function asNumberOrZero(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === "") return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "off"].includes(normalized)) return false;
  }
  return fallback;
}

function asRate(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0.05 && number <= 1 ? number : fallback;
}
