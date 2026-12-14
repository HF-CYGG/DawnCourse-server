/**
 * 文件说明：Dawn Course 服务端运维后台路由。
 * 负责管理后台登录、会话校验、账号管理、配置管理与修复运维接口。
 */

import fs from "node:fs";
import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "./config.js";
import {
  buildRuntimeLogPayload,
  buildScriptHistoryEntries,
  formatAdminBufferLine,
  type AdminBufferEntry,
  type RuntimeLogSourceKey
} from "./adminContracts.js";
import {
  checkPlatformComponentsHealth,
  createOrPromoteGoldenSample,
  listGoldenSamples,
  listSchoolGovernanceProfiles,
  loadLlmUsageReport,
  loadRichAdminStats,
  runGoldenSuiteForRelease,
  runSandboxPlayground
} from "./adminOpsService.js";
import {
  buildClientUpdatePayload,
  listAppReleases,
  pauseAppRelease,
  probeMirrorEndpoint,
  publishAppRelease,
  updateAppReleaseMirrors,
  upsertAppRelease,
  type AppReleaseUpsertInput
} from "./appReleaseService.js";
import { runAutoRollbackSweep } from "./autoRollbackGuard.js";
import { query, withTx } from "./db.js";
import { publishAdminEvent, subscribeAdminEvents, type AdminBroadcastEvent } from "./eventBus.js";
import { addIssueEvent, setIssueStage } from "./events.js";
import { describeScriptRepairWorkflow, formatScriptRepairWorkflowLabel, resolveScriptRepairWorkflow } from "./repairWorkflow.js";
import { chatCompletionsUrl, getAutoRepairBlockedReason, runReplayOnly, startRepairJob } from "./repair.js";
import { createPendingRelease } from "./registry.js";
import { getAdminConfigPayload, invalidateRuntimeConfigCache } from "./runtimeConfig.js";
import { log } from "./log.js";
import { limitString, id, normalizeSystemType, safeSegment, scriptId, sha256 } from "./utils.js";
import {
  disableScriptRelease,
  publishScriptRelease,
  rollbackScriptRelease,
  type ScriptReleaseAdminResult
} from "./scriptReleaseAdminService.js";
import { createUploadedScriptRelease, revalidateScriptRelease, type ScriptUploadInput } from "./scriptUpload.js";

// 管理请求的权限按只读、运维、管理逐级包含。
type AdminRole = "admin" | "operator" | "viewer";
type AdminIdentity = { username: string; role: AdminRole };
type AdminRequest = FastifyRequest & { adminUser?: string; adminRole?: AdminRole };
const adminRoleLevel: Record<AdminRole, number> = { viewer: 0, operator: 1, admin: 2 };
// SSE 凭证只用于建立只读连接，复用原会话的有效性。
const eventStreamTokens = new Map<string, { sessionToken: string; expiresAt: number }>();
const MAX_PENDING_STREAM_EVENTS = 64;
const adminLogBuffer: AdminBufferEntry[] = [];

/**
 * 路由级依赖注入：
 * - 让关键运维路由可以在无数据库、无外部服务时做轻量集成验证；
 * - 默认仍然落回真实实现，不影响生产流程。
 */
export interface AdminRouteDeps {
  ensureBuiltinAdminUser?: () => Promise<void>;
  authRequired?: (request: AdminRequest, reply: FastifyReply) => Promise<void>;
  runReplayOnly?: typeof runReplayOnly;
  startRepairJob?: typeof startRepairJob;
  addIssueEvent?: typeof addIssueEvent;
  publishScriptRelease?: typeof publishScriptRelease;
  rollbackScriptRelease?: typeof rollbackScriptRelease;
  disableScriptRelease?: typeof disableScriptRelease;
  createUploadedScriptRelease?: typeof createUploadedScriptRelease;
  revalidateScriptRelease?: typeof revalidateScriptRelease;
}

