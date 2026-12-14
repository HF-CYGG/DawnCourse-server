/** 文件说明：通过真实修复与云端解析入口验证供应商失败详情不会被持久化或公开。 */

import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { registerAdminRoutes } from "../dist/admin.js";
import { loadLlmUsageReport } from "../dist/adminOpsService.js";
import { registerCollectorRoutes } from "../dist/collector.js";
import { pool } from "../dist/db.js";
import { subscribeAdminEvents } from "../dist/eventBus.js";
import { log } from "../dist/log.js";
import { startRepairJob } from "../dist/repair.js";

const secretMarker = "fixture-provider-private-error";
const baseUrl = "https://model-fixture.invalid/v1";

/** 构造唯一可达的假模型响应，正文同时带有用量和任意错误。 */
function fakeHttpFailure(status) {
  return Response.json({ error: { message: secretMarker }, usage: { prompt_tokens: 9 } }, { status });
}

test("修复作业保留 HTTP 状态和重试策略，持久化、广播和日志只用固定错误码", async (t) => {
  const writes = [];
  const events = [];
  const backendLogs = [];
  const unsubscribe = subscribeAdminEvents((event) => events.push(event));
  t.after(unsubscribe);
  for (const level of ["info", "warn", "error"]) {
    t.mock.method(log, level, (message, detail) => backendLogs.push({ message, detail }));
  }
  const fixtureIssue = {
    issue_id: "i1", school_id: "s1", school_system_type: "UNKNOWN",
    repair_domain: "PARSER", target_type: "parser", affected_script_id: "parsers.fixture",
    affected_script_name: "fixture.js", affected_category: "parsers", affected_version: 0, sample_count: 1
  };
  const storedModel = {
    summaryProviderRaw: "gpt", summaryBaseUrl: baseUrl, summaryApiKey: "fixture-key", summaryModelRaw: "summary",
    scriptProviderRaw: "gpt", scriptBaseUrl: baseUrl, scriptApiKey: "fixture-key", scriptModelRaw: "script",
    maxRepairRounds: 1, repairTimeoutMs: 30000
  };
  let finish;
  let deadline;
  const completed = new Promise((resolve, reject) => {
    finish = resolve;
    deadline = setTimeout(() => reject(new Error("修复夹具未走到作业失败收尾")), 8000);
  });
  t.after(() => clearTimeout(deadline));
  t.mock.method(pool, "connect", async () => assert.fail("禁止连接数据库"));
  t.mock.method(pool, "query", async (sql, params) => {
    if (sql.includes("FROM system_config")) return { rows: [{ value_json: storedModel }] };
    if (sql.startsWith("SELECT * FROM repair_issues")) return { rows: [fixtureIssue] };
    if (sql.includes("FROM failure_samples")) return { rows: [{ sample_id: "sample1", sanitized_content: "<table>fixture</table>" }] };
    if (sql.startsWith("SELECT id, issue_id, job_id, round")) {
      return { rows: [
        { id: 1, ok: false, error_code: secretMarker },
        { id: 2, ok: false, error_code: "http_429", total_tokens: "9" },
        { id: 3, ok: false, error_code: "model_timeout" },
        { id: 4, ok: true, error_code: secretMarker }
      ] };
    }
    if (sql.startsWith("SELECT")) return { rows: [], rowCount: 0 };
    writes.push({ sql, params });
    if (sql.includes("next_repair_at = now() +")) setImmediate(finish);
    return { rows: [], rowCount: 1 };
  });
  const models = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url, `${baseUrl}/chat/completions`);
    const model = JSON.parse(request.body).model;
    models.push(model);
    switch (models.length) {
      case 1: return fakeHttpFailure(401);
      case 2: return fakeHttpFailure(429);
      case 3: return fakeHttpFailure(503);
      case 4: throw new DOMException(secretMarker, "AbortError");
      default: assert.fail("不应超过既定重试次数");
    }
  });

  const started = await startRepairJob("i1", { actor: "fixture", bypassMinQueue: true });
  assert.equal(started.started, true);
  await completed;
  assert.deepEqual(models, ["summary", "script", "script", "script"]);
  const usage = writes.filter(({ sql }) => sql.includes("INSERT INTO llm_usage_logs"));
  assert.deepEqual(usage.map(({ params }) => params[12]), ["http_401", "http_429", "http_503", "model_timeout"]);
  assert.equal(usage[0].params[6], 9, "维持失败响应原有用量统计");
  assert.deepEqual(backendLogs.filter(({ message }) => message.includes("retrying")).map(({ detail }) => detail.error),
    ["http_429", "http_503"]);
  assert.ok(events.some(({ payload }) => String(payload.message || "").includes("model_timeout")));
  assert.ok(writes.some(({ sql, params }) => sql.startsWith("UPDATE repair_jobs SET status = 'failed'") &&
    params[1] === "candidate_failed_after_1_rounds: model_timeout" && params[4] === true));
  assert.doesNotMatch(JSON.stringify({ writes, events, backendLogs }), new RegExp(secretMarker));

  const history = await loadLlmUsageReport();
  assert.deepEqual(history.recent.map((item) => item.errorCode), ["model_failed", "http_429", "model_timeout", ""]);
  assert.equal(history.recent[1].totalTokens, 9);
  assert.doesNotMatch(JSON.stringify(history), new RegExp(secretMarker));
});

