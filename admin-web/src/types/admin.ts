/**
 * 文件说明：运维控制台前后端通信核心 TypeScript 类型定义。
 */

export type AdminViewKey =
  | "dashboard"
  | "repair"
  | "releases"
  | "app_releases"
  | "sandbox"
  | "schools"
  | "golden"
  | "config"
  | "logs";

export type AdminRole = "admin" | "operator" | "viewer";

export interface AdminSession {
  token: string;
  username: string;
  role: AdminRole;
}

export interface AdminDashboardData {
  serverStartedAt: number;
  latestMetricsAt: number;
  repairIssueCount: number;
  summary: {
    totalSessions: number;
    successSessions: number;
    failureSessions: number;
    successRate: number;
    openIssues: number;
    needsHumanIssues: number;
    debouncingIssues: number;
    backoffIssues: number;
    pendingReleases: number;
    canaryReleases: number;
    activeReleases: number;
    autoPublishedReleases: number;
    goldenSampleCount: number;
    runningJobs: number;
    rollbackCount24h: number;
    todayLlmCalls: number;
    todayLlmTokens: number;
    todayLlmCost: number;
    dailyLlmBudget: number;
    minQueueSize: number;
  };
  trend7d: Array<{
    date: string;
    total: number;
    success: number;
    failure: number;
    successRate: number;
  }>;
  activationSummary: {
    verified: number;
    trialPassed: number;
    activated: number;
    failed: number;
    quarantined: number;
    rolledBack: number;
  };
  schools: Record<
    string,
    {
      schoolId: string;
      schoolName: string;
      schoolSystemType: string;
      totalSessions: number;
      successCount: number;
      failureCount: number;
      successRate: number;
      updatedAt: number;
    }
  >;
  failures: Array<{
    sessionId: string;
    issueId: string;
    schoolId: string;
    schoolName: string;
    schoolSystemType: string;
    scriptName: string;
    failureType: string;
    repairDomain: string;
    reason: string;
    ts: number;
  }>;
  scriptPulls: Array<{
    scriptName: string;
    category: string;
    totalPulls: number;
    cloudPulls: number;
    localPulls: number;
    uniqueTasks: number;
    cloudRatio: number;
    updatedAt: number;
  }>;
  scriptSessionFeedback: {
    totals: { successCount: number; failureCount: number; totalCount: number; successRate: number };
    bySystem: Record<string, { successCount: number; failureCount: number; totalCount: number; successRate: number }>;
    byFailureType: Record<string, number>;
    byScript: Record<string, { successCount: number; failureCount: number; totalCount: number; successRate: number; updatedAt: number }>;
  };
}

export interface ComponentHealthData {
  uptimeMs: number;
  startedAt: number;
  postgres: { ok: boolean; latencyMs: number };
  runner: { ok: boolean; latencyMs: number; url: string; error: string };
  signing: { ok: boolean; generated: boolean };
  models: {
    summaryConfigured: boolean;
    summaryModel: string;
    scriptConfigured: boolean;
    scriptModel: string;
  };
}

export interface RepairIssueItem {
  issueId: string;
  schoolId: string;
  schoolName: string;
  schoolSystemType: string;
  sourceUrlHost: string;
  repairDomain: string;
  targetType: string;
  scriptRepairWorkflow: string;
  scriptRepairWorkflowLabel: string;
  scriptRepairWorkflowDescription: string;
  affectedScriptId: string;
  affectedVersion: number;
  failureType: string;
  status: string;
  currentStage: string;
  autoRepairBlockedReason: string;
  autoRepairState: "enabled" | "debouncing" | "backoff" | "needs_human";
  repairAttemptCount: number;
  nextRepairAt: string | null;
  sampleCount: number;
  userCount: number;
  lastErrorMessage: string;
  lastResult: string;
  lastSeenAt: number;
  lastStepAt: number;
  updatedAt: number;
  lastParserName: string;
}

export interface RepairIssueEventItem {
  stepId: number;
  ts: number;
  stage: string;
  level: string;
  message: string;
  actor: string;
  source: string;
  durationMs: number;
  meta: Record<string, unknown>;
}

export interface ScriptReleaseItem {
  releaseId: string;
  scriptId: string;
  scriptKey: string;
  targetType: string;
  category: string;
  scriptRepairWorkflowLabel: string;
  name: string;
  scriptName: string;
  version: number;
  parentReleaseId: string;
  parentVersion: number;
  releaseStage: "pending" | "canary" | "active" | "rolled_back" | "disabled";
  channel: string;
  status: string;
  rolloutPercent: number;
  killSwitch: boolean;
  scopeKind: "global" | "system" | "school";
  scopeId: string;
  schoolSystemType: string;
  validationStatus: "passed" | "failed" | "no_baseline" | string;
  validationReport: Record<string, unknown>;
  qualityScore: number;
  autoPublished: boolean;
  lastVerifiedAt: number;
  sha256: string;
  signatureReady: boolean;
  issueId: string;
  updatedAt: string | number;
  appliedBy: string;
  publishable: boolean;
  requiresBaselineAck: boolean;
  rollbackAvailable: boolean;
  rollbackTargetVersion: number;
  activation: {
    verified: number;
    trialPassed: number;
    activated: number;
    failed: number;
    quarantined: number;
    rolledBack: number;
  };
}