export async function registerAdminRoutes(app: FastifyInstance, deps: AdminRouteDeps = {}): Promise<void> {
  const ensureBuiltinAdminUserFn = deps.ensureBuiltinAdminUser || ensureBuiltinAdminUser;
  // 保留现有路由测试替换完整认证钩子的能力。
  const viewerRequired = deps.authRequired || requireAdminRole("viewer");
  const operatorRequired = deps.authRequired || requireAdminRole("operator");
  const adminRequired = deps.authRequired || requireAdminRole("admin");
  const runReplayOnlyFn = deps.runReplayOnly || runReplayOnly;
  const startRepairJobFn = deps.startRepairJob || startRepairJob;
  const addIssueEventFn = deps.addIssueEvent || addIssueEvent;
  const publishScriptReleaseFn = deps.publishScriptRelease || publishScriptRelease;
  const rollbackScriptReleaseFn = deps.rollbackScriptRelease || rollbackScriptRelease;
  const disableScriptReleaseFn = deps.disableScriptRelease || disableScriptRelease;
  const createUploadedScriptReleaseFn = deps.createUploadedScriptRelease || createUploadedScriptRelease;
  const revalidateScriptReleaseFn = deps.revalidateScriptRelease || revalidateScriptRelease;
  await ensureBuiltinAdminUserFn();

  app.post("/api/v1/admin/login", async (request, reply) => {
    const body = (request.body || {}) as Record<string, string>;
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    const target = await findAdminUser(username);
    if (!target?.role || hashAdminPassword(password, target.passwordSalt) !== target.passwordHash) {
      return reply.code(401).send(apiError(401, "账号或密码错误"));
    }
    const token = id("adm");
    const expiresAt = new Date(Date.now() + config.adminSessionTtlMs);
    // 更新命中的账号行，持锁核对已验证的凭据版本后才在同一语句签发会话。
    const session = await query(
      `WITH authenticated AS (
         UPDATE admin_users SET last_login_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE username = $1 AND created_at = $2::timestamptz AND password_hash = $3 AND password_salt = $4
           AND role IN ('admin', 'operator', 'viewer')
         RETURNING username
       )
       INSERT INTO admin_sessions(token, username, expires_at, created_at)
       SELECT $5, username, $6, clock_timestamp() FROM authenticated`,
      [username, target.createdAt, target.passwordHash, target.passwordSalt, token, expiresAt]
    );
    if (!session.rowCount) return reply.code(401).send(apiError(401, "账号或密码错误"));
    pushAdminLog("info", "管理后台登录成功", { source: "admin-auth", username });
    return apiOk({ token, username, expiresAt: expiresAt.getTime() });
  });

  app.get("/api/v1/admin/session", { preHandler: viewerRequired }, async (request: AdminRequest) => {
    return apiOk({ authenticated: true, username: request.adminUser, role: request.adminRole });
  });

  app.route({
    method: ["GET", "POST"],
    url: "/api/v1/admin/logout",
    // 保留旧控制台的 GET 登出，避免隐式 HEAD 注销会话。
    exposeHeadRoute: false,
    preHandler: viewerRequired,
    handler: async (request: AdminRequest) => {
      const token = getBearer(request);
      if (token) await query("DELETE FROM admin_sessions WHERE token = $1", [token]);
      pushAdminLog("info", "管理后台已退出登录", { source: "admin-auth", username: request.adminUser || "" });
      return apiOk({ loggedOut: true });
    }
  });

  app.get("/api/v1/admin/users", { preHandler: viewerRequired }, async () => {
    return apiOk({ list: await listAdminUsers() });
  });

  app.post("/api/v1/admin/users", { preHandler: adminRequired }, async (request: AdminRequest, reply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    // 旧控制台创建管理员时省略 role，保留管理员调用的原有默认值。
    const role = body.role === undefined ? "admin" : parseAdminRole(body.role);
    if (!role) return reply.code(400).send(apiError(400, "无效的管理账号角色"));
    const result = await createAdminUser(username, password, role);
    if (!result.ok) {
      return reply.code(result.code).send(apiError(result.code, result.msg));
    }
    await query("INSERT INTO audit_logs(actor, action, target_type, target_id, detail_json) VALUES ($1,$2,$3,$4,$5::jsonb)", [
      request.adminUser || "admin",
      "create_admin_user",
      "admin_user",
      username,
      JSON.stringify({ username, role })
    ]);
    pushAdminLog("info", "新增管理账号", { source: "admin-user", operator: request.adminUser || "admin", username, role });
    return apiOk({ created: true, username, role });
  });

  app.post("/api/v1/admin/users/role", { preHandler: adminRequired }, async (request: AdminRequest, reply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    const username = String(body.username || "").trim();
    const role = parseAdminRole(body.role);
    if (!role) return reply.code(400).send(apiError(400, "无效的管理账号角色"));
    const target = await findAdminUser(username);
    if (!target) return reply.code(404).send(apiError(404, "账号不存在"));
    if (target.isBuiltin && role !== "admin") {
      return reply.code(400).send(apiError(400, "内置管理员必须保持 admin 角色"));
    }
    const updated = await query(
      "UPDATE admin_users SET role = $2, updated_at = now() WHERE username = $1 AND created_at = $3::timestamptz",
      [username, role, target.createdAt]
    );
    if (!updated.rowCount) return reply.code(404).send(apiError(404, "账号不存在"));
    await query("INSERT INTO audit_logs(actor, action, target_type, target_id, detail_json) VALUES ($1,$2,$3,$4,$5::jsonb)", [
      request.adminUser || "admin",
      "update_admin_user_role",
      "admin_user",
      username,
      JSON.stringify({ username, role })
    ]);
    pushAdminLog("warning", "调整管理账号角色", { source: "admin-user", operator: request.adminUser || "admin", username, role });
    return apiOk({ updated: true, username, role });
  });

  app.post("/api/v1/admin/users/rename", { preHandler: adminRequired }, async (request: AdminRequest, reply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    const oldUsername = String(body.oldUsername || "").trim();
    const newUsername = String(body.newUsername || "").trim();
    const result = await renameAdminUser(oldUsername, newUsername);
    if (!result.ok) {
      return reply.code(result.code).send(apiError(result.code, result.msg));
    }
    await query("INSERT INTO audit_logs(actor, action, target_type, target_id, detail_json) VALUES ($1,$2,$3,$4,$5::jsonb)", [
      request.adminUser || "admin",
      "rename_admin_user",
      "admin_user",
      oldUsername,
      JSON.stringify({ oldUsername, newUsername })
    ]);
    pushAdminLog("warning", "修改管理账号", {
      source: "admin-user",
      operator: request.adminUser || "admin",
      oldUsername,
      newUsername
    });
    return apiOk({ renamed: true, oldUsername, newUsername });
  });

  app.post("/api/v1/admin/users/password", { preHandler: adminRequired }, async (request: AdminRequest, reply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    const username = String(body.username || "").trim();
    const newPassword = String(body.newPassword || "").trim();
    const result = await updateAdminUserPassword(username, newPassword);
    if (!result.ok) {
      return reply.code(result.code).send(apiError(result.code, result.msg));
    }
    await query("INSERT INTO audit_logs(actor, action, target_type, target_id, detail_json) VALUES ($1,$2,$3,$4,$5::jsonb)", [
      request.adminUser || "admin",
      "reset_admin_user_password",
      "admin_user",
      username,
      JSON.stringify({ username })
    ]);
    pushAdminLog("warning", "重置管理账号密码", {
      source: "admin-user",
      operator: request.adminUser || "admin",
      username
    });
    return apiOk({ updated: true, username });
  });

  app.post("/api/v1/admin/users/delete", { preHandler: adminRequired }, async (request: AdminRequest, reply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    const username = String(body.username || "").trim();
    const actor = request.adminUser || "admin";
    const result = await deleteAdminUser(username, actor);
    if (!result.ok) {
      return reply.code(result.code).send(apiError(result.code, result.msg));
    }
    await query("INSERT INTO audit_logs(actor, action, target_type, target_id, detail_json) VALUES ($1,$2,$3,$4,$5::jsonb)", [
      actor,
      "delete_admin_user",
      "admin_user",
      username,
      JSON.stringify({ username })
    ]);
    pushAdminLog("warning", "删除管理账号", { source: "admin-user", operator: actor, username });
    return apiOk({ deleted: true, username });
  });

  app.post("/api/v1/admin/events/token", { preHandler: viewerRequired }, async (request: AdminRequest) => {
    const token = id("evt");
    const expiresAt = Date.now() + 5 * 60 * 1000;
    eventStreamTokens.set(token, { sessionToken: getBearer(request), expiresAt });
    cleanupEventStreamTokens();
    return apiOk({ token, expiresAt });
  });

  app.get("/api/v1/admin/events", {
    exposeHeadRoute: false,
    // 通用错误处理会记录带查询参数的 URL，这条路由只返回固定状态。
    errorHandler: (_error, _request, reply) => {
      reply.header("Cache-Control", "no-store").code(503).send(apiError(503, "事件流暂不可用"));
    }
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const q = request.query as Record<string, string | undefined>;
    const streamToken = q.streamToken || q.token || "";
    const stream = eventStreamTokens.get(streamToken);
    const identity = stream && stream.expiresAt > Date.now()
      ? await loadAdminIdentity(stream.sessionToken)
      : null;
    if (!stream || !identity || stream.expiresAt <= Date.now()) {
      eventStreamTokens.delete(streamToken);
      return reply.code(401).send(apiError(401, "登录状态已失效，请重新登录"));
    }

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, username: identity.username, ts: Date.now() })}\n\n`);
    // 每次投递都查询原会话，限制慢连接的待发积压并保留事件顺序。
    const pending: AdminBroadcastEvent[] = [];
    let flushing = false;
    const isOpen = () => !res.destroyed && !res.writableEnded;
    const authorizeDelivery = async () => {
      const current = await loadAdminIdentity(stream.sessionToken).catch(() => null);
      if (!isOpen()) return null;
      if (!current) res.end();
      return current;
    };
    const flushEvents = async () => {
      if (flushing) return;
      flushing = true;
      try {
        while (pending.length > 0 && isOpen()) {
          const evt = pending.shift()!;
          const current = await authorizeDelivery();
          if (!current) return;
          if (evt.type === "runtime.log" && current.role !== "admin") continue;
          if (!res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`)) {
            res.end();
          }
        }
      } finally {
        flushing = false;
      }
    };
    const unsubscribe = subscribeAdminEvents((evt) => {
      if (!isOpen()) return;
      if (pending.length >= MAX_PENDING_STREAM_EVENTS) {
        res.end();
        return;
      }
      pending.push(evt);
      void flushEvents().catch(() => res.end());
    });
    // 长连接在心跳时重新检查原会话，登出或撤销后结束事件流。
    let timer: ReturnType<typeof setTimeout>;
    const heartbeat = async () => {
      if (!isOpen() || !await authorizeDelivery()) return;
      res.write(`event: ping\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
      timer = setTimeout(heartbeat, 25000);
    };
    timer = setTimeout(heartbeat, 25000);
    res.once("close", () => {
      clearTimeout(timer);
      unsubscribe();
    });
  });

  // 只读巡检端也可上报自身的诊断日志。
  app.post("/api/v1/admin/client_error", { preHandler: viewerRequired }, async (request: AdminRequest) => {
    const body = (request.body || {}) as Record<string, unknown>;
    log.warn("admin client error", {
      actor: request.adminUser || "admin",
      message: limitString(String(body.message || ""), 300),
      stack: limitString(String(body.stack || ""), 1000)
    });
    pushAdminLog("error", limitString(String(body.message || "client_error"), 300), {
      source: "client",
      username: request.adminUser || "admin",
      stack: limitString(String(body.stack || ""), 1000),
      url: limitString(String(body.url || ""), 300)
    });
    return apiOk({ accepted: true });
  });

  app.get("/api/v1/admin/data", { preHandler: viewerRequired }, async (request: AdminRequest) => {
    return apiOk(await loadRichAdminStats(request.adminRole === "admin"));
  });

  app.get("/api/v1/admin/config", { preHandler: adminRequired }, async () => {
    return apiOk(await loadModelConfig());
  });

  app.post("/api/v1/admin/config", { preHandler: adminRequired }, async (request: AdminRequest) => {
    const body = request.body || {};
    await query(
      `INSERT INTO system_config(key, value_json) VALUES ('model_config',$1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = now()`,
      [JSON.stringify(body)]
    );
    await query(
      "INSERT INTO audit_logs(actor, action, target_type, target_id, detail_json) VALUES ($1,'update_config','system_config','model_config',$2::jsonb)",
      [request.adminUser || "admin", JSON.stringify({ keys: Object.keys((body as Record<string, unknown>) || {}) })]
    ).catch(() => undefined);
    // 运行时配置有 5 秒进程内缓存，保存后必须立即失效，否则管理端会以为改动没生效。
    invalidateRuntimeConfigCache();
    publishAdminEvent("config.updated", { actor: request.adminUser || "admin" });
    pushAdminLog("info", "保存系统模型与修复策略配置", { source: "admin-config", actor: request.adminUser || "admin" });
    return apiOk({ saved: true });
  });

  app.get("/api/v1/admin/health/components", { preHandler: viewerRequired }, async () => {
    return apiOk(await checkPlatformComponentsHealth());
  });

  app.get("/api/v1/admin/llm-usage", { preHandler: viewerRequired }, async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const days = Number(q.days || 14);
    return apiOk(await loadLlmUsageReport(days));
  });

  app.get("/api/v1/admin/audit-logs", { preHandler: viewerRequired }, async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const limit = Math.max(1, Math.min(500, Number(q.limit || 150)));
    const action = String(q.action || "").trim();
    const actor = String(q.actor || "").trim();
    const rows = await query<Record<string, unknown>>(
      `SELECT id, actor, action, target_type, target_id, detail_json, created_at
       FROM audit_logs
       WHERE ($1 = '' OR action = $1) AND ($2 = '' OR actor = $2)
       ORDER BY created_at DESC
       LIMIT $3`,
      [action, actor, limit]
    );
    return apiOk({
      list: rows.rows.map((row) => ({
        id: Number(row.id),
        actor: String(row.actor || ""),
        action: String(row.action || ""),
        targetType: String(row.target_type || ""),
        targetId: String(row.target_id || ""),
        detail: row.detail_json || {},
        createdAt: row.created_at ? new Date(String(row.created_at)).getTime() : 0
      }))
    });
  });

  app.post("/api/v1/admin/sandbox/run", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    try {
      const result = await runSandboxPlayground({
        scriptContent: String(body.scriptContent || ""),
        sampleId: body.sampleId ? String(body.sampleId) : undefined,
        goldenId: body.goldenId ? String(body.goldenId) : undefined,
        sampleContent: body.sampleContent ? String(body.sampleContent) : undefined,
        targetType: body.targetType ? String(body.targetType) : undefined,
        category: body.category ? String(body.category) : undefined,
        scriptName: body.scriptName ? String(body.scriptName) : undefined
      });
      pushAdminLog("info", "执行在线沙箱试跑", {
        source: "sandbox",
        actor: request.adminUser || "admin",
        ok: Boolean(result.ok)
      });
      return apiOk(result);
    } catch (error) {
      return reply.code(400).send(apiError(400, error instanceof Error ? error.message : String(error)));
    }
  });

  app.get("/api/v1/admin/golden-samples", { preHandler: viewerRequired }, async (request) => {
    const q = request.query as Record<string, string | undefined>;
    return apiOk(await listGoldenSamples(String(q.scriptId || q.scriptName || "")));
  });

  app.post("/api/v1/admin/golden-samples/create", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    try {
      const created = await createOrPromoteGoldenSample(
        {
          sampleId: body.sampleId ? String(body.sampleId) : undefined,
          scriptName: body.scriptName ? String(body.scriptName) : undefined,
          category: body.category ? String(body.category) : undefined,
          targetType: body.targetType ? String(body.targetType) : undefined,
          schoolId: body.schoolId ? String(body.schoolId) : undefined,
          schoolSystemType: body.schoolSystemType ? String(body.schoolSystemType) : undefined,
          sanitizedContent: body.sanitizedContent ? String(body.sanitizedContent) : undefined,
          minResultCount: body.minResultCount ? Number(body.minResultCount) : undefined,
          sourceIssueId: body.sourceIssueId ? String(body.sourceIssueId) : undefined,
          sourceReleaseId: body.sourceReleaseId ? String(body.sourceReleaseId) : undefined
        },
        request.adminUser || "admin"
      );
      pushAdminLog("info", "沉淀黄金回归用例", {
        source: "golden-samples",
        actor: request.adminUser || "admin",
        goldenId: created.goldenId
      });
      return apiOk(created);
    } catch (error) {
      return reply.code(400).send(apiError(400, error instanceof Error ? error.message : String(error)));
    }
  });

  app.post("/api/v1/admin/golden-samples/:goldenId/toggle", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const goldenId = (request.params as { goldenId: string }).goldenId;
    const body = (request.body || {}) as Record<string, unknown>;
    const enabled = body.enabled === true;
    const res = await query("UPDATE repair_golden_samples SET enabled = $2 WHERE golden_id = $1 RETURNING golden_id", [goldenId, enabled]);
    if (!res.rowCount) return reply.code(404).send(apiError(404, "黄金用例不存在"));
    return apiOk({ goldenId, enabled });
  });

  app.post("/api/v1/admin/golden-samples/:goldenId/delete", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const goldenId = (request.params as { goldenId: string }).goldenId;
    const res = await query("DELETE FROM repair_golden_samples WHERE golden_id = $1 RETURNING golden_id", [goldenId]);
    if (!res.rowCount) return reply.code(404).send(apiError(404, "黄金用例不存在"));
    await query(
      "INSERT INTO audit_logs(actor, action, target_type, target_id, detail_json) VALUES ($1,'delete_golden_sample','golden_sample',$2,'{}'::jsonb)",
      [request.adminUser || "admin", goldenId]
    );
    return apiOk({ deleted: true, goldenId });
  });

  app.get("/api/v1/admin/schools", { preHandler: viewerRequired }, async () => {
    return apiOk({ list: await listSchoolGovernanceProfiles() });
  });

  app.post("/api/v1/admin/schools/:schoolId/bindings", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const schoolId = decodeURIComponent((request.params as { schoolId: string }).schoolId || "").trim();
    const body = (request.body || {}) as Record<string, unknown>;
    const scriptIdValue = String(body.scriptId || "").trim();
    const releaseIdValue = String(body.releaseId || "").trim() || null;
    const schoolSystemType = normalizeSystemType(String(body.schoolSystemType || ""));
    const schoolName = String(body.schoolName || schoolId).trim();
    const priority = Math.max(1, Math.min(1000, Number(body.priority || 100)));
    if (!schoolId || (!scriptIdValue && !releaseIdValue)) {
      return reply.code(400).send(apiError(400, "缺少学校 ID 或目标脚本"));
    }
    const bindingId = id("bind");
    await query(
      `INSERT INTO school_script_bindings(binding_id, school_id, school_name, school_system_type, script_id, release_id, selection_policy, priority, enabled)
       VALUES ($1,$2,$3,$4,$5,$6,'school_binding',$7,true)`,
      [bindingId, schoolId, schoolName, schoolSystemType, scriptIdValue || "parsers.zhengfang", releaseIdValue, priority]
    );
    await query(
      "INSERT INTO audit_logs(actor, action, target_type, target_id, detail_json) VALUES ($1,'create_school_binding','school',$2,$3::jsonb)",
      [request.adminUser || "admin", schoolId, JSON.stringify({ bindingId, scriptId: scriptIdValue, releaseId: releaseIdValue, priority })]
    );
    return apiOk({ bindingId, schoolId });
  });

  app.post("/api/v1/admin/schools/:schoolId/bindings/delete", { preHandler: operatorRequired }, async (request: AdminRequest) => {
    const schoolId = decodeURIComponent((request.params as { schoolId: string }).schoolId || "").trim();
    const body = (request.body || {}) as Record<string, unknown>;
    const bindingId = String(body.bindingId || "").trim();
    if (bindingId) {
      await query("UPDATE school_script_bindings SET enabled = false, updated_at = now() WHERE binding_id = $1", [bindingId]);
    } else {
      await query("UPDATE school_script_bindings SET enabled = false, updated_at = now() WHERE school_id = $1", [schoolId]);
    }
    return apiOk({ deleted: true, schoolId, bindingId });
  });

  app.post("/api/v1/admin/schools/:schoolId/cold-start-repair", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const schoolId = decodeURIComponent((request.params as { schoolId: string }).schoolId || "").trim();
    const issueRes = await query<{ issue_id: string }>(
      `SELECT issue_id FROM repair_issues
       WHERE school_id = $1 AND sample_count > 0
       ORDER BY last_seen_at DESC LIMIT 1`,
      [schoolId]
    );
    const issueId = issueRes.rows[0]?.issue_id;
    if (!issueId) {
      return reply.code(404).send(apiError(404, "该学校暂无带脱敏样本的修复问题，无法发起冷启动生成"));
    }
    const result = await startRepairJobFn(issueId, { actor: request.adminUser || "admin", bypassMinQueue: true });
    if (!result.started && result.reason) {
      return reply.code(409).send(apiError(409, result.reason));
    }
    return apiOk({ ...result, issueId, schoolId });
  });

  app.post("/api/v1/admin/config/test", { preHandler: adminRequired }, async (request) => {
    const started = Date.now();
    const body = (request.body || {}) as Record<string, string>;
    const provider = body.provider || body.summaryProvider || body.scriptProvider || "gpt";
    const model = body.model || body.summaryModel || body.scriptModel || "";
    const apiKey = body.apiKey || body.summaryApiKey || body.scriptApiKey || "";
    const baseUrl = body.baseUrl || body.summaryBaseUrl || body.scriptBaseUrl || "";
    if (!apiKey || !model) {
      return apiOk({ ok: false, provider, model, statusCode: 0, latencyMs: 0, errorCode: "missing_config", errorSummary: "missing apiKey or model" });
    }
    const timeoutMs = Number(body.timeoutMs || 15000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const extraBody = safeParse(body.extraBody || "") || {};
    try {
      const response = await fetch(chatCompletionsUrl(provider, baseUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "Return ok." }],
          max_tokens: 8,
          temperature: 0,
          ...(extraBody && typeof extraBody === "object" && !Array.isArray(extraBody) ? extraBody : {})
        }),
        signal: controller.signal
      });
      void response.body?.cancel().catch(() => undefined);
      const errorSummary = response.ok ? "" : `http_${response.status}`;
      return apiOk({
        ok: response.ok,
        provider,
        model,
        statusCode: response.status,
        latencyMs: Date.now() - started,
        errorCode: response.ok ? "" : "http_error",
        errorSummary,
        errorMessage: errorSummary
      });
    } catch (error) {
      const aborted = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
      const errorSummary = aborted ? "model_timeout" : "model_request_failed";
      return apiOk({
        ok: false,
        provider,
        model,
        statusCode: 0,
        latencyMs: Date.now() - started,
        errorCode: aborted ? "timeout" : "request_failed",
        errorSummary,
        errorMessage: errorSummary
      });
    } finally {
      clearTimeout(timer);
    }
  });

  app.get("/api/v1/admin/repair/issues", { preHandler: viewerRequired }, async (request: AdminRequest) => {
    const rows = await query(
      `SELECT i.*, e.created_at AS last_step_at
       FROM repair_issues i
       LEFT JOIN LATERAL (
         SELECT created_at FROM repair_issue_events e WHERE e.issue_id = i.issue_id ORDER BY created_at DESC LIMIT 1
       ) e ON true
       ORDER BY i.last_seen_at DESC LIMIT 200`
    );
    return apiOk({ list: rows.rows.map((row) => formatIssue(row, request.adminRole === "admin")) });
  });

  app.get("/api/v1/admin/repair/issues/:id", { preHandler: viewerRequired }, async (request: AdminRequest) => {
    const issueId = (request.params as { id: string }).id;
    const issue = await query("SELECT * FROM repair_issues WHERE issue_id = $1", [issueId]);
    const samples = await query(
      "SELECT sample_id, content_sha256, sanitizer_version, created_at, left(sanitized_content, 5000) AS preview FROM failure_samples WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 20",
      [issueId]
    );
    const reports = await query("SELECT * FROM runner_reports WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 20", [issueId]);
    const jobs = await query("SELECT * FROM repair_jobs WHERE issue_id = $1 ORDER BY created_at DESC LIMIT 20", [issueId]);
    const includeDiagnostics = request.adminRole === "admin";
    return apiOk({
      issue: issue.rows[0] ? formatIssue(issue.rows[0], includeDiagnostics) : null,
      samples: samples.rows,
      reports: reports.rows,
      jobs: includeDiagnostics ? jobs.rows : jobs.rows.map((row) => ({
        ...row,
        error_summary: "",
        meta_json: publicRepairJobMeta(row.meta_json)
      }))
    });
  });

  app.get("/api/v1/admin/repair/issues/:id/timeline", { preHandler: viewerRequired }, async (request: AdminRequest) => {
    const issueId = (request.params as { id: string }).id;
    const rows = await query(
      "SELECT * FROM repair_issue_events WHERE issue_id = $1 ORDER BY created_at ASC LIMIT 300",
      [issueId]
    );
    return apiOk({ list: rows.rows.map((row) => formatEvent(row, request.adminRole === "admin")) });
  });

  app.get("/api/v1/admin/repair/issues/:id/logs", { preHandler: viewerRequired }, async (request: AdminRequest) => {
    const issueId = (request.params as { id: string }).id;
    const q = request.query as Record<string, string | undefined>;
    const stage = q.stage || "";
    const level = q.level || "";
    const rows = await query(
      `SELECT * FROM repair_issue_events
       WHERE issue_id = $1 AND ($2 = '' OR stage = $2) AND ($3 = '' OR level = $3)
       ORDER BY created_at DESC LIMIT 300`,
      [issueId, stage, level]
    );
    return apiOk({ list: rows.rows.map((row) => formatEvent(row, request.adminRole === "admin")) });
  });

  app.post("/api/v1/admin/repair/issues/:id/run-test", { preHandler: operatorRequired }, async (request: AdminRequest) => {
    const issueId = (request.params as { id: string }).id;
    const result = await runReplayOnlyFn(issueId, request.adminUser || "admin");
    return apiOk({ ...result, testedBy: request.adminUser || "admin" });
  });

  app.post("/api/v1/admin/repair/issues/:id/retry", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const issueId = (request.params as { id: string }).id;
    const result = await startRepairJobFn(issueId, { actor: request.adminUser || "admin", bypassMinQueue: false });
    if (!result.started && result.reason) {
      const code = result.reason === "issue not found" ? 404 : 409;
      return reply.code(code).send(apiError(code, result.reason));
    }
    return apiOk(result);
  });

  app.post("/api/v1/admin/repair/issues/:id/force-repair", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const issueId = (request.params as { id: string }).id;
    const result = await startRepairJobFn(issueId, { actor: request.adminUser || "admin", bypassMinQueue: true });
    if (!result.started && result.reason) {
      const code = result.reason === "issue not found" ? 404 : 409;
      return reply.code(code).send(apiError(code, result.reason));
    }
    if (result.started) {
      await addIssueEventFn({
        issueId,
        stage: "SAMPLE_READY",
        actor: request.adminUser || "admin",
        source: "admin_force_repair",
        message: "管理员立即修复，忽略最小样本数限制"
      });
    }
    // 立即返回 jobId，由前端轮询 /repair/jobs/:jobId 与时间线获取进度。
    // 此前这里同步等待整条修复链路跑完，nginx 不得不为该路由单独放宽到 3600s 超时。
    return apiOk({ ...result, async: true });
  });

  app.post("/api/v1/admin/repair/issues/:id/run", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const issueId = (request.params as { id: string }).id;
    const result = await startRepairJobFn(issueId, { actor: request.adminUser || "admin", bypassMinQueue: true });
    if (!result.started && result.reason) {
      const code = result.reason === "issue not found" ? 404 : 409;
      return reply.code(code).send(apiError(code, result.reason));
    }
    return apiOk(result);
  });

  app.get("/api/v1/admin/repair/jobs/:jobId", { preHandler: viewerRequired }, async (request: AdminRequest, reply) => {
    const jobId = (request.params as { jobId: string }).jobId;
    const rows = await query<Record<string, unknown>>(
      `SELECT job_id, issue_id, status, current_stage, round, attempt, actor, bypass_min_queue,
              error_summary, error_type, retryable, meta_json, started_at, finished_at, heartbeat_at, created_at
       FROM repair_jobs WHERE job_id = $1`,
      [jobId]
    );
    const row = rows.rows[0];
    if (!row) return reply.code(404).send(apiError(404, "job not found"));
    const includeDiagnostics = request.adminRole === "admin";
    return apiOk({
      jobId: row.job_id,
      issueId: row.issue_id,
      status: row.status,
      stage: row.current_stage || "",
      round: Number(row.round || 0),
      attempt: Number(row.attempt || 0),
      actor: row.actor,
      bypassMinQueue: row.bypass_min_queue === true,
      errorSummary: includeDiagnostics ? row.error_summary || "" : "",
      errorType: row.error_type || "",
      retryable: row.retryable === true,
      meta: includeDiagnostics ? row.meta_json || {} : publicRepairJobMeta(row.meta_json),
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      heartbeatAt: row.heartbeat_at,
      createdAt: row.created_at,
      /** 终态标记：前端据此停止轮询 */
      done: ["completed", "failed", "waiting"].includes(String(row.status || ""))
    });
  });

  app.get("/api/v1/admin/repair/samples/:sampleId", { preHandler: viewerRequired }, async (request, reply) => {
    const sampleId = (request.params as { sampleId: string }).sampleId;
    const rows = await query<Record<string, unknown>>(
      `SELECT sample_id, issue_id, school_id, school_name, school_system_type, source_url_host,
              content_sha256, sanitizer_version, sanitized_content, created_at
       FROM failure_samples WHERE sample_id = $1 LIMIT 1`,
      [sampleId]
    );
    const row = rows.rows[0];
    if (!row) return reply.code(404).send(apiError(404, "样本不存在"));
    return apiOk({
      sampleId: String(row.sample_id),
      issueId: String(row.issue_id || ""),
      schoolId: String(row.school_id || ""),
      schoolName: String(row.school_name || ""),
      schoolSystemType: String(row.school_system_type || ""),
      sourceUrlHost: String(row.source_url_host || ""),
      contentSha256: String(row.content_sha256 || ""),
      sanitizerVersion: Number(row.sanitizer_version || 1),
      content: String(row.sanitized_content || ""),
      createdAt: row.created_at ? new Date(String(row.created_at)).getTime() : 0
    });
  });

  app.post("/api/v1/admin/repair/issues/:id/reset-backoff", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const issueId = (request.params as { id: string }).id;
    const res = await query(
      `UPDATE repair_issues
       SET repair_attempt_count = 0, next_repair_at = NULL, auto_repair_state = 'enabled', updated_at = now()
       WHERE issue_id = $1 RETURNING issue_id`,
      [issueId]
    );
    if (!res.rowCount) return reply.code(404).send(apiError(404, "修复问题不存在"));
    await addIssueEventFn({
      issueId,
      stage: "SAMPLE_READY",
      actor: request.adminUser || "admin",
      source: "admin_action",
      message: "管理员已重置退避窗口与失败计数，重新开启自动修复"
    });
    return apiOk({ reset: true, issueId });
  });

  app.post("/api/v1/admin/repair/issues/:id/state", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const issueId = (request.params as { id: string }).id;
    const body = (request.body || {}) as Record<string, unknown>;
    const state = String(body.state || "").trim();
    if (!["enabled", "needs_human"].includes(state)) {
      return reply.code(400).send(apiError(400, "state 仅支持 enabled 或 needs_human"));
    }
    const res = await query(
      `UPDATE repair_issues
       SET auto_repair_state = $2,
           next_repair_at = CASE WHEN $2 = 'enabled' THEN NULL ELSE next_repair_at END,
           updated_at = now()
       WHERE issue_id = $1 RETURNING issue_id`,
      [issueId, state]
    );
    if (!res.rowCount) return reply.code(404).send(apiError(404, "修复问题不存在"));
    await addIssueEventFn({
      issueId,
      stage: "SAMPLE_READY",
      actor: request.adminUser || "admin",
      source: "admin_action",
      message: state === "needs_human" ? "管理员将工单标记为人工接管" : "管理员恢复工单自动修复"
    });
    return apiOk({ issueId, autoRepairState: state });
  });

  app.post("/api/v1/admin/repair/issues/:id/reclassify", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const issueId = (request.params as { id: string }).id;
    const body = (request.body || {}) as Record<string, unknown>;
    const repairDomain = String(body.repairDomain || "PARSER_FAILURE").trim();
    const targetType = String(body.targetType || "parser").trim();
    const affectedCategory = String(body.affectedCategory || (targetType === "parser" ? "parsers" : "js")).trim();
    const affectedScriptName = safeSegment(String(body.affectedScriptName || "zhengfang.js")) || "zhengfang.js";
    const schoolSystemType = normalizeSystemType(String(body.schoolSystemType || ""));
    const res = await query(
      `UPDATE repair_issues
       SET repair_domain = $2,
           target_type = $3,
           affected_category = $4,
           affected_script_name = $5,
           affected_script_id = $6,
           school_system_type = CASE WHEN $7 = 'UNKNOWN' THEN school_system_type ELSE $7 END,
           auto_repair_state = 'enabled',
           next_repair_at = NULL,
           reclassified_by = $8,
           reclassified_at = now(),
           updated_at = now()
       WHERE issue_id = $1 RETURNING issue_id`,
      [
        issueId,
        repairDomain,
        targetType,
        affectedCategory,
        affectedScriptName,
        scriptId(affectedCategory, affectedScriptName),
        schoolSystemType,
        request.adminUser || "admin"
      ]
    );
    if (!res.rowCount) return reply.code(404).send(apiError(404, "修复问题不存在"));
    await addIssueEventFn({
      issueId,
      stage: "CLASSIFIED",
      actor: request.adminUser || "admin",
      source: "admin_reclassify",
      message: `管理员人工改判分类：${repairDomain} / ${targetType} -> ${affectedScriptName}`
    });
    return apiOk({ issueId, repairDomain, targetType, affectedScriptName });
  });

  app.post("/api/v1/admin/repair/issues/:id/delete", { preHandler: operatorRequired }, async (request) => {
    const issueId = (request.params as { id: string }).id;
    // 五张表必须同事务删除：此前逐条裸跑，中途失败会留下引用已删 issue 的孤儿数据。
    await withTx(async (client) => {
      await client.query("DELETE FROM repair_issue_events WHERE issue_id = $1", [issueId]);
      await client.query("DELETE FROM failure_samples WHERE issue_id = $1", [issueId]);
      await client.query("DELETE FROM runner_reports WHERE issue_id = $1", [issueId]);
      await client.query("DELETE FROM repair_jobs WHERE issue_id = $1", [issueId]);
      await client.query("DELETE FROM repair_issues WHERE issue_id = $1", [issueId]);
    });
    return apiOk({ deleted: true });
  });

  app.get("/api/v1/admin/scripts", { preHandler: viewerRequired }, async () => {
    const rows = await query(
      `SELECT r.*, a.content_sha256, a.signature, parent.version AS parent_version,
         COALESCE(metrics.verified_count,0) AS verified_count,
         COALESCE(metrics.trial_passed_count,0) AS trial_passed_count,
         COALESCE(metrics.activated_count,0) AS activated_count,
         COALESCE(metrics.failed_count,0) AS failed_count,
         COALESCE(metrics.quarantined_count,0) AS quarantined_count,
         COALESCE(metrics.rolled_back_count,0) AS rolled_back_count
       FROM script_releases r
       JOIN script_artifacts a ON a.release_id = r.release_id
       LEFT JOIN script_releases parent ON parent.release_id = r.parent_release_id
       LEFT JOIN (
         SELECT release_id,
           SUM(event_count) FILTER (WHERE event_type = 'verified') AS verified_count,
           SUM(event_count) FILTER (WHERE event_type = 'trial_passed') AS trial_passed_count,
           SUM(event_count) FILTER (WHERE event_type = 'activated') AS activated_count,
           SUM(event_count) FILTER (WHERE event_type = 'failed') AS failed_count,
           SUM(event_count) FILTER (WHERE event_type = 'quarantined') AS quarantined_count,
           SUM(event_count) FILTER (WHERE event_type = 'rolled_back') AS rolled_back_count
         FROM script_activation_metrics GROUP BY release_id
       ) metrics ON metrics.release_id = r.release_id
       ORDER BY r.created_at DESC LIMIT 300`
    );
    return apiOk({ list: rows.rows.map(formatRelease) });
  });

  app.post("/api/v1/admin/scripts/uploads", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    try {
      const result = await createUploadedScriptReleaseFn(
        (request.body || {}) as ScriptUploadInput,
        request.adminUser || "admin"
      );
      pushAdminLog("info", "script candidate uploaded", {
        source: "script-release",
        actor: request.adminUser || "admin",
        releaseId: result.releaseId,
        scriptKey: result.scriptKey
      });
      return apiOk(result);
    } catch (error) {
      return sendScriptReleaseError(reply, error);
    }
  });

  app.post("/api/v1/admin/scripts/releases/:id/revalidate", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const releaseId = (request.params as { id: string }).id;
    try {
      const result = await revalidateScriptReleaseFn(
        releaseId,
        (request.body || {}) as Partial<ScriptUploadInput>,
        request.adminUser || "admin"
      );
      return apiOk(result);
    } catch (error) {
      return sendScriptReleaseError(reply, error);
    }
  });

  app.get("/api/v1/admin/scripts/releases/:id", { preHandler: viewerRequired }, async (request, reply) => {
    const releaseId = (request.params as { id: string }).id;
    const releaseResult = await query(
      `SELECT r.*, a.content, a.content_sha256, a.signature, a.alg,
         parent.version AS parent_version, parent_artifact.content AS parent_content
       FROM script_releases r
       JOIN script_artifacts a ON a.release_id = r.release_id
       LEFT JOIN script_releases parent ON parent.release_id = r.parent_release_id
       LEFT JOIN script_artifacts parent_artifact ON parent_artifact.release_id = parent.release_id
       WHERE r.release_id = $1 LIMIT 1`,
      [releaseId]
    );
    const release = releaseResult.rows[0];
    if (!release) return reply.code(404).send(apiError(404, "脚本版本不存在"));
    const [dependencies, validations, audits, metrics] = await Promise.all([
      query(
        `SELECT d.load_order,dr.release_id,dr.name,dr.version,da.content_sha256
         FROM script_release_dependencies d
         JOIN script_releases dr ON dr.release_id = d.dependency_release_id
         JOIN script_artifacts da ON da.release_id = dr.release_id
         WHERE d.release_id = $1 ORDER BY d.load_order`,
        [releaseId]
      ),
      query("SELECT * FROM script_manual_validations WHERE release_id = $1 ORDER BY created_at DESC", [releaseId]),
      query("SELECT actor,action,detail_json,created_at FROM audit_logs WHERE target_type = 'script_release' AND target_id = $1 ORDER BY created_at DESC", [releaseId]),
      query(
        `SELECT metric_date,school_id,school_system_type,event_type,error_code,SUM(event_count)::bigint AS event_count,MAX(last_event_at) AS last_event_at
         FROM script_activation_metrics WHERE release_id = $1
         GROUP BY metric_date,school_id,school_system_type,event_type,error_code
         ORDER BY metric_date DESC,last_event_at DESC`,
        [releaseId]
      )
    ]);
    return apiOk({
      release: formatRelease(release),
      content: release.content || "",
      parentContent: release.parent_content || "",
      validationReport: release.validation_report_json || {},
      dependencies: dependencies.rows,
      manualValidations: validations.rows,
      timeline: audits.rows,
      activationMetrics: metrics.rows
    });
  });

  app.get("/api/v1/admin/scripts/activation-metrics", { preHandler: viewerRequired }, async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const releaseId = String(q.releaseId || "").trim();
    const rows = await query(
      `SELECT m.metric_date,m.release_id,r.script_key,r.name,m.school_id,m.school_system_type,
         m.event_type,m.error_code,SUM(m.event_count)::bigint AS event_count,MAX(m.last_event_at) AS last_event_at
       FROM script_activation_metrics m
       JOIN script_releases r ON r.release_id = m.release_id
       WHERE ($1 = '' OR m.release_id = $1)
       GROUP BY m.metric_date,m.release_id,r.script_key,r.name,m.school_id,m.school_system_type,m.event_type,m.error_code
       ORDER BY m.metric_date DESC,last_event_at DESC LIMIT 1000`,
      [releaseId]
    );
    return apiOk({ list: rows.rows });
  });

  app.get("/api/v1/admin/unmatched-schools", { preHandler: viewerRequired }, async () => {
    const rows = await query(
      `SELECT sp.school_id,sp.school_name,sp.school_system_type,sp.status,sp.updated_at,
         COALESCE(samples.sample_count,0) AS sample_count,
         generic_release.release_id AS generic_release_id,
         generic_release.name AS generic_script_name,
         school_release.release_id AS school_release_id,
         school_release.name AS school_script_name,
         school_release.release_stage AS school_release_stage,
         school_release.validation_status AS school_validation_status,
         sp.created_from_issue_id
       FROM school_profiles sp
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS sample_count FROM failure_samples fs
         WHERE fs.school_id = sp.school_id AND fs.has_user_consent = true AND fs.sanitized_content <> ''
       ) samples ON true
       LEFT JOIN LATERAL (
         SELECT release_id,name FROM script_releases
         WHERE category = 'parsers' AND scope_kind = 'system' AND scope_id = sp.school_system_type
           AND release_stage IN ('active','canary') AND status = 'enabled' AND kill_switch = false
         ORDER BY CASE WHEN release_stage = 'active' THEN 2 ELSE 1 END DESC,version DESC LIMIT 1
       ) generic_release ON true
       LEFT JOIN LATERAL (
         SELECT release_id,name,release_stage,validation_status FROM script_releases
         WHERE category = 'parsers' AND scope_kind = 'school' AND scope_id = sp.school_id
         ORDER BY created_at DESC LIMIT 1
       ) school_release ON true
       ORDER BY sample_count DESC,sp.updated_at DESC LIMIT 500`
    );
    return apiOk({ list: rows.rows });
  });

  app.get("/api/v1/admin/script_content", { preHandler: viewerRequired }, async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const row = await query("SELECT content FROM script_artifacts WHERE name = $1 ORDER BY version DESC LIMIT 1", [q.scriptName || q.name || ""]);
    return apiOk({ content: row.rows[0]?.content || "" });
  });

  app.post("/api/v1/admin/scripts/releases/:id/run-golden", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const releaseId = (request.params as { id: string }).id;
    try {
      const result = await runGoldenSuiteForRelease(releaseId, request.adminUser || "admin");
      return apiOk(result);
    } catch (error) {
      return sendScriptReleaseError(reply, error);
    }
  });

  app.post("/api/v1/admin/scripts/releases/:id/promote-system", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const releaseId = (request.params as { id: string }).id;
    const relRes = await query<Record<string, unknown>>(
      `SELECT r.*, a.content FROM script_releases r
       JOIN script_artifacts a ON a.release_id = r.release_id
       WHERE r.release_id = $1 LIMIT 1`,
      [releaseId]
    );
    const rel = relRes.rows[0];
    if (!rel) return reply.code(404).send(apiError(404, "脚本版本不存在"));
    const systemType = normalizeSystemType(String(rel.school_system_type || ""));
    if (systemType === "UNKNOWN") {
      return reply.code(400).send(apiError(400, "缺少明确的教务系统类型，无法提升至系统通用轨道"));
    }
    const created = await createPendingRelease({
      issueId: String(rel.issue_id || ""),
      scriptId: String(rel.script_id || ""),
      targetType: String(rel.target_type || "parser"),
      category: String(rel.category || "parsers"),
      name: String(rel.name || ""),
      content: String(rel.content || ""),
      changelog: `Promoted from school release ${releaseId} to system ${systemType}`,
      actor: request.adminUser || "admin",
      schoolId: "",
      schoolSystemType: systemType,
      validationStatus: "no_baseline",
      qualityScore: Number(rel.quality_score || 0),
      validationReport: (rel.validation_report_json as Record<string, unknown>) || {}
    });
    await query(
      "INSERT INTO audit_logs(actor, action, target_type, target_id, detail_json) VALUES ($1,'promote_to_system','script_release',$2,$3::jsonb)",
      [request.adminUser || "admin", created.releaseId, JSON.stringify({ fromReleaseId: releaseId, systemType })]
    );
    return apiOk(created);
  });

  app.post("/api/v1/admin/scripts/auto-rollback/run", { preHandler: operatorRequired }, async (request: AdminRequest) => {
    const res = await runAutoRollbackSweep();
    pushAdminLog("info", "手动触发自动熔断巡检", { source: "auto-rollback-guard", actor: request.adminUser || "admin", ...res });
    return apiOk(res);
  });

  app.post("/api/v1/admin/scripts/releases", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    const releaseId = String(body.releaseId || "");
    const targetStage = String(body.releaseStage || body.stage || "canary");
    const rolloutPercent = targetStage === "active" ? 100 : Number(body.rolloutPercent ?? 10);
    if (!releaseId) return reply.code(400).send(apiError(400, "缺少 releaseId"));
    try {
      // acknowledgeNoBaseline：候选沙箱通过但没有黄金用例可回归时，需要管理端显式确认后才放行
      const result = await publishScriptReleaseFn(releaseId, targetStage, rolloutPercent, request.adminUser || "admin", {
        acknowledgeNoBaseline: body.acknowledgeNoBaseline === true,
        ...(body.allowFullSchoolCanary === true ? { allowFullSchoolCanary: true } : {})
      });
      await recordPublishedIssue(result, request.adminUser || "admin");
      pushAdminLog("info", "script release published", { source: "script-release", actor: request.adminUser || "admin", releaseId, stage: targetStage, rolloutPercent });
      return apiOk(result);
    } catch (error) {
      return sendScriptReleaseError(reply, error);
    }
  });

  app.post("/api/v1/admin/promote_script", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const body = (request.body || {}) as Record<string, unknown>;
    const releaseId = String(body.releaseId || "");
    if (!releaseId) return reply.code(400).send(apiError(400, "旧版按脚本名发布已停用，请提供 releaseId"));
    const stage = String(body.stage || body.pushMode || "active");
    const rolloutPercent = stage === "active" ? 100 : Number(body.rolloutPercent ?? 10);
    try {
      const result = await publishScriptReleaseFn(releaseId, stage, rolloutPercent, request.adminUser || "admin");
      await recordPublishedIssue(result, request.adminUser || "admin");
      return apiOk({ ...result, promoted: true });
    } catch (error) {
      return sendScriptReleaseError(reply, error);
    }
  });

  app.post("/api/v1/admin/scripts/releases/:id/rollback", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const releaseId = (request.params as { id: string }).id;
    try {
      const result = await rollbackScriptReleaseFn(releaseId, request.adminUser || "admin");
      await recordRolledBackIssue(result, request.adminUser || "admin");
      pushAdminLog("warning", "script release rolled back", { source: "script-release", actor: request.adminUser || "admin", releaseId, parentReleaseId: result.parentReleaseId });
      return apiOk({ ...result, rolledBack: true });
    } catch (error) {
      return sendScriptReleaseError(reply, error);
    }
  });

  app.post("/api/v1/admin/rollback_script", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const body = (request.body || {}) as Record<string, string>;
    const releaseId = String(body.releaseId || "");
    if (!releaseId) return reply.code(400).send(apiError(400, "旧版按脚本名回滚已停用，请提供 releaseId"));
    try {
      const result = await rollbackScriptReleaseFn(releaseId, request.adminUser || "admin");
      await recordRolledBackIssue(result, request.adminUser || "admin");
      return apiOk({ ...result, rolledBack: true });
    } catch (error) {
      return sendScriptReleaseError(reply, error);
    }
  });

  app.post("/api/v1/admin/scripts/releases/:id/disable", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const releaseId = (request.params as { id: string }).id;
    const body = (request.body || {}) as Record<string, unknown>;
    try {
      const result = await disableScriptReleaseFn(releaseId, String(body.reason || ""), request.adminUser || "admin");
      if (result.issueId) {
        await setIssueStage(result.issueId, "DISABLED", "release disabled");
        await addIssueEvent({ issueId: result.issueId, stage: "DISABLED", actor: request.adminUser || "admin", message: `disabled ${releaseId}` });
      }
      return apiOk({ ...result, disabled: true });
    } catch (error) {
      return sendScriptReleaseError(reply, error);
    }
  });

  app.get("/api/v1/admin/script_history", { preHandler: viewerRequired }, async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const scriptName = String(q.scriptName || q.script_name || "").trim();
    if (!scriptName) {
      return apiError(400, "缺少 scriptName");
    }
    const limit = Math.max(1, Math.min(500, Number(q.limit || 200)));
    const releases = await query(
      `SELECT
         r.release_id,
         r.name,
         r.version,
         r.release_stage,
         r.parent_release_id,
         pr.version AS parent_version,
         r.issue_id,
         r.changelog,
         r.created_at,
         r.approved_at,
         r.published_at,
         r.approved_by,
         a.created_by,
         i.school_id,
         i.school_name
       FROM script_releases r
       LEFT JOIN script_releases pr ON pr.release_id = r.parent_release_id
       LEFT JOIN script_artifacts a ON a.release_id = r.release_id
       LEFT JOIN repair_issues i ON i.issue_id = r.issue_id
       WHERE r.name = $1
       ORDER BY r.created_at DESC
       LIMIT $2`,
      [scriptName, limit]
    );
    const audits = await query(
      `SELECT
         al.actor,
         al.action,
         al.created_at AS audit_created_at,
         al.detail_json->>'stage' AS detail_stage,
         al.detail_json->>'parentReleaseId' AS detail_parent_release_id,
         r.release_id,
         r.name,
         r.version,
         r.release_stage,
         r.parent_release_id,
         pr.version AS parent_version,
         r.issue_id,
         r.approved_by,
         r.published_at,
         i.school_id,
         i.school_name
       FROM audit_logs al
       JOIN script_releases r ON r.release_id = al.target_id
       LEFT JOIN script_releases pr ON pr.release_id = r.parent_release_id
       LEFT JOIN repair_issues i ON i.issue_id = r.issue_id
       WHERE al.target_type = 'script_release'
         AND al.action IN ('publish_release', 'rollback_release')
         AND r.name = $1
       ORDER BY al.created_at DESC
       LIMIT $2`,
      [scriptName, Math.max(limit * 2, 20)]
    );
    const list = buildScriptHistoryEntries({
      scriptName,
      releaseRows: releases.rows as Array<Record<string, unknown>>,
      auditRows: audits.rows as Array<Record<string, unknown>>,
      limit
    });
    return apiOk({ list });
  });

  // 历史原始日志可能含有升级前留下的供应商密钥或 SSE 查询凭证。
  app.get("/api/v1/admin/runtime_logs", { preHandler: adminRequired }, async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const source = String(q.source || "all").trim() || "all";
    const limit = Math.max(1, Math.min(20000, Number(q.limit || 1000)));
    const payload = await loadRuntimeLogsPayload(source, limit);
    return apiOk(payload);
  });

  // --- App APK 分发、灰度放量与多镜像线路热切管理 ---
  app.get("/api/v1/admin/app-releases", { preHandler: viewerRequired }, async (request) => {
    const q = (request.query || {}) as Record<string, string | undefined>;
    const list = await listAppReleases(q.channel);
    const activeStable = list.find((item) => item.channel === "stable" && item.status === "active") || null;
    const canaryStable = list.find((item) => item.channel === "stable" && item.status === "canary") || null;
    const activeBeta = list.find((item) => item.channel === "beta" && (item.status === "active" || item.status === "canary")) || null;
    return apiOk({
      list,
      summary: {
        total: list.length,
        activeStableVersion: activeStable?.versionName || "",
        canaryStableVersion: canaryStable ? `${canaryStable.versionName} (${canaryStable.rolloutPercent}%)` : "",
        activeBetaVersion: activeBeta?.versionName || "",
        staticVersionJsonPath: config.appVersionJsonOutputPath,
        ciSyncConfigured: Boolean(config.appReleaseSyncToken),
        downloadPageUrl: config.appDownloadPageUrl
      },
      activeStablePayload: activeStable ? buildClientUpdatePayload(activeStable) : null
    });
  });

  app.post("/api/v1/admin/app-releases/upsert", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const body = (request.body || {}) as AppReleaseUpsertInput;
    try {
      const saved = await upsertAppRelease(body, request.adminUser || "admin");
      pushAdminLog("info", `保存 App 版本 ${saved.versionName} (${saved.channel})`, {
        source: "app-release",
        releaseId: saved.releaseId,
        versionCode: saved.versionCode,
        status: saved.status
      });
      return apiOk({ release: saved, clientPayload: buildClientUpdatePayload(saved) });
    } catch (error) {
      return reply.code(400).send(apiError(400, error instanceof Error ? error.message : "保存 App 版本失败"));
    }
  });

  app.post("/api/v1/admin/app-releases/:releaseId/publish", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const params = (request.params || {}) as Record<string, string>;
    const body = (request.body || {}) as { stage?: string; rolloutPercent?: number };
    try {
      const stage = body.stage === "canary" ? "canary" : "active";
      const updated = await publishAppRelease(
        params.releaseId,
        { stage, rolloutPercent: body.rolloutPercent },
        request.adminUser || "admin"
      );
      pushAdminLog("info", `发布 App 版本 ${updated.versionName} -> ${updated.status} (${updated.rolloutPercent}%)`, {
        source: "app-release",
        releaseId: updated.releaseId
      });
      return apiOk({ release: updated, clientPayload: buildClientUpdatePayload(updated) });
    } catch (error) {
      return reply.code(400).send(apiError(400, error instanceof Error ? error.message : "发布 App 版本失败"));
    }
  });

  app.post("/api/v1/admin/app-releases/:releaseId/pause", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const params = (request.params || {}) as Record<string, string>;
    const body = (request.body || {}) as { rollbackPrevious?: boolean };
    try {
      const result = await pauseAppRelease(
        params.releaseId,
        { rollbackPrevious: body.rollbackPrevious !== false },
        request.adminUser || "admin"
      );
      pushAdminLog("warn", `撤回/暂停 App 版本 ${result.paused.versionName}`, {
        source: "app-release",
        releaseId: result.paused.releaseId,
        restoredVersion: result.restored?.versionName || ""
      });
      return apiOk(result);
    } catch (error) {
      return reply.code(400).send(apiError(400, error instanceof Error ? error.message : "撤回 App 版本失败"));
    }
  });

  app.post("/api/v1/admin/app-releases/:releaseId/mirrors", { preHandler: operatorRequired }, async (request: AdminRequest, reply) => {
    const params = (request.params || {}) as Record<string, string>;
    const body = (request.body || {}) as { mirrors?: unknown[] };
    try {
      const updated = await updateAppReleaseMirrors(
        params.releaseId,
        Array.isArray(body.mirrors) ? body.mirrors : [],
        request.adminUser || "admin"
      );
      pushAdminLog("info", `热切 App 版本 ${updated.versionName} 镜像线路优先级`, {
        source: "app-release",
        releaseId: updated.releaseId,
        primaryMirror: updated.mirrors.find((item) => item.enabled)?.label || ""
      });
      return apiOk({ release: updated, clientPayload: buildClientUpdatePayload(updated) });
    } catch (error) {
      return reply.code(400).send(apiError(400, error instanceof Error ? error.message : "热切镜像线路失败"));
    }
  });

  app.post("/api/v1/admin/app-releases/:releaseId/probe", { preHandler: viewerRequired }, async (request: AdminRequest, reply) => {
    const params = (request.params || {}) as Record<string, string>;
    const all = await listAppReleases();
    const target = all.find((item) => item.releaseId === params.releaseId);
    if (!target) {
      return reply.code(404).send(apiError(404, "未找到指定 App 版本"));
    }
    const results = await Promise.all(target.mirrors.map((mirror) => probeMirrorEndpoint(mirror)));
    return apiOk({
      releaseId: target.releaseId,
      versionName: target.versionName,
      probedAt: Date.now(),
      results
    });
  });
}

type AdminUserRow = {
  username: string;
  password_hash: string;
  password_salt: string;
  is_builtin: boolean;
  role?: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  last_login_at: Date | string | null;
};

/** 解析数据库角色或管理员提交的角色，未知值不授予权限。 */
function parseAdminRole(value: unknown): AdminRole | null {
  return value === "admin" || value === "operator" || value === "viewer" ? value : null;
}

function hashAdminPassword(password: string, salt: string): string {
  return sha256(`${salt}:${password}`);
}

async function ensureBuiltinAdminUser(): Promise<void> {
  const username = config.adminUsername.trim();
  if (!username) return;
  const existing = await findAdminUser(username);
  if (existing) return;
  const salt = id("salt");
  await query(
    `INSERT INTO admin_users(username, password_hash, password_salt, is_builtin)
     VALUES ($1,$2,$3,true)
     ON CONFLICT (username) DO NOTHING`,
    [username, hashAdminPassword(config.adminPassword, salt), salt]
  );
}

async function findAdminUser(username: string): Promise<{
  username: string;
  passwordHash: string;
  passwordSalt: string;
  isBuiltin: boolean;
  role: AdminRole | null;
  createdAt: string;
} | null> {
  const normalized = username.trim();
  if (!normalized) return null;
  // 转为文本交还给 PostgreSQL 比较，避免 JavaScript Date 截断数据库微秒精度。
  const result = await query<Omit<AdminUserRow, "created_at"> & { created_at: string }>(
    "SELECT username, password_hash, password_salt, is_builtin, role, created_at::text AS created_at FROM admin_users WHERE username = $1",
    [normalized]
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    username: row.username,
    passwordHash: row.password_hash,
    passwordSalt: row.password_salt,
    isBuiltin: Boolean(row.is_builtin),
    role: parseAdminRole(row.role),
    createdAt: row.created_at
  };
}

async function listAdminUsers(): Promise<Array<Record<string, unknown>>> {
  const result = await query<Omit<AdminUserRow, "password_hash" | "password_salt">>(
    `SELECT username, is_builtin, role, created_at, updated_at, last_login_at
     FROM admin_users
     ORDER BY is_builtin DESC, created_at ASC`
  );
  return result.rows.map((row) => ({
    username: row.username,
    isBuiltin: Boolean(row.is_builtin),
    role: parseAdminRole(row.role),
    createdAt: row.created_at ? new Date(String(row.created_at)).getTime() : 0,
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).getTime() : 0,
    lastLoginAt: row.last_login_at ? new Date(String(row.last_login_at)).getTime() : 0
  }));
}

async function createAdminUser(username: string, password: string, role: AdminRole): Promise<{ ok: boolean; code: number; msg: string }> {
  const normalized = username.trim();
  if (!normalized) return { ok: false, code: 400, msg: "账号不能为空" };
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(normalized)) {
    return { ok: false, code: 400, msg: "账号仅支持 3-32 位字母、数字、下划线、点和横杠" };
  }
  if (password.trim().length < 4) {
    return { ok: false, code: 400, msg: "密码至少 4 位" };
  }
  const existing = await findAdminUser(normalized);
  if (existing) return { ok: false, code: 409, msg: "账号已存在" };
  const salt = id("salt");
  await query(
    `INSERT INTO admin_users(username, password_hash, password_salt, is_builtin, role, created_at, updated_at)
     VALUES ($1,$2,$3,false,$4,clock_timestamp(),clock_timestamp())`,
    [normalized, hashAdminPassword(password, salt), salt, role]
  );
  return { ok: true, code: 200, msg: "ok" };
}

async function renameAdminUser(oldUsername: string, newUsername: string): Promise<{ ok: boolean; code: number; msg: string }> {
  const oldName = oldUsername.trim();
  const nextName = newUsername.trim();
  if (!oldName || !nextName) return { ok: false, code: 400, msg: "账号不能为空" };
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(nextName)) {
    return { ok: false, code: 400, msg: "新账号仅支持 3-32 位字母、数字、下划线、点和横杠" };
  }
  const target = await findAdminUser(oldName);
  if (!target) return { ok: false, code: 404, msg: "账号不存在" };
  if (target.isBuiltin) return { ok: false, code: 400, msg: "内置管理员账号不允许改名" };
  const duplicate = await findAdminUser(nextName);
  if (duplicate) return { ok: false, code: 409, msg: "新账号已存在" };
  const renamed = await withTx(async (client) => {
    const updated = await client.query(
      "UPDATE admin_users SET username = $2, updated_at = now() WHERE username = $1 AND created_at = $3::timestamptz",
      [oldName, nextName, target.createdAt]
    );
    if (!updated.rowCount) return false;
    // 目标名可能留有其他账号的孤儿会话，不能随改名被新身份继承。
    await client.query("DELETE FROM admin_sessions WHERE username = $1", [nextName]);
    await client.query(
      "UPDATE admin_sessions SET username = $2 WHERE username = $1 AND created_at >= $3::timestamptz",
      [oldName, nextName, target.createdAt]
    );
    return true;
  });
  if (!renamed) return { ok: false, code: 404, msg: "账号不存在" };
  return { ok: true, code: 200, msg: "ok" };
}

async function updateAdminUserPassword(username: string, newPassword: string): Promise<{ ok: boolean; code: number; msg: string }> {
  const normalized = username.trim();
  if (!normalized) return { ok: false, code: 400, msg: "账号不能为空" };
  if (newPassword.trim().length < 4) return { ok: false, code: 400, msg: "密码至少 4 位" };
  const target = await findAdminUser(normalized);
  if (!target) return { ok: false, code: 404, msg: "账号不存在" };
  const salt = id("salt");
  const changed = await withTx(async (client) => {
    const updated = await client.query(
      `UPDATE admin_users SET password_hash = $2, password_salt = $3, updated_at = now()
       WHERE username = $1 AND created_at = $4::timestamptz`,
      [normalized, hashAdminPassword(newPassword, salt), salt, target.createdAt]
    );
    if (!updated.rowCount) return false;
    // 持有与登录相同的账号行锁，随后用新语句撤销先于改密提交的会话。
    await client.query("DELETE FROM admin_sessions WHERE username = $1", [normalized]);
    return true;
  });
  if (!changed) return { ok: false, code: 404, msg: "账号不存在" };
  return { ok: true, code: 200, msg: "ok" };
}

async function deleteAdminUser(username: string, actor: string): Promise<{ ok: boolean; code: number; msg: string }> {
  const normalized = username.trim();
  if (!normalized) return { ok: false, code: 400, msg: "账号不能为空" };
  if (normalized === actor.trim()) return { ok: false, code: 400, msg: "不允许删除当前登录账号" };
  const target = await findAdminUser(normalized);
  if (!target) return { ok: false, code: 404, msg: "账号不存在" };
  if (target.isBuiltin) return { ok: false, code: 400, msg: "内置管理员账号不允许删除" };
  const deleted = await withTx(async (client) => {
    const removed = await client.query(
      "DELETE FROM admin_users WHERE username = $1 AND created_at = $2::timestamptz",
      [normalized, target.createdAt]
    );
    if (!removed.rowCount) return false;
    await client.query("DELETE FROM admin_sessions WHERE username = $1", [normalized]);
    return true;
  });
  if (!deleted) return { ok: false, code: 404, msg: "账号不存在" };
  return { ok: true, code: 200, msg: "ok" };
}

/** 每次鉴权联查未过期会话和现存账号，读取当前角色。 */
async function loadAdminIdentity(token: string): Promise<AdminIdentity | null> {
  if (!token) return null;
  const result = await query<{ username: string; role: unknown }>(
    `SELECT u.username, u.role
     FROM admin_sessions s
     JOIN admin_users u ON u.username = s.username
     WHERE s.token = $1 AND s.expires_at > now() AND s.created_at >= u.created_at`,
    [token]
  );
  const user = result.rows[0];
  if (!user) return null;
  const role = parseAdminRole(user.role);
  return role ? { username: user.username, role } : null;
}

/** 在执行路由处理器前校验请求所需权限。 */
function requireAdminRole(minimumRole: AdminRole) {
  return async (request: AdminRequest, reply: FastifyReply): Promise<void> => {
    reply.header("Cache-Control", "no-store");
    const identity = await loadAdminIdentity(getBearer(request));
    if (!identity) {
      reply.code(401).send(apiError(401, "登录状态已失效，请重新登录"));
      return;
    }
    if (adminRoleLevel[identity.role] < adminRoleLevel[minimumRole]) {
      reply.code(403).send(apiError(403, "当前账号没有执行此操作的权限"));
      return;
    }
    request.adminUser = identity.username;
    request.adminRole = identity.role;
  };
}

function getBearer(request: FastifyRequest): string {
  const header = request.headers.authorization || "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

function cleanupEventStreamTokens(): void {
  const now = Date.now();
  for (const [token, info] of eventStreamTokens.entries()) {
    if (info.expiresAt <= now) eventStreamTokens.delete(token);
  }
}

/**
 * 写入管理后台内存日志缓冲区。
 * 该缓冲区是 `runtime_logs?source=admin` 的数据来源，同时也会参与“全部来源”聚合。
 */
function pushAdminLog(level: string, message: string, extra: Record<string, unknown> = {}): void {
  const entry: AdminBufferEntry = {
    id: id("admin_log"),
    level,
    message,
    extra,
    createdAt: Date.now()
  };
  adminLogBuffer.push(entry);
  if (adminLogBuffer.length > config.adminLogBufferLimit) {
    adminLogBuffer.splice(0, adminLogBuffer.length - config.adminLogBufferLimit);
  }
  publishAdminEvent("runtime.log", {
    source: "admin",
    level,
    line: formatAdminBufferLine(entry)
  });
}

/**
 * 从文件尾部读取指定行数。
 * 只读取最后一个窗口的字节，避免大日志文件被一次性全部读入内存。
 */
async function readTailLinesFromFile(filePath: string, maxLines: number): Promise<{ lines: string[]; exists: boolean }> {
  if (!filePath) return { lines: [], exists: false };
  try {
    const stats = await fs.promises.stat(filePath);
    if (!stats.isFile()) return { lines: [], exists: false };
    if (stats.size <= 0) return { lines: [], exists: true };
    const readBytes = Math.min(stats.size, config.runtimeLogReadBytes);
    const handle = await fs.promises.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(readBytes);
      await handle.read(buffer, 0, readBytes, stats.size - readBytes);
      const lines = buffer
        .toString("utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-maxLines);
      return { lines, exists: true };
    } finally {
      await handle.close();
    }
  } catch {
    return { lines: [], exists: false };
  }
}

/**
 * 组装运行日志页的统一响应。
 * 兼容旧版 Node 实现的字段集合，保证当前 `admin.js` 可直接消费。
 */
async function loadRuntimeLogsPayload(source: string, limit: number) {
  const files: Record<RuntimeLogSourceKey, string> = {
    backend: config.backendMirrorLogFile,
    nginx_access: config.nginxAccessLogFile,
    nginx_error: config.nginxErrorLogFile,
    admin: "adminLogBuffer"
  };
  const memoryLines = adminLogBuffer.slice(-limit).map((item) => formatAdminBufferLine(item));
  if (source === "admin") {
    return buildRuntimeLogPayload({
      requestedSource: source,
      resolvedSource: "admin",
      requestedLimit: limit,
      files,
      lines: memoryLines,
      sourceCounts: { admin: memoryLines.length },
      missingSources: []
    });
  }
  if (source === "backend" || source === "nginx_access" || source === "nginx_error") {
    const result = await readTailLinesFromFile(files[source], limit);
    return buildRuntimeLogPayload({
      requestedSource: source,
      resolvedSource: source,
      requestedLimit: limit,
      files,
      lines: result.lines,
      sourceCounts: { [source]: result.lines.length },
      missingSources: result.exists ? [] : [source]
    });
  }
  const backendResult = await readTailLinesFromFile(files.backend, limit);
  const accessResult = await readTailLinesFromFile(files.nginx_access, limit);
  const errorResult = await readTailLinesFromFile(files.nginx_error, limit);
  const missingSources: string[] = [];
  if (!backendResult.exists) missingSources.push("backend");
  if (!accessResult.exists) missingSources.push("nginx_access");
  if (!errorResult.exists) missingSources.push("nginx_error");
  const lines = [
    ...backendResult.lines.map((line) => `[backend] ${line}`),
    ...accessResult.lines.map((line) => `[nginx-access] ${line}`),
    ...errorResult.lines.map((line) => `[nginx-error] ${line}`),
    ...memoryLines.map((line) => `[admin-buffer] ${line}`)
  ];
  return buildRuntimeLogPayload({
    requestedSource: source,
    resolvedSource: "all",
    requestedLimit: limit,
    files,
    lines,
    sourceCounts: {
      backend: backendResult.lines.length,
      nginx_access: accessResult.lines.length,
      nginx_error: errorResult.lines.length,
      admin: memoryLines.length
    },
    missingSources
  });
}

async function loadModelConfig(): Promise<Record<string, unknown>> {
  return getAdminConfigPayload();
}

/** 同步自动修复问题的发布阶段。 */
async function recordPublishedIssue(result: ScriptReleaseAdminResult, actor: string): Promise<void> {
  if (!result.issueId) return;
  const stage = result.releaseStage === "active" ? "ACTIVE" : "CANARY";
  await setIssueStage(result.issueId, stage, `published ${result.releaseStage}`);
  await addIssueEvent({ issueId: result.issueId, stage, actor, message: `published ${result.releaseId} to ${result.releaseStage}` });
}

/** 同步自动修复问题的回滚阶段。 */
async function recordRolledBackIssue(result: ScriptReleaseAdminResult, actor: string): Promise<void> {
  if (!result.issueId) return;
  await setIssueStage(result.issueId, "ROLLED_BACK", "rolled back");
  await addIssueEvent({ issueId: result.issueId, stage: "ROLLED_BACK", actor, message: `rolled back ${result.releaseId}` });
}

/** 将发布服务错误映射为稳定的管理 API HTTP 状态。 */
function sendScriptReleaseError(reply: FastifyReply, error: unknown): FastifyReply {
  const code = error instanceof Error ? error.message : String(error);
  if (code === "release_not_found") return reply.code(404).send(apiError(404, "脚本版本不存在"));
  if (
    code === "release_not_validated" ||
    code === "release_regression_baseline_missing" ||
    code === "rollback_parent_scope_mismatch"
  ) {
    return reply.code(409).send(apiError(409, code));
  }
  return reply.code(400).send(apiError(400, code));
}

function formatIssue(row: Record<string, unknown>, includeDiagnostics: boolean): Record<string, unknown> {
  const blockedReason = getAutoRepairBlockedReason({
    repair_domain: String(row.repair_domain || ""),
    target_type: String(row.target_type || "") as any
  });
  const repairWorkflow = resolveScriptRepairWorkflow({
    repairDomain: String(row.repair_domain || ""),
    targetType: String(row.target_type || ""),
    category: String(row.affected_category || "")
  });
  const rawStage = String(row.current_stage || "");
  const stageNeedsDowngrade =
    blockedReason &&
    !["", "REPORTED", "CLASSIFIED", "ISSUE_MERGED"].includes(rawStage);
  const effectiveStage = stageNeedsDowngrade ? "ISSUE_MERGED" : rawStage;
  return {
    issueId: row.issue_id,
    schoolId: row.school_id,
    schoolName: row.school_name,
    schoolSystemType: row.school_system_type,
    sourceUrlHost: row.source_url_host,
    repairDomain: row.repair_domain,
    targetType: row.target_type,
    scriptRepairWorkflow: repairWorkflow,
    scriptRepairWorkflowLabel: formatScriptRepairWorkflowLabel(repairWorkflow),
    scriptRepairWorkflowDescription: describeScriptRepairWorkflow(repairWorkflow),
    affectedScriptId: row.affected_script_name || row.affected_script_id,
    affectedVersion: row.affected_version,
    failureType: row.failure_type,
    status: row.status,
    currentStage: effectiveStage,
    autoRepairBlockedReason: blockedReason || "",
    // 自动修复的限流状态：让管理员一眼看出「为什么这个问题最近没有再自动修」
    autoRepairState: row.auto_repair_state || "enabled",
    repairAttemptCount: Number(row.repair_attempt_count || 0),
    nextRepairAt: row.next_repair_at || null,
    priority: row.priority,
    sampleCount: row.sample_count,
    userCount: row.user_count,
    lastErrorMessage: blockedReason || (includeDiagnostics ? row.last_error : ""),
    lastResult: includeDiagnostics ? row.last_result : "",
    lastSeenAt: row.last_seen_at ? new Date(String(row.last_seen_at)).getTime() : 0,
    lastStepAt: row.last_step_at ? new Date(String(row.last_step_at)).getTime() : 0,
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).getTime() : 0,
    lastParserName: row.affected_script_name,
    lastParserVersion: row.affected_version,
    lastScriptSource: "registry"
  };
}

/** 保留巡检所需的阶段、严重度和时间，原始历史文本及上下文要求管理员权限。 */
function formatEvent(row: Record<string, unknown>, includeDiagnostics: boolean): Record<string, unknown> {
  return {
    stepId: row.id,
    ts: row.created_at ? new Date(String(row.created_at)).getTime() : Date.now(),
    stage: row.stage,
    level: row.level,
    message: includeDiagnostics ? row.message : "",
    actor: row.actor,
    source: row.source,
    durationMs: row.duration_ms || 0,
    meta: includeDiagnostics ? row.meta_json || {} : {}
  };
}

/** 作业历史只向巡检角色提供有固定类型的发布状态和质量分。 */
function publicRepairJobMeta(value: unknown): Record<string, unknown> {
  const meta = (value || {}) as Record<string, unknown>;
  return {
    ...(typeof meta.qualityScore === "number" ? { qualityScore: meta.qualityScore } : {}),
    ...(typeof meta.autoPublishedCanary === "boolean" ? { autoPublishedCanary: meta.autoPublishedCanary } : {})
  };
}

function formatRelease(row: Record<string, unknown>): Record<string, unknown> {
  const repairWorkflow = resolveScriptRepairWorkflow({
    targetType: String(row.target_type || ""),
    category: String(row.category || "")
  });
  const releaseStage = String(row.release_stage || "");
  const parentVersion = Number(row.parent_version || 0);
  const updatedAt = row.published_at || row.created_at;
  const activation = {
    verified: Number(row.verified_count || 0),
    trialPassed: Number(row.trial_passed_count || 0),
    activated: Number(row.activated_count || 0),
    failed: Number(row.failed_count || 0),
    quarantined: Number(row.quarantined_count || 0),
    rolledBack: Number(row.rolled_back_count || 0)
  };
  return {
    releaseId: row.release_id,
    scriptId: row.script_id,
    scriptKey: row.script_key,
    targetType: row.target_type,
    category: row.category,
    scriptRepairWorkflow: repairWorkflow,
    scriptRepairWorkflowLabel: formatScriptRepairWorkflowLabel(repairWorkflow),
    scriptRepairWorkflowDescription: describeScriptRepairWorkflow(repairWorkflow),
    name: row.name,
    scriptName: row.name,
    version: row.version,
    parentReleaseId: row.parent_release_id || "",
    parentVersion,
    releaseStage,
    channel: row.channel,
    status: row.status,
    rolloutPercent: row.rollout_percent,
    killSwitch: row.kill_switch,
    scopeKind: row.scope_kind,
    scopeId: row.scope_id,
    schoolSystemType: row.school_system_type,
    validationStatus: row.validation_status,
    validationReport: row.validation_report_json || {},
    qualityScore: Number(row.quality_score || 0),
    autoPublished: Boolean(row.auto_published),
    lastVerifiedAt: row.last_verified_at ? new Date(String(row.last_verified_at)).getTime() : 0,
    parserApiVersion: row.parser_api_version,
    runnerContractVersion: row.runner_contract_version,
    sha256: row.content_sha256,
    signatureReady: Boolean(row.signature),
    issueId: row.issue_id,
    updatedAt,
    appliedBy: row.approved_by || row.created_by || "",
    publishable: releaseStage === "pending" && ["passed", "no_baseline"].includes(String(row.validation_status || "")),
    requiresBaselineAck: String(row.validation_status || "") === "no_baseline",
    pendingAvailable: releaseStage === "pending" && ["passed", "no_baseline"].includes(String(row.validation_status || "")),
    rollbackAvailable: Boolean(row.parent_release_id && parentVersion > 0),
    rollbackTargetVersion: parentVersion,
    activation,
    meta: {
      scriptName: row.name,
      targetType: row.target_type,
      category: row.category,
      version: Number(row.version || 0),
      parentVersion,
      releaseStage,
      updatedAt: updatedAt ? new Date(String(updatedAt)).getTime() : 0,
      appliedBy: row.approved_by || row.created_by || ""
    }
  };
}

function safeParse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function apiOk(data: unknown): { code: number; msg: string; data: unknown } {
  return { code: 200, msg: "ok", data };
}

function apiError(code: number, msg: string): { code: number; msg: string; data: null } {
  return { code, msg, data: null };
}