test("云端摘要沿用三套尝试，只向持久仓库和公开轮询写安全失败状态", async (t) => {
  t.mock.method(pool, "connect", async () => assert.fail("禁止连接数据库"));
  t.mock.method(pool, "query", async () => assert.fail("禁止连接数据库"));
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url, `${baseUrl}/chat/completions`);
    calls.push(request.body);
    if (calls.length === 1) return fakeHttpFailure(403);
    if (calls.length === 2) throw new Error(secretMarker);
    if (calls.length === 3) throw new DOMException(secretMarker, "AbortError");
    assert.fail("不应超过三套解析策略");
  });
  const records = new Map([["legacy", { status: "failed", error: secretMarker }]]);
  let completed;
  const saved = new Promise((resolve) => { completed = resolve; });
  const app = Fastify();
  t.after(() => app.close());
  await registerCollectorRoutes(app, {
    taskStore: new Map(),
    cloudTaskStore: {
      async create(task) { records.set(task.taskId, task); },
      async get(id) { return records.get(id) || null; },
      async update(id, patch) {
        records.set(id, { ...records.get(id), ...patch });
        completed();
      }
    },
    ingestParseReport: async () => ({ issueId: "i1", repairDomain: "PARSER", targetType: "parser", queued: true }),
    getRuntimeModelConfig: async () => ({
      provider: "gpt", model: "summary", apiKey: "fixture-key",
      baseUrl, apiStyle: "auto", extraBody: "", timeoutMs: 1000
    })
  });
  const started = await app.inject({
    method: "POST",
    url: "/api/v1/parse_task",
    payload: { importSessionId: "fixture-session", userConsent: true, sanitizedContent: "<table>fixture</table>" }
  });
  assert.equal(started.json().code, 200);
  const taskId = started.json().data.taskId;
  await saved;
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls).size, 3);
  const expected = "http_403 | model_request_failed | model_timeout";
  assert.equal(records.get(taskId).error, expected);
  const status = await app.inject(`/api/v1/task_status?taskId=${taskId}`);
  assert.equal(status.json().data.status, "failed");
  assert.equal(status.json().data.error, expected);
  const legacy = await app.inject("/api/v1/task_status?taskId=legacy");
  assert.equal(legacy.json().data.error, "model_failed");
});

test("管理端模型连通性测试保留原错误类别和状态，不返回供应商原文", async (t) => {
  t.mock.method(pool, "query", async () => assert.fail("禁止连接数据库"));
  const fetch = t.mock.method(globalThis, "fetch", async () => fakeHttpFailure(401));
  const app = Fastify();
  t.after(() => app.close());
  await registerAdminRoutes(app, {
    ensureBuiltinAdminUser: async () => {},
    authRequired: async (request) => { request.adminUser = "fixture"; }
  });
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/admin/config/test",
    payload: { model: "fixture-model", apiKey: "fixture-key", baseUrl }
  });
  assert.equal(response.statusCode, 200);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(response.json().data.errorCode, "http_error");
  assert.equal(response.json().data.statusCode, 401);
  assert.equal(response.json().data.errorSummary, "http_401");
  assert.doesNotMatch(response.body, new RegExp(secretMarker));
});