export interface SchoolGovernanceItem {
  schoolId: string;
  schoolName: string;
  schoolSystemType: string;
  sourceHosts: string[];
  status: string;
  healthBadge: "verified" | "canary" | "experimental" | "system_covered" | "stale" | "unmatched";
  lastVerifiedAt: number;
  sampleCount: number;
  openIssueCount: number;
  createdFromIssueId: string;
  updatedAt: number;
  genericRelease: { releaseId: string; name: string; version: number } | null;
  schoolRelease: {
    releaseId: string;
    name: string;
    version: number;
    stage: string;
    validationStatus: string;
    qualityScore: number;
  } | null;
  binding: {
    bindingId: string;
    scriptId: string;
    releaseId: string;
    selectionPolicy: string;
    priority: number;
  } | null;
}

export interface GoldenSampleItem {
  goldenId: string;
  scriptId: string;
  category: string;
  name: string;
  targetType: string;
  schoolId: string;
  schoolSystemType: string;
  contentSha256: string;
  minResultCount: number;
  sourceIssueId: string;
  sourceReleaseId: string;
  enabled: boolean;
  createdBy: string;
  createdAt: number;
  contentLength: number;
  preview: string;
}

export interface AdminConfigPayload {
  summaryProviderRaw: string;
  summaryModelRaw: string;
  summaryApiKey: string;
  summaryBaseUrl: string;
  summaryApiStyleRaw: string;
  summaryRequestExtraJson: string;
  summaryTimeoutMs: number;
  patchGuidanceTimeoutMs: number;
  scriptProviderRaw: string;
  scriptModelRaw: string;
  scriptApiKey: string;
  scriptBaseUrl: string;
  scriptApiStyleRaw: string;
  scriptRequestExtraJson: string;
  scriptTimeoutMs: number;
  modelAliasJson: string;
  usageEnabled: boolean;
  summaryUsageUrl: string;
  summaryCostUrl: string;
  scriptUsageUrl: string;
  scriptCostUrl: string;
  publicBaseUrl: string;
  runnerUrl: string;
  minQueueSize: number;
  repairDebounceMs: number;
  autoCanaryEnabled: boolean;
  autoCanaryMinScore: number;
  autoCanaryRolloutPercent: number;
  singleSampleForceSchoolScope: boolean;
  maxDailyAutoRepairsPerSchool: number;
  autoRollbackEnabled: boolean;
  autoRollbackMinEvents: number;
  autoRollbackFailureRate: number;
  runnerTimeoutMs: number;
  maxRepairRounds: number;
  maxRepairAttempts: number;
  maxConcurrentRepairJobs: number;
  repairTimeoutMs: number;
  dailyLlmBudget: number;
  signing?: {
    configured: boolean;
    generated: boolean;
    publicKey: string;
  };
  runtime?: {
    databaseConfigured: boolean;
    redisConfigured: boolean;
    runnerUrl: string;
    scriptOutputDir: string;
    publicBaseUrl: string;
  };
}

export interface SandboxPrefillContext {
  scriptContent?: string;
  scriptName?: string;
  category?: string;
  targetType?: string;
  sampleId?: string;
  goldenId?: string;
  sampleLabel?: string;
}

export interface AppMirrorItem {
  label: string;
  url: string;
  provider: string;
  priority: number;
  enabled: boolean;
}

export interface AppAbiPackageItem {
  sha256: string;
  fileSize: number;
  mirrors: AppMirrorItem[];
}

export interface AppReleaseItem {
  releaseId: string;
  versionCode: number;
  versionName: string;
  channel: "stable" | "beta";
  updateType: "standard" | "bugfix" | "security" | "feature" | "major";
  title: string;
  updateContent: string;
  releaseDate: string;
  forceUpdate: boolean;
  minSupportedVersionCode: number;
  status: "draft" | "canary" | "active" | "paused" | "archived";
  rolloutPercent: number;
  downloadPageUrl: string;
  universalSha256: string;
  universalFileSize: number;
  mirrors: AppMirrorItem[];
  abiPackages: Record<string, AppAbiPackageItem>;
  createdBy: string;
  publishedAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface AppMirrorProbeResult {
  label: string;
  provider: string;
  url: string;
  ok: boolean;
  statusCode: number;
  latencyMs: number;
  contentLength: number;
  acceptRanges: boolean;
  zipHeaderOk: boolean;
  error: string;
}
