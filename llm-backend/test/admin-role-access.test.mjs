/** 文件说明：在 Fastify 注入请求中验证真实管理端鉴权及处理器边界。 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { registerAdminRoutes } from "../dist/admin.js";
import { config as backendConfig } from "../dist/config.js";
import { pool } from "../dist/db.js";
import { publishAdminEvent } from "../dist/eventBus.js";
import { sha256 } from "../dist/utils.js";

/** 内存会话和账号模拟联查，并保证测试始终使用本地夹具。 */
async function createFixture(t, options = {}) {
  const accounts = new Map([["owner", "admin"], ["ops", "operator"], ["reader", "viewer"], ["unknown", "root"]]);
  let micros = 0;
  const dbNow = () => `2026-12-14 00:00:00.${String(++micros).padStart(6, "0")}+00`;
  const passwords = new Map([...accounts.keys()].map((username) => [username, {
    salt: "fixture-salt", hash: sha256("fixture-salt:fixture-password"), createdAt: dbNow()
  }]));
  const sessions = new Map([
    ["admin", { username: "owner", createdAt: dbNow() }],
    ["operator", { username: "ops", createdAt: dbNow() }],
    ["viewer", { username: "reader", createdAt: dbNow() }],
    ["unknown", { username: "unknown", createdAt: dbNow() }],
    ["removed", { username: "removed", createdAt: dbNow() }],
    ["expired", { username: "reader", createdAt: dbNow(), expired: true }]
  ]);
  const modelConfig = { summaryApiKey: "fixture-summary-key", scriptApiKey: "fixture-script-key" };
  const writes = [];
  const processed = [];
  const transactionTrace = [];
  const query = t.mock.method(pool, "query", async (sql, params = []) => {
    const statement = sql.trim();
    const [first, second] = params;
    if (statement.includes("FROM admin_sessions s")) {
      assert.match(statement, /JOIN admin_users u ON u\.username = s\.username/);
      assert.match(statement, /WHERE s\.token = \$1 AND s\.expires_at > now\(\)/);
      assert.match(statement, /s\.created_at >= u\.created_at/);
      const session = sessions.get(first);
      const current = passwords.get(session?.username);
      return { rows: session && !session.expired && current && session.createdAt >= current.createdAt
        ? [{ username: session.username, role: accounts.get(session.username) }]
        : [] };
    }
    if (statement.startsWith("WITH authenticated AS")) {
      assert.match(statement, /UPDATE admin_users SET last_login_at = clock_timestamp\(\)/);
      assert.match(statement, /created_at = \$2::timestamptz AND password_hash = \$3 AND password_salt = \$4/);
      assert.match(statement, /SELECT \$5, username, \$6, clock_timestamp\(\) FROM authenticated/);
      await options.beforeSign?.();
      const current = passwords.get(first);
      if (!current || current.createdAt !== second || current.hash !== params[2] || current.salt !== params[3]) {
        return { rows: [], rowCount: 0 };
      }
      sessions.set(params[4], { username: first, createdAt: dbNow() });
      return { rows: [], rowCount: 1 };
    }
    if (statement.includes("FROM audit_logs")) return { rows: [] };
    if (statement.includes("FROM admin_users")) {
      if (!statement.includes("WHERE")) {
        assert.doesNotMatch(statement, /password_/);
        return { rows: [...accounts].map(([username, role]) => ({ username, role })) };
      }
      const credential = passwords.get(first);
      return { rows: credential ? [{
        username: first, role: accounts.get(first), created_at: credential.createdAt,
        password_hash: credential.hash, password_salt: credential.salt
      }] : [] };
    }
    if (statement.includes("FROM system_config")) return { rows: [{ value_json: modelConfig }] };
    const extraRows = options.readRows?.(statement, params);
    if (extraRows) return { rows: extraRows };
    if (statement.startsWith("UPDATE admin_users SET role")) accounts.set(first, second);
    else if (statement.startsWith("INSERT INTO admin_users")) {
      accounts.set(first, params[3]);
      passwords.set(first, { hash: second, salt: params[2], createdAt: dbNow() });
    }
    else if (statement.startsWith("DELETE FROM admin_sessions WHERE token")) sessions.delete(first);
    else if (!statement.startsWith("INSERT INTO audit_logs")) assert.fail(`非预期数据库操作：${statement}`);
    writes.push(params);
    return { rows: [], rowCount: 1 };
  });
  t.mock.method(pool, "connect", async () => ({
    async query(sql, params = []) {
      const [username, second] = params;
      const current = passwords.get(username);
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        transactionTrace.push(sql);
        return { rowCount: 0 };
      }
      if (sql.startsWith("UPDATE admin_users SET password_hash")) {
        assert.match(sql, /created_at = \$4::timestamptz/);
        assert.equal(params[3], current.createdAt);
        passwords.set(username, { ...current, hash: second, salt: params[2] });
        transactionTrace.push("password");
      } else if (sql.startsWith("DELETE FROM admin_users")) {
        assert.match(sql, /created_at = \$2::timestamptz/);
        assert.equal(second, current.createdAt);
        passwords.delete(username);
        accounts.delete(username);
        transactionTrace.push("delete");
      } else if (sql.startsWith("UPDATE admin_users SET username")) {
        assert.equal(params[2], current.createdAt);
        accounts.set(second, accounts.get(username));
        accounts.delete(username);
        passwords.set(second, current);
        passwords.delete(username);
        transactionTrace.push("rename");
      } else if (sql.startsWith("DELETE FROM admin_sessions")) {
        for (const [token, session] of sessions) {
          if (session.username === username) sessions.delete(token);
        }
        transactionTrace.push("revoke");
      } else if (sql.startsWith("UPDATE admin_sessions SET username")) {
        assert.match(sql, /created_at >= \$3::timestamptz/);
        for (const session of sessions.values()) {
          if (session.username === username && session.createdAt >= params[2]) session.username = second;
        }
        transactionTrace.push("move");
      } else {
        assert.fail("不应执行未声明的数据库事务语句");
      }
      return { rowCount: 1 };
    },
    release() {}
  }));
  const fetch = t.mock.method(globalThis, "fetch", async () => assert.fail("禁止请求外部服务"));
  const app = Fastify();
  t.after(() => app.close());
  app.addHook("onRoute", (route) => {
    const handler = route.handler;
    route.handler = function (request, reply) {
      processed.push(request.url);
      return handler.call(this, request, reply);
    };
  });
  // 捕获 SSE 第一帧后关闭注入响应，避免启动真实 HTTP 监听。
  app.addHook("onRequest", async (request, reply) => {
    if (request.routeOptions.url !== "/api/v1/admin/events") return;
    if (options.captureStream) {
      options.captureStream(reply.raw);
      return;
    }
    const write = reply.raw.write;
    reply.raw.write = function (...args) {
      const result = write.apply(this, args);
      queueMicrotask(() => this.end());
      return result;
    };
  });
  const publish = t.mock.fn(async (releaseId, releaseStage, rolloutPercent) => ({
    releaseId, releaseStage, rolloutPercent, issueId: ""
  }));
  const ensureBuiltinAdminUser = t.mock.fn(async () => {});
  await registerAdminRoutes(app, { ensureBuiltinAdminUser, publishScriptRelease: publish });

  /** 构造本地管理请求。 */
  function request(token, method, path, payload) {
    return app.inject({
      method,
      url: `/api/v1/admin/${path}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload
    });
  }

  /** 验证在鉴权阶段拒绝，业务处理器、写入和外部请求均未发生。 */
  async function denied(token, method, path, payload, status = 403) {
    const before = { processed: processed.length, writes: writes.length, queries: query.mock.callCount() };
    const response = await request(token, method, path, payload);
    assert.equal(response.statusCode, status, `${method} ${path}`);
    assert.equal(processed.length, before.processed, "不应进入业务处理器");
    assert.equal(writes.length, before.writes, "不应写入数据库");
    assert.equal(query.mock.callCount(), before.queries + Number(Boolean(token)), "只允许查会话");
    assert.equal(fetch.mock.callCount(), 0, "不得调用外部服务");
  }

  return { request, denied, publish, accounts, sessions, writes, ensureBuiltinAdminUser, transactionTrace };
}

/** 测试可控制登录签发与 HTTP 连接帧的先后。 */
function signal() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("viewer 可读取巡检信息、申请只读 SSE 凭证和注销自己的会话", async (t) => {
  const { request, denied, writes, ensureBuiltinAdminUser } = await createFixture(t);
  assert.equal((await request("viewer", "GET", "audit-logs")).statusCode, 200);
  assert.equal((await request("viewer", "GET", "users")).statusCode, 200);
  assert.equal(ensureBuiltinAdminUser.mock.callCount(), 1, "只读账号列表不得补建内置账号");
  const session = await request("viewer", "GET", "session");
  assert.deepEqual(session.json().data, { authenticated: true, username: "reader", role: "viewer" });
  const grant = await request("viewer", "POST", "events/token");
  assert.equal(grant.statusCode, 200);
  const token = grant.json().data.token;
  await denied(token, "GET", "session", undefined, 401);
  const stream = await request(null, "GET", `events?streamToken=${token}`);
  assert.equal(stream.statusCode, 200);
  assert.match(stream.headers["content-type"], /text\/event-stream/);
  assert.match(stream.body, /event: hello\ndata: .*"username":"reader"/);
  assert.equal(writes.length, 0);

  assert.equal((await request("viewer", "HEAD", "logout")).statusCode, 404);
  assert.equal((await request("viewer", "POST", "logout")).statusCode, 200);
  assert.deepEqual(writes, [["viewer"]]);
  await denied("viewer", "GET", "session", undefined, 401);
  assert.equal((await request(null, "GET", `events?streamToken=${token}`)).statusCode, 401);
  assert.equal((await request("operator", "GET", "logout")).statusCode, 200);
  assert.deepEqual(writes, [["viewer"], ["operator"]]);
});

test("viewer 的业务写入、发布、账号和模型配置全部在处理器前拒绝", async (t) => {
  const { denied, publish } = await createFixture(t);
  const writes = [
    "sandbox/run", "golden-samples/create", "golden-samples/g1/toggle", "golden-samples/g1/delete",
    "schools/s1/bindings", "schools/s1/bindings/delete", "schools/s1/cold-start-repair",
    ...["run-test", "retry", "force-repair", "run", "reset-backoff", "state", "reclassify", "delete"]
      .map((action) => `repair/issues/i1/${action}`),
    "scripts/uploads", "scripts/releases", "scripts/auto-rollback/run", "promote_script", "rollback_script",
    ...["revalidate", "run-golden", "promote-system", "rollback", "disable"]
      .map((action) => `scripts/releases/r1/${action}`),
    "users", "users/role", "users/rename", "users/password", "users/delete", "config", "config/test"
  ];
  for (const path of writes) await denied("viewer", "POST", path, { role: "admin", releaseId: "r1" });
  await denied("viewer", "GET", "config");
  await denied("viewer", "HEAD", "config");
  assert.equal(publish.mock.callCount(), 0);
});

test("operator 可按当前登录人发布，只有 admin 可处理账号和敏感配置", async (t) => {
  const { request, denied, publish, accounts, writes } = await createFixture(t);
  for (const path of ["users", "users/role", "users/rename", "users/password", "users/delete", "config", "config/test"]) {
    await denied("operator", "POST", path, { username: "owner", role: "admin" });
  }
  await denied("operator", "GET", "config");
  const release = { releaseId: "r1", releaseStage: "canary", rolloutPercent: 20, actor: "spoofed", role: "admin" };
  assert.equal((await request("operator", "POST", "scripts/releases", release)).statusCode, 200);
  assert.deepEqual(publish.mock.calls[0].arguments.slice(0, 4), ["r1", "canary", 20, "ops"]);
  assert.equal((await request("admin", "POST", "scripts/releases", release)).statusCode, 200);
  assert.equal(publish.mock.calls[1].arguments[3], "owner");

  // 配置查询会初始化签名状态，测试只使用独立目录和合成输入。
  const scriptOutputDir = mkdtempSync(join(tmpdir(), "dawn-admin-role-"));
  const { scriptOutputDir: originalDir, signPrivateKey, verifyPublicKey } = backendConfig;
  Object.assign(backendConfig, {
    scriptOutputDir,
    signPrivateKey: "fixture-private",
    verifyPublicKey: "fixture-public"
  });
  t.after(() => {
    Object.assign(backendConfig, { scriptOutputDir: originalDir, signPrivateKey, verifyPublicKey });
    const keyDir = join(scriptOutputDir, "keys");
    if (existsSync(keyDir)) rmdirSync(keyDir);
    rmdirSync(scriptOutputDir);
  });
  const config = await request("admin", "GET", "config");
  assert.equal(config.statusCode, 200);
  assert.equal(config.json().data.summaryApiKey, "fixture-summary-key");

  assert.equal((await request("admin", "POST", "users", { username: "bad", password: "fixture", role: "root" })).statusCode, 400);
  assert.equal((await request("admin", "POST", "users/role", { username: "ops", role: "root" })).statusCode, 400);
  assert.equal(writes.length, 0);
  assert.equal((await request("admin", "POST", "users", { username: "legacy", password: "fixture" })).statusCode, 200);
  assert.equal(accounts.get("legacy"), "admin");
  assert.equal(writes.at(-1)[0], "owner", "审计使用登录账号");

  // 管理员降级后，同一个 operator 会话立即失去发布权限。
  assert.equal((await request("admin", "POST", "users/role", { username: "ops", role: "viewer" })).statusCode, 200);
  await denied("operator", "POST", "scripts/releases", release);
  assert.equal((await request("operator", "GET", "session")).json().data.role, "viewer");
  assert.equal(publish.mock.callCount(), 2);
});

test("未知角色、孤儿会话和过期会话不得通过鉴权", async (t) => {
  const { denied } = await createFixture(t);
  for (const token of [null, "unknown", "removed", "expired"]) {
    await denied(token, "GET", "session", undefined, 401);
    await denied(token, "POST", "users/role", { username: "reader", role: "admin" }, 401);
    await denied(token, "POST", "events/token", undefined, 401);
  }
});

test("改密串行化撤销，拒绝使用已验证旧密码但尚未签发的登录", { timeout: 5000 }, async (t) => {
  const reached = signal();
  const proceed = signal();
  t.after(proceed.resolve);
  const { request, denied, sessions, transactionTrace } = await createFixture(t, {
    beforeSign: () => { reached.resolve(); return proceed.promise; }
  });
  const pendingLogin = request(null, "POST", "login", { username: "ops", password: "fixture-password" });
  await reached.promise;
  const changed = await request("admin", "POST", "users/password", { username: "ops", newPassword: "fixture-next" });
  assert.equal(changed.statusCode, 200);
  assert.deepEqual(transactionTrace, ["BEGIN", "password", "revoke", "COMMIT"]);
  proceed.resolve();
  assert.equal((await pendingLogin).statusCode, 401);
  assert.equal([...sessions.values()].some((session) => session.username === "ops"), false);
  await denied("operator", "GET", "session", undefined, 401);

  const login = await request(null, "POST", "login", { username: "ops", password: "fixture-next" });
  assert.equal(login.statusCode, 200);
  const token = login.json().data.token;
  assert.equal((await request(token, "GET", "session")).statusCode, 200);
  assert.equal((await request("admin", "POST", "users/password", {
    username: "ops", newPassword: "fixture-after"
  })).statusCode, 200);
  await denied(token, "GET", "session", undefined, 401);
});

test("同名重建和迁入旧用户名均不接管之前的凭据与孤儿会话", { timeout: 5000 }, async (t) => {
  const reached = signal();
  const proceed = signal();
  t.after(proceed.resolve);
  const { request, denied, sessions, transactionTrace } = await createFixture(t, {
    beforeSign: () => { reached.resolve(); return proceed.promise; }
  });
  const oldSession = sessions.get("operator");
  const pendingLogin = request(null, "POST", "login", { username: "ops", password: "fixture-password" });
  await reached.promise;
  assert.equal((await request("admin", "POST", "users/delete", { username: "ops" })).statusCode, 200);
  assert.deepEqual(transactionTrace, ["BEGIN", "delete", "revoke", "COMMIT"]);
  assert.equal((await request("admin", "POST", "users", {
    username: "ops", password: "fixture-password", role: "viewer"
  })).statusCode, 200);
  proceed.resolve();
  assert.equal((await pendingLogin).statusCode, 401, "同名账号使用相同明文密码也不能接管旧登录");
  assert.equal([...sessions.values()].some((session) => session.username === "ops"), false);
  sessions.set("legacy-orphan", oldSession);
  await denied("legacy-orphan", "GET", "session", undefined, 401);
  assert.equal((await request("viewer", "GET", "session")).statusCode, 200, "时间正常的旧会话继续可用");

  sessions.set("removed", { username: "removed", createdAt: oldSession.createdAt });
  assert.equal((await request("admin", "POST", "users/rename", {
    oldUsername: "reader", newUsername: "removed"
  })).statusCode, 200);
  assert.deepEqual(transactionTrace.slice(-5), ["BEGIN", "rename", "revoke", "move", "COMMIT"]);
  assert.equal((await request("viewer", "GET", "session")).json().data.username, "removed");
  await denied("removed", "GET", "session", undefined, 401);
});

test("已打开的 viewer SSE 通过真实事件总线投递，原会话被撤销后停止发送", { timeout: 5000 }, async (t) => {
  const hello = signal();
  const businessFrame = signal();
  let raw;
  let heartbeat;
  const nativeTimer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay !== 25000) return nativeTimer(callback, delay, ...args);
    heartbeat = callback;
    return nativeTimer(() => {}, 0);
  });
  t.after(() => raw?.end());
  const { request, sessions } = await createFixture(t, {
    captureStream: (response) => {
      raw = response;
      const write = response.write;
      response.write = function (frame, ...args) {
        const result = write.call(this, frame, ...args);
        if (String(frame).startsWith("event: hello")) hello.resolve();
        if (String(frame).startsWith("event: issue.reported")) businessFrame.resolve();
        return result;
      };
    }
  });
  const token = (await request("viewer", "POST", "events/token")).json().data.token;
  const stream = request(null, "GET", `events?streamToken=${token}`);
  await hello.promise;
  await heartbeat();
  publishAdminEvent("runtime.log", { line: "fixture-private-live-line" });
  publishAdminEvent("issue.reported", { issueId: "fixture-before-revocation" });
  await businessFrame.promise;
  assert.equal(raw.writableEnded, false);

  // 独立撤销模拟其他进程修改会话，后续事件通过真正的订阅链路触发检查。
  sessions.delete("viewer");
  publishAdminEvent("release.changed", { releaseId: "fixture-after-revocation" });
  const response = await stream;
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /event: ping/);
  assert.match(response.body, /event: issue\.reported.*\n.*fixture-before-revocation/);
  assert.doesNotMatch(response.body, /fixture-private-live-line|event: release\.changed|fixture-after-revocation/);
});

test("降级保留工单与作业状态，限制历史错误、诊断和运行日志的原文", async (t) => {
  const marker = "fixture-historical-secret";
  const issue = { issue_id: "i1", current_stage: "PATCH_GENERATED", target_type: "parser",
    repair_domain: "parser", last_error: marker, last_result: marker, failure_type: "parser_failure" };
  const event = { id: 1, stage: "DIAGNOSED", level: "warning", message: marker, meta_json: { error: marker } };
  const job = { job_id: "j1", issue_id: "i1", status: "failed", error_summary: marker,
    meta_json: { diagnosis: marker, qualityScore: 85, autoPublishedCanary: true } };
  const { request, accounts } = await createFixture(t, {
    readRows: (sql, params) => {
      if (sql.includes("CASE WHEN $1 THEN ri.last_error")) {
        return [{ final_failure_type: "parser_failure", last_error: params[0] ? marker : null }];
      }
      if (sql.includes("FROM repair_issue_events") && !sql.includes("SELECT i.*")) return [event];
      if (sql.includes("FROM repair_issues") && (sql.startsWith("SELECT i.*") || sql.startsWith("SELECT *"))) return [issue];
      if (sql.includes("FROM repair_jobs") && (sql.startsWith("SELECT *") || sql.startsWith("SELECT job_id"))) return [job];
      return sql.startsWith("SELECT") ? [] : undefined;
    }
  });
  const scratch = mkdtempSync(join(tmpdir(), "dawn-admin-logs-"));
  const path = join(scratch, "nginx_access.log");
  const original = backendConfig.nginxAccessLogFile;
  backendConfig.nginxAccessLogFile = path;
  writeFileSync(path, `GET /api/v1/admin/events?streamToken=${marker}\n`);
  t.after(() => {
    backendConfig.nginxAccessLogFile = original;
    unlinkSync(path);
    rmdirSync(scratch);
  });
  accounts.set("ops", "admin");
  const rawLog = await request("operator", "GET", "runtime_logs?source=nginx_access");
  assert.equal(rawLog.statusCode, 200);
  assert.equal(rawLog.headers["cache-control"], "no-store");
  assert.match(rawLog.body, new RegExp(marker));

  const paths = ["data", "repair/issues", "repair/issues/i1", "repair/issues/i1/timeline", "repair/issues/i1/logs", "repair/jobs/j1"];
  for (const path of paths) {
    const raw = await request("operator", "GET", path);
    assert.equal(raw.statusCode, 200, path);
    assert.match(raw.body, new RegExp(marker), path);
  }
  assert.equal((await request("admin", "POST", "users/role", { username: "ops", role: "viewer" })).statusCode, 200);
  assert.equal((await request("operator", "GET", "runtime_logs?source=nginx_access")).statusCode, 403);
  for (const path of paths) {
    const reduced = await request("operator", "GET", path);
    assert.equal(reduced.statusCode, 200, path);
    assert.doesNotMatch(reduced.body, new RegExp(marker), path);
  }
  const detail = (await request("operator", "GET", "repair/issues/i1")).json().data;
  assert.equal(detail.issue.currentStage, "PATCH_GENERATED");
  assert.equal(detail.jobs[0].status, "failed");
  assert.equal(detail.jobs[0].meta_json.qualityScore, 85);
  assert.equal((await request("operator", "GET", "repair/issues/i1/timeline")).json().data.list[0].stage, "DIAGNOSED");
});
