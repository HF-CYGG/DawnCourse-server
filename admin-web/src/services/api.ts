/**
 * 文件说明：Dawn Course 运维后台统一 API 与 SSE 客户端。
 * 所有写操作严格使用 POST，完全兼容 nginx.conf 的 GET|POST|HEAD 路由白名单。
 */

const TOKEN_STORAGE_KEY = "dawn_admin_token";

export class ApiError extends Error {
  status: number;
  code: number;
  constructor(message: string, status: number, code = status) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function getStoredToken(): string {
  const raw = String(localStorage.getItem(TOKEN_STORAGE_KEY) || "").trim();
  if (!raw || raw === "null" || raw === "undefined") {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    return "";
  }
  return raw;
}

export function setStoredToken(token: string): void {
  if (!token) {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  } else {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
  }
}

type UnauthorizedHandler = () => void;
let onUnauthorized: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler): void {
  onUnauthorized = handler;
}

export async function apiRequest<T = any>(
  url: string,
  options: { method?: "GET" | "POST"; body?: unknown; skipAuth?: boolean } = {}
): Promise<T> {
  const method = options.method || "GET";
  const headers: Record<string, string> = {};
  if (!options.skipAuth) {
    const token = getStoredToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  if (method === "POST") {
    headers["Content-Type"] = "application/json";
  }

  const response = await fetch(url, {
    method,
    headers,
    body: method === "POST" ? JSON.stringify(options.body ?? {}) : undefined
  });

  const text = await response.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  const businessCode = json && typeof json.code === "number" ? json.code : response.status;
  if (response.status === 401 || businessCode === 401) {
    setStoredToken("");
    onUnauthorized?.();
    throw new ApiError(json?.msg || "登录状态已失效，请重新登录", 401, 401);
  }

  if (!response.ok || (json && typeof json.code === "number" && json.code >= 400)) {
    throw new ApiError(json?.msg || text || `请求失败 (${response.status})`, response.status, businessCode);
  }

  return (json && Object.prototype.hasOwnProperty.call(json, "data") ? json.data : json) as T;
}

export const adminApi = {
  login: (username: string, password: string) =>
    apiRequest<{ token: string; username: string; expiresAt: number }>("/api/v1/admin/login", {
      method: "POST",
      body: { username, password },
      skipAuth: true
    }),
  session: () => apiRequest<{ authenticated: boolean; username: string; role: string }>("/api/v1/admin/session"),
  logout: () => apiRequest("/api/v1/admin/logout", { method: "POST" }),
  eventsToken: () => apiRequest<{ token: string; expiresAt: number }>("/api/v1/admin/events/token", { method: "POST" }),

  dashboard: () => apiRequest<any>("/api/v1/admin/data"),
  healthComponents: () => apiRequest<any>("/api/v1/admin/health/components"),

  listIssues: () => apiRequest<{ list: any[] }>("/api/v1/admin/repair/issues"),
  issueDetail: (id: string) => apiRequest<any>(`/api/v1/admin/repair/issues/${encodeURIComponent(id)}`),
  issueTimeline: (id: string) => apiRequest<{ list: any[] }>(`/api/v1/admin/repair/issues/${encodeURIComponent(id)}/timeline`),
  issueLogs: (id: string, stage = "", level = "") =>
    apiRequest<{ list: any[] }>(
      `/api/v1/admin/repair/issues/${encodeURIComponent(id)}/logs?stage=${encodeURIComponent(stage)}&level=${encodeURIComponent(level)}`
    ),
  issueSample: (sampleId: string) => apiRequest<any>(`/api/v1/admin/repair/samples/${encodeURIComponent(sampleId)}`),
  runIssueTest: (id: string) => apiRequest<any>(`/api/v1/admin/repair/issues/${encodeURIComponent(id)}/run-test`, { method: "POST" }),
  retryIssue: (id: string) => apiRequest<any>(`/api/v1/admin/repair/issues/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  forceRepairIssue: (id: string) => apiRequest<any>(`/api/v1/admin/repair/issues/${encodeURIComponent(id)}/force-repair`, { method: "POST" }),
  resetIssueBackoff: (id: string) => apiRequest<any>(`/api/v1/admin/repair/issues/${encodeURIComponent(id)}/reset-backoff`, { method: "POST" }),
  setIssueState: (id: string, state: "enabled" | "needs_human") =>
    apiRequest<any>(`/api/v1/admin/repair/issues/${encodeURIComponent(id)}/state`, { method: "POST", body: { state } }),
  reclassifyIssue: (id: string, payload: Record<string, unknown>) =>
    apiRequest<any>(`/api/v1/admin/repair/issues/${encodeURIComponent(id)}/reclassify`, { method: "POST", body: payload }),
  deleteIssue: (id: string) => apiRequest<any>(`/api/v1/admin/repair/issues/${encodeURIComponent(id)}/delete`, { method: "POST" }),

  listReleases: () => apiRequest<{ list: any[] }>("/api/v1/admin/scripts"),
  releaseDetail: (id: string) => apiRequest<any>(`/api/v1/admin/scripts/releases/${encodeURIComponent(id)}`),

  // App APK 分发、灰度放量与多源线路热切
  listAppReleases: (channel = "") =>
    apiRequest<{
      list: any[];
      summary: {
        total: number;
        activeStableVersion: string;
        canaryStableVersion: string;
        activeBetaVersion: string;
        staticVersionJsonPath: string;
        ciSyncConfigured: boolean;
        downloadPageUrl: string;
      };
      activeStablePayload: any;
    }>(`/api/v1/admin/app-releases${channel ? `?channel=${encodeURIComponent(channel)}` : ""}`),
  upsertAppRelease: (payload: Record<string, unknown>) =>
    apiRequest<any>("/api/v1/admin/app-releases/upsert", { method: "POST", body: payload }),
  publishAppRelease: (releaseId: string, payload: { stage: "canary" | "active"; rolloutPercent?: number }) =>
    apiRequest<any>(`/api/v1/admin/app-releases/${encodeURIComponent(releaseId)}/publish`, { method: "POST", body: payload }),
  pauseAppRelease: (releaseId: string, rollbackPrevious = true) =>
    apiRequest<any>(`/api/v1/admin/app-releases/${encodeURIComponent(releaseId)}/pause`, {
      method: "POST",
      body: { rollbackPrevious }
    }),
  updateAppReleaseMirrors: (releaseId: string, mirrors: unknown[]) =>
    apiRequest<any>(`/api/v1/admin/app-releases/${encodeURIComponent(releaseId)}/mirrors`, {
      method: "POST",
      body: { mirrors }
    }),
  probeAppReleaseMirrors: (releaseId: string) =>
    apiRequest<any>(`/api/v1/admin/app-releases/${encodeURIComponent(releaseId)}/probe`, { method: "POST" }),
  uploadScript: (payload: Record<string, unknown>) => apiRequest<any>("/api/v1/admin/scripts/uploads", { method: "POST", body: payload }),
  publishRelease: (payload: {
    releaseId: string;
    stage: "canary" | "active";
    rolloutPercent?: number;
    acknowledgeNoBaseline?: boolean;
    allowFullSchoolCanary?: boolean;
  }) => apiRequest<any>("/api/v1/admin/scripts/releases", { method: "POST", body: payload }),
  rollbackRelease: (id: string) => apiRequest<any>(`/api/v1/admin/scripts/releases/${encodeURIComponent(id)}/rollback`, { method: "POST" }),
  disableRelease: (id: string, reason: string) =>
    apiRequest<any>(`/api/v1/admin/scripts/releases/${encodeURIComponent(id)}/disable`, { method: "POST", body: { reason } }),
  runReleaseGolden: (id: string) => apiRequest<any>(`/api/v1/admin/scripts/releases/${encodeURIComponent(id)}/run-golden`, { method: "POST" }),
  promoteReleaseToSystem: (id: string) =>
    apiRequest<any>(`/api/v1/admin/scripts/releases/${encodeURIComponent(id)}/promote-system`, { method: "POST" }),
  runAutoRollbackSweep: () => apiRequest<any>("/api/v1/admin/scripts/auto-rollback/run", { method: "POST" }),
  activationMetrics: (releaseId = "") =>
    apiRequest<{ list: any[] }>(`/api/v1/admin/scripts/activation-metrics?releaseId=${encodeURIComponent(releaseId)}`),

  runSandbox: (payload: Record<string, unknown>) => apiRequest<any>("/api/v1/admin/sandbox/run", { method: "POST", body: payload }),

  listSchools: () => apiRequest<{ list: any[] }>("/api/v1/admin/schools"),
  createSchoolBinding: (schoolId: string, payload: Record<string, unknown>) =>
    apiRequest<any>(`/api/v1/admin/schools/${encodeURIComponent(schoolId)}/bindings`, { method: "POST", body: payload }),
  deleteSchoolBinding: (schoolId: string, bindingId: string) =>
    apiRequest<any>(`/api/v1/admin/schools/${encodeURIComponent(schoolId)}/bindings/delete`, { method: "POST", body: { bindingId } }),
  coldStartSchoolRepair: (schoolId: string) =>
    apiRequest<any>(`/api/v1/admin/schools/${encodeURIComponent(schoolId)}/cold-start-repair`, { method: "POST" }),

  listGoldenSamples: (scriptId = "") =>
    apiRequest<any>(`/api/v1/admin/golden-samples?scriptId=${encodeURIComponent(scriptId)}`),
  createGoldenSample: (payload: Record<string, unknown>) =>
    apiRequest<any>("/api/v1/admin/golden-samples/create", { method: "POST", body: payload }),
  toggleGoldenSample: (goldenId: string, enabled: boolean) =>
    apiRequest<any>(`/api/v1/admin/golden-samples/${encodeURIComponent(goldenId)}/toggle`, { method: "POST", body: { enabled } }),
  deleteGoldenSample: (goldenId: string) =>
    apiRequest<any>(`/api/v1/admin/golden-samples/${encodeURIComponent(goldenId)}/delete`, { method: "POST" }),

  getConfig: () => apiRequest<any>("/api/v1/admin/config"),
  saveConfig: (payload: Record<string, unknown>) => apiRequest<any>("/api/v1/admin/config", { method: "POST", body: payload }),
  testModelConfig: (payload: Record<string, unknown>) => apiRequest<any>("/api/v1/admin/config/test", { method: "POST", body: payload }),
  llmUsage: (days = 14) => apiRequest<any>(`/api/v1/admin/llm-usage?days=${days}`),

  runtimeLogs: (source = "all", limit = 500) =>
    apiRequest<any>(`/api/v1/admin/runtime_logs?source=${encodeURIComponent(source)}&limit=${limit}`),
  auditLogs: (limit = 150, action = "", actor = "") =>
    apiRequest<{ list: any[] }>(
      `/api/v1/admin/audit-logs?limit=${limit}&action=${encodeURIComponent(action)}&actor=${encodeURIComponent(actor)}`
    ),

  listUsers: () => apiRequest<{ list: any[] }>("/api/v1/admin/users"),
  createUser: (username: string, password: string, role: string) =>
    apiRequest<any>("/api/v1/admin/users", { method: "POST", body: { username, password, role } }),
  renameUser: (oldUsername: string, newUsername: string) =>
    apiRequest<any>("/api/v1/admin/users/rename", { method: "POST", body: { oldUsername, newUsername } }),
  resetUserPassword: (username: string, newPassword: string) =>
    apiRequest<any>("/api/v1/admin/users/password", { method: "POST", body: { username, newPassword } }),
  updateUserRole: (username: string, role: string) =>
    apiRequest<any>("/api/v1/admin/users/role", { method: "POST", body: { username, role } }),
  deleteUser: (username: string) => apiRequest<any>("/api/v1/admin/users/delete", { method: "POST", body: { username } })
};
